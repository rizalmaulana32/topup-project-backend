import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { In, Repository } from 'typeorm';
import { APPROVAL_HOLDER_SQL } from '../settings/approval-holder';
import { PaymentMethod } from '../transactions/entities/transaction.entity';
import { TAB_SQL } from '../transactions/manual-order.util';
import { UserRole, UserStatus } from '../users/entities/user.entity';
import { DevicesController } from './devices.controller';
import { DeviceToken } from './entities/device-token.entity';
import {
  buildManualOrderHandledMessage,
  buildManualOrderMessage,
  NotificationsService,
  parseServiceAccount,
} from './notifications.service';

const sendEachForMulticast = jest.fn();
jest.mock('firebase-admin/app', () => ({
  initializeApp: jest.fn(() => ({})),
  cert: jest.fn((account: unknown) => account),
}));
jest.mock('firebase-admin/messaging', () => ({
  getMessaging: jest.fn(() => ({ sendEachForMulticast })),
}));

const ACCOUNT = {
  type: 'service_account',
  project_id: 'yaytopup-test',
  client_email: 'fcm@yaytopup-test.iam.gserviceaccount.com',
  private_key:
    '-----BEGIN PRIVATE KEY-----\nSECRETKEY\n-----END PRIVATE KEY-----\n',
};
const RAW = JSON.stringify(ACCOUNT);
const BASE64 = Buffer.from(RAW).toString('base64');
const PARSED = {
  projectId: ACCOUNT.project_id,
  clientEmail: ACCOUNT.client_email,
  privateKey: ACCOUNT.private_key,
};

const ORDER = {
  id: 'TRX-20261123-0123',
  grossAmount: '50137.00',
  targetUserId: '1000007',
  paymentMethod: PaymentMethod.MANUAL_QRIS as const,
};

const row = (
  token: string,
  role: UserRole,
  status: UserStatus,
  has_profile: boolean,
) => ({ token, role, status, has_profile });

const BUDI = '7';
const CITRA = '8';

/** A recipient-query row; holder_id is null while nobody holds approval (On). */
const superadmin = (token = 'root', holder_id: string | null = null) => ({
  ...row(token, UserRole.SUPERADMIN, UserStatus.ACTIVE, false),
  user_id: '1',
  holder_id,
});
/** An active admin's row. */
const admin = (
  token: string,
  user_id: string,
  holder_id: string | null = null,
) => ({
  ...row(token, UserRole.ADMIN, UserStatus.ACTIVE, true),
  user_id,
  holder_id,
});

const ok = { success: true, messageId: 'm' };
const fail = (code: string) => ({ success: false, error: { code } });

describe('parseServiceAccount', () => {
  it('reads raw JSON', () => {
    expect(parseServiceAccount(RAW)).toEqual(PARSED);
  });

  it('reads base64 JSON', () => {
    expect(parseServiceAccount(BASE64)).toEqual(PARSED);
  });

  it('returns null when empty', () => {
    expect(parseServiceAccount(undefined)).toBeNull();
    expect(parseServiceAccount('')).toBeNull();
    expect(parseServiceAccount('   ')).toBeNull();
  });

  it.each([
    ['broken JSON', '{"project_id": "x", SECRETKEY'],
    ['garbage base64', 'bm90LWpzb24tU0VDUkVUS0VZ'],
    ['JSON missing fields', JSON.stringify({ project_id: 'x' })],
    ['JSON null', 'null'],
  ])('throws a fixed message for %s, without the value', (_, value) => {
    expect(() => parseServiceAccount(value)).toThrow(
      new Error('FIREBASE_SERVICE_ACCOUNT_JSON is invalid'),
    );
  });
});

describe('buildManualOrderMessage', () => {
  it('matches PRD §6.3 for manual_qris', () => {
    expect(buildManualOrderMessage(ORDER)).toEqual({
      notification: {
        title: 'Pembayaran manual perlu dicek',
        body: 'Rp 50.137 · ID 1000007 · QRIS',
      },
      data: {
        type: 'manual_order_confirmed',
        transaction_id: 'TRX-20261123-0123',
      },
      android: {
        priority: 'high',
        ttl: 3_600_000,
        notification: {
          channelId: 'manual_orders',
          sound: 'default',
          tag: 'TRX-20261123-0123',
        },
      },
    });
  });

  it('uses the method name from the order snapshot', () => {
    const message = buildManualOrderMessage({
      ...ORDER,
      paymentMethod: PaymentMethod.MANUAL_EWALLET,
      methodName: 'DANA',
    });
    expect(message.notification?.body).toBe('Rp 50.137 · ID 1000007 · DANA');
  });

  it('labels manual_transfer as Transfer when there is no snapshot', () => {
    const message = buildManualOrderMessage({
      ...ORDER,
      grossAmount: '1250499.00',
      paymentMethod: PaymentMethod.MANUAL_TRANSFER,
    });
    expect(message.notification).toEqual({
      title: 'Pembayaran manual perlu dicek',
      body: 'Rp 1.250.499 · ID 1000007 · Transfer',
    });
    expect(message.data).toEqual({
      type: 'manual_order_confirmed',
      transaction_id: 'TRX-20261123-0123',
    });
  });
});

