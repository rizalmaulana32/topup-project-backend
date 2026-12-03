import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import * as bcrypt from 'bcrypt';
import request from 'supertest';
import { App } from 'supertest/types';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import { jakartaMidnight } from '../src/common/utils/list-query.util';

/**
 * GET /admin/transactions/top-users. Rows are seeded by SQL at times relative
 * to now (WIB). Run ONLY with DB_NAME pointing at a throwaway database: this
 * suite TRUNCATEs.
 */
describe('Admin top users (e2e)', () => {
  let app: INestApplication<App>;
  let db: DataSource;
  let token: string;

  const TRUNCATE =
    'TRUNCATE TABLE coin_sends, manual_topup_sends, manual_topups, commission_logs, transactions, users RESTART IDENTITY CASCADE';
  const http = () => request(app.getHttpServer());
  const DAY = 86_400_000;
  const HOUR = 3_600_000;

  const today = new Date(Date.now() + 7 * HOUR).toISOString().slice(0, 10);
  const firstOfMonth = `${today.slice(0, 8)}01`;
  const isFirst = today === firstOfMonth;
  const todayStart = jakartaMidnight(today).getTime();
  const monthStart = jakartaMidnight(firstOfMonth).getTime();
  // Halfway through today so far: always today in WIB, always before now.
  const todayAt = () => new Date((todayStart + Date.now()) / 2);
  // Earlier this month but not today (on the 1st there is no such day: today).
  const earlyMonth = () =>
    isFirst ? todayAt() : new Date(monthStart + 12 * HOUR);
  const lastMonthNoon = new Date(monthStart - 10 * DAY + 12 * HOUR);
  const lastMonthDay = new Date(lastMonthNoon.getTime() + 7 * HOUR)
    .toISOString()
    .slice(0, 10);

  const A = '7770001';
  const B = '7770002';
  const C = '7770003';
  const D = '7770004';
  const E = '7770005';
  const F = '7770006';
  const G = '7770007';

  async function send(
    id: string,
    source: string,
    coin: number,
    at: Date,
    status = 'success',
  ) {
    await db.query(
      `INSERT INTO coin_sends (target_user_id, coin, status, source, created_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [id, coin, status, source, at],
    );
  }
  /** A paid LinkQu checkout and its coin send. */
  async function order(id: string, trx: string, gross: number, at: Date) {
    await db.query(
      `INSERT INTO transactions (id, target_user_id, gross_amount, coin_amount, payment_status, provider_status, payment_method, paid_at, created_at)
       VALUES ($1, $2, $3, $3, 'paid', 'success', 'linkqu', $4, $4::timestamptz)`,
      [trx, id, gross, at],
    );
    await send(id, 'custom-amount', gross, at);
  }
  async function manualTopup(
    id: string,
    mtu: string,
    coin: number,
    at: Date,
    name: string,
  ) {
    await db.query(
      `INSERT INTO manual_topups (id, momo_user_id, customer_name, total_amount, amount_per_send, amount_sent, status, created_by, created_at)
       VALUES ($1, $2, $3, $4, $4, $4, 'completed', 1, $5::timestamptz)`,
      [mtu, id, name, coin, at],
    );
    await send(id, 'MANUAL_TOPUP', coin, at);
  }

  type Item = {
    rank: number;
    target_user_id: string;
    target_username: string | null;
    customer_name: string | null;
    coin_total: number;
    send_count: number;
    by_source: Record<string, { count: number; coin: number }>;
    paid_amount: number;
    paid_count: number;
    last_sent_at: string;
  };
  type Page = {
    period: string;
    date_from: string | null;
    date_to: string;
    total: number;
    limit: number;
    offset: number;
    items: Item[];
  };
  const top = async (query: Record<string, string | number> = {}) =>
    (
      (
        await http()
          .get('/api/v1/admin/transactions/top-users')
          .query(query)
          .set('Authorization', `Bearer ${token}`)
          .expect(200)
      ).body as { data: Page }
    ).data;
  /** [id, coin_total, send_count] per item. */
  const rows = (p: Page) =>
    p.items.map((i) => [i.target_user_id, i.coin_total, i.send_count]);

  let latestC: Date;

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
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
    db = moduleFixture.get(DataSource);
    await db.query(TRUNCATE);

    await db.query(
      `INSERT INTO users (name, email, password_hash, role, status)
       VALUES ('Root', 'top-root.e2e@example.com', $1, 'superadmin', 'active')`,
      [await bcrypt.hash('root-password', 4)],
    );
    token = (
      (
        await http()
          .post('/api/v1/auth/login')
          .send({
            email: 'top-root.e2e@example.com',
            password: 'root-password',
          })
          .expect(201)
      ).body as { data: { access_token: string } }
    ).data.access_token;

    // A: big manual top-up last month + a small order today.
    await manualTopup(A, 'MTU-TOP-A', 100000, lastMonthNoon, 'Alpha');
    await order(A, 'TRX-TOP-A1', 5000, todayAt());
    // B: admin transfer earlier this month + manual top-up today.
    await send(B, 'ADMIN_MANUAL_TRANSFER', 60000, earlyMonth());
    await manualTopup(B, 'MTU-TOP-B', 40000, todayAt(), 'Beta');
    // C: two orders today (50000 in 2 sends); D: one transfer of 50000 today
    // (same coin, fewer sends -> after C); E: one order of 50000 last month
    // (ties D exactly -> after D by ID).
    await order(C, 'TRX-TOP-C1', 30000, todayAt());
    latestC = todayAt();
    await order(C, 'TRX-TOP-C2', 20000, latestC);
    await send(D, 'ADMIN_MANUAL_TRANSFER', 50000, todayAt());
    await order(E, 'TRX-TOP-E1', 50000, lastMonthNoon);
    // F: only rejected/unknown/pending sends -> never listed.
    await send(F, 'custom-amount', 999999, todayAt(), 'rejected');
    await send(F, 'custom-amount', 888888, todayAt(), 'unknown');
    await send(F, 'MANUAL_TOPUP', 777777, todayAt(), 'pending');
    // G: 1000 today; its rejected 500000 must not lift it.
    await send(G, 'custom-amount', 1000, todayAt());
    await send(G, 'ADMIN_MANUAL_TRANSFER', 500000, todayAt(), 'rejected');
  });

  afterAll(async () => {
    await db.query(TRUNCATE);
    await app.close();
  });

  it('all (default): ranked by coins, ties by send count then ID, rejected not counted', async () => {
    const p = await top();
    expect(p).toMatchObject({
      period: 'all',
      date_from: null,
      date_to: today,
      total: 6,
      limit: 20,
      offset: 0,
    });
    expect(rows(p)).toEqual([
      [A, 105000, 2],
      [B, 100000, 2],
      [C, 50000, 2],
      [D, 50000, 1],
      [E, 50000, 1],
      [G, 1000, 1],
    ]);
    expect(p.items.map((i) => i.rank)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(p.items[0]).toMatchObject({
      customer_name: 'Alpha',
      by_source: {
        order: { count: 1, coin: 5000 },
        manual_topup: { count: 1, coin: 100000 },
        admin_transfer: { count: 0, coin: 0 },
      },
      paid_amount: 5000,
      paid_count: 1,
    });
    expect(p.items[0]).toHaveProperty('target_username');
    expect(p.items[1]).toMatchObject({
      customer_name: 'Beta',
      by_source: {
        order: { count: 0, coin: 0 },
        manual_topup: { count: 1, coin: 40000 },
        admin_transfer: { count: 1, coin: 60000 },
      },
      paid_amount: 0,
    });
    const c = p.items[2];
    expect(c).toMatchObject({
      customer_name: null,
      paid_amount: 50000,
      paid_count: 2,
    });
    expect(new Date(c.last_sent_at).getTime()).toBe(latestC.getTime());
    expect(p.items[4]).toMatchObject({ paid_amount: 50000, paid_count: 1 });
  });

  it('today: only today, A falls to its 5000 order', async () => {
    const p = await top({ period: 'today' });
    const expected = [
      [C, 50000, 2],
      [D, 50000, 1],
      [B, 40000, 1],
      [A, 5000, 1],
      [G, 1000, 1],
    ];
    // On the 1st, B's "earlier this month" transfer happened today as well.
    if (isFirst)
      expected.splice(0, 3, [B, 100000, 2], [C, 50000, 2], [D, 50000, 1]);
    expect(p).toMatchObject({ date_from: today, date_to: today, total: 5 });
    expect(rows(p)).toEqual(expected);
    expect(p.items.find((i) => i.target_user_id === A)).toMatchObject({
      paid_amount: 5000,
      paid_count: 1,
      by_source: { manual_topup: { count: 0, coin: 0 } },
    });
  });

  it('month: from the 1st, last month left out', async () => {
    const p = await top({ period: 'month' });
    expect(p).toMatchObject({
      date_from: firstOfMonth,
      date_to: today,
      total: 5,
    });
    expect(rows(p)).toEqual([
      [B, 100000, 2],
      [C, 50000, 2],
      [D, 50000, 1],
      [A, 5000, 1],
      [G, 1000, 1],
    ]);
  });

  it('custom: only the day last month', async () => {
    const p = await top({
      period: 'custom',
      date_from: lastMonthDay,
      date_to: lastMonthDay,
    });
    expect(p).toMatchObject({
      date_from: lastMonthDay,
      date_to: lastMonthDay,
      total: 2,
    });
    expect(rows(p)).toEqual([
      [A, 100000, 1],
      [E, 50000, 1],
    ]);
    expect(p.items[0]).toMatchObject({ paid_amount: 0, paid_count: 0 });
    expect(p.items[1]).toMatchObject({ paid_amount: 50000, paid_count: 1 });
  });

  it('pages 1+2+3 cover everyone once, ties included; past the end is empty', async () => {
    const pages = [
      await top({ limit: 2, offset: 0 }),
      await top({ limit: 2, offset: 2 }),
      await top({ limit: 2, offset: 4 }),
    ];
    expect(pages.map((p) => p.total)).toEqual([6, 6, 6]);
    expect(pages.map((p) => p.items.map((i) => i.target_user_id))).toEqual([
      [A, B],
      [C, D],
      [E, G],
    ]);
    expect(pages.flatMap((p) => p.items.map((i) => i.rank))).toEqual([
      1, 2, 3, 4, 5, 6,
    ]);
    // Same answer on a repeat: the order is stable.
    expect(
      (await top({ limit: 2, offset: 2 })).items.map((i) => i.target_user_id),
    ).toEqual([C, D]);

    const past = await top({ limit: 2, offset: 6 });
    expect(past).toMatchObject({ total: 6, offset: 6, items: [] });
    expect((await top({ offset: 100 })).items).toEqual([]);
  });

  it.each([
    ['custom without dates', { period: 'custom' }],
    ['custom with only date_to', { period: 'custom', date_to: today }],
    ['dates with period=all', { date_from: today, date_to: today }],
    [
      'dates with period=today',
      { period: 'today', date_from: today, date_to: today },
    ],
    ['a week period (not offered here)', { period: 'week' }],
    ['limit 101', { limit: 101 }],
    ['limit 0', { limit: 0 }],
    ['a negative offset', { offset: -1 }],
    ['an unknown parameter', { target_user_id: A }],
    [
      'a reversed range',
      { period: 'custom', date_from: today, date_to: lastMonthDay },
    ],
  ])('400 for %s', async (_, query) => {
    await http()
      .get('/api/v1/admin/transactions/top-users')
      .query(query)
      .set('Authorization', `Bearer ${token}`)
      .expect(400);
  });

  it('401 without a token', async () => {
    await http().get('/api/v1/admin/transactions/top-users').expect(401);
  });
});
