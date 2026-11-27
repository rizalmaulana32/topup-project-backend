import {
  BadRequestException,
  INestApplication,
  ValidationPipe,
} from '@nestjs/common';
import { createHash } from 'crypto';
import * as ExcelJS from 'exceljs';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Test, TestingModule } from '@nestjs/testing';
import * as bcrypt from 'bcrypt';
import request from 'supertest';
import { App } from 'supertest/types';
import { DataSource, FindOneOptions, Repository } from 'typeorm';
import { AppModule } from '../src/app.module';
import { AdminProfile } from '../src/manual-topup/entities/admin-profile.entity';
import { ManualCheckoutService } from '../src/manual-orders/manual-checkout.service';
import { NotificationsService } from '../src/notifications/notifications.service';
import { TopupService } from '../src/topup/topup.service';
import { TransactionsService } from '../src/transactions/transactions.service';
import { Transaction } from '../src/transactions/entities/transaction.entity';
import {
  InjectCoinParams,
  InjectCoinResult,
  PROVIDER_TOP_UP_PORT,
} from '../src/provider/provider-top-up.port';
import { User, UserRole, UserStatus } from '../src/users/entities/user.entity';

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
  const notifier = { notifyManualOrderConfirmed: jest.fn() };

  /** A fresh client IP per call, so the per-IP throttles never interfere. */
  let ipCounter = 0;
  const ip = () => {
    ipCounter += 1;
    return `10.${Math.floor(ipCounter / 65000)}.${Math.floor(ipCounter / 250) % 250}.${(ipCounter % 250) + 1}`;
  };

  const http = () => request(app.getHttpServer());
  const asSuperadmin = { Authorization: '' };
  const asAdmin = { Authorization: '' };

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
      'TRUNCATE TABLE manual_topup_sends, manual_topups, admin_profiles, commission_withdrawals, commission_logs, transactions, affiliator_profiles, platform_withdrawals, platform_revenue_logs, platform_settings, coin_sends, device_tokens, users, products RESTART IDENTITY CASCADE',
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

    superadminToken = await login(superadmin.email, 'secret-password');
    adminToken = await login(admin.email, 'secret-password');
    asSuperadmin.Authorization = `Bearer ${superadminToken}`;
    asAdmin.Authorization = `Bearer ${adminToken}`;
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
  });

  afterAll(async () => {
    await app.close();
  });

  describe('settings', () => {
    /** 400 from the field's own validation, not from whitelisting an unknown field. */
    const expectFieldError = (body: unknown, fragment: string) => {
      const messages = JSON.stringify((body as { message: unknown }).message);
      expect(messages).not.toContain('should not exist');
      expect(messages).toContain(fragment);
    };

    const account = (n: number) => ({
      bank_name: `Bank ${n}`,
      account_number: `12345${n}`,
      account_holder: `PT Contoh ${n}`,
    });

    it('rejects more than 5 bank accounts', async () => {
      await http()
        .patch('/api/v1/admin/settings')
        .set(asSuperadmin)
        .send({ manual_bank_accounts: [1, 2, 3, 4, 5, 6].map(account) })
        .expect(400)
        .then((res) => expectFieldError(res.body, 'no more than 5'));
    });

    it('rejects an account number with non-digits', async () => {
      await http()
        .patch('/api/v1/admin/settings')
        .set(asSuperadmin)
        .send({
          manual_bank_accounts: [{ ...account(1), account_number: '12a' }],
        })
        .expect(400)
        .then((res) => expectFieldError(res.body, 'account_number'));
    });

    it('rejects an account with a missing field', async () => {
      await http()
        .patch('/api/v1/admin/settings')
        .set(asSuperadmin)
        .send({
          manual_bank_accounts: [
            { bank_name: 'BCA', account_number: '1', account_holder: '' },
          ],
        })
        .expect(400)
        .then((res) => expectFieldError(res.body, 'account_holder'));
    });

    it('rejects null instead of a list with 400', async () => {
      await http()
        .patch('/api/v1/admin/settings')
        .set(asSuperadmin)
        .send({ manual_bank_accounts: null })
        .expect(400)
        .then((res) => expectFieldError(res.body, 'manual_bank_accounts'));
    });

    it('stores the list as given and offers manual transfer', async () => {
      const accounts = [account(1), account(2)];
      const patched = await http()
        .patch('/api/v1/admin/settings')
        .set(asSuperadmin)
        .send({ manual_bank_accounts: accounts })
        .expect(200);
      expect(
        (patched.body as { data: { manual_bank_accounts: unknown } }).data
          .manual_bank_accounts,
      ).toEqual(accounts);

      const settings = await http()
        .get('/api/v1/admin/settings')
        .set(asSuperadmin)
        .expect(200);
      expect(
        (settings.body as { data: { manual_bank_accounts: unknown } }).data
          .manual_bank_accounts,
      ).toEqual(accounts);

      const config = await http().get('/api/v1/topup/config').expect(200);
      expect(
        (config.body as { data: Record<string, unknown> }).data,
      ).toMatchObject({
        manual_transfer_enabled: true,
        manual_bank_accounts: accounts,
        manual_order_expiry_minutes: 10,
      });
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
      .send({ payment_method: 'manual_qris', ...body });

  /** Fills codes 1..500 of `amount` with live filler orders, except `free`. */
  const fillCodes = (amount: number, free: number[]) =>
    dataSource.query(
      `INSERT INTO transactions (id, target_user_id, gross_amount, payment_status, provider_status, payment_method, unique_code)
       SELECT 'TRX-FILL-' || $1 || '-' || g, 'filler', $1::int + g, 'pending', 'pending', 'manual_qris', g
       FROM generate_series(1, 500) g WHERE g <> ALL($2::int[])`,
      [amount, free],
    );
  const dropFillers = () =>
    dataSource.query(`DELETE FROM transactions WHERE id LIKE 'TRX-FILL-%'`);

  describe('checkout-manual', () => {
    beforeAll(async () => {
      await http()
        .post('/api/v1/admin/settings/manual-qris')
        .set(asSuperadmin)
        .attach('file', PNG, 'qris.png')
        .expect(201);
      await http()
        .patch('/api/v1/admin/settings')
        .set(asSuperadmin)
        .send({
          manual_qris_enabled: true,
          custom_amount_extra_coin_enabled: true,
        })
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
      expect(code).toBeLessThanOrEqual(500);
      expect(data).toEqual({
        transaction_id: expect.stringMatching(/^TRX-\d{8}-\d{4}$/) as string,
        payment_token: expect.stringMatching(/^[A-Za-z0-9_-]{43,}$/) as string,
        payment_method: 'manual_qris',
        amount: '50000.00',
        unique_code: code,
        gross_amount: (50000 + code).toFixed(2),
        // No tiers, margin 0, and no 0.7% extra even though it is switched on.
        coin_amount: (50000 + code).toFixed(2),
        bonus_coin: '0.00',
        expires_at: expect.any(String) as string,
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

    it('rejects a disabled method with 400 MANUAL_METHOD_DISABLED', async () => {
      await http()
        .patch('/api/v1/admin/settings')
        .set(asSuperadmin)
        .send({ manual_bank_accounts: [] })
        .expect(200);
      const res = await checkout({
        amount: 50000,
        target_user_id: '2000002',
        payment_method: 'manual_transfer',
      }).expect(400);
      expect((res.body as ErrorBody).code).toBe('MANUAL_METHOD_DISABLED');
      await http()
        .patch('/api/v1/admin/settings')
        .set(asSuperadmin)
        .send({
          manual_bank_accounts: [
            {
              bank_name: 'BCA',
              account_number: '1234567890',
              account_holder: 'PT Contoh',
            },
          ],
        })
        .expect(200);
    });

    it('lets only one of two concurrent checkouts take the last free total', async () => {
      await fillCodes(70000, [500]);
      // Hold the winning INSERT open for 0.5 s: without the checkout lock the
      // other request reads the same free code meanwhile and takes it too.
      await dataSource.query(`
        CREATE OR REPLACE FUNCTION e2e_slow_insert() RETURNS trigger AS $$
        BEGIN
          IF NEW.gross_amount = 70500 THEN PERFORM pg_sleep(0.5); END IF;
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
      expect((ok.body as Body).data.gross_amount).toBe('70500.00');
      expect((full.body as ErrorBody).code).toBe('UNIQUE_CODE_EXHAUSTED');
    });

    it('treats expired orders younger than 24h as taken, older ones as free', async () => {
      await fillCodes(80000, []);
      await dataSource.query(
        `UPDATE transactions SET payment_status = 'expired', created_at = now() - interval '23 hours' WHERE id = 'TRX-FILL-80000-499'`,
      );
      await dataSource.query(
        `UPDATE transactions SET payment_status = 'expired', created_at = now() - interval '25 hours' WHERE id = 'TRX-FILL-80000-1'`,
      );
      await dataSource.query(
        `UPDATE transactions SET payment_status = 'rejected' WHERE id = 'TRX-FILL-80000-250'`,
      );
      const codes: number[] = [];
      for (const id of ['2000005', '2000006']) {
        const res = await checkout({
          amount: 80000,
          target_user_id: id,
        }).expect(201);
        codes.push((res.body as Body).data.unique_code as number);
      }
      expect(codes.sort((x, y) => x - y)).toEqual([1, 250]);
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
    'can_approve',
    'can_reject',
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
        expired: [ids.stale, ids.expired23h].sort(),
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
          expired: 2,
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
      });
      const [stale] = (await list('?tab=expired')).items.filter(
        (i) => i.id === ids.stale,
      );
      expect(stale).toMatchObject({
        payment_status: 'expired',
        handled_by: null,
        can_approve: true,
        can_reject: true,
      });
    });

    it('mine=true lists only what the caller handled, and counts follow', async () => {
      const mine = await list('?tab=rejected&mine=true', asAdmin);
      expect(mine.items.map((i) => i.id)).toEqual([ids.rejected]);
      expect(mine.counts).toEqual({
        awaiting_confirmation: 0,
        awaiting_payment: 0,
        expired: 0,
        paid: 0,
        rejected: 1,
      });
      const superMine = await list('?tab=paid&mine=true');
      expect(superMine.items.map((i) => i.id)).toEqual([ids.paid]);
      expect(superMine.counts.rejected).toBe(0);
      expect((await list('?tab=rejected&mine=false', asAdmin)).total).toBe(1);
    });

    it('shows one order, and 404 for a LinkQu transaction or a cancelled order', async () => {
      const res = await http()
        .get(`/api/v1/admin/manual-orders/${ids.confirmedOld}`)
        .set(asAdmin)
        .expect(200);
      expect((res.body as Body).data).toMatchObject({
        id: ids.confirmedOld,
        manual_status: 'awaiting_confirmation',
        can_approve: true,
      });
      await http()
        .get(`/api/v1/admin/manual-orders/${ids.cancelled}`)
        .set(asAdmin)
        .expect(404);
      await http()
        .get('/api/v1/admin/manual-orders/TRX-LINKQU-E2E')
        .set(asAdmin)
        .expect(404);
    });

    it('rejects a deleted admin with 403 ADMIN_INACTIVE and other roles with 403', async () => {
      const users = dataSource.getRepository(User);
      const passwordHash = await bcrypt.hash('secret-password', 4);
      const gone = await users.save(
        users.create({
          name: 'Gone Admin',
          email: 'gone.manual-order.e2e@example.com',
          passwordHash,
          role: UserRole.ADMIN,
          status: UserStatus.ACTIVE,
        }),
      );
      await dataSource.getRepository(AdminProfile).save({
        userId: gone.id,
        coinLimit: '0.00',
        totalCoinSent: '0.00',
        createdBy: adminUserId,
      });
      const goneToken = await login(gone.email, 'secret-password');
      await dataSource.query(
        `UPDATE users SET status = 'inactive' WHERE id = $1`,
        [gone.id],
      );
      await dataSource.query(
        `UPDATE admin_profiles SET deleted_at = now() WHERE user_id = $1`,
        [gone.id],
      );
      const res = await http()
        .get('/api/v1/admin/manual-orders')
        .set('Authorization', `Bearer ${goneToken}`)
        .expect(403);
      expect((res.body as ErrorBody).code).toBe('ADMIN_INACTIVE');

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
  });

  describe('approve / reject', () => {
    let superadminId: string;
    let seq = 0;
    /** A fresh confirmed order (unless confirmed: false). */
    const order = async (opts: { confirmed?: boolean } = {}) => {
      seq += 1;
      const created = await newOrder(`5000${String(seq).padStart(3, '0')}`);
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
    const budget = async () =>
      (
        await dataSource.query<
          { coin_limit: string; total_coin_sent: string }[]
        >(
          `SELECT coin_limit, total_coin_sent FROM admin_profiles WHERE user_id = $1`,
          [adminUserId],
        )
      )[0];
    const setBudget = (limit: number) =>
      dataSource.query(
        `UPDATE admin_profiles SET coin_limit = $2, total_coin_sent = 0 WHERE user_id = $1`,
        [adminUserId, limit],
      );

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
      const [a, r] = await Promise.all([approve(o.id), reject(o.id, asAdmin)]);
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

    it('admin with too little coin_limit gets 400 INSUFFICIENT_COIN_LIMIT and nothing changes', async () => {
      await setBudget(1000);
      const o = await order();
      const res = await approve(o.id, asAdmin).expect(400);
      const body = res.body as ErrorBody;
      expect(body.code).toBe('INSUFFICIENT_COIN_LIMIT');
      expect(body.data).toEqual({
        coin_limit: '1000.00',
        needed: o.coin.toFixed(2),
      });
      expect(await row(o.id)).toMatchObject({
        payment_status: 'pending',
        handled_by: null,
        paid_at: null,
      });
      expect(await budget()).toEqual({
        coin_limit: '1000.00',
        total_coin_sent: '0.00',
      });
      expect(injectCoin).not.toHaveBeenCalled();
    });

    it('admin approve deducts coin_limit and adds total_coin_sent', async () => {
      await setBudget(100000);
      const o = await order();
      const res = await approve(o.id, asAdmin).expect(201);
      expect((res.body as Body).data).toMatchObject({
        payment_status: 'paid',
        provider_status: 'success',
        handled_by: { id: adminUserId, name: 'Admin Budi' },
      });
      expect(await budget()).toEqual({
        coin_limit: (100000 - o.coin).toFixed(2),
        total_coin_sent: o.coin.toFixed(2),
      });
    });

    it('superadmin approves an unconfirmed order without touching any coin_limit', async () => {
      await setBudget(100000);
      const o = await order({ confirmed: false });
      await approve(o.id).expect(201);
      expect(await budget()).toEqual({
        coin_limit: '100000.00',
        total_coin_sent: '0.00',
      });
    });

    it('a definite rejection restores status, handler and coin_limit', async () => {
      await setBudget(100000);
      const o = await order();
      const before = await row(o.id);
      injectCoin.mockResolvedValueOnce({
        success: false,
        rejected: true,
        response: 'user banned',
      });
      const res = await approve(o.id, asAdmin).expect(502);
      expect((res.body as ErrorBody).code).toBe('COIN_SEND_REJECTED');
      expect(await row(o.id)).toMatchObject({
        payment_status: 'pending',
        provider_status: 'pending',
        handled_by: null,
        handled_at: null,
        paid_at: null,
        customer_confirmed_at: before.customer_confirmed_at,
      });
      expect(await budget()).toEqual({
        coin_limit: '100000.00',
        total_coin_sent: '0.00',
      });
      // And it can be tried again.
      await approve(o.id, asAdmin).expect(201);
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

    it('an unknown outcome stays paid/failed and keeps the limit spent', async () => {
      await setBudget(100000);
      const o = await order();
      injectCoin.mockResolvedValueOnce({ success: false, response: 'timeout' });
      const res = await approve(o.id, asAdmin).expect(502);
      const body = res.body as ErrorBody;
      expect(body.code).toBe('COIN_SEND_UNKNOWN');
      expect(body.message).toBe(
        'Cek Riwayat Kirim Koin sebelum mengirim ulang.',
      );
      expect(await row(o.id)).toMatchObject({
        payment_status: 'paid',
        provider_status: 'failed',
        handled_by: adminUserId,
      });
      expect(await budget()).toEqual({
        coin_limit: (100000 - o.coin).toFixed(2),
        total_coin_sent: '0.00',
      });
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
        asAdmin,
        'Transfer tidak ditemukan',
      ).expect(201);
      expect((res.body as Body).data).toMatchObject({
        payment_status: 'rejected',
        manual_status: 'rejected',
        reject_reason: 'Transfer tidak ditemukan',
        handled_by: { id: adminUserId, name: 'Admin Budi' },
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

    it('refuses an expired order older than 24 hours', async () => {
      const o = await order({ confirmed: false });
      await ageOrder(o.id, '25 hours');
      const a = await approve(o.id).expect(409);
      expect((a.body as ErrorBody).code).toBe('ORDER_NOT_APPROVABLE');
      const r = await reject(o.id).expect(409);
      expect((r.body as ErrorBody).code).toBe('ORDER_NOT_REJECTABLE');
    });

    it('answers ORDER_ALREADY_HANDLED for an order already paid or rejected', async () => {
      const paid = await order();
      await approve(paid.id).expect(201);
      const r = await reject(paid.id, asAdmin).expect(409);
      expect((r.body as ErrorBody).code).toBe('ORDER_ALREADY_HANDLED');

      const rejected = await order();
      await reject(rejected.id).expect(201);
      const a = await approve(rejected.id, asAdmin).expect(409);
      expect(a.body as ErrorBody).toMatchObject({
        code: 'ORDER_ALREADY_HANDLED',
        data: {
          handled_by: { id: superadminId, name: 'Root' },
          manual_status: 'rejected',
        },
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
});