describe('buildManualOrderHandledMessage', () => {
  it('is data-only, high priority, with the same 1 hour TTL', () => {
    expect(buildManualOrderHandledMessage('TRX-20261123-0123')).toEqual({
      data: {
        type: 'manual_order_handled',
        transaction_id: 'TRX-20261123-0123',
      },
      android: { priority: 'high', ttl: 3_600_000 },
    });
  });

  // Rule: only "Saya sudah bayar" may show a notification on admin phones.
  it('never carries a visible notification block', () => {
    const message = buildManualOrderHandledMessage('TRX-20261123-0123');
    expect(message).not.toHaveProperty('notification');
    expect(message.android).not.toHaveProperty('notification');
  });
});

describe('visible push type', () => {
  it('buildManualOrderMessage stays manual_order_confirmed', () => {
    expect(buildManualOrderMessage(ORDER).data?.type).toBe(
      'manual_order_confirmed',
    );
  });
});

describe('NotificationsService', () => {
  let query: jest.Mock;
  let upsert: jest.Mock;
  let remove: jest.Mock;
  let warn: jest.SpyInstance;
  let error: jest.SpyInstance;

  const create = (env: string | undefined = BASE64) =>
    new NotificationsService(
      { query, upsert, delete: remove } as unknown as Repository<DeviceToken>,
      { get: () => env } as unknown as ConfigService,
    );

  beforeEach(() => {
    jest.clearAllMocks();
    query = jest.fn().mockResolvedValue([]);
    upsert = jest.fn().mockResolvedValue(undefined);
    remove = jest.fn().mockResolvedValue({ affected: 0 });
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
  });

  describe('credentials', () => {
    it.each([
      ['empty', ''],
      ['invalid', 'not-json-SECRETKEY'],
    ])(
      'warns once without the value and makes sends a no-op when %s',
      async (_, env) => {
        const service = create(env);
        await service.notifyManualOrderConfirmed(ORDER);
        await service.notifyManualOrderConfirmed(ORDER);

        expect(warn).toHaveBeenCalledTimes(1);
        const [[message]] = warn.mock.calls as [[string]];
        expect(message).not.toContain('SECRETKEY');
        expect(query).not.toHaveBeenCalled();
        expect(sendEachForMulticast).not.toHaveBeenCalled();
      },
    );

    it('does not warn with valid credentials', () => {
      create();
      expect(warn).not.toHaveBeenCalled();
    });
  });

  /** Recipient query, then the status check after sending. */
  const recipients = (rows: object[], stillWaiting = true) => {
    query
      .mockResolvedValueOnce(rows)
      .mockResolvedValueOnce(stillWaiting ? [{ waiting: 1 }] : []);
  };
  const sentTo = () =>
    sendEachForMulticast.mock.calls.map(
      ([m]: [{ tokens: string[]; data: { type: string } }]) => [
        m.data.type,
        m.tokens,
      ],
    );

  describe('notifyManualOrderConfirmed', () => {
    beforeEach(() => {
      sendEachForMulticast.mockImplementation(
        ({ tokens }: { tokens: string[] }) =>
          Promise.resolve({ responses: tokens.map(() => ok) }),
      );
    });

    it('On: only active superadmins, never admins with a token', async () => {
      recipients([
        superadmin(),
        admin('admin', BUDI),
        {
          ...superadmin('inactive-super'),
          status: UserStatus.INACTIVE,
        },
        { ...admin('affiliator', '9'), role: UserRole.AFFILIATOR },
      ]);

      await create().notifyManualOrderConfirmed(ORDER);

      expect(sendEachForMulticast).toHaveBeenCalledTimes(1);
      expect(sendEachForMulticast).toHaveBeenCalledWith({
        ...buildManualOrderMessage(ORDER),
        tokens: ['root'],
      });
    });

    it('Off: only the holder, all phones', async () => {
      recipients([
        superadmin('root', BUDI),
        admin('budi-1', BUDI, BUDI),
        admin('citra', CITRA, BUDI),
        admin('budi-2', BUDI, BUDI),
      ]);
      await create().notifyManualOrderConfirmed(ORDER);
      expect(sentTo()).toEqual([
        ['manual_order_confirmed', ['budi-1', 'budi-2']],
      ]);
      expect(warn).not.toHaveBeenCalled();
    });

    it("never looks at the holder's coin_limit", async () => {
      recipients([admin('budi', BUDI, BUDI)]);
      await create().notifyManualOrderConfirmed(ORDER);
      const [[sql]] = query.mock.calls as [[string]];
      const ownSql = sql.replace(APPROVAL_HOLDER_SQL, '');
      expect(ownSql).not.toMatch(/coin_limit|coin_amount/);
    });

    it('Off with a holder without a token: nobody, warned without any token', async () => {
      recipients([
        superadmin('root-token', BUDI),
        admin('citra-token', CITRA, BUDI),
      ]);
      await create().notifyManualOrderConfirmed(ORDER);
      expect(sentTo()).toEqual([]);
      expect(warn).toHaveBeenCalledTimes(1);
      const [[message]] = warn.mock.calls as [[string]];
      expect(message).toContain(ORDER.id);
      expect(message).toContain(`user ${BUDI}`);
      expect(message).not.toMatch(/root-token|citra-token/);
    });

    it('a deactivated or deleted chosen admin counts as On', async () => {
      // APPROVAL_HOLDER_SQL then yields no holder: holder_id null.
      recipients([
        superadmin(),
        { ...admin('inactive', BUDI), status: UserStatus.INACTIVE },
        { ...admin('deleted', CITRA), has_profile: false },
      ]);
      await create().notifyManualOrderConfirmed(ORDER);
      expect(sentTo()).toEqual([['manual_order_confirmed', ['root']]]);
    });

    it('reads recipients, holder and order status in one query', async () => {
      recipients([superadmin()]);
      await create().notifyManualOrderConfirmed(ORDER);
      // The second one is the check after sending.
      expect(query).toHaveBeenCalledTimes(2);
      const [sql, params] = query.mock.calls[0] as [string, unknown[]];
      expect(sql).toContain(TAB_SQL.awaiting_confirmation);
      expect(sql).toContain(APPROVAL_HOLDER_SQL);
      expect(params).toEqual([ORDER.id]);
    });

    it('sends nothing once the order is no longer awaiting confirmation', async () => {
      query.mockResolvedValue([]); // the recipient query matches no order
      await create().notifyManualOrderConfirmed(ORDER);
      expect(sendEachForMulticast).not.toHaveBeenCalled();
    });

    it('handled while the push was being sent: sends manual_order_handled after it', async () => {
      recipients([superadmin()], false);
      query.mockResolvedValueOnce([superadmin(), admin('budi', BUDI)]);
      await create().notifyManualOrderConfirmed(ORDER);
      expect(sentTo()).toEqual([
        ['manual_order_confirmed', ['root']],
        ['manual_order_handled', ['root', 'budi']],
      ]);
    });

    it('still awaiting confirmation after sending: no manual_order_handled', async () => {
      recipients([superadmin()]);
      await create().notifyManualOrderConfirmed(ORDER);
      expect(sentTo()).toEqual([['manual_order_confirmed', ['root']]]);
    });

    it('checks the status even when FCM failed: the push may have arrived', async () => {
      recipients([superadmin()], false);
      query.mockResolvedValueOnce([superadmin()]);
      sendEachForMulticast.mockRejectedValueOnce(new Error('socket hang up'));
      await create().notifyManualOrderConfirmed(ORDER);
      expect(sentTo()).toEqual([
        ['manual_order_confirmed', ['root']],
        ['manual_order_handled', ['root']],
      ]);
    });

    it('a failing status check after sending is logged, never thrown', async () => {
      query
        .mockResolvedValueOnce([superadmin()])
        .mockRejectedValueOnce(new Error('db down'));
      await expect(
        create().notifyManualOrderConfirmed(ORDER),
      ).resolves.toBeUndefined();
      expect(error).toHaveBeenCalled();
      expect(sentTo()).toEqual([['manual_order_confirmed', ['root']]]);
    });

    it('a failing recipient query is logged, never thrown', async () => {
      query.mockRejectedValue(new Error('db down'));
      await expect(
        create().notifyManualOrderConfirmed(ORDER),
      ).resolves.toBeUndefined();
      expect(error).toHaveBeenCalled();
    });

    it('sends in batches of 500 tokens', async () => {
      recipients(Array.from({ length: 1001 }, (_, i) => superadmin(`t${i}`)));

      await create().notifyManualOrderConfirmed(ORDER);

      const sizes = sendEachForMulticast.mock.calls.map(
        ([m]: [{ tokens: string[] }]) => m.tokens.length,
      );
      expect(sizes).toEqual([500, 500, 1]);
    });

    it('deletes tokens FCM reports as unregistered or invalid, and keeps the rest', async () => {
      recipients(['a', 'b', 'c', 'd'].map((t) => superadmin(t)));
      sendEachForMulticast.mockResolvedValue({
        responses: [
          ok,
          fail('messaging/registration-token-not-registered'),
          fail('messaging/invalid-registration-token'),
          fail('messaging/internal-error'),
        ],
      });

      await create().notifyManualOrderConfirmed(ORDER);

      expect(remove).toHaveBeenCalledTimes(1);
      expect(remove).toHaveBeenCalledWith({ token: In(['b', 'c']) });
    });

    it('keeps tokens and does not throw on other FCM errors', async () => {
      recipients([superadmin('a')]);
      sendEachForMulticast.mockResolvedValue({
        responses: [fail('messaging/server-unavailable')],
      });

      await expect(
        create().notifyManualOrderConfirmed(ORDER),
      ).resolves.toBeUndefined();
      expect(remove).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalled();
    });

    it('does not throw when the FCM call itself fails', async () => {
      recipients([superadmin('a')]);
      sendEachForMulticast.mockRejectedValue(new Error('socket hang up'));

      await expect(
        create().notifyManualOrderConfirmed(ORDER),
      ).resolves.toBeUndefined();
      expect(remove).not.toHaveBeenCalled();
      expect(error).toHaveBeenCalled();
    });

    it('does not call FCM when nobody is registered', async () => {
      await create().notifyManualOrderConfirmed(ORDER);
      expect(sendEachForMulticast).not.toHaveBeenCalled();
    });
  });

  describe('notifyManualOrderHandled', () => {
    beforeEach(() => {
      sendEachForMulticast.mockImplementation(
        ({ tokens }: { tokens: string[] }) =>
          Promise.resolve({ responses: tokens.map(() => ok) }),
      );
    });

    it('goes data-only to every active superadmin and active admin, holder or not', async () => {
      query.mockResolvedValue([
        superadmin(),
        admin('budi', BUDI, BUDI),
        admin('citra', CITRA, BUDI),
        { ...superadmin('inactive-super'), status: UserStatus.INACTIVE },
        { ...admin('inactive', BUDI), status: UserStatus.INACTIVE },
        { ...admin('deleted', CITRA), has_profile: false },
        { ...admin('affiliator', '9'), role: UserRole.AFFILIATOR },
      ]);
      await create().notifyManualOrderHandled(ORDER.id);
      expect(sendEachForMulticast).toHaveBeenCalledTimes(1);
      const [[message]] = sendEachForMulticast.mock.calls as [[object]];
      expect(message).toEqual({
        ...buildManualOrderHandledMessage(ORDER.id),
        tokens: ['root', 'budi', 'citra'],
      });
      expect(message).not.toHaveProperty('notification');
      expect(message).not.toHaveProperty('android.notification');
    });

    it('cleans up dead tokens like the other push', async () => {
      query.mockResolvedValue([superadmin('a'), superadmin('b')]);
      sendEachForMulticast.mockResolvedValue({
        responses: [ok, fail('messaging/registration-token-not-registered')],
      });
      await create().notifyManualOrderHandled(ORDER.id);
      expect(remove).toHaveBeenCalledWith({ token: In(['b']) });
    });

    it.each([['FCM'], ['database']])(
      'never throws when the %s fails',
      async (what) => {
        if (what === 'FCM') {
          query.mockResolvedValue([superadmin()]);
          sendEachForMulticast.mockRejectedValue(new Error('socket hang up'));
        } else {
          query.mockRejectedValue(new Error('db down'));
        }
        await expect(
          create().notifyManualOrderHandled(ORDER.id),
        ).resolves.toBeUndefined();
        expect(error).toHaveBeenCalled();
      },
    );

    it('is a no-op without credentials', async () => {
      await create('').notifyManualOrderHandled(ORDER.id);
      expect(query).not.toHaveBeenCalled();
    });
  });

  describe('devices', () => {
    it('registers by token, so an existing token moves to the caller', async () => {
      await create().registerDevice('12', 'phone-token', 'android');
      expect(upsert).toHaveBeenCalledWith(
        { userId: '12', token: 'phone-token', platform: 'android' },
        ['token'],
      );
    });

    it('unregister removes only the caller token and is idempotent', async () => {
      const controller = new DevicesController(create());
      const request = { user: { id: '12', role: UserRole.ADMIN } } as never;

      const first = await controller.unregister({ token: 't' }, request);
      const second = await controller.unregister({ token: 't' }, request);

      expect(remove).toHaveBeenCalledWith({ userId: '12', token: 't' });
      expect(first).toEqual({ success: true, data: { unregistered: true } });
      expect(second).toEqual(first);
    });

    it('register returns registered: true', async () => {
      const controller = new DevicesController(create());
      const request = { user: { id: '12', role: UserRole.ADMIN } } as never;
      await expect(
        controller.register({ token: 't', platform: 'android' }, request),
      ).resolves.toEqual({ success: true, data: { registered: true } });
    });
  });
});
