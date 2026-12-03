import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import * as bcrypt from 'bcrypt';
import request from 'supertest';
import { App } from 'supertest/types';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import { jakartaMidnight } from '../src/common/utils/list-query.util';

/**
 * GET /admin/transactions/user-summary. Rows are seeded by SQL at times
 * relative to now (WIB). Run ONLY with DB_NAME pointing at a throwaway
 * database: this suite TRUNCATEs.
 */
describe('Admin user summary (e2e)', () => {
  let app: INestApplication<App>;
  let db: DataSource;
  let token: string;

  const ID = '8880001';
  const EMPTY_ID = '8880002';
  const TRUNCATE =
    'TRUNCATE TABLE coin_sends, manual_topup_sends, manual_topups, commission_logs, transactions, users RESTART IDENTITY CASCADE';
  const http = () => request(app.getHttpServer());

  const DAY = 86_400_000;
  const today = new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 10);
  const todayStart = jakartaMidnight(today).getTime();
  const isMonday = new Date(today).getUTCDay() === 1;
  const tenDaysAgo = new Date(Date.parse(today) - 10 * DAY)
    .toISOString()
    .slice(0, 10);
  // Halfway through today so far: always today in WIB, always before now.
  const todayAt = () => new Date((todayStart + Date.now()) / 2);
  const yesterdayNoon = new Date(todayStart - 12 * 3_600_000);
  const tenDaysAgoNoon = new Date(todayStart - 10 * DAY + 12 * 3_600_000);
  // Beyond custom's 366-day limit: only period=all reaches it.
  const longAgoNoon = new Date(todayStart - 500 * DAY + 12 * 3_600_000);

  async function send(
    source: string,
    coin: number,
    status: string,
    at: Date,
    refId: string | null,
  ) {
    await db.query(
      `INSERT INTO coin_sends (target_user_id, coin, status, source, ref_id, created_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [ID, coin, status, source, refId, at],
    );
  }
  async function transaction(
    id: string,
    gross: number,
    status: string,
    at: Date,
    method = 'linkqu',
  ) {
    await db.query(
      `INSERT INTO transactions (id, target_user_id, gross_amount, coin_amount, payment_status, provider_status, payment_method, paid_at, created_at)
       VALUES ($1, $2, $3, $3, $4, $5, $6, $7, $8::timestamptz)`,
      [
        id,
        ID,
        gross,
        status,
        status === 'paid' ? 'success' : 'pending',
        method,
        status === 'paid' ? at : null,
        at,
      ],
    );
  }
  async function manualTopup(
    id: string,
    total: number,
    status: string,
    at: Date,
    name: string | null,
  ) {
    await db.query(
      `INSERT INTO manual_topups (id, momo_user_id, customer_name, total_amount, amount_per_send, amount_sent, status, created_by, created_at)
       VALUES ($1, $2, $3, $4, $4, $5, $6, 1, $7::timestamptz)`,
      [id, ID, name, total, status === 'completed' ? total : 0, status, at],
    );
  }

  type Summary = {
    target_user_id: string;
    target_username: string | null;
    customer_name: string | null;
    period: string;
    date_from: string | null;
    date_to: string;
    coin_total: number;
    send_count: number;
    by_source: Record<
      'order' | 'manual_topup' | 'admin_transfer',
      { count: number; coin: number }
    >;
    paid_amount: number;
    paid_count: number;
    pending_count: number;
  };
  const summary = async (query: Record<string, string>) =>
    (
      (
        await http()
          .get('/api/v1/admin/transactions/user-summary')
          .query(query)
          .set('Authorization', `Bearer ${token}`)
          .expect(200)
      ).body as { data: Summary }
    ).data;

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
       VALUES ('Root', 'summary-root.e2e@example.com', $1, 'superadmin', 'active')`,
      [await bcrypt.hash('root-password', 4)],
    );
    token = (
      (
        await http()
          .post('/api/v1/auth/login')
          .send({
            email: 'summary-root.e2e@example.com',
            password: 'root-password',
          })
          .expect(201)
      ).body as { data: { access_token: string } }
    ).data.access_token;

    // Today: 2 LinkQu checkouts, a pending one, a manual top-up, an admin
    // transfer, and sends that never count (rejected / unknown / pending).
    await transaction('TRX-SUM-1', 50000, 'paid', todayAt());
    await send('custom-amount', 50350, 'success', todayAt(), 'TRX-SUM-1');
    await transaction('TRX-SUM-2', 100000, 'paid', todayAt());
    await send('custom-amount', 100700, 'success', todayAt(), 'TRX-SUM-2');
    await transaction('TRX-SUM-3', 75000, 'pending', todayAt());
    await manualTopup('MTU-SUM-1', 500000, 'completed', todayAt(), 'Budi E2E');
    await send('MANUAL_TOPUP', 500000, 'success', todayAt(), 'MTU-SUM-1#1');
    await manualTopup('MTU-SUM-2', 9000, 'active', todayAt(), null);
    await send('ADMIN_MANUAL_TRANSFER', 25000, 'success', todayAt(), null);
    await send('ADMIN_MANUAL_TRANSFER', 9999, 'rejected', todayAt(), null);
    await send('custom-amount', 7777, 'unknown', todayAt(), 'TRX-SUM-3');
    await send('MANUAL_TOPUP', 6666, 'pending', todayAt(), 'MTU-SUM-2#1');
    // Yesterday: an approved manual order.
    await transaction(
      'TRX-SUM-4',
      200000,
      'paid',
      yesterdayNoon,
      'manual_qris',
    );
    await send('MANUAL_ORDER', 201400, 'success', yesterdayNoon, 'TRX-SUM-4');
    // 10 days ago: a big manual top-up under an older name.
    await manualTopup(
      'MTU-SUM-3',
      2000000,
      'completed',
      tenDaysAgoNoon,
      'Lama',
    );
    await send(
      'MANUAL_TOPUP',
      2000000,
      'success',
      tenDaysAgoNoon,
      'MTU-SUM-3#1',
    );
    // 500 days ago: an old LinkQu checkout.
    await transaction('TRX-SUM-5', 10000, 'paid', longAgoNoon);
    await send('custom-amount', 10070, 'success', longAgoNoon, 'TRX-SUM-5');
    // Another user's send never leaks in.
    await db.query(
      `INSERT INTO coin_sends (target_user_id, coin, status, source, created_at)
       VALUES ('8889999', 123, 'success', 'custom-amount', $1)`,
      [todayAt()],
    );
  });

  afterAll(async () => {
    await db.query(TRUNCATE);
    await app.close();
  });

  it('today: sends by source, rejected/unknown/pending sends not counted', async () => {
    const s = await summary({ target_user_id: ` ${ID} `, period: 'today' });
    expect(s).toMatchObject({
      target_user_id: ID,
      customer_name: 'Budi E2E',
      period: 'today',
      date_from: today,
      date_to: today,
      coin_total: 676050,
      send_count: 4,
      by_source: {
        order: { count: 2, coin: 151050 },
        manual_topup: { count: 1, coin: 500000 },
        admin_transfer: { count: 1, coin: 25000 },
      },
      paid_amount: 150000,
      paid_count: 2,
      pending_count: 2,
    });
    expect(s).toHaveProperty('target_username');
  });

  it('week: adds yesterday’s manual order as an order, unless today is Monday', async () => {
    const s = await summary({ target_user_id: ID, period: 'week' });
    const y = isMonday ? 0 : 1;
    expect(s).toMatchObject({
      date_to: today,
      coin_total: 676050 + y * 201400,
      send_count: 4 + y,
      by_source: {
        order: { count: 2 + y, coin: 151050 + y * 201400 },
        manual_topup: { count: 1, coin: 500000 },
        admin_transfer: { count: 1, coin: 25000 },
      },
      paid_amount: 150000 + y * 200000,
      paid_count: 2 + y,
      pending_count: 2,
    });
    expect(new Date(s.date_from).getUTCDay()).toBe(1);
  });

  it('custom 10 days ago to today: everything', async () => {
    const s = await summary({
      target_user_id: ID,
      period: 'custom',
      date_from: tenDaysAgo,
      date_to: today,
    });
    expect(s).toMatchObject({
      date_from: tenDaysAgo,
      date_to: today,
      coin_total: 2877450,
      send_count: 6,
      by_source: {
        order: { count: 3, coin: 352450 },
        manual_topup: { count: 2, coin: 2500000 },
        admin_transfer: { count: 1, coin: 25000 },
      },
      paid_amount: 350000,
      paid_count: 3,
      pending_count: 2,
    });
  });

  it('all: everything, including what custom cannot reach', async () => {
    const s = await summary({ target_user_id: ID, period: 'all' });
    expect(s).toMatchObject({
      period: 'all',
      date_from: null,
      date_to: today,
      coin_total: 2887520,
      send_count: 7,
      by_source: {
        order: { count: 4, coin: 362520 },
        manual_topup: { count: 2, coin: 2500000 },
        admin_transfer: { count: 1, coin: 25000 },
      },
      paid_amount: 360000,
      paid_count: 4,
      pending_count: 2,
    });
  });

  it('month: from the 1st of this month (WIB)', async () => {
    const s = await summary({ target_user_id: ID, period: 'month' });
    const day = Number(today.slice(8));
    const y = day > 1 ? 1 : 0; // yesterday is in this month
    const t = day > 10 ? 1 : 0; // 10 days ago is in this month
    expect(s).toMatchObject({
      date_from: `${today.slice(0, 8)}01`,
      date_to: today,
      coin_total: 676050 + y * 201400 + t * 2000000,
      send_count: 4 + y + t,
      by_source: {
        order: { count: 2 + y, coin: 151050 + y * 201400 },
        manual_topup: { count: 1 + t, coin: 500000 + t * 2000000 },
        admin_transfer: { count: 1, coin: 25000 },
      },
      paid_amount: 150000 + y * 200000,
      paid_count: 2 + y,
    });
  });

  it('custom of only the day 10 days ago', async () => {
    const s = await summary({
      target_user_id: ID,
      period: 'custom',
      date_from: tenDaysAgo,
      date_to: tenDaysAgo,
    });
    expect(s).toMatchObject({
      coin_total: 2000000,
      send_count: 1,
      by_source: { manual_topup: { count: 1, coin: 2000000 } },
      paid_amount: 0,
      paid_count: 0,
      pending_count: 0,
    });
  });

  it('an ID with no data is all zeros, not 404', async () => {
    const s = await summary({ target_user_id: EMPTY_ID, period: 'week' });
    expect(s).toMatchObject({
      target_user_id: EMPTY_ID,
      customer_name: null,
      coin_total: 0,
      send_count: 0,
      by_source: {
        order: { count: 0, coin: 0 },
        manual_topup: { count: 0, coin: 0 },
        admin_transfer: { count: 0, coin: 0 },
      },
      paid_amount: 0,
      paid_count: 0,
      pending_count: 0,
    });
  });

  it.each([
    ['an unknown parameter', { period: 'today', foo: '1' }],
    ['custom without dates', { period: 'custom' }],
    ['custom with only date_from', { period: 'custom', date_from: today }],
    [
      'dates with period=today',
      { period: 'today', date_from: today, date_to: today },
    ],
    ['a missing period', {}],
    ['an unknown period', { period: 'year' }],
    [
      'a non-YYYY-MM-DD date',
      { period: 'custom', date_from: `${today}T00:00:00Z`, date_to: today },
    ],
    [
      'a reversed range',
      { period: 'custom', date_from: today, date_to: tenDaysAgo },
    ],
  ])('400 for %s', async (_, query) => {
    await http()
      .get('/api/v1/admin/transactions/user-summary')
      .query({ target_user_id: ID, ...query })
      .set('Authorization', `Bearer ${token}`)
      .expect(400);
  });

  it('400 without or with a blank target_user_id', async () => {
    for (const query of [
      { period: 'today' },
      { period: 'today', target_user_id: '   ' },
    ]) {
      await http()
        .get('/api/v1/admin/transactions/user-summary')
        .query(query)
        .set('Authorization', `Bearer ${token}`)
        .expect(400);
    }
  });

  it('401 without a token', async () => {
    await http()
      .get('/api/v1/admin/transactions/user-summary')
      .query({ target_user_id: ID, period: 'today' })
      .expect(401);
  });
});
