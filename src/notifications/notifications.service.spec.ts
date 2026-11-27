import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { In, Repository } from 'typeorm';
import { PaymentMethod } from '../transactions/entities/transaction.entity';
import { UserRole, UserStatus } from '../users/entities/user.entity';
import { DevicesController } from './devices.controller';
import { DeviceToken } from './entities/device-token.entity';
import {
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

  describe('notifyManualOrderConfirmed', () => {
    it('sends only to active superadmins and active admins with a live profile', async () => {
      query.mockResolvedValue([
        row('superadmin', UserRole.SUPERADMIN, UserStatus.ACTIVE, false),
        row('admin', UserRole.ADMIN, UserStatus.ACTIVE, true),
        row('deleted-admin', UserRole.ADMIN, UserStatus.INACTIVE, false),
        row('profile-gone', UserRole.ADMIN, UserStatus.ACTIVE, false),
        row('inactive-admin', UserRole.ADMIN, UserStatus.INACTIVE, true),
        row('inactive-super', UserRole.SUPERADMIN, UserStatus.INACTIVE, false),
        row('affiliator', UserRole.AFFILIATOR, UserStatus.ACTIVE, false),
        row('super-aff', UserRole.SUPER_AFFILIATE, UserStatus.ACTIVE, false),
        row('customer', UserRole.CUSTOMER, UserStatus.ACTIVE, false),
      ]);
      sendEachForMulticast.mockResolvedValue({ responses: [ok, ok] });

      await create().notifyManualOrderConfirmed(ORDER);

      expect(sendEachForMulticast).toHaveBeenCalledTimes(1);
      expect(sendEachForMulticast).toHaveBeenCalledWith({
        ...buildManualOrderMessage(ORDER),
        tokens: ['superadmin', 'admin'],
      });
    });

    it('sends in batches of 500 tokens', async () => {
      query.mockResolvedValue(
        Array.from({ length: 1001 }, (_, i) =>
          row(`t${i}`, UserRole.SUPERADMIN, UserStatus.ACTIVE, false),
        ),
      );
      sendEachForMulticast.mockImplementation(
        ({ tokens }: { tokens: string[] }) =>
          Promise.resolve({ responses: tokens.map(() => ok) }),
      );

      await create().notifyManualOrderConfirmed(ORDER);

      const sizes = sendEachForMulticast.mock.calls.map(
        ([m]: [{ tokens: string[] }]) => m.tokens.length,
      );
      expect(sizes).toEqual([500, 500, 1]);
    });

    it('deletes tokens FCM reports as unregistered or invalid, and keeps the rest', async () => {
      query.mockResolvedValue(
        ['a', 'b', 'c', 'd'].map((t) =>
          row(t, UserRole.SUPERADMIN, UserStatus.ACTIVE, false),
        ),
      );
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
      query.mockResolvedValue([
        row('a', UserRole.ADMIN, UserStatus.ACTIVE, true),
      ]);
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
      query.mockResolvedValue([
        row('a', UserRole.ADMIN, UserStatus.ACTIVE, true),
      ]);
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
