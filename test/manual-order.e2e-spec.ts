import {
  BadRequestException,
  INestApplication,
  Logger,
  ValidationPipe,
} from '@nestjs/common';
import { createHash } from 'crypto';
import * as ExcelJS from 'exceljs';
import { ConfigService } from '@nestjs/config';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Test, TestingModule } from '@nestjs/testing';
import * as bcrypt from 'bcrypt';
import request from 'supertest';
import { App } from 'supertest/types';
import { DataSource, FindOneOptions, Repository } from 'typeorm';
import { AppModule } from '../src/app.module';
import { AffiliatorProfile } from '../src/affiliates/entities/affiliator-profile.entity';
import { AdminProfile } from '../src/manual-topup/entities/admin-profile.entity';
import { ManualCheckoutService } from '../src/manual-orders/manual-checkout.service';
import { DeviceToken } from '../src/notifications/entities/device-token.entity';
import { NotificationsService } from '../src/notifications/notifications.service';
import { PlatformSettings } from '../src/settings/entities/platform-settings.entity';
import { SettingsService } from '../src/settings/settings.service';
import { TopupService } from '../src/topup/topup.service';
import { TransactionsService } from '../src/transactions/transactions.service';
import {
  PaymentMethod,
  Transaction,
} from '../src/transactions/entities/transaction.entity';
import {
  InjectCoinParams,
  InjectCoinResult,
  PROVIDER_TOP_UP_PORT,
} from '../src/provider/provider-top-up.port';
import { User, UserRole, UserStatus } from '../src/users/entities/user.entity';
import { crc16, parseTlv } from '../src/common/utils/qris.util';
import { fakeQris, qrImage } from './qris-fixture';

/**
 * Manual orders (PRD 2026-11-23-order-manual-design.md) against a real
 * Postgres. Run ONLY with DB_NAME pointing at a throwaway database: this
 * suite TRUNCATEs. The provider port and the FCM notifier are replaced by
 * spies so coin sends can be counted, delayed and made to fail.
 */
