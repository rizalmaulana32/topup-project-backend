import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { createHash } from 'crypto';
import request from 'supertest';
import { App } from 'supertest/types';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import {
  codeState,
  ManualCheckoutService,
} from '../src/manual-orders/manual-checkout.service';
import { NotificationsService } from '../src/notifications/notifications.service';
import { PROVIDER_TOP_UP_PORT } from '../src/provider/provider-top-up.port';
import { SettingsService } from '../src/settings/settings.service';

/**
 * Unique codes shown before checkout (POST /topup/manual-code). Run ONLY
 * with DB_NAME pointing at a throwaway database: this suite TRUNCATEs.
 */
describe('Manual code reservations (e2e)', () => {
  let app: INestApplication<App>;
  let dataSource: DataSource;
  let methodId: string;

  const provider = {
    checkId: jest.fn((_game: string, id: string) =>
      Promise.resolve({ username: `Player_${id}`, avatarUrl: null }),
    ),
    injectCoin: jest.fn(),
    getBalance: jest.fn(() => Promise.resolve(1_000_000)),
  };
  const notifier = {
    notifyManualOrderConfirmed: jest.fn(),
    notifyManualOrderHandled: jest.fn(),
    registerDevice: jest.fn(),
    unregisterDevice: jest.fn(),
  };

  let ipCounter = 0;
  /** A fresh client IP per call, so the per-IP throttles never interfere. */
  const ip = () => {
    ipCounter += 1;
    return `10.9.${Math.floor(ipCounter / 250)}.${(ipCounter % 250) + 1}`;
  };
  const http = () => request(app.getHttpServer());

  type Reserved = {
    unique_code: number | null;
    gross_amount: string;
    reservation_token: string | null;
    expires_at: string | null;
  };
  type Order = {
    transaction_id: string;
    unique_code: number | null;
    gross_amount: string;
    unique_code_changed?: boolean;
  };

  const reserve = (body: Record<string, unknown>, fromIp = ip()) =>
    http()
      .post('/api/v1/topup/manual-code')
      .set('CF-Connecting-IP', fromIp)
      .send(body);
  const reserved = async (body: Record<string, unknown>) =>
    ((await reserve(body).expect(200)).body as { data: Reserved }).data;
  const checkout = (body: Record<string, unknown>) =>
    http()
      .post('/api/v1/topup/checkout-manual')
      .set('CF-Connecting-IP', ip())
      .send({ manual_payment_method_id: methodId, ...body });
  const ordered = async (body: Record<string, unknown>) =>
    ((await checkout(body).expect(201)).body as { data: Order }).data;

  const row = async (token: string) =>
    (
      await dataSource.query<
        {
          id: string;
          target_user_id: string;
          amount: string;
          unique_code: number;
          expires_at: Date;
          used_at: Date | null;
          transaction_id: string | null;
        }[]
      >(`SELECT * FROM manual_code_reservations WHERE token_hash = $1`, [
        createHash('sha256').update(token).digest('hex'),
      ])
    )[0];
  /** Live filler orders on every code of amount except `free`, an hour old so they do not decide "last". */
  const fillCodes = (amount: number, free: number[]) =>
    dataSource.query(
      `INSERT INTO transactions (id, target_user_id, gross_amount, payment_status, provider_status, payment_method, unique_code, created_at)
       SELECT 'TRX-FILL-' || $1 || '-' || g, 'filler', $1::int + g, 'pending', 'pending', 'manual_qris', g, now() - interval '1 hour'
       FROM generate_series(1, 100) g WHERE g <> ALL($2::int[])`,
      [amount, free],
    );
  const next = (code: number) => (code % 100) + 1;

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
    await app.listen(0, '127.0.0.1');
    dataSource = moduleFixture.get(DataSource);

    await dataSource.query(
      'TRUNCATE TABLE manual_code_reservations, transactions, manual_payment_methods, platform_settings, coin_sends RESTART IDENTITY CASCADE',
    );
    await moduleFixture.get(SettingsService).get();
    await dataSource.query(
      `UPDATE platform_settings SET payment_mode = 'manual'`,
    );
    [{ id: methodId }] = await dataSource.query<{ id: string }[]>(
      `INSERT INTO manual_payment_methods (type, name, image, image_mime_type, is_active)
       VALUES ('qris', 'QRIS', '\\x89504e47'::bytea, 'image/png', true) RETURNING id`,
    );
  });

  afterAll(async () => {
    await app.close();
  });

  afterEach(() =>
    dataSource.query(`DELETE FROM transactions WHERE id LIKE 'TRX-FILL-%'`),
  );

  describe('reserving', () => {
    let tokenA: string;
    let codeN: number;

    it('same amount: A gets N, B gets N + 1; another amount still gets N', async () => {
      const a = await reserved({ amount: 100000, target_user_id: '3000001' });
      const b = await reserved({ amount: 100000, target_user_id: '3000002' });
      codeN = a.unique_code as number;
      tokenA = a.reservation_token as string;
      expect(codeN).toBe(1);
      expect(b.unique_code).toBe(next(codeN));
      // Showing a code does not move the sequence; only an order does.
      const other = await reserved({
        amount: 110000,
        target_user_id: '3000009',
      });
      expect(other.unique_code).toBe(codeN);
      expect(a.gross_amount).toBe((100000 + codeN).toFixed(2));
      expect(a.reservation_token).toMatch(/^[A-Za-z0-9_-]{43,}$/);
      const minutes =
        (new Date(a.expires_at as string).getTime() - Date.now()) / 60_000;
      expect(minutes).toBeGreaterThan(14.9);
      expect(minutes).toBeLessThanOrEqual(15);
      const stored = await row(tokenA);
      expect(stored).toMatchObject({
        target_user_id: '3000001',
        amount: '100000.00',
        unique_code: codeN,
        used_at: null,
        transaction_id: null,
      });
    });

    it('keeps the code for a live token and moves expires_at on', async () => {
      await dataSource.query(
        `UPDATE manual_code_reservations SET expires_at = now() + interval '5 minutes' WHERE id = $1`,
        [(await row(tokenA)).id],
      );
      const before = (await row(tokenA)).expires_at;
      const again = await reserved({
        amount: 100000,
        target_user_id: '3000001',
        reservation_token: tokenA,
      });
      expect(again.unique_code).toBe(codeN);
      expect(again.reservation_token).toBe(tokenA);
      expect(new Date(again.expires_at as string).getTime()).toBeGreaterThan(
        before.getTime() + 9 * 60_000,
      );
    });

    it('keeps the code for a new amount whose total is free', async () => {
      const moved = await reserved({
        amount: 150000,
        target_user_id: '3000001',
        reservation_token: tokenA,
      });
      expect(moved.unique_code).toBe(codeN);
      expect(moved.gross_amount).toBe((150000 + codeN).toFixed(2));
      expect((await row(tokenA)).amount).toBe('150000.00');
    });

    it('picks a new code when the new total is taken by another order', async () => {
      const c = await reserved({ amount: 120000, target_user_id: '3000003' });
      const codeC = c.unique_code as number;
      await dataSource.query(
        `INSERT INTO transactions (id, target_user_id, gross_amount, payment_status, provider_status, payment_method, unique_code, created_at)
         VALUES ('TRX-FILL-130000', 'filler', $1, 'pending', 'pending', 'manual_qris', $2, now() - interval '1 hour')`,
        [130000 + codeC, codeC],
      );
      const moved = await reserved({
        amount: 130000,
        target_user_id: '3000003',
        reservation_token: c.reservation_token,
      });
      expect(moved.unique_code).not.toBe(codeC);
      expect(moved.unique_code).toBe(next(codeC));
      expect(moved.reservation_token).toBe(c.reservation_token);
    });

    it('ignores a token of another ID and lets the old reservation of an ID go', async () => {
      const wrongId = await reserved({
        amount: 100000,
        target_user_id: '3000004',
        reservation_token: tokenA,
      });
      expect(wrongId.reservation_token).not.toBe(tokenA);
      expect((await row(tokenA)).target_user_id).toBe('3000001');

      const first = await reserved({
        amount: 40000,
        target_user_id: '3000005',
      });
      const second = await reserved({
        amount: 40000,
        target_user_id: '3000005',
      });
      expect(second.reservation_token).not.toBe(first.reservation_token);
      expect(await row(first.reservation_token as string)).toBeUndefined();
      const [{ n }] = await dataSource.query<{ n: number }[]>(
        `SELECT count(*)::int n FROM manual_code_reservations WHERE target_user_id = '3000005'`,
      );
      expect(n).toBe(1);
    });

    it('reserves nothing from Rp 300.000', async () => {
      const [{ n: before }] = await dataSource.query<{ n: number }[]>(
        `SELECT count(*)::int n FROM manual_code_reservations`,
      );
      const big = await reserved({ amount: 300000, target_user_id: '3000006' });
      expect(big).toEqual({
        unique_code: null,
        gross_amount: '300000.00',
        reservation_token: null,
        expires_at: null,
      });
      const [{ n: after }] = await dataSource.query<{ n: number }[]>(
        `SELECT count(*)::int n FROM manual_code_reservations`,
      );
      expect(after).toBe(before);
    });

    it('validates the body like checkout-custom', async () => {
      await reserve({ amount: 100, target_user_id: '3000007' }).expect(400);
      await reserve({ amount: 50000, target_user_id: '' }).expect(400);
      await reserve({ amount: 50000 }).expect(400);
      await reserve({
        amount: 50000,
        target_user_id: '3000007',
        manual_payment_method_id: methodId,
      }).expect(400);
    });

    it('throttles at 20 per 10 minutes per client IP', async () => {
      const sameIp = ip();
      for (let i = 0; i < 20; i += 1) {
        await reserve(
          { amount: 300000, target_user_id: '3000008' },
          sameIp,
        ).expect(200);
      }
      await reserve(
        { amount: 300000, target_user_id: '3000008' },
        sameIp,
      ).expect(429);
    });

    it('checkout with the token uses the reserved code and marks it used', async () => {
      const order = await ordered({
        amount: 150000,
        target_user_id: '3000001',
        reservation_token: tokenA,
      });
      expect(order.unique_code).toBe(codeN);
      expect(order.gross_amount).toBe((150000 + codeN).toFixed(2));
      expect(order.unique_code_changed).toBe(false);
      const used = await row(tokenA);
      expect(used.used_at).not.toBeNull();
      expect(used.transaction_id).toBe(order.transaction_id);
    });
  });

  describe('checkout', () => {
    const expire = (token: string) =>
      dataSource.query<unknown>(
        `UPDATE manual_code_reservations SET expires_at = now() - interval '1 second' WHERE token_hash = $1`,
        [createHash('sha256').update(token).digest('hex')],
      );

    it('an expired token whose total another customer took: another code, and says so', async () => {
      const d = await reserved({ amount: 41000, target_user_id: '3000101' });
      await expire(d.reservation_token as string);
      const taker = await reserved({
        amount: 41000,
        target_user_id: '3000110',
      });
      expect(taker.unique_code).toBe(d.unique_code);
      const order = await ordered({
        amount: 41000,
        target_user_id: '3000101',
        reservation_token: d.reservation_token,
      });
      expect(order.unique_code).toBe(next(d.unique_code as number));
      expect(order.unique_code_changed).toBe(true);
    });

    it('an expired token whose code is still next: the same code, not changed', async () => {
      const d = await reserved({ amount: 41500, target_user_id: '3000111' });
      await expire(d.reservation_token as string);
      const order = await ordered({
        amount: 41500,
        target_user_id: '3000111',
        reservation_token: d.reservation_token,
      });
      expect(order.unique_code).toBe(d.unique_code);
      expect(order.unique_code_changed).toBe(false);
    });

    it('a token of another ID: a code as without a token, changed, reservation not spent', async () => {
      const f = await reserved({ amount: 42500, target_user_id: '3000112' });
      const order = await ordered({
        amount: 42600,
        target_user_id: '3000113',
        reservation_token: f.reservation_token,
      });
      expect(order.unique_code_changed).toBe(true);
      // Not spent: it was not this ID's.
      expect((await row(f.reservation_token as string)).used_at).toBeNull();
    });

    it('another amount: the code picked as without a token; changed only if it differs', async () => {
      const e = await reserved({ amount: 42000, target_user_id: '3000102' });
      const order = await ordered({
        amount: 43000,
        target_user_id: '3000102',
        reservation_token: e.reservation_token,
      });
      // Nothing was ordered meanwhile, so the next code is still e's.
      expect(order.unique_code).toBe(e.unique_code);
      expect(order.unique_code_changed).toBe(false);
      // The reservation was spent on this order either way.
      expect((await row(e.reservation_token as string)).transaction_id).toBe(
        order.transaction_id,
      );
    });

    it('works without a token (old clients), without unique_code_changed', async () => {
      const order = await ordered({ amount: 44000, target_user_id: '3000103' });
      expect(order.unique_code).toEqual(expect.any(Number));
      expect(order).not.toHaveProperty('unique_code_changed');
    });

    it('a token-less checkout skips totals held by other customers', async () => {
      await fillCodes(45000, [10, 11]);
      const held = await reserved({ amount: 45000, target_user_id: '3000104' });
      const other = await ordered({ amount: 45000, target_user_id: '3000105' });
      expect([held.unique_code, other.unique_code].sort()).toEqual([10, 11]);
      const none = await checkout({ amount: 45000, target_user_id: '3000106' });
      expect(none.status).toBe(503);
      expect((none.body as { code: string }).code).toBe(
        'UNIQUE_CODE_EXHAUSTED',
      );
    });

    it('only an order moves the sequence, not a shown code', async () => {
      const a = await reserved({ amount: 46000, target_user_id: '3000107' });
      const b = await reserved({ amount: 47000, target_user_id: '3000108' });
      const k = a.unique_code as number;
      expect(b.unique_code).toBe(k);
      const plain = await ordered({ amount: 48000, target_user_id: '3000109' });
      expect(plain.unique_code).toBe(k);
      const fromA = await ordered({
        amount: 46000,
        target_user_id: '3000107',
        reservation_token: a.reservation_token,
      });
      expect(fromA.unique_code).toBe(k);
      expect(fromA.unique_code_changed).toBe(false);
      const after = await reserved({
        amount: 49000,
        target_user_id: '3000114',
      });
      expect(after.unique_code).toBe(next(k));
    });
  });

  describe('taken and last (codeState against Postgres)', () => {
    it('counts live reservations of others, not used, expired or the own one', async () => {
      const insert = (code: number, extra: string) =>
        dataSource.query<{ id: string }[]>(
          `INSERT INTO manual_code_reservations (target_user_id, amount, unique_code, token_hash, expires_at, used_at)
           VALUES ('state', 95000, $1, md5(random()::text) || md5(random()::text), ${extra}) RETURNING id`,
          [code],
        );
      await insert(3, `now() + interval '10 minutes', NULL`);
      await insert(4, `now() - interval '1 second', NULL`);
      await insert(5, `now() + interval '10 minutes', now()`);
      const [{ id: own }] = await insert(
        6,
        `now() + interval '10 minutes', NULL`,
      );
      // Another amount whose total falls in this range: 94990 + 17 = 95000 + 7.
      await dataSource.query(
        `INSERT INTO manual_code_reservations (target_user_id, amount, unique_code, token_hash, expires_at)
         VALUES ('state', 94990, 17, md5(random()::text) || md5(random()::text), now() + interval '10 minutes')`,
      );

      const state = await codeState(dataSource.manager, 95000, own);
      expect(state.taken.sort((x, y) => x - y)).toEqual([3, 7]);
      // Reservations never count for last: the newest manual order's code.
      const [{ unique_code: newest }] = await dataSource.query<
        { unique_code: number }[]
      >(
        `SELECT unique_code FROM transactions WHERE payment_method <> 'linkqu' AND unique_code IS NOT NULL ORDER BY created_at DESC LIMIT 1`,
      );
      expect(state.last).toBe(newest);
      expect(state.last).not.toBe(17);
      const withOwn = await codeState(dataSource.manager, 95000, undefined);
      expect(withOwn.taken.sort((x, y) => x - y)).toEqual([3, 6, 7]);
      await dataSource.query(
        `DELETE FROM manual_code_reservations WHERE target_user_id = 'state'`,
      );
    });

    it('a used or expired reservation no longer holds its total', async () => {
      await fillCodes(97000, [20, 21]);
      const used = await reserved({ amount: 97000, target_user_id: '3000201' });
      const expired = await reserved({
        amount: 97000,
        target_user_id: '3000202',
      });
      await dataSource.query(
        `UPDATE manual_code_reservations SET used_at = now() WHERE target_user_id = '3000201'`,
      );
      await dataSource.query(
        `UPDATE manual_code_reservations SET expires_at = now() - interval '1 second' WHERE target_user_id = '3000202'`,
      );
      const codes = [];
      for (const id of ['3000203', '3000204']) {
        codes.push(
          (await reserved({ amount: 97000, target_user_id: id })).unique_code,
        );
      }
      expect(codes.sort()).toEqual(
        [used.unique_code, expired.unique_code].sort(),
      );
    });

    it('the cron deletes reservations expired more than a day ago', async () => {
      const old = await reserved({ amount: 48000, target_user_id: '3000205' });
      const recent = await reserved({
        amount: 48000,
        target_user_id: '3000206',
      });
      await dataSource.query(
        `UPDATE manual_code_reservations SET expires_at = now() - interval '25 hours' WHERE target_user_id = '3000205'`,
      );
      await dataSource.query(
        `UPDATE manual_code_reservations SET expires_at = now() - interval '23 hours' WHERE target_user_id = '3000206'`,
      );
      await app.get(ManualCheckoutService).expireStaleOrders();
      expect(await row(old.reservation_token as string)).toBeUndefined();
      expect(await row(recent.reservation_token as string)).toBeDefined();
    });
  });

  describe('races', () => {
    it('20 parallel reservations of one amount get 20 different codes', async () => {
      const results = await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          reserve({ amount: 60000, target_user_id: `31000${i}` }),
        ),
      );
      expect(results.map((r) => r.status)).toEqual(Array(20).fill(200));
      const codes = results.map(
        (r) => (r.body as { data: Reserved }).data.unique_code,
      );
      expect(new Set(codes).size).toBe(20);
    });

    it('parallel reservations and token-less checkouts never share a total', async () => {
      const results = await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          i % 2
            ? reserve({ amount: 61000, target_user_id: `32000${i}` })
            : checkout({ amount: 61000, target_user_id: `32000${i}` }),
        ),
      );
      expect(results.map((r) => r.status).sort()).toEqual([
        ...Array<number>(10).fill(200),
        ...Array<number>(10).fill(201),
      ]);
      const totals = results.map(
        (r) => (r.body as { data: { gross_amount: string } }).data.gross_amount,
      );
      expect(new Set(totals).size).toBe(20);
    });

    it('100 held codes of one amount: the next reservation and checkout get 503', async () => {
      const results = await Promise.all(
        Array.from({ length: 100 }, (_, i) =>
          reserve({ amount: 62000, target_user_id: `33000${i}` }),
        ),
      );
      expect(results.every((r) => r.status === 200)).toBe(true);
      const codes = results.map(
        (r) => (r.body as { data: Reserved }).data.unique_code,
      );
      expect(new Set(codes).size).toBe(100);
      const full = await reserve({ amount: 62000, target_user_id: '3300100' });
      expect(full.status).toBe(503);
      expect((full.body as { code: string }).code).toBe(
        'UNIQUE_CODE_EXHAUSTED',
      );
      const order = await checkout({
        amount: 62000,
        target_user_id: '3300101',
      });
      expect(order.status).toBe(503);
    });
  });
});