describe('Manual orders (e2e)', () => {
  let app: INestApplication<App>;
  let dataSource: DataSource;
  let superadminToken: string;
  let adminToken: string;
  let adminUserId: string;
  /** A second superadmin: manual orders are superadmin-only, and there can be several. */
  let super2Id: string;

  const PNG = Buffer.from(
    '89504e470d0a1a0a0000000d4948445200000001000000010806000000',
    'hex',
  );

  const injectCoin = jest.fn<Promise<InjectCoinResult>, [InjectCoinParams]>();
  const provider = {
    checkId: jest.fn((_game: string, id: string) =>
      Promise.resolve({ username: `Player_${id}`, avatarUrl: null }),
    ),
    injectCoin,
    getBalance: jest.fn(() => Promise.resolve(1_000_000)),
  };
  const notifier = {
    notifyManualOrderConfirmed: jest.fn(),
    notifyManualOrderHandled: jest.fn(),
    registerDevice: jest.fn(),
    unregisterDevice: jest.fn(),
  };

  /** A fresh client IP per call, so the per-IP throttles never interfere. */
  let ipCounter = 0;
  const ip = () => {
    ipCounter += 1;
    return `10.${Math.floor(ipCounter / 65000)}.${Math.floor(ipCounter / 250) % 250}.${(ipCounter % 250) + 1}`;
  };

  const http = () => request(app.getHttpServer());
  const asSuperadmin = { Authorization: '' };
  const asAdmin = { Authorization: '' };
  const asSuperadmin2 = { Authorization: '' };

  /** Moves an order's creation time back, e.g. ageOrder(id, '11 minutes'). */
  const ageOrder = (id: string, interval: string) =>
    dataSource.query(
      `UPDATE transactions SET created_at = now() - $2::interval WHERE id = $1`,
      [id, interval],
    );

  async function login(email: string, password: string): Promise<string> {
    const response = await http()
      .post('/api/v1/auth/login')
      .send({ email, password })
      .expect(201);
    return (response.body as { data: { access_token: string } }).data
      .access_token;
  }

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(PROVIDER_TOP_UP_PORT)
      .useValue(provider)
      .overrideProvider(NotificationsService)
      .useValue(notifier)
      .compile();

    app = moduleFixture.createNestApplication();
    app.setGlobalPrefix('api/v1');
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    // Listen once: on a non-listening server supertest listens and closes per
    // request, so a parallel request (Promise.all below) loses its socket.
    await app.listen(0, '127.0.0.1');

    dataSource = moduleFixture.get(DataSource);
    const users: Repository<User> = moduleFixture.get(getRepositoryToken(User));
    await dataSource.query(
      'TRUNCATE TABLE manual_topup_sends, manual_topups, admin_profiles, commission_withdrawals, commission_logs, transactions, manual_payment_methods, affiliator_profiles, platform_withdrawals, platform_revenue_logs, platform_settings, coin_sends, device_tokens, users, products RESTART IDENTITY CASCADE',
    );

    const passwordHash = await bcrypt.hash('secret-password', 4);
    const superadmin = await users.save(
      users.create({
        name: 'Root',
        email: 'root.manual-order.e2e@example.com',
        passwordHash,
        role: UserRole.SUPERADMIN,
        status: UserStatus.ACTIVE,
      }),
    );
    const admin = await users.save(
      users.create({
        name: 'Admin Budi',
        email: 'budi.manual-order.e2e@example.com',
        passwordHash,
        role: UserRole.ADMIN,
        status: UserStatus.ACTIVE,
      }),
    );
    adminUserId = admin.id;
    await dataSource.getRepository(AdminProfile).save({
      userId: admin.id,
      coinLimit: '100000.00',
      totalCoinSent: '0.00',
      createdBy: superadmin.id,
    });

    const superadmin2 = await users.save(
      users.create({
        name: 'Root Dua',
        email: 'root2.manual-order.e2e@example.com',
        passwordHash,
        role: UserRole.SUPERADMIN,
        status: UserStatus.ACTIVE,
      }),
    );
    super2Id = superadmin2.id;

    superadminToken = await login(superadmin.email, 'secret-password');
    adminToken = await login(admin.email, 'secret-password');
    asSuperadmin.Authorization = `Bearer ${superadminToken}`;
    asAdmin.Authorization = `Bearer ${adminToken}`;
    asSuperadmin2.Authorization = `Bearer ${await login(superadmin2.email, 'secret-password')}`;
  });

  beforeEach(() => {
    injectCoin.mockReset();
    injectCoin.mockImplementation(
      (params) =>
        new Promise((resolve) =>
          setTimeout(
            () =>
              resolve({
                success: true,
                response: JSON.stringify({ mock: true, coin: params.coin }),
              }),
            100,
          ),
        ),
    );
    notifier.notifyManualOrderConfirmed.mockReset();
    notifier.notifyManualOrderHandled.mockReset();
  });

  afterAll(async () => {
    await app.close();
  });

  /** Ids of the manual payment methods set up below (QRIS is the default for checkout). */
  const method = { qris: '', bank: '', ewallet: '' };

  describe('manual payment methods and payment_mode', () => {
    type Method = Record<string, unknown> & { id: string };
    const create = (body: Record<string, unknown>) =>
      http()
        .post('/api/v1/admin/manual-payment-methods')
        .set(asSuperadmin)
        .send(body);
    const patch = (id: string, body: Record<string, unknown>) =>
      http()
        .patch(`/api/v1/admin/manual-payment-methods/${id}`)
        .set(asSuperadmin)
        .send(body);
    const remove = (id: string) =>
      http()
        .delete(`/api/v1/admin/manual-payment-methods/${id}`)
        .set(asSuperadmin);
    const upload = (id: string) =>
      http()
        .post(`/api/v1/admin/manual-payment-methods/${id}/image`)
        .set(asSuperadmin)
        .attach('file', PNG, 'qris.png');
    const setMode = (payment_mode: string) =>
      http()
        .patch('/api/v1/admin/settings')
        .set(asSuperadmin)
        .send({ payment_mode });
    const codeOf = (res: { body: unknown }) =>
      (res.body as { code: string }).code;
    const config = async () =>
      (
        (await http().get('/api/v1/topup/config').expect(200)).body as {
          data: Record<string, unknown>;
        }
      ).data;

    it('starts in linkqu mode with no manual methods in the config', async () => {
      const settings = await http()
        .get('/api/v1/admin/settings')
        .set(asSuperadmin)
        .expect(200);
      const data = (settings.body as { data: Record<string, unknown> }).data;
      expect(data.payment_mode).toBe('linkqu');
      for (const gone of [
        'manual_bank_accounts',
        'manual_qris_enabled',
        'has_manual_qris',
      ]) {
        expect(Object.keys(data)).not.toContain(gone);
      }
      const cfg = await config();
      expect(cfg).toMatchObject({
        payment_mode: 'linkqu',
        manual_payment_methods: [],
        manual_order_expiry_minutes: 10,
      });
      for (const gone of [
        'manual_qris_enabled',
        'manual_qris_url',
        'manual_transfer_enabled',
        'manual_bank_accounts',
      ]) {
        expect(Object.keys(cfg)).not.toContain(gone);
      }
    });

    it('refuses manual mode without an active method', async () => {
      const res = await setMode('manual').expect(400);
      expect(codeOf(res)).toBe('NO_ACTIVE_MANUAL_METHOD');
    });

    it('validates per type', async () => {
      const account = {
        account_number: '1234567890',
        account_holder: 'PT Contoh',
      };
      await create({ type: 'bank', provider: 'bca' }).expect(400);
      await create({
        type: 'bank',
        provider: 'bca',
        account_number: '1234',
        account_holder: 'PT Contoh',
      }).expect(400);
      await create({
        type: 'ewallet',
        provider: 'dana',
        account_number: '0812abc',
        account_holder: 'YAY',
      }).expect(400);
      await create({
        type: 'ewallet',
        provider: 'dana',
        account_number: '081234567890',
      }).expect(400);
      // bank/ewallet: provider required, name never sent.
      await create({ type: 'bank', ...account }).expect(400);
      await create({
        type: 'bank',
        provider: 'bca',
        name: 'BCA',
        ...account,
      }).expect(400);
      for (const [type, provider] of [
        ['bank', 'nope'],
        ['bank', 'dana'],
        ['ewallet', 'bca'],
        ['bank', '../bca'],
      ]) {
        const res = await create({ type, provider, ...account }).expect(400);
        expect(codeOf(res)).toBe('UNKNOWN_PAYMENT_PROVIDER');
      }
      // qris: name required, no provider.
      await create({ type: 'qris' }).expect(400);
      await create({ type: 'qris', name: 'x'.repeat(51) }).expect(400);
      await create({ type: 'qris', name: 'QRIS', provider: 'bca' }).expect(400);
      await create({
        type: 'qris',
        name: 'QRIS',
        account_number: '12345',
      }).expect(400);
      const res = await create({
        type: 'qris',
        name: 'QRIS',
        is_active: true,
      }).expect(400);
      expect(codeOf(res)).toBe('QRIS_IMAGE_REQUIRED');
    });

    it('creates QRIS (active after its image), a bank and an e-wallet', async () => {
      const qris = (
        (await create({ type: 'qris', name: 'QRIS' }).expect(201)).body as {
          data: Method;
        }
      ).data;
      expect(qris).toMatchObject({
        type: 'qris',
        account_number: null,
        account_holder: null,
        has_image: false,
        image_url: null,
        is_active: false,
        sort_order: 0,
      });
      const activate = await patch(qris.id, { is_active: true }).expect(400);
      expect(codeOf(activate)).toBe('QRIS_IMAGE_REQUIRED');
      const uploaded = await upload(qris.id).expect(201);
      expect((uploaded.body as { data: Method }).data).toMatchObject({
        has_image: true,
      });
      await patch(qris.id, { is_active: true }).expect(200);
      method.qris = qris.id;

      const bank = (
        (
          await create({
            type: 'bank',
            provider: 'bca',
            account_number: '1234567890',
            account_holder: 'PT Contoh',
            is_active: true,
            sort_order: 1,
          }).expect(201)
        ).body as { data: Method }
      ).data;
      expect(bank).toMatchObject({
        name: 'Bank Central Asia (BCA)',
        provider: 'bca',
        logo_url: '/api/v1/topup/payment-providers/bca/logo',
      });
      method.bank = bank.id;
      const upToBank = await upload(bank.id).expect(400);
      expect(upToBank.status).toBe(400);

      const ewallet = (
        (
          await create({
            type: 'ewallet',
            provider: 'dana',
            account_number: '081234567890',
            account_holder: 'YAY',
            is_active: true,
            sort_order: 2,
          }).expect(201)
        ).body as { data: Method }
      ).data;
      method.ewallet = ewallet.id;

      // A new type needs its own fields: an ewallet provider here.
      await patch(bank.id, { type: 'ewallet' }).expect(400);

      // provider can change within the type, and name follows it.
      const switched = await patch(bank.id, { provider: 'bri' }).expect(200);
      expect((switched.body as { data: Method }).data).toMatchObject({
        provider: 'bri',
        name: 'Bank Rakyat Indonesia (BRI)',
        logo_url: '/api/v1/topup/payment-providers/bri/logo',
      });
      expect(
        codeOf(await patch(bank.id, { provider: 'dana' }).expect(400)),
      ).toBe('UNKNOWN_PAYMENT_PROVIDER');
      await patch(bank.id, { name: 'BCA' }).expect(400);
      await patch(qris.id, { provider: 'bca' }).expect(400);

      // Bank Lainnya: the one bank whose name is typed, and it has no logo.
      await patch(bank.id, { provider: 'other' }).expect(400);
      const other = await patch(bank.id, {
        provider: 'other',
        name: ' Bank Sumut ',
      }).expect(200);
      expect((other.body as { data: Method }).data).toMatchObject({
        provider: 'other',
        name: 'Bank Sumut',
        logo_url: null,
      });
      await patch(bank.id, { name: 'Bank Nagari' }).expect(200);

      await patch(bank.id, { provider: 'bca' }).expect(200);
    });

    it('serves the provider catalog to the superadmin only', async () => {
      const providers = (
        (
          await http()
            .get('/api/v1/admin/manual-payment-methods/providers')
            .set(asSuperadmin)
            .expect(200)
        ).body as { data: Record<string, unknown>[] }
      ).data;
      expect(providers[0]).toEqual({
        code: 'bca',
        type: 'bank',
        name: 'Bank Central Asia (BCA)',
        logo_url: '/api/v1/topup/payment-providers/bca/logo',
      });
      expect(
        providers.filter((x) => x.type === 'ewallet').map((x) => x.code),
      ).toEqual(['dana', 'ovo', 'gopay', 'shopeepay', 'linkaja']);
      // No logo file yet: null, and the endpoint 404s.
      expect(providers.find((x) => x.code === 'bjb')?.logo_url).toBeNull();
      await http()
        .get('/api/v1/admin/manual-payment-methods/providers')
        .set(asAdmin)
        .expect(403);
    });

    it('serves provider logos publicly, only for catalog codes', async () => {
      const logo = await http()
        .get('/api/v1/topup/payment-providers/bca/logo')
        .expect(200);
      expect(logo.headers['content-type']).toBe('image/png');
      expect(logo.headers['cache-control']).toBe('public, max-age=604800');
      expect(logo.headers['x-content-type-options']).toBe('nosniff');
      expect((logo.body as Buffer).subarray(1, 4).toString()).toBe('PNG');
      for (const code of [
        'nope',
        'bjb',
        'BCA',
        '..%2F..%2Fpackage.json',
        '..%2Fpayment-logos%2Fbca',
        'bca.png',
        '%2Fetc%2Fpasswd',
      ]) {
        await http()
          .get(`/api/v1/topup/payment-providers/${code}/logo`)
          .expect(404);
      }
      await http()
        .get('/api/v1/topup/payment-providers/../../package.json')
        .expect(404);
    });

    it('makes an old bank row without provider pick one on its first edit', async () => {
      const [{ id }] = await dataSource.query<{ id: string }[]>(
        `INSERT INTO manual_payment_methods (type, name, account_number, account_holder)
         VALUES ('bank', 'Bank Lama', '1234567890', 'PT Contoh') RETURNING id`,
      );
      const listed = (
        (
          await http()
            .get('/api/v1/admin/manual-payment-methods')
            .set(asSuperadmin)
            .expect(200)
        ).body as { data: Method[] }
      ).data.find((m) => m.id === id);
      expect(listed).toMatchObject({
        name: 'Bank Lama',
        provider: null,
        logo_url: null,
      });
      await patch(id, { sort_order: 9 }).expect(400);
      const fixed = await patch(id, { provider: 'jago' }).expect(200);
      expect((fixed.body as { data: Method }).data).toMatchObject({
        name: 'Bank Jago',
        provider: 'jago',
      });
      await remove(id).expect(200);
    });

    it('caps manual methods at 10 (not counting deleted ones)', async () => {
      const extra: string[] = [];
      for (let i = 0; i < 7; i += 1) {
        const res = await create({ type: 'qris', name: `Extra ${i}` }).expect(
          201,
        );
        extra.push((res.body as { data: Method }).data.id);
      }
      const eleventh = await create({
        type: 'qris',
        name: 'One too many',
      }).expect(400);
      expect(codeOf(eleventh)).toBe('MANUAL_METHOD_LIMIT');
      for (const id of extra) await remove(id).expect(200);
      await create({ type: 'qris', name: 'Fits again' })
        .expect(201)
        .then((res) => remove((res.body as { data: Method }).data.id));
    });

    it('lists active and inactive methods in order; the config only active ones in manual mode', async () => {
      const inactive = (
        (
          await create({
            type: 'bank',
            provider: 'bri',
            account_number: '9876543210',
            account_holder: 'PT Contoh',
            sort_order: 3,
          }).expect(201)
        ).body as { data: Method }
      ).data;
      const listed = (
        (
          await http()
            .get('/api/v1/admin/manual-payment-methods')
            .set(asSuperadmin)
            .expect(200)
        ).body as { data: Method[] }
      ).data;
      expect(listed.map((m) => m.name)).toEqual([
        'QRIS',
        'Bank Central Asia (BCA)',
        'DANA',
        'Bank Rakyat Indonesia (BRI)',
      ]);
      expect(Object.keys(listed[0]).sort()).toEqual(
        [
          'id',
          'type',
          'name',
          'provider',
          'logo_url',
          'account_number',
          'account_holder',
          'has_image',
          'image_url',
          'qris_auto_amount',
          'qris_merchant',
          'is_active',
          'sort_order',
          'created_at',
          'updated_at',
        ].sort(),
      );

      await setMode('manual').expect(200);
      const cfg = await config();
      expect(cfg.payment_mode).toBe('manual');
      const methods = cfg.manual_payment_methods as Record<string, unknown>[];
      expect(methods.map((m) => m.name)).toEqual([
        'QRIS',
        'Bank Central Asia (BCA)',
        'DANA',
      ]);
      expect(methods[0]).toMatchObject({ provider: null, logo_url: null });
      expect(methods[2]).toEqual({
        id: method.ewallet,
        type: 'ewallet',
        name: 'DANA',
        provider: 'dana',
        logo_url: '/api/v1/topup/payment-providers/dana/logo',
        account_number: '081234567890',
        account_holder: 'YAY',
        image_url: null,
      });
      const imageUrl = methods[0].image_url as string;
      expect(imageUrl).toMatch(
        new RegExp(
          `^/api/v1/topup/manual-payment-methods/${method.qris}/image\\?v=\\d+$`,
        ),
      );
      const image = await http().get(imageUrl).expect(200);
      expect(image.headers['content-type']).toBe('image/png');
      await remove(inactive.id).expect(200);
    });

    it('never lets manual mode lose its last active method', async () => {
      const spare = (
        (await create({ type: 'qris', name: 'Spare' }).expect(201)).body as {
          data: Method;
        }
      ).data;
      await upload(spare.id).expect(201);
      await patch(spare.id, { is_active: true }).expect(200);
      // Turn the others off: spare is then the only active one.
      for (const id of [method.qris, method.bank, method.ewallet]) {
        await patch(id, { is_active: false }).expect(200);
      }
      expect(
        codeOf(await patch(spare.id, { is_active: false }).expect(400)),
      ).toBe('NO_ACTIVE_MANUAL_METHOD');
      expect(codeOf(await remove(spare.id).expect(400))).toBe(
        'NO_ACTIVE_MANUAL_METHOD',
      );
      // Allowed again once the mode is linkqu.
      await setMode('linkqu').expect(200);
      expect((await config()).manual_payment_methods).toEqual([]);
      for (const id of [method.qris, method.bank, method.ewallet]) {
        await patch(id, { is_active: true }).expect(200);
      }
      await setMode('manual').expect(200);
      await remove(spare.id).expect(200);
    });

    it('soft-deletes: gone from the lists, the public image still served', async () => {
      const old = (
        (await create({ type: 'qris', name: 'Old QRIS' }).expect(201)).body as {
          data: Method;
        }
      ).data;
      await upload(old.id).expect(201);
      await remove(old.id).expect(200);
      const listed = (
        (
          await http()
            .get('/api/v1/admin/manual-payment-methods')
            .set(asSuperadmin)
            .expect(200)
        ).body as { data: Method[] }
      ).data;
      expect(listed.map((m) => m.id)).not.toContain(old.id);
      await http()
        .get(`/api/v1/topup/manual-payment-methods/${old.id}/image`)
        .expect(200);
      await http()
        .get(`/api/v1/admin/manual-payment-methods/${old.id}/image`)
        .set(asSuperadmin)
        .expect(404);
      await http()
        .get(`/api/v1/topup/manual-payment-methods/${method.bank}/image`)
        .expect(404);
      const [{ deleted_at }] = await dataSource.query<
        { deleted_at: Date | null }[]
      >(`SELECT deleted_at FROM manual_payment_methods WHERE id = $1`, [
        old.id,
      ]);
      expect(deleted_at).not.toBeNull();
    });

    it('is superadmin-only', async () => {
      await http()
        .get('/api/v1/admin/manual-payment-methods')
        .set(asAdmin)
        .expect(403);
    });

    it('removed the old manual QRIS endpoints', async () => {
      await http().get('/api/v1/topup/manual-qris').expect(404);
      await http()
        .get('/api/v1/admin/settings/manual-qris')
        .set(asSuperadmin)
        .expect(404);
    });
  });

  type Body<T = Record<string, unknown>> = { data: T };
  type ErrorBody = {
    statusCode: number;
    code: string;
    message: string;
    data?: Record<string, unknown>;
  };

  const checkout = (body: Record<string, unknown>, fromIp = ip()) =>
    http()
      .post('/api/v1/topup/checkout-manual')
      .set('CF-Connecting-IP', fromIp)
      .send({ manual_payment_method_id: method.qris, ...body });

  /**
   * Fills codes 1..50 of `amount` with live filler orders, except `free`.
   * An hour old, so the newest real order still decides the next code.
   */
  const fillCodes = (amount: number, free: number[]) =>
    dataSource.query(
      `INSERT INTO transactions (id, target_user_id, gross_amount, payment_status, provider_status, payment_method, unique_code, created_at)
       SELECT 'TRX-FILL-' || $1 || '-' || g, 'filler', $1::int + g, 'pending', 'pending', 'manual_qris', g, now() - interval '1 hour'
       FROM generate_series(1, 50) g WHERE g <> ALL($2::int[])`,
      [amount, free],
    );
  /** The code the newest manual order got. */
  const lastCode = async () =>
    (
      await dataSource.query<{ unique_code: number }[]>(
        `SELECT unique_code FROM transactions WHERE payment_method <> 'linkqu' AND unique_code IS NOT NULL ORDER BY created_at DESC LIMIT 1`,
      )
    )[0].unique_code;
  const next = (code: number) => (code % 50) + 1;
  const dropFillers = () =>
    dataSource.query(`DELETE FROM transactions WHERE id LIKE 'TRX-FILL-%'`);

  describe('checkout-manual', () => {
    beforeAll(async () => {
      await http()
        .patch('/api/v1/admin/settings')
        .set(asSuperadmin)
        .send({ custom_amount_extra_coin_enabled: true })
        .expect(200);
    });

    afterEach(() => dropFillers());

    it('creates an order whose unique code is in gross and coin, without extra coin', async () => {
      const res = await checkout({
        amount: 50000,
        target_user_id: '2000001',
      }).expect(201);
      const data = (res.body as Body).data;
      const code = data.unique_code as number;
      expect(Number.isInteger(code)).toBe(true);
      expect(code).toBeGreaterThanOrEqual(1);
      expect(code).toBeLessThanOrEqual(50);
      expect(data).toEqual({
        transaction_id: expect.stringMatching(/^TRX-\d{8}-\d{4}$/) as string,
        payment_token: expect.stringMatching(/^[A-Za-z0-9_-]{43,}$/) as string,
        payment_method: 'manual_qris',
        amount: '50000.00',
        unique_code: code,
        unique_code_waived: false,
        gross_amount: (50000 + code).toFixed(2),
        // No tiers, margin 0, and no 0.7% extra even though it is switched on.
        coin_amount: (50000 + code).toFixed(2),
        bonus_coin: '0.00',
        expires_at: expect.any(String) as string,
        manual_payment: {
          method_id: method.qris,
          type: 'qris',
          name: 'QRIS',
          account_number: null,
          account_holder: null,
          image_url: expect.stringMatching(
            /^\/api\/v1\/topup\/manual-payment-methods\/.+\/image\?v=\d+$/,
          ) as string,
          provider: null,
          logo_url: null,
          // Off by default, see "QRIS with the amount filled in".
          qris_payload: null,
          qris_merchant: null,
          qris_frame: null,
        },
      });

      const [row] = await dataSource.query<
        {
          created_at: Date;
          payment_token_hash: string;
          payment_method: string;
          payment_status: string;
        }[]
      >(
        `SELECT created_at, payment_token_hash, payment_method, payment_status FROM transactions WHERE id = $1`,
        [data.transaction_id],
      );
      expect(row.payment_method).toBe('manual_qris');
      expect(row.payment_status).toBe('pending');
      expect(row.payment_token_hash).toBe(
        createHash('sha256')
          .update(data.payment_token as string)
          .digest('hex'),
      );
      expect(
        new Date(data.expires_at as string).getTime() -
          row.created_at.getTime(),
      ).toBe(10 * 60_000);
    });

    it('rejects with 400 MANUAL_METHOD_DISABLED: linkqu mode, inactive, deleted or unknown method', async () => {
      const disabled = async (body: Record<string, unknown>) => {
        const res = await checkout({
          amount: 50000,
          target_user_id: '2000002',
          ...body,
        }).expect(400);
        expect((res.body as ErrorBody).code).toBe('MANUAL_METHOD_DISABLED');
      };
      const setMode = (payment_mode: string) =>
        http()
          .patch('/api/v1/admin/settings')
          .set(asSuperadmin)
          .send({ payment_mode })
          .expect(200);

      await setMode('linkqu');
      await disabled({});
      await setMode('manual');

      const off = await http()
        .post('/api/v1/admin/manual-payment-methods')
        .set(asSuperadmin)
        .send({
          type: 'bank',
          provider: 'mandiri',
          account_number: '1112223334',
          account_holder: 'PT Contoh',
        })
        .expect(201);
      const offId = (off.body as Body<{ id: string }>).data.id;
      await disabled({ manual_payment_method_id: offId });
      await http()
        .delete(`/api/v1/admin/manual-payment-methods/${offId}`)
        .set(asSuperadmin)
        .expect(200);
      await disabled({ manual_payment_method_id: offId });
      await disabled({
        manual_payment_method_id: '00000000-0000-4000-8000-000000000000',
      });
      // The old field is gone from the body.
      await checkout({
        amount: 50000,
        target_user_id: '2000002',
        payment_method: 'manual_qris',
      }).expect(400);
    });

    it('takes payment_method from the method type and keeps the snapshot when the method changes', async () => {
      const viaBank = await checkout({
        amount: 52000,
        target_user_id: '2000030',
        manual_payment_method_id: method.bank,
      }).expect(201);
      const bankData = (viaBank.body as Body).data;
      expect(bankData.payment_method).toBe('manual_transfer');
      expect(bankData.manual_payment).toEqual({
        method_id: method.bank,
        type: 'bank',
        name: 'Bank Central Asia (BCA)',
        account_number: '1234567890',
        account_holder: 'PT Contoh',
        image_url: null,
        provider: 'bca',
        logo_url: '/api/v1/topup/payment-providers/bca/logo',
        qris_payload: null,
        qris_merchant: null,
        qris_frame: null,
      });

      const viaEwallet = await checkout({
        amount: 52000,
        target_user_id: '2000031',
        manual_payment_method_id: method.ewallet,
      }).expect(201);
      const ewalletId = (viaEwallet.body as Body).data.transaction_id as string;
      expect((viaEwallet.body as Body).data.payment_method).toBe(
        'manual_ewallet',
      );
      const [stored] = await dataSource.query<
        { payment_method: string; manual_payment_method_id: string }[]
      >(
        `SELECT payment_method, manual_payment_method_id FROM transactions WHERE id = $1`,
        [ewalletId],
      );
      expect(stored).toEqual({
        payment_method: 'manual_ewallet',
        manual_payment_method_id: method.ewallet,
      });

      await http()
        .patch(`/api/v1/admin/manual-payment-methods/${method.bank}`)
        .set(asSuperadmin)
        .send({ provider: 'bri', account_number: '5555555555' })
        .expect(200);
      const status = (
        (
          await http()
            .get(
              `/api/v1/topup/transactions/${bankData.transaction_id as string}`,
            )
            .expect(200)
        ).body as Body
      ).data;
      expect(status.manual_payment).toEqual(bankData.manual_payment);
      const detail = (
        (
          await http()
            .get(
              `/api/v1/admin/manual-orders/${bankData.transaction_id as string}`,
            )
            .set(asSuperadmin)
            .expect(200)
        ).body as Body
      ).data;
      expect(detail.manual_payment).toEqual(bankData.manual_payment);
      await http()
        .patch(`/api/v1/admin/manual-payment-methods/${method.bank}`)
        .set(asSuperadmin)
        .send({ provider: 'bca', account_number: '1234567890' })
        .expect(200);
    });

    it('hands out codes in sequence, wrapping 50 -> 1', async () => {
      const codes: number[] = [];
      const start = await lastCode();
      for (const id of ['2000040', '2000041', '2000042']) {
        const res = await checkout({
          amount: 53000,
          target_user_id: id,
        }).expect(201);
        codes.push((res.body as Body).data.unique_code as number);
      }
      expect(codes).toEqual([
        next(start),
        next(next(start)),
        next(next(next(start))),
      ]);

      await dataSource.query(
        `UPDATE transactions SET unique_code = 50 WHERE target_user_id = '2000042'`,
      );
      const wrapped = await checkout({
        amount: 53500,
        target_user_id: '2000043',
      }).expect(201);
      expect((wrapped.body as Body).data.unique_code).toBe(1);
    });

    it('skips a code whose total is in use and keeps totals unique', async () => {
      const start = await lastCode();
      // Only the next code's total is taken.
      await dataSource.query(
        `INSERT INTO transactions (id, target_user_id, gross_amount, payment_status, provider_status, payment_method, unique_code, created_at)
         VALUES ('TRX-FILL-54000', 'filler', $1, 'pending', 'pending', 'manual_qris', $2, now() - interval '1 hour')`,
        [54000 + next(start), next(start)],
      );
      const res = await checkout({
        amount: 54000,
        target_user_id: '2000044',
      }).expect(201);
      expect((res.body as Body).data.unique_code).toBe(next(next(start)));
      const [{ dupes }] = await dataSource.query<{ dupes: number }[]>(
        `SELECT count(*)::int AS dupes FROM (
           SELECT gross_amount FROM transactions
           WHERE payment_method <> 'linkqu' AND payment_status = 'pending'
           GROUP BY gross_amount HAVING count(*) > 1) d`,
      );
      expect(dupes).toBe(0);
    });

    it('gives two concurrent checkouts different codes', async () => {
      const [a, b] = await Promise.all([
        checkout({ amount: 55000, target_user_id: '2000045' }),
        checkout({ amount: 56000, target_user_id: '2000046' }),
      ]);
      expect([a.status, b.status]).toEqual([201, 201]);
      const codes = [a, b].map((r) => (r.body as Body).data.unique_code);
      expect(codes[0]).not.toBe(codes[1]);
    });

    it('lets only one of two concurrent checkouts take the last free total', async () => {
      await fillCodes(70000, [50]);
      // Hold the winning INSERT open for 0.5 s: without the checkout lock the
      // other request reads the same free code meanwhile and takes it too.
      await dataSource.query(`
        CREATE OR REPLACE FUNCTION e2e_slow_insert() RETURNS trigger AS $$
        BEGIN
          IF NEW.gross_amount = 70050 THEN PERFORM pg_sleep(0.5); END IF;
          RETURN NEW;
        END $$ LANGUAGE plpgsql`);
      await dataSource.query(
        `CREATE TRIGGER e2e_slow_insert BEFORE INSERT ON transactions FOR EACH ROW EXECUTE FUNCTION e2e_slow_insert()`,
      );
      const [a, b] = await Promise.all([
        checkout({ amount: 70000, target_user_id: '2000003' }),
        checkout({ amount: 70000, target_user_id: '2000004' }),
      ]).finally(() =>
        dataSource.query(
          `DROP TRIGGER e2e_slow_insert ON transactions; DROP FUNCTION e2e_slow_insert()`,
        ),
      );
      const statuses = [a.status, b.status].sort();
      expect(statuses).toEqual([201, 503]);
      const ok = a.status === 201 ? a : b;
      const full = a.status === 201 ? b : a;
      expect((ok.body as Body).data.gross_amount).toBe('70050.00');
      expect((full.body as ErrorBody).code).toBe('UNIQUE_CODE_EXHAUSTED');
    });

    it('treats expired and rejected orders younger than 24h as taken, older ones as free', async () => {
      await fillCodes(80000, []);
      await dataSource.query(
        `UPDATE transactions SET payment_status = 'expired', created_at = now() - interval '23 hours' WHERE id = 'TRX-FILL-80000-49'`,
      );
      await dataSource.query(
        `UPDATE transactions SET payment_status = 'expired', created_at = now() - interval '25 hours' WHERE id = 'TRX-FILL-80000-1'`,
      );
      await dataSource.query(
        `UPDATE transactions SET payment_status = 'rejected', handled_at = now() - interval '25 hours' WHERE id = 'TRX-FILL-80000-50'`,
      );
      // Rejected less than 24 h ago: its total is still its own.
      await dataSource.query(
        `UPDATE transactions SET payment_status = 'rejected', handled_at = now() - interval '23 hours' WHERE id = 'TRX-FILL-80000-48'`,
      );
      const codes: number[] = [];
      for (const id of ['2000005', '2000006']) {
        const res = await checkout({
          amount: 80000,
          target_user_id: id,
        }).expect(201);
        codes.push((res.body as Body).data.unique_code as number);
      }
      expect(codes.sort((x, y) => x - y)).toEqual([1, 50]);
      const third = await checkout({
        amount: 80000,
        target_user_id: '2000007',
      }).expect(503);
      expect((third.body as ErrorBody).code).toBe('UNIQUE_CODE_EXHAUSTED');
    });

    it('keeps the total of an order whose coin send is in flight, frees it once sent', async () => {
      await fillCodes(85000, []);
      await dataSource.query(
        `UPDATE transactions SET payment_status = 'paid', provider_status = 'pending' WHERE id = 'TRX-FILL-85000-7'`,
      );
      const inFlight = await checkout({
        amount: 85000,
        target_user_id: '2000020',
      }).expect(503);
      expect((inFlight.body as ErrorBody).code).toBe('UNIQUE_CODE_EXHAUSTED');

      await dataSource.query(
        `UPDATE transactions SET provider_status = 'success' WHERE id = 'TRX-FILL-85000-7'`,
      );
      const res = await checkout({
        amount: 85000,
        target_user_id: '2000020',
      }).expect(201);
      expect((res.body as Body).data.unique_code).toBe(7);
    });

    it('still adds a unique code just below Rp 300.000', async () => {
      const data = (
        (
          await checkout({ amount: 299999, target_user_id: '2000901' }).expect(
            201,
          )
        ).body as Body
      ).data;
      const code = data.unique_code as number;
      expect(code).toBeGreaterThanOrEqual(1);
      expect(code).toBeLessThanOrEqual(50);
      expect(data.gross_amount).toBe((299999 + code).toFixed(2));
      expect(data.coin_amount).toBe((299999 + code).toFixed(2));
    });

    it.each([
      [300000, '2000905'],
      [300001, '2000902'],
      [500000, '2000903'],
    ])(
      'adds no unique code from Rp 300.000 (%i)',
      async (amount, targetUserId) => {
        const data = (
          (await checkout({ amount, target_user_id: targetUserId }).expect(201))
            .body as Body
        ).data;
        expect(data.unique_code).toBeNull();
        expect(data.gross_amount).toBe(amount.toFixed(2));
        // Margin 0; the seeded bonus tiers still apply, the code does not.
        expect(data.coin_amount).toBe(
          (amount + Number(data.bonus_coin)).toFixed(2),
        );
        const [row] = await dataSource.query<{ unique_code: number | null }[]>(
          `SELECT unique_code FROM transactions WHERE id = $1`,
          [data.transaction_id],
        );
        expect(row.unique_code).toBeNull();
      },
    );

    it.each([
      [300000, '2000906'],
      [500000, '2000904'],
    ])(
      'never runs out of codes from Rp 300.000 (%i)',
      async (amount, targetUserId) => {
        await fillCodes(amount, []);
        const data = (
          (await checkout({ amount, target_user_id: targetUserId }).expect(201))
            .body as Body
        ).data;
        expect(data.unique_code).toBeNull();
        expect(data.gross_amount).toBe(amount.toFixed(2));
      },
    );

    it('rejects a second running order for the same Momo ID with 409 ACTIVE_MANUAL_ORDER', async () => {
      const first = await checkout({
        amount: 50000,
        target_user_id: '2000008',
      }).expect(201);
      const firstData = (first.body as Body).data;
      const res = await checkout({
        amount: 90000,
        target_user_id: '2000008',
      }).expect(409);
      const body = res.body as ErrorBody;
      expect(body.code).toBe('ACTIVE_MANUAL_ORDER');
      expect(body.data).toEqual({
        transaction_id: firstData.transaction_id,
        gross_amount: firstData.gross_amount,
        payment_method: 'manual_qris',
        expires_at: firstData.expires_at,
        customer_confirmed: false,
      });
    });

    it('allows a new order once the old one is past its 10 minutes unconfirmed', async () => {
      const first = await checkout({
        amount: 50000,
        target_user_id: '2000009',
      }).expect(201);
      await ageOrder(
        (first.body as Body).data.transaction_id as string,
        '11 minutes',
      );
      await checkout({ amount: 50000, target_user_id: '2000009' }).expect(201);
    });

    it('checks the Momo ID with the provider', async () => {
      provider.checkId.mockRejectedValueOnce(
        new BadRequestException('User not found'),
      );
      await checkout({ amount: 50000, target_user_id: '2000010' }).expect(400);
      expect(provider.checkId).toHaveBeenLastCalledWith(
        '',
        '2000010',
        undefined,
      );
    });

    it('throttles the 6th checkout from one IP within 10 minutes', async () => {
      const sameIp = '203.0.113.77';
      const statuses: number[] = [];
      for (let i = 0; i < 6; i += 1) {
        const res = await checkout(
          { amount: 50000, target_user_id: `20001${i}` },
          sameIp,
        );
        statuses.push(res.status);
      }
      expect(statuses).toEqual([201, 201, 201, 201, 201, 429]);
    });
  });

  /** A fresh manual order; returns its id and payment token. */
  const newOrder = async (targetUserId: string, amount = 50000) => {
    const res = await checkout({ amount, target_user_id: targetUserId }).expect(
      201,
    );
    const data = (res.body as Body).data;
    return {
      id: data.transaction_id as string,
      token: data.payment_token as string,
      grossAmount: data.gross_amount as string,
    };
  };
  const confirm = (id: string, token: string, fromIp = ip()) =>
    http()
      .post(`/api/v1/topup/transactions/${id}/confirm-payment`)
      .set('CF-Connecting-IP', fromIp)
      .send({ payment_token: token });
  const cancel = (id: string, token: string) =>
    http()
      .post(`/api/v1/topup/transactions/${id}/cancel`)
      .set('CF-Connecting-IP', ip())
      .send({ payment_token: token });
  const statusOf = async (id: string) =>
    (
      (
        await http()
          .get(`/api/v1/topup/transactions/${id}`)
          .set('CF-Connecting-IP', ip())
          .expect(200)
      ).body as Body
    ).data;
  const dbStatus = async (id: string) =>
    (
      await dataSource.query<{ payment_status: string }[]>(
        `SELECT payment_status FROM transactions WHERE id = $1`,
        [id],
      )
    )[0].payment_status;

  describe('confirm / cancel', () => {
    it('confirms once and notifies admins', async () => {
      const order = await newOrder('3000001');
      const res = await confirm(order.id, order.token).expect(200);
      const data = (res.body as Body).data;
      expect(data).toMatchObject({
        transaction_id: order.id,
        payment_method: 'manual_qris',
        payment_status: 'pending',
        customer_confirmed_at: expect.any(String) as string,
      });
      expect(notifier.notifyManualOrderConfirmed).toHaveBeenCalledTimes(1);
      expect(notifier.notifyManualOrderConfirmed).toHaveBeenCalledWith(
        expect.objectContaining({
          id: order.id,
          grossAmount: order.grossAmount,
          targetUserId: '3000001',
          paymentMethod: 'manual_qris',
          methodName: 'QRIS',
        }),
      );

      // A confirmed order keeps running however old it gets.
      await ageOrder(order.id, '2 hours');
      const again = await checkout({
        amount: 60000,
        target_user_id: '3000001',
      }).expect(409);
      expect((again.body as ErrorBody).data).toMatchObject({
        transaction_id: order.id,
        customer_confirmed: true,
      });
    });

    it('rejects a wrong token with 403 INVALID_PAYMENT_TOKEN', async () => {
      const order = await newOrder('3000002');
      const res = await confirm(order.id, `${order.token}x`).expect(403);
      expect((res.body as ErrorBody).code).toBe('INVALID_PAYMENT_TOKEN');
      expect(notifier.notifyManualOrderConfirmed).not.toHaveBeenCalled();
    });

    it('rejects a second confirmation with 409 ORDER_NOT_CONFIRMABLE', async () => {
      const order = await newOrder('3000003');
      await confirm(order.id, order.token).expect(200);
      const res = await confirm(order.id, order.token).expect(409);
      const body = res.body as ErrorBody;
      expect(body.code).toBe('ORDER_NOT_CONFIRMABLE');
      expect(body.data).toEqual({
        payment_status: 'pending',
        customer_confirmed_at: expect.any(String) as string,
      });
      expect(notifier.notifyManualOrderConfirmed).toHaveBeenCalledTimes(1);
    });

    it('expires an unconfirmed order after 10 minutes', async () => {
      const order = await newOrder('3000004');
      await ageOrder(order.id, '11 minutes');
      // Before the cron runs, the public status already says expired.
      expect((await statusOf(order.id)).payment_status).toBe('expired');
      expect(await dbStatus(order.id)).toBe('pending');

      await expect(
        app.get(ManualCheckoutService).expireStaleOrders(),
      ).resolves.toBeGreaterThanOrEqual(1);
      expect(await dbStatus(order.id)).toBe('expired');

      const res = await cancel(order.id, order.token).expect(409);
      expect((res.body as ErrorBody).code).toBe('ORDER_NOT_CANCELLABLE');
    });

    it('never expires a confirmed order', async () => {
      const order = await newOrder('3000005');
      await confirm(order.id, order.token).expect(200);
      await ageOrder(order.id, '3 hours');
      await app.get(ManualCheckoutService).expireStaleOrders();
      expect(await dbStatus(order.id)).toBe('pending');
    });

    it('accepts a late confirmation within 24 hours', async () => {
      const order = await newOrder('3000006');
      await ageOrder(order.id, '3 hours');
      await app.get(ManualCheckoutService).expireStaleOrders();
      expect(await dbStatus(order.id)).toBe('expired');

      const res = await confirm(order.id, order.token).expect(200);
      expect((res.body as Body).data).toMatchObject({
        payment_status: 'pending',
        customer_confirmed_at: expect.any(String) as string,
      });
      expect(notifier.notifyManualOrderConfirmed).toHaveBeenCalledTimes(1);
    });

    it('refuses confirmation after 24 hours', async () => {
      const order = await newOrder('3000007');
      await ageOrder(order.id, '25 hours');
      const res = await confirm(order.id, order.token).expect(409);
      expect((res.body as ErrorBody).data).toEqual({
        payment_status: 'expired',
        customer_confirmed_at: null,
      });
      expect(notifier.notifyManualOrderConfirmed).not.toHaveBeenCalled();
    });

    it('cancels an unconfirmed order, which then cannot be confirmed', async () => {
      const order = await newOrder('3000008');
      await cancel(order.id, `${order.token}x`).expect(403);
      const res = await cancel(order.id, order.token).expect(200);
      expect((res.body as Body).data.payment_status).toBe('cancelled');
      await confirm(order.id, order.token).expect(409);
      // And the Momo ID is free for a new order.
      await newOrder('3000008');
    });

    it('cannot cancel a confirmed order', async () => {
      const order = await newOrder('3000009');
      await confirm(order.id, order.token).expect(200);
      const res = await cancel(order.id, order.token).expect(409);
      expect((res.body as ErrorBody).code).toBe('ORDER_NOT_CANCELLABLE');
    });

    it('answers 403 INVALID_PAYMENT_TOKEN for a LinkQu transaction and leaves it alone', async () => {
      await dataSource.query(
        `INSERT INTO transactions (id, target_user_id, gross_amount, payment_status, provider_status) VALUES ('TRX-LINKQU-E2E', '3000010', 10000, 'pending', 'pending')`,
      );
      const res = await confirm('TRX-LINKQU-E2E', 'anything').expect(403);
      expect((res.body as ErrorBody).code).toBe('INVALID_PAYMENT_TOKEN');
      await cancel('TRX-LINKQU-E2E', 'anything').expect(403);
      expect(await dbStatus('TRX-LINKQU-E2E')).toBe('pending');
      const status = await statusOf('TRX-LINKQU-E2E');
      expect(status.payment_method).toBe('linkqu');
      expect(Object.keys(status)).not.toContain('payment_token_hash');
    });

    it('answers 404 for an unknown transaction', async () => {
      await confirm('TRX-20990101-0000', 'anything').expect(404);
    });

    it('throttles confirm at 10 per minute per IP', async () => {
      const order = await newOrder('3000011');
      const sameIp = '203.0.113.88';
      const statuses: number[] = [];
      for (let i = 0; i < 11; i += 1) {
        statuses.push((await confirm(order.id, 'wrong', sameIp)).status);
      }
      expect(statuses).toEqual([...Array<number>(10).fill(403), 429]);
    });
  });

  const MANUAL_ORDER_KEYS = [
    'id',
    'payment_method',
    'payment_status',
    'provider_status',
    'manual_status',
    'target_user_id',
    'target_username',
    'amount',
    'unique_code',
    'gross_amount',
    'coin_amount',
    'bonus_coin',
    'referral_code',
    'created_at',
    'expires_at',
    'customer_confirmed_at',
    'paid_at',
    'completed_at',
    'handled_by',
    'handled_at',
    'reject_reason',
    'manual_payment',
    'can_approve',
    'can_reject',
    'can_approve_rejected',
    'amount_adjustment',
    'unique_code_waived',
    'payment_proof',
  ].sort();

  type ListBody = {
    items: Record<string, unknown>[];
    total: number;
    limit: number;
    offset: number;
    counts: Record<string, number>;
  };
  const list = async (query: string, auth = asSuperadmin) =>
    (
      (
        await http()
          .get(`/api/v1/admin/manual-orders${query}`)
          .set(auth)
          .expect(200)
      ).body as Body<ListBody>
    ).data;
  const setRow = (id: string, sql: string, params: unknown[] = []) =>
    dataSource.query(`UPDATE transactions SET ${sql} WHERE id = $1`, [
      id,
      ...params,
    ]);
  const userIdOf = async (email: string) =>
    (
      await dataSource.query<{ id: string }[]>(
        `SELECT id FROM users WHERE email = $1`,
        [email],
      )
    )[0].id;

  describe('admin manual orders', () => {
    const ids: Record<string, string> = {};

    beforeAll(async () => {
      await dataSource.query(
        `DELETE FROM transactions WHERE payment_method <> 'linkqu'`,
      );
      const superadminId = await userIdOf('root.manual-order.e2e@example.com');
      for (const key of [
        'confirmedOld',
        'confirmedNew',
        'unpaid',
        'stale',
        'expired23h',
        'expired25h',
        'paid',
        'rejected',
        'cancelled',
      ]) {
        ids[key] = (await newOrder(`40000${Object.keys(ids).length}`)).id;
      }
      await setRow(
        ids.confirmedOld,
        `customer_confirmed_at = now() - interval '5 minutes'`,
      );
      await setRow(
        ids.confirmedNew,
        `customer_confirmed_at = now() - interval '1 minute'`,
      );
      await ageOrder(ids.stale, '11 minutes');
      await setRow(
        ids.expired23h,
        `payment_status = 'expired', created_at = now() - interval '23 hours'`,
      );
      await setRow(
        ids.expired25h,
        `payment_status = 'expired', created_at = now() - interval '25 hours'`,
      );
      await setRow(
        ids.paid,
        `payment_status = 'paid', paid_at = now(), handled_by = $2, handled_at = now()`,
        [superadminId],
      );
      await setRow(
        ids.rejected,
        `payment_status = 'rejected', handled_by = $2, handled_at = now(), reject_reason = 'Transfer tidak ditemukan'`,
        [adminUserId],
      );
      await setRow(ids.cancelled, `payment_status = 'cancelled'`);
    });

    it('lists each tab with its own orders and counts for all five', async () => {
      const expected: Record<string, string[]> = {
        awaiting_confirmation: [ids.confirmedOld, ids.confirmedNew],
        awaiting_payment: [ids.unpaid],
        expired: [ids.stale, ids.expired23h, ids.expired25h].sort(),
        paid: [ids.paid],
        rejected: [ids.rejected],
      };
      for (const [tab, tabIds] of Object.entries(expected)) {
        const data = await list(`?tab=${tab}`);
        const got = data.items.map((i) => i.id as string);
        expect(tab === 'awaiting_confirmation' ? got : got.sort()).toEqual(
          tabIds,
        );
        expect(data.items.every((i) => i.manual_status === tab)).toBe(true);
        expect(data.total).toBe(tabIds.length);
        expect(data.counts).toEqual({
          awaiting_confirmation: 2,
          awaiting_payment: 1,
          expired: 3,
          paid: 1,
          rejected: 1,
        });
      }
    });

    it('defaults to awaiting_confirmation, oldest confirmation first, and echoes paging', async () => {
      const data = await list('?limit=1&offset=1');
      expect(data.items.map((i) => i.id)).toEqual([ids.confirmedNew]);
      expect(data).toMatchObject({ total: 2, limit: 1, offset: 1 });
    });

    it('returns exactly the ManualOrder fields', async () => {
      const [item] = (await list('?tab=rejected')).items;
      expect(Object.keys(item).sort()).toEqual(MANUAL_ORDER_KEYS);
      const code = item.unique_code as number;
      expect(item).toMatchObject({
        id: ids.rejected,
        payment_method: 'manual_qris',
        payment_status: 'rejected',
        manual_status: 'rejected',
        target_username: `Player_${item.target_user_id as string}`,
        amount: '50000.00',
        gross_amount: (50000 + code).toFixed(2),
        handled_by: { id: adminUserId, name: 'Admin Budi' },
        reject_reason: 'Transfer tidak ditemukan',
        can_approve: false,
        can_reject: false,
        can_approve_rejected: true,
      });
      const [stale] = (await list('?tab=expired')).items.filter(
        (i) => i.id === ids.stale,
      );
      expect(stale).toMatchObject({
        payment_status: 'expired',
        handled_by: null,
        can_approve: true,
        can_reject: true,
        can_approve_rejected: false,
      });
    });

    it('mine=true lists only what the caller handled, and counts follow', async () => {
      const mine = await list('?tab=paid&mine=true');
      expect(mine.items.map((i) => i.id)).toEqual([ids.paid]);
      expect(mine.counts).toEqual({
        awaiting_confirmation: 0,
        awaiting_payment: 0,
        expired: 0,
        paid: 1,
        rejected: 0,
      });
      // The other superadmin handled none of them.
      const other = await list('?tab=paid&mine=true', asSuperadmin2);
      expect(other.total).toBe(0);
      expect((await list('?tab=paid&mine=false', asSuperadmin2)).total).toBe(1);
    });

    it('shows one order, and 404 for a LinkQu transaction or a cancelled order', async () => {
      const res = await http()
        .get(`/api/v1/admin/manual-orders/${ids.confirmedOld}`)
        .set(asSuperadmin)
        .expect(200);
      expect((res.body as Body).data).toMatchObject({
        id: ids.confirmedOld,
        manual_status: 'awaiting_confirmation',
        can_approve: true,
      });
      await http()
        .get(`/api/v1/admin/manual-orders/${ids.cancelled}`)
        .set(asSuperadmin)
        .expect(404);
      await http()
        .get('/api/v1/admin/manual-orders/TRX-LINKQU-E2E')
        .set(asSuperadmin)
        .expect(404);
    });

    it('On: role admin (APPROVAL_NOT_DELEGATED) and other roles get 403', async () => {
      const refused = await http()
        .get('/api/v1/admin/manual-orders')
        .set(asAdmin)
        .expect(403);
      expect((refused.body as ErrorBody).code).toBe('APPROVAL_NOT_DELEGATED');
      expect(injectCoin).not.toHaveBeenCalled();
      expect((await list('')).items.map((i) => i.id)).toContain(
        ids.confirmedOld,
      );

      const users = dataSource.getRepository(User);
      const passwordHash = await bcrypt.hash('secret-password', 4);
      const affiliator = await users.save(
        users.create({
          name: 'Aff',
          email: 'aff.manual-order.e2e@example.com',
          passwordHash,
          role: UserRole.AFFILIATOR,
          status: UserStatus.ACTIVE,
        }),
      );
      const affToken = await login(affiliator.email, 'secret-password');
      await http()
        .get('/api/v1/admin/manual-orders')
        .set('Authorization', `Bearer ${affToken}`)
        .expect(403);
    });

    it('rejects a deactivated superadmin with 403 ADMIN_INACTIVE', async () => {
      const users = dataSource.getRepository(User);
      const gone = await users.save(
        users.create({
          name: 'Gone Root',
          email: 'gone.manual-order.e2e@example.com',
          passwordHash: await bcrypt.hash('secret-password', 4),
          role: UserRole.SUPERADMIN,
          status: UserStatus.ACTIVE,
        }),
      );
      const goneToken = await login(gone.email, 'secret-password');
      await dataSource.query(
        `UPDATE users SET status = 'inactive' WHERE id = $1`,
        [gone.id],
      );
      const res = await http()
        .get('/api/v1/admin/manual-orders')
        .set('Authorization', `Bearer ${goneToken}`)
        .expect(403);
      expect((res.body as ErrorBody).code).toBe('ADMIN_INACTIVE');
    });
  });

  describe('admin devices', () => {
    it('registers and unregisters push tokens of superadmins and admins (even while On)', async () => {
      notifier.registerDevice.mockReset();
      notifier.unregisterDevice.mockReset();
      for (const auth of [asSuperadmin, asAdmin]) {
        await http()
          .post('/api/v1/admin/devices')
          .set(auth)
          .send({ token: 'phone' })
          .expect(201);
        await http()
          .post('/api/v1/admin/devices/unregister')
          .set(auth)
          .send({ token: 'phone' })
          .expect(201);
      }
      expect(notifier.registerDevice.mock.calls).toEqual([
        ['1', 'phone', undefined],
        [adminUserId, 'phone', undefined],
      ]);
      expect(notifier.unregisterDevice.mock.calls).toEqual([
        ['1', 'phone'],
        [adminUserId, 'phone'],
      ]);
    });
  });

  describe('approve / reject', () => {
    let superadminId: string;
    let seq = 0;
    /** A fresh confirmed order (unless confirmed: false). */
    const order = async (opts: { confirmed?: boolean } = {}) => {
      seq += 1;
      // Two amounts, so the suite's many live orders don't use up the 50 codes of one.
      const created = await newOrder(
        `5000${String(seq).padStart(3, '0')}`,
        50000 + (seq % 2) * 100,
      );
      if (opts.confirmed !== false) {
        await confirm(created.id, created.token).expect(200);
      }
      const [row] = await dataSource.query<{ coin_amount: string }[]>(
        `SELECT coin_amount FROM transactions WHERE id = $1`,
        [created.id],
      );
      return { ...created, coin: Number(row.coin_amount) };
    };
    const approve = (id: string, auth = asSuperadmin) =>
      http().post(`/api/v1/admin/manual-orders/${id}/approve`).set(auth);
    const reject = (id: string, auth = asSuperadmin, reason?: string) =>
      http()
        .post(`/api/v1/admin/manual-orders/${id}/reject`)
        .set(auth)
        .send(reason === undefined ? {} : { reason });
    const row = async (id: string) =>
      (
        await dataSource.query<
          {
            payment_status: string;
            provider_status: string;
            handled_by: string | null;
            paid_at: Date | null;
            handled_at: Date | null;
            customer_confirmed_at: Date | null;
            reject_reason: string | null;
          }[]
        >(`SELECT * FROM transactions WHERE id = $1`, [id])
      )[0];
    beforeAll(async () => {
      superadminId = await userIdOf('root.manual-order.e2e@example.com');
    });

    it('two concurrent approves send coin exactly once', async () => {
      const o = await order();
      const [a, b] = await Promise.all([approve(o.id), approve(o.id)]);
      expect([a.status, b.status].sort()).toEqual([201, 409]);
      const loser = (a.status === 409 ? a : b).body as ErrorBody;
      expect(loser.code).toBe('ORDER_ALREADY_HANDLED');
      expect(loser.data).toEqual({
        handled_by: { id: superadminId, name: 'Root' },
        manual_status: 'paid',
      });
      expect(injectCoin).toHaveBeenCalledTimes(1);
      expect(injectCoin).toHaveBeenCalledWith(
        expect.objectContaining({
          productProviderCode: 'MANUAL_ORDER',
          targetUserId: expect.any(String) as string,
          coin: o.coin,
          refId: o.id,
          adminId: superadminId,
        }),
      );
      const winner = (a.status === 201 ? a : b).body as Body;
      expect(winner.data).toMatchObject({
        id: o.id,
        payment_status: 'paid',
        provider_status: 'success',
        manual_status: 'paid',
        handled_by: { id: superadminId, name: 'Root' },
        can_approve: false,
      });
    });

    it('approve and reject at the same time: one wins', async () => {
      const o = await order();
      const [a, r] = await Promise.all([
        approve(o.id),
        reject(o.id, asSuperadmin2),
      ]);
      expect([a.status, r.status].sort()).toEqual([201, 409]);
      const approveWon = a.status === 201;
      expect(injectCoin).toHaveBeenCalledTimes(approveWon ? 1 : 0);
      expect((await row(o.id)).payment_status).toBe(
        approveWon ? 'paid' : 'rejected',
      );
      expect(((approveWon ? r : a).body as ErrorBody).code).toBe(
        'ORDER_ALREADY_HANDLED',
      );
    });

    it('approves an unconfirmed order, leaving every admin coin_limit alone', async () => {
      const o = await order({ confirmed: false });
      await approve(o.id).expect(201);
      const [{ coin_limit }] = await dataSource.query<{ coin_limit: string }[]>(
        `SELECT coin_limit FROM admin_profiles WHERE user_id = $1`,
        [adminUserId],
      );
      expect(coin_limit).toBe('100000.00');
    });

    it('a definite rejection restores status and handler', async () => {
      const o = await order();
      const before = await row(o.id);
      injectCoin.mockResolvedValueOnce({
        success: false,
        rejected: true,
        response: 'user banned',
      });
      const res = await approve(o.id, asSuperadmin2).expect(502);
      expect((res.body as ErrorBody).code).toBe('COIN_SEND_REJECTED');
      expect(await row(o.id)).toMatchObject({
        payment_status: 'pending',
        provider_status: 'pending',
        handled_by: null,
        handled_at: null,
        paid_at: null,
        customer_confirmed_at: before.customer_confirmed_at,
      });
      // And it can be tried again.
      await approve(o.id, asSuperadmin2).expect(201);
    });

    it('a definite rejection puts an expired order back to expired, not pending', async () => {
      const o = await order({ confirmed: false });
      await ageOrder(o.id, '3 hours');
      await app.get(ManualCheckoutService).expireStaleOrders();
      injectCoin.mockResolvedValueOnce({
        success: false,
        rejected: true,
        response: 'user banned',
      });
      await approve(o.id).expect(502);
      expect((await row(o.id)).payment_status).toBe('expired');
    });

    it('a duplicate block answers 409 DUPLICATE_COIN_SEND and restores', async () => {
      const o = await order();
      injectCoin.mockResolvedValueOnce({
        success: false,
        rejected: true,
        duplicate: true,
        response: 'Blocked duplicate send',
      });
      const res = await approve(o.id).expect(409);
      expect((res.body as ErrorBody).code).toBe('DUPLICATE_COIN_SEND');
      expect(await row(o.id)).toMatchObject({
        payment_status: 'pending',
        handled_by: null,
      });
    });

    it('still answers the real refusal when restoring the order fails', async () => {
      const o = await order();
      injectCoin.mockImplementationOnce(async () => {
        // The DB goes away after the send: the restore UPDATE fails.
        await dataSource.query(`
          CREATE OR REPLACE FUNCTION e2e_fail_update() RETURNS trigger AS $$
          BEGIN RAISE EXCEPTION 'e2e: db unavailable'; END $$ LANGUAGE plpgsql`);
        await dataSource.query(
          `CREATE TRIGGER e2e_fail_update BEFORE UPDATE ON transactions FOR EACH ROW EXECUTE FUNCTION e2e_fail_update()`,
        );
        return { success: false, rejected: true, response: 'user banned' };
      });
      const res = await Promise.resolve(approve(o.id)).finally(() =>
        dataSource.query(
          `DROP TRIGGER IF EXISTS e2e_fail_update ON transactions; DROP FUNCTION IF EXISTS e2e_fail_update()`,
        ),
      );
      expect(res.status).toBe(502);
      expect((res.body as ErrorBody).code).toBe('COIN_SEND_REJECTED');
    });

    it('still approves and rejects running orders after payment_mode switches to linkqu', async () => {
      const toApprove = await order();
      const toReject = await order();
      const setMode = (payment_mode: string) =>
        http()
          .patch('/api/v1/admin/settings')
          .set(asSuperadmin)
          .send({ payment_mode })
          .expect(200);
      await setMode('linkqu');
      try {
        await approve(toApprove.id).expect(201);
        await reject(toReject.id).expect(201);
        expect((await row(toApprove.id)).payment_status).toBe('paid');
        expect((await row(toReject.id)).payment_status).toBe('rejected');
      } finally {
        await setMode('manual');
      }
    });

    describe('state changing between loading the order and claiming it', () => {
      const repo = (): Repository<Transaction> =>
        app.get(getRepositoryToken(Transaction));
      /** Runs change() right after handling loads the order, before its claim. */
      const midRequest = (change: () => Promise<unknown>) => {
        const repository = repo();
        const real = repository.findOne.bind(repository) as (
          options: FindOneOptions<Transaction>,
        ) => Promise<Transaction | null>;
        return jest
          .spyOn(repository, 'findOne')
          .mockImplementationOnce(async (options) => {
            const loaded = await real(options);
            await change();
            return loaded;
          });
      };
      const expireNow = () =>
        app.get(ManualCheckoutService).expireStaleOrders();

      it('approves when the cron expires it meanwhile', async () => {
        const o = await order({ confirmed: false });
        await ageOrder(o.id, '11 minutes');
        const spy = midRequest(expireNow);
        const res = await approve(o.id);
        spy.mockRestore();
        expect(res.status).toBe(201);
        expect((await row(o.id)).payment_status).toBe('paid');
      });

      it('approves when the customer confirms late meanwhile', async () => {
        const o = await order({ confirmed: false });
        await ageOrder(o.id, '11 minutes');
        await expireNow();
        const spy = midRequest(() => confirm(o.id, o.token).expect(200));
        const res = await approve(o.id);
        spy.mockRestore();
        expect(res.status).toBe(201);
        expect((await row(o.id)).payment_status).toBe('paid');
      });

      it('rejects when the cron expires it meanwhile', async () => {
        const o = await order({ confirmed: false });
        await ageOrder(o.id, '11 minutes');
        const spy = midRequest(expireNow);
        const res = await reject(o.id);
        spy.mockRestore();
        expect(res.status).toBe(201);
        expect((await row(o.id)).payment_status).toBe('rejected');
      });

      it('a refused send restores a late-confirmed order to pending', async () => {
        const o = await order({ confirmed: false });
        await ageOrder(o.id, '11 minutes');
        await expireNow();
        injectCoin.mockResolvedValueOnce({
          success: false,
          rejected: true,
          response: 'user banned',
        });
        const spy = midRequest(() => confirm(o.id, o.token).expect(200));
        const res = await approve(o.id);
        spy.mockRestore();
        expect(res.status).toBe(502);
        expect((await row(o.id)).payment_status).toBe('pending');
      });
    });

    it('an unknown outcome stays paid/failed', async () => {
      const o = await order();
      injectCoin.mockResolvedValueOnce({ success: false, response: 'timeout' });
      const res = await approve(o.id, asSuperadmin2).expect(502);
      const body = res.body as ErrorBody;
      expect(body.code).toBe('COIN_SEND_UNKNOWN');
      expect(body.message).toBe(
        'Cek Riwayat Kirim Koin sebelum mengirim ulang.',
      );
      expect(await row(o.id)).toMatchObject({
        payment_status: 'paid',
        provider_status: 'failed',
        handled_by: super2Id,
      });
      // No second send: the button can't approve it again, the coin may be there.
      const again = await approve(o.id).expect(409);
      expect((again.body as ErrorBody).code).toBe('ORDER_ALREADY_HANDLED');
      expect(injectCoin).toHaveBeenCalledTimes(1);
    });

    it('injectCoin throwing counts as an unknown outcome', async () => {
      const o = await order();
      injectCoin.mockRejectedValueOnce(new Error('socket hang up'));
      const res = await approve(o.id).expect(502);
      expect((res.body as ErrorBody).code).toBe('COIN_SEND_UNKNOWN');
      expect(await row(o.id)).toMatchObject({
        payment_status: 'paid',
        provider_status: 'failed',
      });
    });

    it('credits commission on success, and a failing credit does not fail the approve', async () => {
      const topup = app.get(TopupService);
      const credit = jest.spyOn(topup, 'creditReferralCommission');
      try {
        const o = await order();
        await approve(o.id).expect(201);
        expect(credit).toHaveBeenCalledWith(
          expect.objectContaining({ id: o.id }),
          0,
        );

        credit.mockRejectedValueOnce(new Error('db down'));
        const o2 = await order();
        const res = await approve(o2.id).expect(201);
        expect((res.body as Body).data).toMatchObject({
          payment_status: 'paid',
          provider_status: 'success',
        });
      } finally {
        credit.mockRestore();
      }
    });

    it('a failure to record a successful send still answers paid and credits commission', async () => {
      const transactions = app.get(TransactionsService);
      const record = jest
        .spyOn(transactions, 'markProviderResult')
        .mockRejectedValueOnce(new Error('connection reset'));
      const credit = jest.spyOn(
        app.get(TopupService),
        'creditReferralCommission',
      );
      try {
        const o = await order();
        const res = await approve(o.id).expect(201);
        expect((res.body as Body).data).toMatchObject({
          id: o.id,
          payment_status: 'paid',
        });
        expect(credit).toHaveBeenCalledWith(
          expect.objectContaining({ id: o.id }),
          0,
        );
        expect(injectCoin).toHaveBeenCalledTimes(1);
      } finally {
        record.mockRestore();
        credit.mockRestore();
      }
    });

    it('credits no platform revenue', async () => {
      const balance = async () =>
        (
          await dataSource.query<{ platform_balance: string }[]>(
            `SELECT platform_balance FROM platform_settings`,
          )
        )[0].platform_balance;
      const before = await balance();
      const o = await order();
      await approve(o.id).expect(201);
      expect(await balance()).toBe(before);
      const [{ n }] = await dataSource.query<{ n: number }[]>(
        `SELECT count(*)::int AS n FROM platform_revenue_logs WHERE transaction_id = $1`,
        [o.id],
      );
      expect(n).toBe(0);
    });

    it('reject stores the reason, shows it publicly, and blocks a later confirm', async () => {
      const o = await order({ confirmed: false });
      const res = await reject(
        o.id,
        asSuperadmin2,
        'Transfer tidak ditemukan',
      ).expect(201);
      expect((res.body as Body).data).toMatchObject({
        payment_status: 'rejected',
        manual_status: 'rejected',
        reject_reason: 'Transfer tidak ditemukan',
        handled_by: { id: super2Id, name: 'Root Dua' },
        can_approve: false,
      });
      expect(await statusOf(o.id)).toMatchObject({
        payment_status: 'rejected',
        reject_reason: 'Transfer tidak ditemukan',
      });
      const confirmRes = await confirm(o.id, o.token).expect(409);
      expect((confirmRes.body as ErrorBody).code).toBe('ORDER_NOT_CONFIRMABLE');
      expect(injectCoin).not.toHaveBeenCalled();
    });

    it('rejects without a reason, and refuses a reason over 200 characters', async () => {
      const o = await order();
      await reject(o.id, asSuperadmin, 'x'.repeat(201)).expect(400);
      await reject(o.id).expect(201);
      expect((await row(o.id)).reject_reason).toBeNull();
    });

    it('approves but no longer rejects an expired order older than 24 hours', async () => {
      const o = await order({ confirmed: false });
      await ageOrder(o.id, '25 hours');
      const r = await reject(o.id).expect(409);
      expect((r.body as ErrorBody).code).toBe('ORDER_NOT_REJECTABLE');
      await approve(o.id).expect(201);
      expect(injectCoin).toHaveBeenCalledTimes(1);
    });

    it('answers ORDER_ALREADY_HANDLED for an order already paid or rejected', async () => {
      const paid = await order();
      await approve(paid.id).expect(201);
      const r = await reject(paid.id, asSuperadmin2).expect(409);
      expect((r.body as ErrorBody).code).toBe('ORDER_ALREADY_HANDLED');

      const rejected = await order();
      await reject(rejected.id).expect(201);
      const a = await approve(rejected.id, asSuperadmin2).expect(409);
      expect(a.body as ErrorBody).toMatchObject({
        code: 'ORDER_ALREADY_HANDLED',
        data: {
          handled_by: { id: superadminId, name: 'Root' },
          manual_status: 'rejected',
        },
      });
    });

    describe('approval delegation', () => {
      type Delegation = {
        admin: { profile_id: string; name: string; coin_limit: string } | null;
      };
      const url = '/api/v1/admin/approval-delegation';
      const put = (body: object, auth = asSuperadmin) =>
        http().put(url).set(auth).send(body);
      /** Off with this admin, or On with null. */
      const delegate = (admin_profile_id: string | null) =>
        put({ admin_profile_id }).expect(200);
      const current = async () =>
        (
          (await http().get(url).set(asSuperadmin).expect(200))
            .body as Body<Delegation>
        ).data.admin;
      const codeOf = (res: { body: unknown }) => (res.body as ErrorBody).code;

      let budiId: string;
      let citraId: string;
      let citraUserId: string;
      const asCitra = { Authorization: '' };
      const profile = async (id: string) =>
        (
          await dataSource.query<
            { coin_limit: string; total_coin_sent: string }[]
          >(
            `SELECT coin_limit, total_coin_sent FROM admin_profiles WHERE id = $1`,
            [id],
          )
        )[0];
      const setLimit = (id: string, limit: number) =>
        dataSource.query(
          `UPDATE admin_profiles SET coin_limit = $2, total_coin_sent = 0 WHERE id = $1`,
          [id, limit],
        );
      const newAdmin = async (name: string) => {
        const users = dataSource.getRepository(User);
        const email = `${name.toLowerCase()}.delegation.e2e@example.com`;
        const user = await users.save(
          users.create({
            name,
            email,
            passwordHash: await bcrypt.hash('secret-password', 4),
            role: UserRole.ADMIN,
            status: UserStatus.ACTIVE,
          }),
        );
        const saved = await dataSource.getRepository(AdminProfile).save({
          userId: user.id,
          coinLimit: '0.00',
          totalCoinSent: '0.00',
          createdBy: superadminId,
        });
        return {
          userId: user.id,
          profileId: saved.id,
          auth: {
            Authorization: `Bearer ${await login(email, 'secret-password')}`,
          },
        };
      };
      const removeAdmin = (id: string) =>
        http()
          .delete(`/api/v1/admin/manual-admins/${id}`)
          .set(asSuperadmin)
          .expect(200);

      beforeAll(async () => {
        const citra = await newAdmin('Citra');
        citraId = citra.profileId;
        citraUserId = citra.userId;
        asCitra.Authorization = citra.auth.Authorization;
        [{ id: budiId }] = await dataSource.query<{ id: string }[]>(
          `SELECT id FROM admin_profiles WHERE user_id = $1`,
          [adminUserId],
        );
      });
      beforeEach(async () => {
        await setLimit(budiId, 100000);
        await setLimit(citraId, 0);
      });
      afterEach(() => delegate(null));

      describe('GET/PUT admin/approval-delegation', () => {
        it('starts On', async () => {
          expect(await current()).toBeNull();
        });

        it('picks an admin, switches to another (limit 0 allowed), and back On', async () => {
          const picked = await delegate(budiId);
          expect((picked.body as Body<Delegation>).data).toEqual({
            admin: {
              profile_id: budiId,
              name: 'Admin Budi',
              coin_limit: '100000.00',
            },
          });
          expect(await current()).toMatchObject({ profile_id: budiId });

          const switched = await delegate(citraId);
          expect((switched.body as Body<Delegation>).data).toEqual({
            admin: { profile_id: citraId, name: 'Citra', coin_limit: '0.00' },
          });

          const on = await delegate(null);
          expect((on.body as Body<Delegation>).data).toEqual({ admin: null });
          expect(await current()).toBeNull();
        });

        it.each([
          [{}],
          [{ admin_profile_id: '' }],
          [{ admin_profile_id: 'abc' }],
          [{ admin_profile_id: '-1' }],
          [{ admin_profile_id: 1 }],
          [{ admin_profile_id: ['1'] }],
          [{ admin_profile_id: '9'.repeat(30) }],
        ])('refuses %j with 400 and keeps the choice', async (body) => {
          await delegate(budiId);
          await put(body).expect(400);
          expect(await current()).toMatchObject({ profile_id: budiId });
        });

        it('refuses an unknown, deleted or inactive admin with APPROVAL_ADMIN_INVALID', async () => {
          await delegate(budiId);
          const deleted = await newAdmin('Dihapus');
          await removeAdmin(deleted.profileId);
          const inactive = await newAdmin('Nonaktif');
          await dataSource.query(
            `UPDATE users SET status = 'inactive' WHERE id = $1`,
            [inactive.userId],
          );
          for (const id of ['999999', deleted.profileId, inactive.profileId]) {
            const res = await put({ admin_profile_id: id }).expect(400);
            expect(codeOf(res)).toBe('APPROVAL_ADMIN_INVALID');
          }
          expect(await current()).toMatchObject({ profile_id: budiId });
        });

        it('is superadmin-only', async () => {
          await delegate(budiId);
          await http().get(url).set(asAdmin).expect(403);
          await put({ admin_profile_id: null }, asAdmin).expect(403);
          expect(await current()).toMatchObject({ profile_id: budiId });
        });

        it('goes back On by itself when the chosen admin is deleted or inactive', async () => {
          const gone = await newAdmin('Pergi');
          await delegate(gone.profileId);
          await removeAdmin(gone.profileId);
          expect(await current()).toBeNull();

          await delegate(citraId);
          const setStatus = (status: string) =>
            dataSource.query(`UPDATE users SET status = $2 WHERE id = $1`, [
              citraUserId,
              status,
            ]);
          await setStatus('inactive');
          expect(await current()).toBeNull();
          await setStatus('active');
        });

        it('PATCH admin/settings never changes the choice, even one made while it runs', async () => {
          const patch = () =>
            http()
              .patch('/api/v1/admin/settings')
              .set(asSuperadmin)
              .send({ minimum_withdrawal_amount: 100001 })
              .expect(200);
          await delegate(budiId);
          await patch();
          expect(await current()).toMatchObject({ profile_id: budiId });

          // update() reads the row, the choice changes, then it saves the stale row.
          const settings = app.get(SettingsService);
          const real = settings.get.bind(
            settings,
          ) as () => Promise<PlatformSettings>;
          let stale = true;
          const spy = jest
            .spyOn(settings, 'get')
            .mockImplementation(async () => {
              const row = await real();
              if (stale) {
                stale = false;
                await delegate(citraId);
              }
              return row;
            });
          try {
            await patch();
          } finally {
            spy.mockRestore();
          }
          expect(await current()).toMatchObject({ profile_id: citraId });
        });

        it('two PUTs at once leave exactly one holder', async () => {
          const both = await Promise.all([
            put({ admin_profile_id: budiId }),
            put({ admin_profile_id: citraId }),
          ]);
          expect(both.map((r) => r.status)).toEqual([200, 200]);
          expect([budiId, citraId]).toContain((await current())?.profile_id);
        });
      });

      describe('access', () => {
        const all = (id: string, auth: typeof asAdmin) => [
          http().get('/api/v1/admin/manual-orders').set(auth),
          http().get(`/api/v1/admin/manual-orders/${id}`).set(auth),
          approve(id, auth),
          reject(id, auth),
        ];
        const expectAllRefused = async (id: string, auth: typeof asAdmin) => {
          for (const call of all(id, auth)) {
            const res = await call;
            expect(res.status).toBe(403);
            expect(codeOf(res)).toBe('APPROVAL_NOT_DELEGATED');
          }
          expect((await row(id)).payment_status).toBe('pending');
          expect(injectCoin).not.toHaveBeenCalled();
        };

        it('On: an admin gets APPROVAL_NOT_DELEGATED on all four endpoints', async () => {
          await expectAllRefused((await order()).id, asAdmin);
        });

        it('Off: so does an admin who was not chosen', async () => {
          await delegate(citraId);
          await expectAllRefused((await order()).id, asAdmin);
        });

        it('the holder lists every order, reads one, and mine still filters', async () => {
          const o = await order();
          await delegate(budiId);
          const all = await list('?limit=100', asAdmin);
          expect(all.items.map((i) => i.id)).toContain(o.id);
          expect(all.total).toBe((await list('?limit=100')).total);
          await http()
            .get(`/api/v1/admin/manual-orders/${o.id}`)
            .set(asAdmin)
            .expect(200);
          const mine = await list('?mine=true', asAdmin);
          expect(mine.items).toEqual([]);
        });

        it('switching A to B: A gets 403 at once, B can', async () => {
          const o = await order();
          await delegate(budiId);
          await list('', asAdmin);
          await delegate(citraId);
          await expectAllRefused(o.id, asAdmin);
          await reject(o.id, asCitra).expect(201);
        });

        it('two PUTs at once: the admin who lost gets 403', async () => {
          await Promise.all([delegate(budiId), delegate(citraId)]);
          const budiWon = (await current())?.profile_id === budiId;
          await list('', budiWon ? asAdmin : asCitra);
          await expectAllRefused(
            (await order()).id,
            budiWon ? asCitra : asAdmin,
          );
        });

        it('a superadmin still approves and rejects while Off, without any limit', async () => {
          await delegate(budiId);
          await setLimit(budiId, 0);
          await approve((await order()).id).expect(201);
          await reject((await order()).id, asSuperadmin2).expect(201);
          expect(await profile(budiId)).toEqual({
            coin_limit: '0.00',
            total_coin_sent: '0.00',
          });
        });
      });

      describe('approve and reject by the holder', () => {
        beforeEach(() => delegate(budiId));

        /** Runs change() once, right after approve/reject loads the order. */
        const midRequest = async <T>(
          change: () => Promise<unknown>,
          run: () => PromiseLike<T>,
        ): Promise<T> => {
          const repository: Repository<Transaction> = app.get(
            getRepositoryToken(Transaction),
          );
          const real = repository.findOne.bind(repository) as (
            options: FindOneOptions<Transaction>,
          ) => Promise<Transaction | null>;
          const spy = jest
            .spyOn(repository, 'findOne')
            .mockImplementationOnce(async (options) => {
              const loaded = await real(options);
              await change();
              return loaded;
            });
          try {
            return await run();
          } finally {
            spy.mockRestore();
          }
        };
        const left = (coin: number) => (100000 - coin).toFixed(2);

        it('takes exactly coin_amount off the limit and adds it to total_coin_sent', async () => {
          const o = await order();
          const res = await approve(o.id, asAdmin).expect(201);
          expect((res.body as Body).data).toMatchObject({
            payment_status: 'paid',
            provider_status: 'success',
            handled_by: { id: adminUserId, name: 'Admin Budi' },
          });
          expect(await profile(budiId)).toEqual({
            coin_limit: left(o.coin),
            total_coin_sent: o.coin.toFixed(2),
          });
          expect(injectCoin).toHaveBeenCalledTimes(1);
          expect(injectCoin).toHaveBeenCalledWith(
            expect.objectContaining({ coin: o.coin, adminId: adminUserId }),
          );
          expect((await list('?tab=paid&mine=true', asAdmin)).total).toBe(1);
        });

        it('a limit one coin short: 400, nothing sent, order still open', async () => {
          const o = await order();
          await setLimit(budiId, o.coin - 1);
          const res = await approve(o.id, asAdmin).expect(400);
          expect(res.body).toMatchObject({
            code: 'INSUFFICIENT_COIN_LIMIT',
            data: {
              coin_limit: (o.coin - 1).toFixed(2),
              needed: o.coin.toFixed(2),
            },
          });
          expect(injectCoin).not.toHaveBeenCalled();
          expect(await row(o.id)).toMatchObject({
            payment_status: 'pending',
            handled_by: null,
          });
          expect((await profile(budiId)).coin_limit).toBe(
            (o.coin - 1).toFixed(2),
          );
          await approve(o.id).expect(201);
        });

        it('a limit of exactly coin_amount succeeds and leaves 0', async () => {
          const o = await order();
          await setLimit(budiId, o.coin);
          await approve(o.id, asAdmin).expect(201);
          expect((await profile(budiId)).coin_limit).toBe('0.00');
        });

        it('a refused send gives back the limit and the order, even if the admin was deleted meanwhile', async () => {
          const o = await order();
          const refuse = { success: false, rejected: true, response: 'banned' };
          injectCoin.mockResolvedValueOnce(refuse);
          const res = await approve(o.id, asAdmin).expect(502);
          expect(codeOf(res)).toBe('COIN_SEND_REJECTED');
          const untouched = {
            coin_limit: '100000.00',
            total_coin_sent: '0.00',
          };
          expect(await profile(budiId)).toEqual(untouched);
          expect(await row(o.id)).toMatchObject({
            payment_status: 'pending',
            handled_by: null,
            paid_at: null,
          });

          const gone = await newAdmin('Sementara');
          await setLimit(gone.profileId, 100000);
          await delegate(gone.profileId);
          injectCoin.mockImplementationOnce(async () => {
            await removeAdmin(gone.profileId);
            return refuse;
          });
          await approve(o.id, gone.auth).expect(502);
          expect(await profile(gone.profileId)).toEqual(untouched);
          expect((await row(o.id)).payment_status).toBe('pending');
        });

        it('gives back the limit only together with the order', async () => {
          const o = await order();
          injectCoin.mockImplementationOnce(async () => {
            await dataSource.query(`
              CREATE OR REPLACE FUNCTION e2e_fail_update() RETURNS trigger AS $$
              BEGIN RAISE EXCEPTION 'e2e: db unavailable'; END $$ LANGUAGE plpgsql`);
            await dataSource.query(
              `CREATE TRIGGER e2e_fail_update BEFORE UPDATE ON transactions FOR EACH ROW EXECUTE FUNCTION e2e_fail_update()`,
            );
            return { success: false, rejected: true, response: 'banned' };
          });
          const res = await Promise.resolve(approve(o.id, asAdmin)).finally(
            () =>
              dataSource.query(
                `DROP TRIGGER IF EXISTS e2e_fail_update ON transactions; DROP FUNCTION IF EXISTS e2e_fail_update()`,
              ),
          );
          expect(res.status).toBe(502);
          expect((await row(o.id)).payment_status).toBe('paid');
          expect((await profile(budiId)).coin_limit).toBe(left(o.coin));
        });

        it('an unknown outcome keeps the limit spent and total_coin_sent as is', async () => {
          const o = await order();
          injectCoin.mockResolvedValueOnce({
            success: false,
            response: 'timeout',
          });
          const res = await approve(o.id, asAdmin).expect(502);
          expect(codeOf(res)).toBe('COIN_SEND_UNKNOWN');
          expect(await row(o.id)).toMatchObject({
            payment_status: 'paid',
            provider_status: 'failed',
          });
          expect(await profile(budiId)).toEqual({
            coin_limit: left(o.coin),
            total_coin_sent: '0.00',
          });
        });

        it('holder and superadmin approve the same order at once: one send', async () => {
          const o = await order();
          const [holder, root] = await Promise.all([
            approve(o.id, asAdmin),
            approve(o.id),
          ]);
          expect([holder.status, root.status].sort()).toEqual([201, 409]);
          expect(injectCoin).toHaveBeenCalledTimes(1);
          expect((await profile(budiId)).coin_limit).toBe(
            holder.status === 201 ? left(o.coin) : '100000.00',
          );
        });

        it('a holder who loses the claim keeps the whole limit', async () => {
          const o = await order();
          const res = await midRequest(
            () => approve(o.id).expect(201),
            () => approve(o.id, asAdmin),
          );
          expect(res.status).toBe(409);
          expect(codeOf(res)).toBe('ORDER_ALREADY_HANDLED');
          expect(injectCoin).toHaveBeenCalledTimes(1);
          expect((await profile(budiId)).coin_limit).toBe('100000.00');
        });

        it('two orders at once with limit for one: exactly one is sent', async () => {
          const [a, b] = [await order(), await order()];
          const coin = Math.max(a.coin, b.coin);
          await setLimit(budiId, coin);
          const results = await Promise.all([
            approve(a.id, asAdmin),
            approve(b.id, asAdmin),
          ]);
          expect(results.map((r) => r.status).sort()).toEqual([201, 400]);
          expect(injectCoin).toHaveBeenCalledTimes(1);
          const sent = results[0].status === 201 ? a : b;
          expect((await profile(budiId)).coin_limit).toBe(
            (coin - sent.coin).toFixed(2),
          );
        });

        it.each(['approve', 'reject'])(
          'a holder replaced after the request started cannot %s',
          async (action) => {
            const o = await order();
            const res = await midRequest(
              () => delegate(citraId),
              () => (action === 'approve' ? approve : reject)(o.id, asAdmin),
            );
            expect(res.status).toBe(403);
            expect(codeOf(res)).toBe('APPROVAL_NOT_DELEGATED');
            expect((await row(o.id)).payment_status).toBe('pending');
            expect((await profile(budiId)).coin_limit).toBe('100000.00');
            expect(injectCoin).not.toHaveBeenCalled();
          },
        );

        it.each(['approve', 'reject'])(
          '%s waits for a replacement that is being written, then loses',
          async (action) => {
            const o = await order();
            const runner = dataSource.createQueryRunner();
            await runner.startTransaction();
            try {
              await runner.query(
                `UPDATE platform_settings SET approval_admin_profile_id = $1 WHERE id = 1`,
                [citraId],
              );
              const pending = Promise.resolve(
                (action === 'approve' ? approve : reject)(o.id, asAdmin),
              );
              await new Promise((resolve) => setTimeout(resolve, 300));
              await runner.commitTransaction();
              const res = await pending;
              expect(res.status).toBe(403);
              expect(codeOf(res)).toBe('APPROVAL_NOT_DELEGATED');
            } finally {
              if (runner.isTransactionActive) {
                await runner.rollbackTransaction();
              }
              await runner.release();
            }
            expect((await row(o.id)).payment_status).toBe('pending');
            expect((await profile(budiId)).coin_limit).toBe('100000.00');
          },
        );

        it('rejects with no limit at all, changing no coin', async () => {
          await setLimit(budiId, 0);
          const o = await order();
          const res = await reject(o.id, asAdmin, 'Tidak masuk').expect(201);
          expect((res.body as Body).data).toMatchObject({
            payment_status: 'rejected',
            reject_reason: 'Tidak masuk',
            handled_by: { id: adminUserId, name: 'Admin Budi' },
          });
          expect(await profile(budiId)).toEqual({
            coin_limit: '0.00',
            total_coin_sent: '0.00',
          });
          const again = await reject(o.id, asAdmin).expect(409);
          expect(codeOf(again)).toBe('ORDER_ALREADY_HANDLED');
        });
      });
      describe('manual_order_handled', () => {
        beforeEach(() => delegate(budiId));
        const handled = notifier.notifyManualOrderHandled;

        it.each([['superadmin'], ['holder']])(
          'is sent after reject and a successful approve by the %s',
          async (who) => {
            const auth = who === 'holder' ? asAdmin : asSuperadmin;
            const a = await order();
            await reject(a.id, auth).expect(201);
            expect(handled.mock.calls).toEqual([[a.id]]);
            const b = await order();
            await approve(b.id, auth).expect(201);
            expect(handled.mock.calls).toEqual([[a.id], [b.id]]);
          },
        );

        it('is sent when the outcome is unknown, even if recording it fails', async () => {
          const a = await order();
          injectCoin.mockResolvedValueOnce({
            success: false,
            response: 'timeout',
          });
          await approve(a.id).expect(502);
          expect(handled.mock.calls).toEqual([[a.id]]);

          const b = await order();
          injectCoin.mockRejectedValueOnce(new Error('socket hang up'));
          const record = jest
            .spyOn(app.get(TransactionsService), 'markProviderResult')
            .mockRejectedValueOnce(new Error('connection reset'));
          try {
            await approve(b.id).expect(500);
          } finally {
            record.mockRestore();
          }
          expect(handled.mock.calls).toEqual([[a.id], [b.id]]);
        });

        it('is not sent when the provider refuses, nor for a lost or refused request', async () => {
          const o = await order();
          injectCoin.mockResolvedValueOnce({
            success: false,
            rejected: true,
            response: 'banned',
          });
          await approve(o.id).expect(502);
          await setLimit(budiId, 0);
          await approve(o.id, asAdmin).expect(400);
          expect(handled).not.toHaveBeenCalled();
          await reject(o.id).expect(201);
          await reject(o.id).expect(409);
          expect(handled).toHaveBeenCalledTimes(1);
        });
      });

      /** The real service against real SQL; only FCM itself is faked. */
      describe('push recipients (real queries)', () => {
        const sent: [string, string[]][] = [];
        let during: () => Promise<unknown> = () => Promise.resolve();
        let push: NotificationsService;

        beforeAll(async () => {
          push = new NotificationsService(
            dataSource.getRepository(DeviceToken),
            { get: () => undefined } as unknown as ConfigService,
          );
          Object.assign(push, {
            messaging: {
              sendEachForMulticast: async (message: {
                data: { type: string };
                tokens: string[];
              }) => {
                sent.push([message.data.type, [...message.tokens].sort()]);
                await during();
                return {
                  responses: message.tokens.map(() => ({ success: true })),
                };
              },
            },
          });
          for (const [userId, token] of [
            [superadminId, 'root'],
            [super2Id, 'root2'],
            [adminUserId, 'budi'],
            [citraUserId, 'citra'],
          ]) {
            await push.registerDevice(userId, token);
          }
        });
        afterAll(() => dataSource.query(`DELETE FROM device_tokens`));
        beforeEach(() => {
          sent.length = 0;
          during = () => Promise.resolve();
        });
        const notify = async (o: { id: string }) => {
          await push.notifyManualOrderConfirmed({
            id: o.id,
            grossAmount: '50001.00',
            targetUserId: '1',
            paymentMethod: PaymentMethod.MANUAL_QRIS,
          });
          return sent;
        };
        const ROOTS = ['manual_order_confirmed', ['root', 'root2']];
        const HANDLED = [
          'manual_order_handled',
          ['budi', 'citra', 'root', 'root2'],
        ];

        it('On: superadmins', async () => {
          expect(await notify(await order())).toEqual([ROOTS]);
        });

        it('Off: only the holder, on all phones, whatever the limit', async () => {
          const o = await order();
          await delegate(budiId);
          await push.registerDevice(adminUserId, 'budi-2');
          for (const limit of [o.coin, o.coin - 1, 0]) {
            sent.length = 0;
            await setLimit(budiId, limit);
            expect(await notify(o)).toEqual([
              ['manual_order_confirmed', ['budi', 'budi-2']],
            ]);
          }
          await push.unregisterDevice(adminUserId, 'budi-2');
        });

        it('Off with a holder without a token: nobody, warned without any token', async () => {
          const warn = jest.spyOn(Logger.prototype, 'warn');
          try {
            await push.unregisterDevice(citraUserId, 'citra');
            await delegate(citraId);
            const o = await order();
            expect(await notify(o)).toEqual([]);
            const messages = warn.mock.calls
              .map(([message]) => String(message))
              .filter((message) => message.includes(o.id));
            expect(messages).toHaveLength(1);
            expect(messages[0]).toContain(`user ${citraUserId}`);
            expect(messages[0]).not.toMatch(/root|budi|citra/);
          } finally {
            warn.mockRestore();
            await push.registerDevice(citraUserId, 'citra');
          }
        });

        it('On, Off, another holder, On again: each order only to whoever approves then', async () => {
          const at = async (holder: string | null) => {
            await delegate(holder);
            sent.length = 0;
            return [...(await notify(await order()))];
          };
          expect(await at(null)).toEqual([ROOTS]);
          expect(await at(budiId)).toEqual([
            ['manual_order_confirmed', ['budi']],
          ]);
          // Citra has limit 0.
          expect(await at(citraId)).toEqual([
            ['manual_order_confirmed', ['citra']],
          ]);
          expect(await at(null)).toEqual([ROOTS]);
        });

        it.each([0, 100000])(
          'Off with limit %i: handled still reaches every active admin',
          async (limit) => {
            await setLimit(budiId, limit);
            await delegate(budiId);
            await push.notifyManualOrderHandled((await order()).id);
            expect(sent).toEqual([HANDLED]);
          },
        );

        it('a deactivated or deleted holder counts as On, and is no handled recipient', async () => {
          const gone = await newAdmin('Hilang');
          await setLimit(gone.profileId, 100000);
          await push.registerDevice(gone.userId, 'gone');
          await delegate(gone.profileId);
          const o = await order();
          const status = (value: string) =>
            dataSource.query(`UPDATE users SET status = $2 WHERE id = $1`, [
              gone.userId,
              value,
            ]);
          await status('inactive');
          expect(await notify(o)).toEqual([ROOTS]);
          await status('active');
          sent.length = 0;
          await removeAdmin(gone.profileId);
          expect(await notify(o)).toEqual([ROOTS]);
          sent.length = 0;
          await push.notifyManualOrderHandled(o.id);
          expect(sent).toEqual([HANDLED]);
        });

        it('sends nothing for an order already handled or not confirmed', async () => {
          const done = await order();
          await reject(done.id).expect(201);
          expect(await notify(done)).toEqual([]);
          expect(await notify(await order({ confirmed: false }))).toEqual([]);
        });

        it.each(['approve', 'reject'])(
          '%s while the push is on its way: handled follows it, to everyone',
          async (action) => {
            await delegate(budiId);
            const o = await order();
            during = async () => {
              during = () => Promise.resolve();
              await (action === 'approve' ? approve : reject)(o.id).expect(201);
            };
            expect(await notify(o)).toEqual([
              ['manual_order_confirmed', ['budi']],
              HANDLED,
            ]);
          },
        );

        it('a holder switched while the push is on its way does not add recipients', async () => {
          await delegate(budiId);
          const o = await order();
          during = () => delegate(citraId);
          expect(await notify(o)).toEqual([
            ['manual_order_confirmed', ['budi']],
          ]);
        });
      });
    });

    describe('approve with override_rejection', () => {
      const override = (id: string, auth = asSuperadmin) =>
        approve(id, auth).send({ override_rejection: true });
      const codeOf = (res: { body: unknown }) => (res.body as ErrorBody).code;
      /** An order rejected by the second superadmin. */
      const rejectedOrder = async (opts: { confirmed?: boolean } = {}) => {
        const o = await order(opts);
        await reject(o.id, asSuperadmin2, 'Salah tolak').expect(201);
        return o;
      };
      /** Everything a refused send must put back, to the microsecond. */
      const trail = async (id: string) =>
        (
          await dataSource.query<Record<string, unknown>[]>(
            `SELECT payment_status, provider_status, handled_by, handled_at::text AS handled_at, reject_reason, paid_at, completed_at FROM transactions WHERE id = $1`,
            [id],
          )
        )[0];
      const setLimit = (limit: number) =>
        dataSource.query(
          `UPDATE admin_profiles SET coin_limit = $2, total_coin_sent = 0 WHERE user_id = $1`,
          [adminUserId, limit],
        );
      const limits = async () =>
        (
          await dataSource.query<
            { id: string; coin_limit: string; total_coin_sent: string }[]
          >(
            `SELECT id, coin_limit, total_coin_sent FROM admin_profiles WHERE user_id = $1`,
            [adminUserId],
          )
        )[0];
      const delegate = async (on: boolean) =>
        http()
          .put('/api/v1/admin/approval-delegation')
          .set(asSuperadmin)
          .send({ admin_profile_id: on ? (await limits()).id : null })
          .expect(200);
      const refuse = () =>
        injectCoin.mockResolvedValueOnce({
          success: false,
          rejected: true,
          response: 'user banned',
        });
      /** Runs change() once, right after approve loads the order. */
      const midRequest = async <T>(
        change: () => PromiseLike<unknown>,
        run: () => PromiseLike<T>,
      ): Promise<T> => {
        const repository: Repository<Transaction> = app.get(
          getRepositoryToken(Transaction),
        );
        const real = repository.findOne.bind(repository) as (
          options: FindOneOptions<Transaction>,
        ) => Promise<Transaction | null>;
        const spy = jest
          .spyOn(repository, 'findOne')
          .mockImplementationOnce(async (options) => {
            const loaded = await real(options);
            await change();
            return loaded;
          });
        try {
          return await run();
        } finally {
          spy.mockRestore();
        }
      };

      it('sends the coin once, credits commission once, keeps the reason but hides it publicly', async () => {
        const o = await rejectedOrder();
        expect((await statusOf(o.id)).reject_reason).toBe('Salah tolak');
        const users = dataSource.getRepository(User);
        const affiliate = await users.save(
          users.create({
            name: 'Aff',
            email: 'aff.override.e2e@example.com',
            passwordHash: 'x',
            role: UserRole.AFFILIATOR,
            status: UserStatus.ACTIVE,
          }),
        );
        await dataSource.getRepository(AffiliatorProfile).save({
          userId: affiliate.id,
          affiliateCode: 'AFFOVR',
          commissionRate: '5.00',
          bankName: 'BCA',
          accountNumber: '1',
          accountHolder: 'Aff',
        });
        await setRow(o.id, `referral_code = 'AFFOVR'`);
        notifier.notifyManualOrderHandled.mockClear();

        const res = await override(o.id).expect(201);
        expect((res.body as Body).data).toMatchObject({
          payment_status: 'paid',
          provider_status: 'success',
          manual_status: 'paid',
          handled_by: { id: superadminId, name: 'Root' },
          reject_reason: 'Salah tolak',
          can_approve: false,
          can_reject: false,
          can_approve_rejected: false,
        });
        expect(injectCoin).toHaveBeenCalledTimes(1);
        expect(injectCoin).toHaveBeenCalledWith(
          expect.objectContaining({ coin: o.coin, refId: o.id }),
        );
        expect(notifier.notifyManualOrderHandled).toHaveBeenCalledTimes(1);
        const credits = await dataSource.query<{ amount: string }[]>(
          `SELECT amount FROM commission_logs WHERE transaction_id = $1`,
          [o.id],
        );
        expect(credits).toHaveLength(1);
        expect(Number(credits[0].amount)).toBeGreaterThan(0);

        expect(await statusOf(o.id)).toMatchObject({
          payment_status: 'paid',
          reject_reason: null,
        });
        expect((await row(o.id)).reject_reason).toBe('Salah tolak');

        // Paid now: the flag changes nothing.
        expect(codeOf(await override(o.id).expect(409))).toBe(
          'ORDER_ALREADY_HANDLED',
        );
        expect(injectCoin).toHaveBeenCalledTimes(1);
      });

      it.each([undefined, {}, { override_rejection: false }])(
        'body %j: a rejected order stays 409 ORDER_ALREADY_HANDLED',
        async (body) => {
          const o = await rejectedOrder();
          const before = await trail(o.id);
          const call = approve(o.id);
          const res = await (body ? call.send(body) : call);
          expect(res.status).toBe(409);
          expect(codeOf(res)).toBe('ORDER_ALREADY_HANDLED');
          expect(await trail(o.id)).toEqual(before);
          expect(injectCoin).not.toHaveBeenCalled();
        },
      );

      it.each(['true', 'false', 1, 0, null, [], {}])(
        'refuses override_rejection %j with 400',
        async (value) => {
          const o = await rejectedOrder();
          await approve(o.id).send({ override_rejection: value }).expect(400);
          expect((await row(o.id)).payment_status).toBe('rejected');
          expect(injectCoin).not.toHaveBeenCalled();
        },
      );

      it('two at once send the coin exactly once', async () => {
        const o = await rejectedOrder();
        const results = await Promise.all([
          override(o.id),
          override(o.id, asSuperadmin2),
        ]);
        expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
        expect(codeOf(results.find((r) => r.status === 409)!)).toBe(
          'ORDER_ALREADY_HANDLED',
        );
        expect(injectCoin).toHaveBeenCalledTimes(1);
      });

      it('two that both loaded the rejected order: the second loses the claim', async () => {
        const o = await rejectedOrder();
        const res = await midRequest(
          () => override(o.id, asSuperadmin2).expect(201),
          () => override(o.id),
        );
        expect(res.status).toBe(409);
        expect(codeOf(res)).toBe('ORDER_ALREADY_HANDLED');
        expect(injectCoin).toHaveBeenCalledTimes(1);
      });

      it('without the flag, approve loses to a reject that commits while it waits for the row', async () => {
        const o = await order();
        const runner = dataSource.createQueryRunner();
        await runner.startTransaction();
        try {
          await runner.query(
            `UPDATE transactions SET payment_status = 'rejected', handled_by = $2, handled_at = now() WHERE id = $1`,
            [o.id, super2Id],
          );
          const pending = Promise.resolve(approve(o.id));
          await new Promise((resolve) => setTimeout(resolve, 300));
          await runner.commitTransaction();
          const res = await pending;
          expect(res.status).toBe(409);
          expect(codeOf(res)).toBe('ORDER_ALREADY_HANDLED');
        } finally {
          if (runner.isTransactionActive) await runner.rollbackTransaction();
          await runner.release();
        }
        expect((await row(o.id)).payment_status).toBe('rejected');
        expect(injectCoin).not.toHaveBeenCalled();
      });

      it.each([
        `now() - interval '25 hours'`,
        `now() - interval '1 year'`,
        'NULL',
      ])(
        'rejected long ago (handled_at %s): offered, 201, coin once',
        async (handledAt) => {
          const o = await rejectedOrder();
          await setRow(
            o.id,
            `handled_at = ${handledAt}, created_at = now() - interval '1 year'`,
          );
          const res = await http()
            .get(`/api/v1/admin/manual-orders/${o.id}`)
            .set(asSuperadmin)
            .expect(200);
          expect((res.body as Body).data).toMatchObject({
            can_approve: false,
            can_reject: false,
            can_approve_rejected: true,
          });
          expect(codeOf(await approve(o.id).expect(409))).toBe(
            'ORDER_ALREADY_HANDLED',
          );
          const before = await trail(o.id);
          refuse();
          await override(o.id).expect(502);
          expect(await trail(o.id)).toEqual(before);
          injectCoin.mockClear();
          await override(o.id).expect(201);
          expect(injectCoin).toHaveBeenCalledTimes(1);
          expect((await row(o.id)).payment_status).toBe('paid');
        },
      );

      it('the flag reads the row under lock: a reject committing meanwhile is what a refusal restores', async () => {
        const o = await order();
        const runner = dataSource.createQueryRunner();
        await runner.startTransaction();
        try {
          await runner.query(
            `UPDATE transactions SET payment_status = 'rejected', handled_by = $2, handled_at = now(), reject_reason = 'Bersamaan' WHERE id = $1`,
            [o.id, super2Id],
          );
          refuse();
          const pending = Promise.resolve(override(o.id));
          await new Promise((resolve) => setTimeout(resolve, 300));
          await runner.commitTransaction();
          expect((await pending).status).toBe(502);
        } finally {
          if (runner.isTransactionActive) await runner.rollbackTransaction();
          await runner.release();
        }
        expect(await trail(o.id)).toMatchObject({
          payment_status: 'rejected',
          handled_by: super2Id,
          reject_reason: 'Bersamaan',
          paid_at: null,
        });
      });

      it.each(['25 hours', '30 days'])(
        'expired %s ago: in the tab, approvable but not rejectable, two approves send once',
        async (age) => {
          const o = await order({ confirmed: false });
          await ageOrder(o.id, age);
          await app.get(ManualCheckoutService).expireStaleOrders();
          const { items } = await list('?tab=expired&limit=100');
          expect(items.find((i) => i.id === o.id)).toMatchObject({
            can_approve: true,
            can_reject: false,
            can_approve_rejected: false,
          });
          expect(codeOf(await reject(o.id).expect(409))).toBe(
            'ORDER_NOT_REJECTABLE',
          );
          const results = await Promise.all([
            approve(o.id),
            approve(o.id, asSuperadmin2),
          ]);
          expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
          expect(injectCoin).toHaveBeenCalledTimes(1);
        },
      );

      it('rejected 30 days ago: two flagged approves send once', async () => {
        const o = await rejectedOrder();
        await setRow(o.id, `handled_at = now() - interval '30 days'`);
        const results = await Promise.all([
          override(o.id),
          override(o.id, asSuperadmin2),
        ]);
        expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
        expect(injectCoin).toHaveBeenCalledTimes(1);
      });

      it('cancelled between loading and claiming: nothing sent', async () => {
        const o = await order({ confirmed: false });
        const res = await midRequest(
          () => cancel(o.id, o.token).expect(200),
          () => override(o.id),
        );
        expect(res.status).toBe(404);
        expect((await row(o.id)).payment_status).toBe('cancelled');
        expect(injectCoin).not.toHaveBeenCalled();
      });

      it('created more than 24 h ago but rejected just now: 201', async () => {
        const o = await order();
        await ageOrder(o.id, '30 hours');
        await reject(o.id, asSuperadmin2).expect(201);
        await override(o.id).expect(201);
        expect((await row(o.id)).payment_status).toBe('paid');
      });

      it('cancelled, LinkQu: 404', async () => {
        const o = await order({ confirmed: false });
        await cancel(o.id, o.token).expect(200);
        await override(o.id).expect(404);
        await override('TRX-LINKQU-E2E').expect(404);
        expect(injectCoin).not.toHaveBeenCalled();
      });

      it('pending and expired keep their own rules', async () => {
        const pending = await order();
        await override(pending.id).expect(201);

        const at23 = await order({ confirmed: false });
        await ageOrder(at23.id, '23 hours');
        await app.get(ManualCheckoutService).expireStaleOrders();
        await approve(at23.id).expect(201);

        const old = await order({ confirmed: false });
        await ageOrder(old.id, '1 year');
        await app.get(ManualCheckoutService).expireStaleOrders();
        // Refused: back to expired, and it can be tried again.
        refuse();
        await approve(old.id).expect(502);
        expect((await row(old.id)).payment_status).toBe('expired');
        await approve(old.id).expect(201);
        expect((await row(old.id)).payment_status).toBe('paid');
      });

      it('a refused send restores the rejection exactly, and it can be tried again', async () => {
        const o = await rejectedOrder({ confirmed: false });
        // A microsecond value a JS Date cannot hold.
        await setRow(
          o.id,
          `handled_at = date_trunc('second', now()) - interval '1 hour' + interval '123457 microseconds'`,
        );
        const before = await trail(o.id);
        expect(before.handled_at).toContain('.123457');
        refuse();
        const res = await override(o.id).expect(502);
        expect(codeOf(res)).toBe('COIN_SEND_REJECTED');
        expect(await trail(o.id)).toEqual(before);
        expect(before).toMatchObject({
          payment_status: 'rejected',
          handled_by: super2Id,
          reject_reason: 'Salah tolak',
          paid_at: null,
        });
        expect(notifier.notifyManualOrderHandled).toHaveBeenCalledTimes(1);
        await override(o.id).expect(201);
      });

      it('rejected after the flagged approve loaded it: a refused send restores that rejection', async () => {
        const o = await order();
        refuse();
        const res = await midRequest(
          () => reject(o.id, asSuperadmin2, 'Baru ditolak').expect(201),
          () => override(o.id),
        );
        expect(res.status).toBe(502);
        expect(await trail(o.id)).toMatchObject({
          payment_status: 'rejected',
          handled_by: super2Id,
          reject_reason: 'Baru ditolak',
          paid_at: null,
        });
      });

      it('a timeout stays paid/failed and cannot be approved again', async () => {
        const o = await rejectedOrder();
        injectCoin.mockResolvedValueOnce({
          success: false,
          response: 'timeout',
        });
        expect(codeOf(await override(o.id).expect(502))).toBe(
          'COIN_SEND_UNKNOWN',
        );
        expect(await row(o.id)).toMatchObject({
          payment_status: 'paid',
          provider_status: 'failed',
        });
        expect(codeOf(await override(o.id).expect(409))).toBe(
          'ORDER_ALREADY_HANDLED',
        );
        expect(injectCoin).toHaveBeenCalledTimes(1);
      });

      it('a customer may order again after the rejection, with another total', async () => {
        const o = await rejectedOrder();
        const [{ target_user_id }] = await dataSource.query<
          { target_user_id: string }[]
        >(`SELECT target_user_id FROM transactions WHERE id = $1`, [o.id]);
        const again = await newOrder(target_user_id);
        expect(again.grossAmount).not.toBe(o.grossAmount);
        await override(o.id).expect(201);
      });

      describe('by an admin', () => {
        beforeEach(async () => {
          await setLimit(100000);
          await delegate(true);
        });
        afterEach(async () => {
          await delegate(false);
          await setLimit(100000);
        });

        it('the holder pays from coin_limit', async () => {
          const o = await rejectedOrder();
          await override(o.id, asAdmin).expect(201);
          expect(await limits()).toMatchObject({
            coin_limit: (100000 - o.coin).toFixed(2),
            total_coin_sent: o.coin.toFixed(2),
          });
        });

        it('a limit one coin short: 400, still rejected', async () => {
          const o = await rejectedOrder();
          const before = await trail(o.id);
          await setLimit(o.coin - 1);
          expect(codeOf(await override(o.id, asAdmin).expect(400))).toBe(
            'INSUFFICIENT_COIN_LIMIT',
          );
          expect(await trail(o.id)).toEqual(before);
          expect((await limits()).coin_limit).toBe((o.coin - 1).toFixed(2));
          expect(injectCoin).not.toHaveBeenCalled();
        });

        it('not the holder: 403', async () => {
          const o = await rejectedOrder();
          await delegate(false);
          expect(codeOf(await override(o.id, asAdmin).expect(403))).toBe(
            'APPROVAL_NOT_DELEGATED',
          );
          expect((await row(o.id)).payment_status).toBe('rejected');
          expect(injectCoin).not.toHaveBeenCalled();
        });

        it('a refused send gives the limit back', async () => {
          const o = await rejectedOrder();
          const before = await trail(o.id);
          refuse();
          await override(o.id, asAdmin).expect(502);
          expect(await trail(o.id)).toEqual(before);
          expect(await limits()).toMatchObject({
            coin_limit: '100000.00',
            total_coin_sent: '0.00',
          });
        });

        it('a lost claim gives the limit back, with and without the flag', async () => {
          const taken = await rejectedOrder();
          const lost = await midRequest(
            () => override(taken.id).expect(201),
            () => override(taken.id, asAdmin),
          );
          expect(lost.status).toBe(409);

          const o = await order();
          const noFlag = await midRequest(
            () => reject(o.id).expect(201),
            () => approve(o.id, asAdmin),
          );
          expect(noFlag.status).toBe(409);
          expect((await row(o.id)).payment_status).toBe('rejected');
          expect(await limits()).toMatchObject({
            coin_limit: '100000.00',
            total_coin_sent: '0.00',
          });
          expect(injectCoin).toHaveBeenCalledTimes(1);
        });
      });
    });

    describe('approve for another amount (received_amount)', () => {
      const codeOf = (res: { body: unknown }) => (res.body as ErrorBody).code;
      type Json = Record<string, unknown>;
      const preview = (id: string, received: unknown, auth = asSuperadmin) =>
        http()
          .get(`/api/v1/admin/manual-orders/${id}/approve-preview`)
          .query({ received_amount: received as string })
          .set(auth);
      const approveFor = (
        id: string,
        received: unknown,
        coin: unknown,
        auth = asSuperadmin,
        extra: Json = {},
      ) =>
        approve(id, auth).send({
          received_amount: received,
          expected_coin_amount: coin,
          ...extra,
        });
      const whole = async (id: string) =>
        (
          await dataSource.query<Json[]>(
            `SELECT t.*, t.handled_at::text AS handled_at_us FROM transactions t WHERE id = $1`,
            [id],
          )
        )[0];
      /** Rp 20.000 + code 1, with the 5% tier below: coin 21.001. */
      const order20001 = async (opts: { confirmed?: boolean } = {}) => {
        const o = await order(opts);
        await setRow(
          o.id,
          `gross_amount = 20001, unique_code = 1, coin_amount = 21001, bonus_coin = 1000, cost_basis = 21001`,
        );
        return o;
      };
      const tiers = async (rows: [number, number | null, number][]) => {
        await dataSource.query(`DELETE FROM bonus_tiers`);
        for (const r of rows) {
          await dataSource.query(
            `INSERT INTO bonus_tiers (min_amount, max_amount, bonus_percent) VALUES ($1, $2, $3)`,
            r,
          );
        }
      };
      const margin = (percent: number) =>
        dataSource.query(
          `UPDATE platform_settings SET custom_amount_margin_rate = $1`,
          [percent],
        );
      const setLimit = (limit: number) =>
        dataSource.query(
          `UPDATE admin_profiles SET coin_limit = $2, total_coin_sent = 0 WHERE user_id = $1`,
          [adminUserId, limit],
        );
      const limits = async () =>
        (
          await dataSource.query<
            { id: string; coin_limit: string; total_coin_sent: string }[]
          >(
            `SELECT id, coin_limit, total_coin_sent FROM admin_profiles WHERE user_id = $1`,
            [adminUserId],
          )
        )[0];
      const delegate = async (on: boolean) =>
        http()
          .put('/api/v1/admin/approval-delegation')
          .set(asSuperadmin)
          .send({ admin_profile_id: on ? (await limits()).id : null })
          .expect(200);
      const refuse = () =>
        injectCoin.mockResolvedValueOnce({
          success: false,
          rejected: true,
          response: 'user banned',
        });

      let seededTiers: Json[];
      let existing: string[];
      beforeAll(async () => {
        existing = (
          await dataSource.query<{ id: string }[]>(
            `SELECT id FROM transactions`,
          )
        ).map((t) => t.id);
        seededTiers = await dataSource.query<Json[]>(
          `SELECT min_amount, max_amount, bonus_percent FROM bonus_tiers`,
        );
      });
      beforeEach(async () => {
        await margin(0);
        await tiers([
          [20000, 30000, 5],
          [30000, null, 10],
        ]);
      });
      afterAll(async () => {
        // Later suites page through all transactions: leave none behind.
        for (const [table, column] of [
          ['commission_logs', 'transaction_id'],
          ['super_affiliate_commission_logs', 'transaction_id'],
          ['transactions', 'id'],
        ]) {
          await dataSource.query(
            `DELETE FROM ${table} WHERE ${column} <> ALL($1::varchar[])`,
            [existing],
          );
        }
        await margin(0);
        await tiers(
          seededTiers.map((t) => [
            Number(t.min_amount),
            t.max_amount === null ? null : Number(t.max_amount),
            Number(t.bonus_percent),
          ]),
        );
      });

      it('20.001 -> 20.000: preview matches what approve sends and records', async () => {
        const o = await order20001();
        const before = await whole(o.id);
        const res = await preview(o.id, 20000).expect(200);
        expect((res.body as Body).data).toEqual({
          order_amount: '20001.00',
          received_amount: '20000.00',
          difference: '-1.00',
          coin_amount: '21000.00',
          bonus_coin: '1000.00',
          unique_code_dropped: true,
        });
        expect(await whole(o.id)).toEqual(before);

        const done = await approveFor(o.id, 20000, '21000.00').expect(201);
        expect((done.body as Body).data).toMatchObject({
          payment_status: 'paid',
          provider_status: 'success',
          amount: '20000.00',
          gross_amount: '20000.00',
          unique_code: null,
          coin_amount: '21000.00',
          bonus_coin: '1000.00',
          amount_adjustment: {
            original_gross_amount: '20001.00',
            original_unique_code: 1,
            original_coin_amount: '21001.00',
            adjusted_by: { id: superadminId, name: 'Root' },
            adjusted_at: expect.any(String) as string,
          },
        });
        expect(injectCoin).toHaveBeenCalledTimes(1);
        expect(injectCoin).toHaveBeenCalledWith(
          expect.objectContaining({ coin: 21000, refId: o.id }),
        );
        expect(await whole(o.id)).toMatchObject({
          cost_basis: '21000.00',
          amount_adjustment: {
            gross_amount: '20001.00',
            unique_code: 1,
            coin_amount: '21001.00',
            bonus_coin: '1000.00',
            cost_basis: '21001.00',
          },
        });

        const shown = await statusOf(o.id);
        expect(shown).toMatchObject({
          gross_amount: '20000.00',
          coin_amount: '21000.00',
          unique_code: null,
        });
        expect(JSON.stringify(shown)).not.toMatch(/adjust|20001|Root/i);

        expect(codeOf(await approveFor(o.id, 20000, '21000.00'))).toBe(
          'ORDER_ALREADY_HANDLED',
        );
        expect(codeOf(await preview(o.id, 20000).expect(409))).toBe(
          'ORDER_ALREADY_HANDLED',
        );
        expect(injectCoin).toHaveBeenCalledTimes(1);
      });

      it.each([
        ['more, same tier', 25000, 0, '26250.00', '1250.00'],
        ['up into the next tier', 30000, 0, '33000.00', '3000.00'],
        ['down out of the tier', 19999, 0, '19999.00', '0.00'],
        ['exactly 2x', 40002, 0, '44002.00', '4000.00'],
        ['with a margin', 20000, 10, '18900.00', '1000.00'],
      ])('%s: %i', async (_, received, percent, coin, bonus) => {
        await margin(percent);
        const o = await order20001();
        const res = await preview(o.id, received).expect(200);
        expect((res.body as Body).data).toMatchObject({
          coin_amount: coin,
          bonus_coin: bonus,
        });
        await approveFor(o.id, received, coin).expect(201);
        expect(await whole(o.id)).toMatchObject({
          gross_amount: `${received}.00`,
          coin_amount: coin,
          bonus_coin: bonus,
          cost_basis: coin,
        });
        expect(injectCoin).toHaveBeenCalledWith(
          expect.objectContaining({ coin: Number(coin) }),
        );
      });

      it('an order without a unique code: 300.000 -> 299.000', async () => {
        const o = await order();
        await setRow(
          o.id,
          `gross_amount = 300000, unique_code = NULL, coin_amount = 330000, bonus_coin = 30000, cost_basis = 330000`,
        );
        const res = await preview(o.id, 299000).expect(200);
        expect((res.body as Body).data).toMatchObject({
          coin_amount: '328900.00',
          unique_code_dropped: false,
        });
        const done = await approveFor(o.id, 299000, '328900.00').expect(201);
        expect((done.body as Body).data.amount_adjustment).toMatchObject({
          original_gross_amount: '300000.00',
          original_unique_code: null,
        });
      });

      it('the exact total: a normal approve on the snapshot, whatever the tiers are now', async () => {
        const o = await order20001();
        await tiers([[1, null, 50]]);
        await margin(20);
        const res = await preview(o.id, 20001).expect(200);
        expect((res.body as Body).data).toEqual({
          order_amount: '20001.00',
          received_amount: '20001.00',
          difference: '0.00',
          coin_amount: '21001.00',
          bonus_coin: '1000.00',
          unique_code_dropped: false,
        });
        expect(codeOf(await approveFor(o.id, 20001, '1.00').expect(409))).toBe(
          'AMOUNT_CHANGED',
        );
        const done = await approveFor(o.id, 20001, '21001.00').expect(201);
        expect((done.body as Body).data).toMatchObject({
          gross_amount: '20001.00',
          unique_code: 1,
          coin_amount: '21001.00',
          amount_adjustment: null,
        });
        expect((await whole(o.id)).amount_adjustment).toBeNull();
      });

      it.each([undefined, {}])(
        'body %j: the order keeps every amount',
        async (body) => {
          const o = await order20001();
          await tiers([[1, null, 50]]);
          const call = approve(o.id);
          const res = await (body ? call.send(body) : call);
          expect(res.status).toBe(201);
          expect(await whole(o.id)).toMatchObject({
            gross_amount: '20001.00',
            unique_code: 1,
            coin_amount: '21001.00',
            bonus_coin: '1000.00',
            cost_basis: '21001.00',
            amount_adjustment: null,
          });
          expect(injectCoin).toHaveBeenCalledWith(
            expect.objectContaining({ coin: 21001 }),
          );
        },
      );

      it('unpaid, expired and rejected (with override_rejection) orders', async () => {
        const unpaid = await order20001({ confirmed: false });
        await approveFor(unpaid.id, 20000, '21000.00').expect(201);

        const expired = await order20001({ confirmed: false });
        await ageOrder(expired.id, '30 days');
        await app.get(ManualCheckoutService).expireStaleOrders();
        await approveFor(expired.id, 20000, '21000.00').expect(201);

        const rejected = await order20001();
        await reject(rejected.id, asSuperadmin2, 'Salah').expect(201);
        await preview(rejected.id, 20000).expect(200);
        expect(
          codeOf(await approveFor(rejected.id, 20000, '21000.00').expect(409)),
        ).toBe('ORDER_ALREADY_HANDLED');
        expect((await whole(rejected.id)).gross_amount).toBe('20001.00');
        await approveFor(rejected.id, 20000, '21000.00', asSuperadmin, {
          override_rejection: true,
        }).expect(201);
        expect(injectCoin).toHaveBeenCalledTimes(3);
      });

      it('cancelled and LinkQu: 404 for both', async () => {
        const o = await order20001({ confirmed: false });
        await cancel(o.id, o.token).expect(200);
        for (const id of [o.id, 'TRX-LINKQU-E2E']) {
          await preview(id, 20000).expect(404);
          await approveFor(id, 20000, '21000.00').expect(404);
        }
      });

      it.each([
        0,
        -1,
        1.5,
        '20000',
        'abc',
        null,
        true,
        [20000],
        {},
        40003,
        1e300,
      ])('received_amount %j: 400 INVALID_RECEIVED_AMOUNT', async (value) => {
        const o = await order20001();
        const before = await whole(o.id);
        const res = await approveFor(o.id, value, '21000.00').expect(400);
        expect(codeOf(res)).toBe('INVALID_RECEIVED_AMOUNT');
        expect(await whole(o.id)).toEqual(before);
        expect(injectCoin).not.toHaveBeenCalled();
      });

      it.each(['0', '-1', '1.5', 'abc', '', '40003', '1e4', ['1', '2']])(
        'preview of %j: 400 INVALID_RECEIVED_AMOUNT',
        async (value) => {
          const o = await order20001();
          expect(codeOf(await preview(o.id, value).expect(400))).toBe(
            'INVALID_RECEIVED_AMOUNT',
          );
        },
      );

      it('preview without received_amount, or one that gives no coin: 400', async () => {
        const o = await order20001();
        const none = await http()
          .get(`/api/v1/admin/manual-orders/${o.id}/approve-preview`)
          .set(asSuperadmin);
        expect(none.status).toBe(400);
        expect(codeOf(none)).toBe('INVALID_RECEIVED_AMOUNT');
        await margin(50);
        expect(codeOf(await preview(o.id, 1).expect(400))).toBe(
          'INVALID_RECEIVED_AMOUNT',
        );
        expect(codeOf(await approveFor(o.id, 1, '0').expect(400))).toBe(
          'INVALID_RECEIVED_AMOUNT',
        );
      });

      it.each([
        { received_amount: 20000 },
        { expected_coin_amount: '21000.00' },
        { received_amount: 20000, expected_coin_amount: 21000 },
        { received_amount: 20000, expected_coin_amount: null },
        { received_amount: 20000, expected_coin_amount: '2.1e4' },
        { received_amount: 20000, expected_coin_amount: ['21000.00'] },
      ])('%j: 400', async (body) => {
        const o = await order20001();
        await approve(o.id).send(body).expect(400);
        expect((await whole(o.id)).payment_status).toBe('pending');
        expect(injectCoin).not.toHaveBeenCalled();
      });

      it('affiliate and super affiliate commission follow the new amount, volumes too', async () => {
        const users = dataSource.getRepository(User);
        const person = (name: string, role: UserRole) =>
          users.save(
            users.create({
              name,
              email: `${name}.adjust.e2e@example.com`,
              passwordHash: 'x',
              role,
              status: UserStatus.ACTIVE,
            }),
          );
        const sa = await person('sa', UserRole.SUPER_AFFILIATE);
        const [{ id: saId }] = await dataSource.query<{ id: string }[]>(
          `INSERT INTO super_affiliate_profiles (user_id, referral_code, commission_rate, threshold_amount, bank_name, account_number, account_holder, phone_number, created_by)
           VALUES ($1, 'SAADJ', 5, 20000, 'BCA', '1', 'SA', '1', $2) RETURNING id`,
          [sa.id, superadminId],
        );
        const aff = await person('aff', UserRole.AFFILIATOR);
        await dataSource.getRepository(AffiliatorProfile).save({
          userId: aff.id,
          affiliateCode: 'AFFADJ',
          commissionRate: '10.00',
          bankName: 'BCA',
          accountNumber: '1',
          accountHolder: 'Aff',
          superAffiliateProfileId: saId,
        });
        const sold = async () => {
          const o = await order20001();
          await setRow(o.id, `referral_code = 'AFFADJ'`);
          await approveFor(o.id, 20000, '21000.00').expect(201);
          const amounts = async (table: string) =>
            (
              await dataSource.query<{ amount: string }[]>(
                `SELECT amount FROM ${table} WHERE transaction_id = $1`,
                [o.id],
              )
            ).map((r) => r.amount);
          return [
            await amounts('commission_logs'),
            await amounts('super_affiliate_commission_logs'),
          ];
        };
        const saRule = (mode: string, threshold: number) =>
          dataSource.query(
            `UPDATE super_affiliate_profiles SET threshold_mode = $2, threshold_amount = $3 WHERE id = $1`,
            [saId, mode, threshold],
          );
        // 10% of 20.000 minus the bonus 1.000; 5% of 20.000.
        expect(await sold()).toEqual([['1000.00'], ['1000.00']]);
        // 20.000 is below 20.001, the old total.
        await saRule('per_transaction', 20001);
        expect(await sold()).toEqual([['1000.00'], []]);
        // Third sale: 60.000 this month, not 60.003.
        await saRule('monthly_per_affiliate', 60001);
        expect(await sold()).toEqual([['1000.00'], []]);
        await saRule('monthly_total_downline', 80000);
        expect(await sold()).toEqual([['1000.00'], ['1000.00']]);
      });

      it.each(['pending', 'expired', 'rejected'])(
        'a refused send puts every column of a %s order back',
        async (state) => {
          const o = await order20001({ confirmed: state !== 'expired' });
          if (state === 'expired') {
            await ageOrder(o.id, '3 days');
            await app.get(ManualCheckoutService).expireStaleOrders();
          }
          if (state === 'rejected') {
            await reject(o.id, asSuperadmin2, 'Salah').expect(201);
            await setRow(
              o.id,
              `handled_at = date_trunc('second', now()) + interval '123457 microseconds'`,
            );
          }
          const before = await whole(o.id);
          expect(before.payment_status).toBe(state);
          refuse();
          const res = await approveFor(o.id, 20000, '21000.00', asSuperadmin, {
            override_rejection: true,
          }).expect(502);
          expect(codeOf(res)).toBe('COIN_SEND_REJECTED');
          expect(await whole(o.id)).toEqual(before);
          await approve(o.id).send({ override_rejection: true }).expect(201);
          expect(injectCoin).toHaveBeenLastCalledWith(
            expect.objectContaining({ coin: 21001 }),
          );
        },
      );

      it('an unknown outcome stays paid/failed with the new amount', async () => {
        const o = await order20001();
        injectCoin.mockResolvedValueOnce({
          success: false,
          response: 'timeout',
        });
        expect(
          codeOf(await approveFor(o.id, 20000, '21000.00').expect(502)),
        ).toBe('COIN_SEND_UNKNOWN');
        expect(await whole(o.id)).toMatchObject({
          payment_status: 'paid',
          provider_status: 'failed',
          gross_amount: '20000.00',
          coin_amount: '21000.00',
          amount_adjustment: { gross_amount: '20001.00' },
        });
        await approveFor(o.id, 20000, '21000.00').expect(409);
        expect(injectCoin).toHaveBeenCalledTimes(1);
      });

      it('two approves at once with different amounts send once', async () => {
        const o = await order20001();
        const results = await Promise.all([
          approveFor(o.id, 20000, '21000.00'),
          approveFor(o.id, 30000, '33000.00', asSuperadmin2),
        ]);
        expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
        expect(injectCoin).toHaveBeenCalledTimes(1);
        const [{ coin }] = injectCoin.mock.calls[0];
        expect(Number((await whole(o.id)).coin_amount)).toBe(coin);
      });

      it('amounts that differ from the unlocked read lose the claim', async () => {
        const o = await order20001();
        const repository: Repository<Transaction> = app.get(
          getRepositoryToken(Transaction),
        );
        const real = repository.findOne.bind(repository) as (
          options: FindOneOptions<Transaction>,
        ) => Promise<Transaction | null>;
        const spy = jest
          .spyOn(repository, 'findOne')
          .mockImplementationOnce(async (options) => {
            const loaded = await real(options);
            await setRow(o.id, `gross_amount = 9000`);
            return loaded;
          });
        const res = await approveFor(o.id, 20000, '21000.00');
        spy.mockRestore();
        expect(res.status).toBe(409);
        expect((await whole(o.id)).payment_status).toBe('pending');
        expect(injectCoin).not.toHaveBeenCalled();
      });

      it('keeps the old total from new checkouts while the coin is being sent, and the code sequence going', async () => {
        const o = await newOrder('5900001', 87000);
        const taken = Number(o.grossAmount) - 87000;
        await fillCodes(87000, [taken]);
        let during: { status: number; body: unknown } | undefined;
        let sequence: number | undefined;
        injectCoin.mockImplementationOnce(async () => {
          during = await checkout({ amount: 87000, target_user_id: '5900002' });
          const next = await newOrder('5900003', 88000);
          sequence = Number(next.grossAmount) - 88000;
          return { success: true, response: 'ok' };
        });
        try {
          await approveFor(o.id, 87500, '96250.00').expect(201);
          expect(during?.status).toBe(503);
          expect(sequence).toBe(next(taken));
          // Delivered: the total is free again.
          const after = await checkout({
            amount: 87000,
            target_user_id: '5900002',
          }).expect(201);
          expect((after.body as Body).data.gross_amount).toBe(o.grossAmount);
        } finally {
          await dropFillers();
        }
      });

      describe('by an admin', () => {
        beforeEach(async () => {
          await setLimit(100000);
          await delegate(true);
        });
        afterEach(async () => {
          await delegate(false);
          await setLimit(100000);
        });

        it('limit and total_coin_sent use the new coin', async () => {
          const o = await order20001();
          await approveFor(o.id, 20000, '21000.00', asAdmin).expect(201);
          expect(await limits()).toMatchObject({
            coin_limit: '79000.00',
            total_coin_sent: '21000.00',
          });
          expect((await whole(o.id)).amount_adjustment).toMatchObject({
            adjusted_by: { id: adminUserId },
          });
        });

        it('a limit too small for the old total but enough for the new amount: 201; the reverse: 400', async () => {
          const o = await order20001();
          await setLimit(21000);
          await approve(o.id, asAdmin).expect(400);
          const more = await approveFor(
            o.id,
            25000,
            '26250.00',
            asAdmin,
          ).expect(400);
          expect(more.body).toMatchObject({
            code: 'INSUFFICIENT_COIN_LIMIT',
            data: { coin_limit: '21000.00', needed: '26250.00' },
          });
          expect((await whole(o.id)).gross_amount).toBe('20001.00');
          await approveFor(o.id, 20000, '21000.00', asAdmin).expect(201);
          expect((await limits()).coin_limit).toBe('0.00');

          const other = await order20001();
          await setLimit(21001);
          await approveFor(other.id, 25000, '26250.00', asAdmin).expect(400);
          expect((await limits()).coin_limit).toBe('21001.00');
          await approve(other.id, asAdmin).expect(201);
        });

        it('tiers changed since the preview: 409 AMOUNT_CHANGED, limit untouched', async () => {
          const o = await order20001();
          await preview(o.id, 20000, asAdmin).expect(200);
          await tiers([[20000, null, 6]]);
          const before = await whole(o.id);
          expect(
            codeOf(
              await approveFor(o.id, 20000, '21000.00', asAdmin).expect(409),
            ),
          ).toBe('AMOUNT_CHANGED');
          expect(await whole(o.id)).toEqual(before);
          expect((await limits()).coin_limit).toBe('100000.00');
          expect(injectCoin).not.toHaveBeenCalled();
        });

        it('a refused send gives back the new coin', async () => {
          const o = await order20001();
          refuse();
          await approveFor(o.id, 25000, '26250.00', asAdmin).expect(502);
          expect(await limits()).toMatchObject({
            coin_limit: '100000.00',
            total_coin_sent: '0.00',
          });
        });

        it('not the holder: 403 for both', async () => {
          const o = await order20001();
          await delegate(false);
          for (const call of [
            preview(o.id, 20000, asAdmin),
            approveFor(o.id, 20000, '21000.00', asAdmin),
          ]) {
            expect(codeOf(await call.expect(403))).toBe(
              'APPROVAL_NOT_DELEGATED',
            );
          }
        });
      });
    });
  });

  describe('admin transactions', () => {
    it('filters by payment_method and never exposes the token hash', async () => {
      const manualOrder = await newOrder('6000001');
      const manual = (
        await http()
          .get(
            '/api/v1/admin/transactions?payment_method=manual_qris&limit=100',
          )
          .set(asSuperadmin)
          .expect(200)
      ).body as Body<{ items: Record<string, unknown>[] }>;
      expect(manual.data.items.length).toBeGreaterThan(0);
      expect(
        manual.data.items.every((t) => t.paymentMethod === 'manual_qris'),
      ).toBe(true);
      expect(manual.data.items.map((t) => t.id)).toContain(manualOrder.id);

      const all = (
        await http()
          .get('/api/v1/admin/transactions?limit=100')
          .set(asSuperadmin)
          .expect(200)
      ).body as Body<{ items: Record<string, unknown>[] }>;
      const methods = new Set(all.data.items.map((t) => t.paymentMethod));
      expect(methods).toEqual(new Set(['linkqu', 'manual_qris']));
      for (const item of all.data.items) {
        expect(Object.keys(item)).not.toContain('paymentTokenHash');
      }

      await http()
        .get('/api/v1/admin/transactions?payment_method=manual_ewallet')
        .set(asSuperadmin)
        .expect(200);
      await http()
        .get('/api/v1/admin/transactions?payment_method=bitcoin')
        .set(asSuperadmin)
        .expect(400);
    });

    it('exports the payment method in a "Metode" column', async () => {
      const o = await newOrder('6000002');
      await http()
        .post(`/api/v1/admin/manual-orders/${o.id}/approve`)
        .set(asSuperadmin)
        .expect(201);
      const res = await http()
        .get('/api/v1/admin/transactions/export?target_user_id=6000002')
        .set(asSuperadmin)
        .buffer(true)
        .parse((response, done) => {
          const chunks: Buffer[] = [];
          response.on('data', (chunk: Buffer) => chunks.push(chunk));
          response.on('end', () => done(null, Buffer.concat(chunks)));
        })
        .expect(200);
      const workbook = new ExcelJS.Workbook();
      await workbook.xlsx.load(res.body as Buffer);
      const sheet = workbook.worksheets[0];
      const header = (sheet.getRow(1).values as unknown[]).slice(1);
      const column = header.indexOf('Metode') + 1;
      expect(column).toBeGreaterThan(0);
      expect(sheet.getRow(2).getCell(column).value).toBe('manual_qris');
    });
  });

  describe('own name (admin/me)', () => {
    const me = (headers: Record<string, string>) =>
      http().get('/api/v1/admin/me').set(headers);
    const rename = (headers: Record<string, string>, body: object) =>
      http().patch('/api/v1/admin/me').set(headers).send(body);

    it('changes only the caller name, trimmed, and handled_by shows it', async () => {
      const [order] = await dataSource.query<{ id: string }[]>(
        `SELECT id FROM transactions WHERE handled_by IS NOT NULL LIMIT 1`,
      );
      await dataSource.query(
        `UPDATE transactions SET handled_by = $2 WHERE id = $1`,
        [order.id, super2Id],
      );
      const before = (await me(asSuperadmin2).expect(200)).body as Body;

      const res = await rename(asSuperadmin2, { name: '  Root Baru  ' }).expect(
        200,
      );
      expect((res.body as Body).data).toEqual({
        ...before.data,
        name: 'Root Baru',
      });
      expect(Object.keys((res.body as Body).data).sort()).toEqual(
        ['id', 'name', 'email', 'role'].sort(),
      );
      expect(((await me(asSuperadmin2).expect(200)).body as Body).data).toEqual(
        (res.body as Body).data,
      );
      // The old token still works, and the other superadmin is untouched.
      expect(
        ((await me(asSuperadmin).expect(200)).body as Body).data.name,
      ).toBe('Root');
      const detail = (
        (
          await http()
            .get(`/api/v1/admin/manual-orders/${order.id}`)
            .set(asSuperadmin)
            .expect(200)
        ).body as Body
      ).data;
      expect(detail.handled_by).toEqual({ id: super2Id, name: 'Root Baru' });
    });

    it.each([[''], ['   '], ['x'.repeat(101)], [123]])(
      'rejects name %p with 400',
      async (name) => {
        await rename(asSuperadmin2, { name }).expect(400);
      },
    );

    it('accepts exactly 100 characters and rejects a missing name', async () => {
      await rename(asSuperadmin2, { name: 'y'.repeat(100) }).expect(200);
      await rename(asSuperadmin2, {}).expect(400);
      await rename(asSuperadmin2, { name: 'Root Baru' }).expect(200);
    });

    it('rejects other fields; id, email and role never change', async () => {
      for (const extra of [
        { id: adminUserId },
        { email: 'hijack@example.com' },
        { role: 'admin' },
      ]) {
        await rename(asSuperadmin2, { name: 'Hijack', ...extra }).expect(400);
      }
      const [row] = await dataSource.query<
        { name: string; email: string; role: string }[]
      >(`SELECT name, email, role FROM users WHERE id = $1`, [super2Id]);
      expect(row).toEqual({
        name: 'Root Baru',
        email: 'root2.manual-order.e2e@example.com',
        role: 'superadmin',
      });
      const [admin] = await dataSource.query<{ name: string }[]>(
        `SELECT name FROM users WHERE id = $1`,
        [adminUserId],
      );
      expect(admin.name).toBe('Admin Budi');
    });

    it('is superadmin-only', async () => {
      await me(asAdmin).expect(403);
      await rename(asAdmin, { name: 'Budi' }).expect(403);
      const affToken = await login(
        'aff.manual-order.e2e@example.com',
        'secret-password',
      );
      const asAff = { Authorization: `Bearer ${affToken}` };
      await me(asAff).expect(403);
      await rename(asAff, { name: 'Aff' }).expect(403);
      await http().patch('/api/v1/admin/me').send({ name: 'x' }).expect(401);
    });
  });

  describe('WhatsApp numbers in settings', () => {
    const settings = (headers: Record<string, string>) =>
      http().get('/api/v1/admin/settings').set(headers);
    const patchSettings = (
      headers: Record<string, string>,
      body: Record<string, unknown>,
    ) => http().patch('/api/v1/admin/settings').set(headers).send(body);
    const numbers = (data: Record<string, unknown>) => ({
      cs: data.cs_whatsapp_number,
      approval: data.approval_whatsapp_number,
      partner: data.partner_whatsapp_number,
    });

    it('starts at the number the apps hardcoded (migration default)', async () => {
      const [row] = await dataSource.query<
        {
          cs_whatsapp_number: string;
          approval_whatsapp_number: string;
          partner_whatsapp_number: string;
        }[]
      >(
        `SELECT cs_whatsapp_number, approval_whatsapp_number, partner_whatsapp_number FROM platform_settings WHERE id = 1`,
      );
      expect(row).toEqual({
        cs_whatsapp_number: '6281246273403',
        approval_whatsapp_number: '6281246273403',
        partner_whatsapp_number: '6281246273403',
      });
      const data = ((await settings(asSuperadmin).expect(200)).body as Body)
        .data;
      expect(numbers(data)).toEqual({
        cs: '6281246273403',
        approval: '6281246273403',
        partner: '6281246273403',
      });
    });

    it('normalizes, changes only the fields sent, and shows them in /topup/config', async () => {
      const before = ((await settings(asSuperadmin).expect(200)).body as Body)
        .data;
      const res = await patchSettings(asSuperadmin, {
        cs_whatsapp_number: '0812-1111-2222',
      }).expect(200);
      expect(numbers((res.body as Body).data)).toEqual({
        cs: '6281211112222',
        approval: '6281246273403',
        partner: '6281246273403',
      });
      expect((res.body as Body).data).toEqual({
        ...before,
        cs_whatsapp_number: '6281211112222',
      });

      await patchSettings(asSuperadmin, {
        approval_whatsapp_number: '+62 813 3333 4444',
      }).expect(200);
      const config = (
        (await http().get('/api/v1/topup/config').expect(200)).body as Body
      ).data;
      expect(numbers(config)).toEqual({
        cs: '6281211112222',
        approval: '6281333334444',
        partner: '6281246273403',
      });

      const beforePartner = (
        (await settings(asSuperadmin).expect(200)).body as Body
      ).data;
      const partner = await patchSettings(asSuperadmin, {
        partner_whatsapp_number: '0812 5555 6666',
      }).expect(200);
      expect((partner.body as Body).data).toEqual({
        ...beforePartner,
        partner_whatsapp_number: '6281255556666',
      });
      const publicConfig = (
        (await http().get('/api/v1/topup/config').expect(200)).body as Body
      ).data;
      expect(numbers(publicConfig)).toEqual({
        cs: '6281211112222',
        approval: '6281333334444',
        partner: '6281255556666',
      });
    });

    it.each([
      ['cs_whatsapp_number', ''],
      ['cs_whatsapp_number', null],
      ['cs_whatsapp_number', '0812345'],
      ['approval_whatsapp_number', '0812abcd5678'],
      ['approval_whatsapp_number', '62812345678901234'],
      ['approval_whatsapp_number', 6281246273403],
      ['partner_whatsapp_number', ''],
      ['partner_whatsapp_number', '0812abcd5678'],
      ['partner_whatsapp_number', '0812345'],
    ])(
      'rejects %s = %p with 400 INVALID_WHATSAPP_NUMBER, changing nothing',
      async (field, value) => {
        const before = ((await settings(asSuperadmin).expect(200)).body as Body)
          .data;
        const res = await patchSettings(asSuperadmin, {
          [field]: value,
          admin_bank_name: 'Changed?',
        }).expect(400);
        expect((res.body as ErrorBody).code).toBe('INVALID_WHATSAPP_NUMBER');
        expect(
          ((await settings(asSuperadmin).expect(200)).body as Body).data,
        ).toEqual(before);
      },
    );

    it('is superadmin-only to change', async () => {
      await settings(asAdmin).expect(403);
      await patchSettings(asAdmin, {
        cs_whatsapp_number: '081299998888',
      }).expect(403);
      await patchSettings(asAdmin, {
        partner_whatsapp_number: '081299998888',
      }).expect(403);
      const data = ((await settings(asSuperadmin).expect(200)).body as Body)
        .data;
      expect(data.cs_whatsapp_number).toBe('6281211112222');
    });
  });

  describe('method order and type changes', () => {
    type Method = Record<string, unknown> & { id: string };
    const base = '/api/v1/admin/manual-payment-methods';
    const list = async () =>
      (
        (await http().get(base).set(asSuperadmin).expect(200)).body as Body<
          Method[]
        >
      ).data;
    const reorder = (ids: unknown, headers = asSuperadmin) =>
      http().put(`${base}/order`).set(headers).send({ ids });
    const create = async (body: Record<string, unknown>) =>
      (
        (await http().post(base).set(asSuperadmin).send(body).expect(201))
          .body as Body<Method>
      ).data;
    const patch = (id: string, body: Record<string, unknown>) =>
      http().patch(`${base}/${id}`).set(asSuperadmin).send(body);
    const codeOf = (res: { body: unknown }) => (res.body as ErrorBody).code;

    beforeAll(async () => {
      await http()
        .patch('/api/v1/admin/settings')
        .set(asSuperadmin)
        .send({ payment_mode: 'manual' })
        .expect(200);
    });

    it('PUT order saves the new order, shown in the list and /topup/config', async () => {
      const before = await list();
      const reversed = before.map((m) => m.id).reverse();
      const res = await reorder(reversed).expect(200);
      const saved = (res.body as Body<Method[]>).data;
      expect(saved.map((m) => m.id)).toEqual(reversed);
      expect(saved.map((m) => m.sort_order)).toEqual(reversed.map((_, i) => i));
      expect(Object.keys(saved[0]).sort()).toEqual(
        Object.keys(before[0]).sort(),
      );
      expect((await list()).map((m) => m.id)).toEqual(reversed);

      const config = (
        (await http().get('/api/v1/topup/config').expect(200)).body as Body
      ).data;
      const activeIds = (config.manual_payment_methods as Method[]).map(
        (m) => m.id,
      );
      expect(activeIds).toEqual(
        reversed.filter((id) => activeIds.includes(id)),
      );

      await reorder(before.map((m) => m.id)).expect(200);
    });

    it('PUT order with a missing, duplicate or unknown id -> 400 METHOD_ORDER_MISMATCH', async () => {
      const ids = (await list()).map((m) => m.id);
      for (const bad of [
        ids.slice(1),
        [...ids.slice(1), ids[1]],
        [...ids.slice(1), '00000000-0000-4000-8000-000000000000'],
        [...ids, '00000000-0000-4000-8000-000000000000'],
        [],
      ]) {
        expect(codeOf(await reorder(bad).expect(400))).toBe(
          'METHOD_ORDER_MISMATCH',
        );
      }
      await reorder(['not-a-uuid']).expect(400);
      await reorder('x').expect(400);
      expect((await list()).map((m) => m.id)).toEqual(ids);
    });

    it('PUT order is superadmin-only', async () => {
      const ids = (await list()).map((m) => m.id);
      await reorder(ids, asAdmin).expect(403);
    });

    it('a used QRIS turned into a bank: no image now, old orders keep theirs, new orders are transfers', async () => {
      const qris = await create({ type: 'qris', name: 'QRIS Lama' });
      await http()
        .post(`${base}/${qris.id}/image`)
        .set(asSuperadmin)
        .attach('file', PNG, 'qris.png')
        .expect(201);
      await patch(qris.id, { is_active: true }).expect(200);
      const old = (
        (
          await checkout({
            amount: 54000,
            target_user_id: '7000001',
            manual_payment_method_id: qris.id,
          }).expect(201)
        ).body as Body
      ).data;
      const oldImage = (old.manual_payment as Record<string, string>).image_url;
      expect(oldImage).toMatch(/\/image\?v=\d+$/);

      const changed = (
        (
          await patch(qris.id, {
            type: 'bank',
            provider: 'bca',
            account_number: '9988776655',
            account_holder: 'PT Contoh',
          }).expect(200)
        ).body as Body<Method>
      ).data;
      expect(changed).toMatchObject({
        type: 'bank',
        provider: 'bca',
        name: 'Bank Central Asia (BCA)',
        has_image: false,
        image_url: null,
        is_active: true,
      });

      const status = (
        (
          await http()
            .get(`/api/v1/topup/transactions/${old.transaction_id as string}`)
            .expect(200)
        ).body as Body
      ).data;
      expect(status.payment_method).toBe('manual_qris');
      expect(status.manual_payment).toEqual(old.manual_payment);
      const image = await http().get(oldImage).expect(200);
      expect(image.headers['content-type']).toBe('image/png');

      const fresh = (
        (
          await checkout({
            amount: 54000,
            target_user_id: '7000002',
            manual_payment_method_id: qris.id,
          }).expect(201)
        ).body as Body
      ).data;
      expect(fresh.payment_method).toBe('manual_transfer');
      expect(fresh.manual_payment).toMatchObject({
        type: 'bank',
        image_url: null,
      });

      await http().delete(`${base}/${qris.id}`).set(asSuperadmin).expect(200);
    });

    it('QRIS -> bank -> QRIS needs a new image; old orders still load theirs', async () => {
      const bankFields = {
        type: 'bank',
        provider: 'bca',
        account_number: '9988776655',
        account_holder: 'PT Contoh',
      };
      const back = { type: 'qris', name: 'QRIS Lagi' };
      const upload = (id: string) =>
        http()
          .post(`${base}/${id}/image`)
          .set(asSuperadmin)
          .attach('file', PNG, 'qris.png')
          .expect(201);
      const preview = (id: string) =>
        http().get(`${base}/${id}/image`).set(asSuperadmin);

      const qris = await create({ type: 'qris', name: 'QRIS Pertama' });
      const uploaded = (await upload(qris.id)).body as Body<Method>;
      const oldImage = uploaded.data.image_url as string;
      await patch(qris.id, { is_active: true }).expect(200);

      await patch(qris.id, bankFields).expect(200);
      await preview(qris.id).expect(404);
      expect(codeOf(await patch(qris.id, back).expect(400))).toBe(
        'QRIS_IMAGE_REQUIRED',
      );
      const again = (
        (await patch(qris.id, { ...back, is_active: false }).expect(200))
          .body as Body<Method>
      ).data;
      expect(again).toMatchObject({
        type: 'qris',
        has_image: false,
        image_url: null,
        is_active: false,
      });
      await preview(qris.id).expect(404);
      expect(
        codeOf(await patch(qris.id, { is_active: true }).expect(400)),
      ).toBe('QRIS_IMAGE_REQUIRED');

      const image = await http().get(oldImage).expect(200);
      expect(image.headers['content-type']).toBe('image/png');
      expect(image.body).toEqual(PNG);

      await upload(qris.id);
      await patch(qris.id, { is_active: true }).expect(200);
      await preview(qris.id).expect(200);
      await http().delete(`${base}/${qris.id}`).set(asSuperadmin).expect(200);
    });

    it('to qris while active without an image -> QRIS_IMAGE_REQUIRED; inactive is fine', async () => {
      const bank = await create({
        type: 'bank',
        provider: 'jago',
        account_number: '1231231231',
        account_holder: 'PT Contoh',
        is_active: true,
      });
      expect(
        codeOf(
          await patch(bank.id, { type: 'qris', name: 'QRIS Baru' }).expect(400),
        ),
      ).toBe('QRIS_IMAGE_REQUIRED');
      const qris = (
        (
          await patch(bank.id, {
            type: 'qris',
            name: 'QRIS Baru',
            is_active: false,
          }).expect(200)
        ).body as Body<Method>
      ).data;
      expect(qris).toMatchObject({
        type: 'qris',
        name: 'QRIS Baru',
        provider: null,
        account_number: null,
        account_holder: null,
        is_active: false,
      });
      await http().delete(`${base}/${bank.id}`).set(asSuperadmin).expect(200);
    });
  });

  describe('QRIS with the amount filled in (qris_auto_amount)', () => {
    type Method = Record<string, unknown> & { id: string };
    type Snapshot = {
      qris_payload: string | null;
      qris_merchant: string | null;
      qris_frame: {
        image_url: string;
        x: number;
        y: number;
        size: number;
      } | null;
      image_url: string;
    };
    const base = '/api/v1/admin/manual-payment-methods';
    const bankFields = {
      type: 'bank',
      provider: 'bca',
      account_number: '9988776655',
      account_holder: 'PT Contoh',
    };
    let id: string;
    let targetId = 9100000;

    const create = async (body: Record<string, unknown>) =>
      (
        (await http().post(base).set(asSuperadmin).send(body).expect(201))
          .body as Body<Method>
      ).data;
    const patch = (body: Record<string, unknown>, methodId = id) =>
      http().patch(`${base}/${methodId}`).set(asSuperadmin).send(body);
    const patched = async (body: Record<string, unknown>) =>
      ((await patch(body).expect(200)).body as Body<Method>).data;
    const upload = async (image: Buffer, methodId = id) =>
      (
        (
          await http()
            .post(`${base}/${methodId}/image`)
            .set(asSuperadmin)
            .attach('file', image, 'qris.png')
            .expect(201)
        ).body as Body<Method>
      ).data;
    const listed = async () =>
      (
        (await http().get(base).set(asSuperadmin).expect(200)).body as Body<
          Method[]
        >
      ).data.find((m) => m.id === id);
    const payloadInDb = async () =>
      (
        await dataSource.query<{ qris_payload: string | null }[]>(
          'SELECT qris_payload FROM manual_payment_methods WHERE id = $1',
          [id],
        )
      )[0].qris_payload;
    const order = async (amount: number, extra: Record<string, unknown> = {}) =>
      (
        (
          await checkout({
            amount,
            target_user_id: String((targetId += 1)),
            manual_payment_method_id: id,
            ...extra,
          }).expect(201)
        ).body as Body<{
          transaction_id: string;
          gross_amount: string;
          unique_code: number | null;
          manual_payment: Snapshot;
        }>
      ).data;
    const statusOf = async (transactionId: string) =>
      (
        (
          await http()
            .get(`/api/v1/topup/transactions/${transactionId}`)
            .expect(200)
        ).body as Body<{ manual_payment: Snapshot }>
      ).data.manual_payment;
    const tag = (payload: string | null, wanted: string) =>
      parseTlv(payload ?? '').find(([t]) => t === wanted)?.[1];

    beforeAll(async () => {
      await http()
        .patch('/api/v1/admin/settings')
        .set(asSuperadmin)
        .send({ payment_mode: 'manual' })
        .expect(200);
      ({ id } = await create({ type: 'qris', name: 'QRIS Nominal' }));
    });

    afterAll(async () => {
      await http().delete(`${base}/${id}`).set(asSuperadmin).expect(200);
    });

    it('is off by default: the image is read, but checkout is as before', async () => {
      expect(await listed()).toMatchObject({
        qris_auto_amount: false,
        qris_merchant: null,
      });
      expect(await upload(await qrImage(fakeQris('TOKO SATU')))).toMatchObject({
        has_image: true,
        qris_auto_amount: false,
        qris_merchant: 'TOKO SATU',
      });
      await patch({ is_active: true }).expect(200);
      expect((await order(61000)).manual_payment).toMatchObject({
        image_url: expect.any(String) as string,
        qris_payload: null,
        qris_merchant: null,
      });
    });

    it('cannot be set when creating a method', async () => {
      await http()
        .post(base)
        .set(asSuperadmin)
        .send({ type: 'qris', name: 'QRIS', qris_auto_amount: true })
        .expect(400);
    });

    it('is superadmin-only', async () => {
      await http()
        .patch(`${base}/${id}`)
        .set(asAdmin)
        .send({ qris_auto_amount: true })
        .expect(403);
      expect((await listed())?.qris_auto_amount).toBe(false);
    });

    it('turns on for an image uploaded before the payload was stored', async () => {
      await dataSource.query(
        'UPDATE manual_payment_methods SET qris_payload = NULL WHERE id = $1',
        [id],
      );
      expect((await listed())?.qris_merchant).toBeNull();
      expect(await patched({ qris_auto_amount: true })).toMatchObject({
        qris_auto_amount: true,
        qris_merchant: 'TOKO SATU',
      });
      expect(await payloadInDb()).toBe(fakeQris('TOKO SATU'));

      // Same for the place of the QR, kept later than the payload.
      await dataSource.query(
        'UPDATE manual_payment_methods SET qris_frame = NULL WHERE id = $1',
        [id],
      );
      expect((await order(61500)).manual_payment).toMatchObject({
        qris_merchant: 'TOKO SATU',
        qris_frame: null,
      });
      await patch({ qris_auto_amount: true }).expect(200);
      const { qris_frame: frame } = (await order(61600)).manual_payment;
      expect(frame?.x).toBeCloseTo(frame?.y ?? 0, 2);
      expect((frame?.x ?? 0) + (frame?.size ?? 0) / 2).toBeCloseTo(0.5, 2);
    });

    it.each([
      ['with a unique code', 62000, {}, true],
      ['without a unique code', 63000, { without_unique_code: true }, false],
      ['from Rp 300.000', 310000, {}, false],
    ])(
      'fills in gross_amount for an order %s',
      async (_name, amount, extra, hasCode) => {
        const data = await order(amount, extra);
        expect(data.unique_code !== null).toBe(hasCode);
        const { qris_payload: payload, qris_merchant: merchant } =
          data.manual_payment;
        expect(merchant).toBe('TOKO SATU');
        expect(tag(payload, '54')).toBe(String(Number(data.gross_amount)));
        expect(tag(payload, '01')).toBe('12');
        expect(tag(payload, '63')).toBe(crc16((payload ?? '').slice(0, -4)));
        expect(await statusOf(data.transaction_id)).toEqual(
          data.manual_payment,
        );
      },
    );

    it('a new image: old orders keep their payload, new ones get the new merchant', async () => {
      const old = await order(64000);
      const oldFrame = old.manual_payment.qris_frame?.image_url ?? '';
      const image = await http().get(oldFrame).expect(200);
      expect(image.body).toEqual(await qrImage(fakeQris('TOKO SATU')));
      expect(await upload(await qrImage(fakeQris('TOKO DUA')))).toMatchObject({
        qris_auto_amount: true,
        qris_merchant: 'TOKO DUA',
      });
      const fresh = await order(64000);
      expect(tag(fresh.manual_payment.qris_payload, '59')).toBe('TOKO DUA');
      expect(await statusOf(old.transaction_id)).toEqual(old.manual_payment);
      expect(old.manual_payment.qris_merchant).toBe('TOKO SATU');
      // The old order's QR must not end up on the new merchant's image.
      await http().get(oldFrame).expect(404);
      await http().get(old.manual_payment.image_url).expect(200);
      await http()
        .get(fresh.manual_payment.qris_frame?.image_url ?? '')
        .expect(200);
    });

    it('a payload that cannot be filled in does not fail the checkout', async () => {
      await dataSource.query(
        `UPDATE manual_payment_methods SET qris_payload = '00020101021163040000' WHERE id = $1`,
        [id],
      );
      expect((await order(65000)).manual_payment).toMatchObject({
        qris_payload: null,
        qris_merchant: null,
      });
    });

    it('an unreadable image uploads fine but turns it off; turning it on is 400 and saves nothing', async () => {
      expect(await upload(PNG)).toMatchObject({
        has_image: true,
        is_active: true,
        qris_auto_amount: false,
        qris_merchant: null,
      });
      expect(await payloadInDb()).toBeNull();
      const res = await patch({
        qris_auto_amount: true,
        name: 'Tidak tersimpan',
      }).expect(400);
      expect((res.body as ErrorBody).code).toBe('QRIS_NOT_READABLE');
      expect(await listed()).toMatchObject({
        name: 'QRIS Nominal',
        qris_auto_amount: false,
      });
      expect((await order(66000)).manual_payment.qris_payload).toBeNull();
    });

    it('can be turned off again', async () => {
      await upload(await qrImage(fakeQris('TOKO TIGA')));
      await patch({ qris_auto_amount: true }).expect(200);
      expect(await patched({ qris_auto_amount: false })).toMatchObject({
        qris_auto_amount: false,
        qris_merchant: 'TOKO TIGA',
      });
      expect((await order(67000)).manual_payment.qris_payload).toBeNull();
    });

    it.each([null, 'true', 1])('rejects qris_auto_amount %p', async (value) => {
      await patch({ qris_auto_amount: value }).expect(400);
    });

    it('is for qris only', async () => {
      for (const other of [method.bank, method.ewallet]) {
        for (const value of [true, false]) {
          await patch({ qris_auto_amount: value }, other).expect(400);
        }
      }
    });

    it('a type change clears it, and coming back needs a new image', async () => {
      await patch({ qris_auto_amount: true }).expect(200);
      expect(await patched(bankFields)).toMatchObject({
        type: 'bank',
        qris_auto_amount: false,
        qris_merchant: null,
      });
      expect(await payloadInDb()).toBeNull();
      // The old image's bytes are still stored for old orders, but it is not this method's image.
      const res = await patch({
        type: 'qris',
        name: 'QRIS Nominal',
        is_active: false,
        qris_auto_amount: true,
      }).expect(400);
      expect((res.body as ErrorBody).code).toBe('QRIS_NOT_READABLE');
      expect((await listed())?.type).toBe('bank');
    });
  });
});
