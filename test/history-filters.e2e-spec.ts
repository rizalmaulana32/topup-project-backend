import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import * as bcrypt from 'bcrypt';
import request from 'supertest';
import { App } from 'supertest/types';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';

/**
 * Filters on the manual transaction history (superadmin, admin panel,
 * affiliate, super affiliate) and the coin-send history: date_from/date_to,
 * q, admin_id. Rows are seeded straight into the DB with fixed WIB times.
 * Run ONLY with DB_NAME pointing at a throwaway database: this suite TRUNCATEs.
 */
describe('Manual transfer / coin-send history filters (e2e)', () => {
  let app: INestApplication<App>;
  let db: DataSource;
  let superToken: string;
  let superId: string;
  let adminToken: string;
  let adminId: string;
  let affiliateToken: string;
  let superAffiliateToken: string;

  const TRUNCATE =
    'TRUNCATE TABLE coin_sends, manual_topup_sends, manual_topups, transactions, commission_logs, commission_withdrawals, affiliator_profiles, super_affiliate_profiles, admin_profiles, users RESTART IDENTITY CASCADE';
  const http = () => request(app.getHttpServer());
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

  async function login(email: string, password: string): Promise<string> {
    const res = await http()
      .post('/api/v1/auth/login')
      .send({ email, password })
      .expect(201);
    return (res.body as { data: { access_token: string } }).data.access_token;
  }

  type ListBody = {
    data: { items: { id: string }[]; total: number };
  };
  /** GET path?query → sorted item ids and total; asserts 200. */
  async function list(path: string, token: string, query = '') {
    const res = await http()
      .get(`/api/v1${path}${query ? `?${query}` : ''}`)
      .set(auth(token))
      .expect(200);
    const { items, total } = (res.body as ListBody).data;
    return { ids: items.map((i) => String(i.id)).sort(), total };
  }

  const affiliateBody = (
    email: string,
    extra: Record<string, unknown> = {},
  ) => ({
    name: 'Filter Affiliate',
    email,
    password: 'super-secret',
    bank_name: 'BCA',
    account_number: '1234567890',
    account_holder: 'Filter Affiliate',
    phone_number: '081234567890',
    ...extra,
  });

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

    const [root] = await db.query<{ id: string }[]>(
      `INSERT INTO users (name, email, password_hash, role, status)
       VALUES ('Root', 'filters-root.e2e@example.com', $1, 'superadmin', 'active')
       RETURNING id`,
      [await bcrypt.hash('root-password', 4)],
    );
    superId = String(root.id);
    superToken = await login('filters-root.e2e@example.com', 'root-password');

    const admin = await http()
      .post('/api/v1/admin/manual-admins')
      .set(auth(superToken))
      .send({
        name: 'Filter Admin',
        email: 'filters-admin.e2e@example.com',
        password: 'admin-password',
        coin_limit: 500,
      })
      .expect(201);
    adminId = String(
      (admin.body as { data: { user_id: string } }).data.user_id,
    );
    adminToken = await login('filters-admin.e2e@example.com', 'admin-password');

    await http()
      .post('/api/v1/admin/super-affiliates')
      .set(auth(superToken))
      .send({
        name: 'Filter Super',
        email: 'filters-super.e2e@example.com',
        password: 'super-password',
        phone_number: '081200000000',
        bank_name: 'BCA',
        account_number: '999',
        account_holder: 'Filter Super',
      })
      .expect(201);
    superAffiliateToken = await login(
      'filters-super.e2e@example.com',
      'super-password',
    );
    const [sa] = await db.query<{ referral_code: string }[]>(
      'SELECT referral_code FROM super_affiliate_profiles',
    );

    // Affiliate A sits under the super affiliate; B has no upline.
    await http()
      .post('/api/v1/admin/affiliates')
      .set(auth(superToken))
      .send(
        affiliateBody('filters-a.e2e@example.com', {
          referral_code: sa.referral_code,
        }),
      )
      .expect(201);
    await http()
      .post('/api/v1/admin/affiliates')
      .set(auth(superToken))
      .send(affiliateBody('filters-b.e2e@example.com'))
      .expect(201);
    affiliateToken = await login('filters-a.e2e@example.com', 'super-secret');
    const codes = await db.query<{ email: string; affiliate_code: string }[]>(
      `SELECT u.email, ap.affiliate_code FROM affiliator_profiles ap JOIN users u ON u.id = ap.user_id`,
    );
    const codeA = codes.find((c) =>
      c.email.startsWith('filters-a'),
    )!.affiliate_code;
    const codeB = codes.find((c) =>
      c.email.startsWith('filters-b'),
    )!.affiliate_code;

    // MTU-1: admin, affiliate A. MTU-2: superadmin, B. MTU-3: admin, B.
    const topups: [string, string, string, string, string][] = [
      ['MTU-1', 'u12345', 'Budi Santoso', adminId, codeA],
      ['MTU-2', '50%_x', "O'Brien", superId, codeB],
      ['MTU-3', '509', 'Budi Lain', adminId, codeB],
    ];
    for (const [id, momo, name, createdBy, code] of topups) {
      await db.query(
        `INSERT INTO manual_topups (id, momo_user_id, customer_name, total_amount, amount_per_send, status, referral_code, created_by)
         VALUES ($1, $2, $3, 100, 100, 'completed', $4, $5)`,
        [id, momo, name, code, createdBy],
      );
    }
    // sent_at is TIMESTAMP without zone, written in the session TimeZone.
    const sends: [string, string, string][] = [
      ['MTU-1', 'success', '2026-11-30T23:59:00+07:00'], // id 1
      ['MTU-1', 'failed', '2026-12-01T00:00:00+07:00'], // id 2
      ['MTU-2', 'success', '2026-12-01T12:00:00+07:00'], // id 3
      ['MTU-3', 'success', '2026-12-02T10:00:00+07:00'], // id 4
    ];
    for (const [topupId, status, at] of sends) {
      await db.query(
        `INSERT INTO manual_topup_sends (manual_topup_id, amount, status, sent_at)
         VALUES ($1, 100, $2, ($3::timestamptz AT TIME ZONE current_setting('TimeZone')))`,
        [topupId, status, at],
      );
    }

    const coinSends: [string, string | null, string, string][] = [
      ['777001', 'TRX-1', 'custom-amount', '2026-12-01T10:00:00+07:00'], // 1
      ['777002', 'MTU-1#1', 'MANUAL_TOPUP', '2026-12-01T11:00:00+07:00'], // 2
      ['1777001', null, 'ADMIN_MANUAL_TRANSFER', '2026-12-02T09:00:00+07:00'], // 3
      ['77_9', 'TRX-2', 'custom-amount', '2026-12-02T23:59:00+07:00'], // 4
    ];
    for (const [target, ref, source, at] of coinSends) {
      await db.query(
        `INSERT INTO coin_sends (target_user_id, coin, status, source, ref_id, created_at)
         VALUES ($1, 10, 'success', $2, $3, $4)`,
        [target, source, ref, at],
      );
    }
  });

  afterAll(async () => {
    await db.query(TRUNCATE);
    await app.close();
  });

  describe('GET /admin/manual-transfers (superadmin)', () => {
    const path = '/admin/manual-transfers';
    const get = (q = '') => list(path, superToken, q);
    const bad = (q: string) =>
      http().get(`/api/v1${path}?${q}`).set(auth(superToken)).expect(400);

    it('without filters returns everything', async () => {
      expect(await get()).toEqual({ ids: ['1', '2', '3', '4'], total: 4 });
    });

    it('filters by WIB day on sent_at, boundaries inclusive/exclusive', async () => {
      // 23:59 WIB on 30 Nov is out, 00:00 WIB on 1 Dec is in.
      expect(await get('date_from=2026-12-01')).toEqual({
        ids: ['2', '3'],
        total: 2,
      });
      expect(await get('date_to=2026-11-30')).toEqual({ ids: ['1'], total: 1 });
      expect(await get('date_from=2026-12-01&date_to=2026-12-02')).toEqual({
        ids: ['2', '3', '4'],
        total: 3,
      });
    });

    it('rejects bad date ranges', async () => {
      await bad('date_from=2026-12-02&date_to=2026-12-01');
      await bad('date_from=2024-01-01&date_to=2025-01-01');
      await bad('date_from=2026-02-30');
      await bad('date_from=01-12-2026');
    });

    it('q matches momo_user_id prefix or customer_name substring', async () => {
      expect(await get('q=u123')).toEqual({ ids: ['1', '2'], total: 2 });
      expect(await get('q=santoso')).toEqual({ ids: ['1', '2'], total: 2 });
      expect(await get('q=%20%20budi%20')).toEqual({
        ids: ['1', '2', '4'],
        total: 3,
      });
      // Prefix only on momo_user_id.
      expect(await get('q=2345')).toEqual({ ids: [], total: 0 });
    });

    it('q treats %, _ and quotes literally', async () => {
      // Unescaped "50%" would also match "509".
      expect(await get('q=50%25')).toEqual({ ids: ['3'], total: 1 });
      // Unescaped "5_" would match "509" and "50%_x".
      expect(await get('q=5_')).toEqual({ ids: [], total: 0 });
      expect(await get('q=%25')).toEqual({ ids: [], total: 0 });
      expect(await get('q=_')).toEqual({ ids: [], total: 0 });
      expect(await get("q=O'B")).toEqual({ ids: ['3'], total: 1 });
      expect(await get("q='")).toEqual({ ids: ['3'], total: 1 });
      expect(await get('q=%5C')).toEqual({ ids: [], total: 0 });
    });

    it('rejects an empty or too long q', async () => {
      await bad('q=');
      await bad('q=%20%20%20');
      await bad(`q=${'a'.repeat(65)}`);
      await bad('q=a&q=b');
    });

    it('admin_id narrows to one creator', async () => {
      expect(await get(`admin_id=${adminId}`)).toEqual({
        ids: ['1', '2', '4'],
        total: 3,
      });
      expect(await get(`admin_id=${superId}`)).toEqual({
        ids: ['3'],
        total: 1,
      });
      await bad('admin_id=abc');
      await bad('admin_id=0');
    });

    it('combines filters; total follows them, not the page', async () => {
      expect(
        await get(
          `admin_id=${adminId}&q=budi&date_from=2026-12-01&date_to=2026-12-02&status=failed`,
        ),
      ).toEqual({ ids: ['2'], total: 1 });
      expect(await get(`admin_id=${adminId}&q=budi&limit=1`)).toEqual({
        ids: ['4'],
        total: 3,
      });
    });

    it('still rejects unknown parameters', async () => {
      await bad('foo=1');
    });
  });

  describe('GET /admin-panel/transfers (admin)', () => {
    const path = '/admin-panel/transfers';

    it('filters inside the admin’s own sends only', async () => {
      expect(await list(path, adminToken)).toEqual({
        ids: ['1', '2', '4'],
        total: 3,
      });
      // "50" also matches the superadmin's MTU-2 ("50%_x"); not here.
      expect(await list(path, adminToken, 'q=50')).toEqual({
        ids: ['4'],
        total: 1,
      });
      expect(await list(path, adminToken, "q=O'B")).toEqual({
        ids: [],
        total: 0,
      });
      expect(await list(path, adminToken, 'date_from=2026-12-02')).toEqual({
        ids: ['4'],
        total: 1,
      });
    });

    it('rejects admin_id (400), even its own', async () => {
      for (const id of [superId, adminId]) {
        await http()
          .get(`/api/v1${path}?admin_id=${id}`)
          .set(auth(adminToken))
          .expect(400);
      }
    });
  });

  describe('affiliate / super-affiliate manual transactions', () => {
    it('affiliate: q never reaches other codes', async () => {
      const path = '/affiliate/manual-transactions';
      expect(await list(path, affiliateToken)).toEqual({
        ids: ['1', '2'],
        total: 2,
      });
      expect(await list(path, affiliateToken, 'q=50')).toEqual({
        ids: [],
        total: 0,
      });
      expect(await list(path, affiliateToken, 'q=budi')).toEqual({
        ids: ['1', '2'],
        total: 2,
      });
      expect(
        await list(path, affiliateToken, 'q=budi&date_from=2026-12-01'),
      ).toEqual({ ids: ['2'], total: 1 });
      await http()
        .get(`/api/v1${path}?admin_id=${adminId}`)
        .set(auth(affiliateToken))
        .expect(400);
    });

    it('super affiliate: q never reaches non-downline codes', async () => {
      const path = '/super-affiliate/manual-transactions';
      expect(await list(path, superAffiliateToken)).toEqual({
        ids: ['1', '2'],
        total: 2,
      });
      expect(await list(path, superAffiliateToken, 'q=509')).toEqual({
        ids: [],
        total: 0,
      });
      expect(
        await list(path, superAffiliateToken, 'date_to=2026-11-30&q=u1'),
      ).toEqual({ ids: ['1'], total: 1 });
      await http()
        .get(`/api/v1${path}?admin_id=${adminId}`)
        .set(auth(superAffiliateToken))
        .expect(400);
    });
  });

  describe('GET /admin/provider/coin-sends', () => {
    const path = '/admin/provider/coin-sends';
    const get = (q = '') => list(path, superToken, q);
    const bad = (q: string) =>
      http().get(`/api/v1${path}?${q}`).set(auth(superToken)).expect(400);

    it('q matches target_user_id prefix', async () => {
      expect(await get('q=777')).toEqual({ ids: ['1', '2'], total: 2 });
      expect(await get('q=1777')).toEqual({ ids: ['3'], total: 1 });
    });

    it('q matches ref_id exactly, not partially', async () => {
      expect(await get('q=TRX-1')).toEqual({ ids: ['1'], total: 1 });
      expect(await get('q=MTU-1%231')).toEqual({ ids: ['2'], total: 1 });
      expect(await get('q=TRX')).toEqual({ ids: [], total: 0 });
      expect(await get('q=MTU-1')).toEqual({ ids: [], total: 0 });
    });

    it('q treats wildcards literally', async () => {
      expect(await get('q=77_')).toEqual({ ids: ['4'], total: 1 });
      expect(await get('q=7_')).toEqual({ ids: [], total: 0 });
      expect(await get('q=%25')).toEqual({ ids: [], total: 0 });
      expect(await get("q='")).toEqual({ ids: [], total: 0 });
    });

    it('q combines with channel, status and dates', async () => {
      expect(await get('q=777&channel=manual')).toEqual({
        ids: ['2'],
        total: 1,
      });
      expect(await get('q=777&channel=linkqu&status=success')).toEqual({
        ids: ['1'],
        total: 1,
      });
      expect(await get('q=777&status=rejected')).toEqual({ ids: [], total: 0 });
      expect(await get('q=TRX-2&date_from=2026-12-02')).toEqual({
        ids: ['4'],
        total: 1,
      });
      expect(await get('q=TRX-2&date_to=2026-12-01')).toEqual({
        ids: [],
        total: 0,
      });
      expect(await get('q=777&limit=1')).toEqual({ ids: ['2'], total: 2 });
    });

    it('rejects bad q, admin_id and unknown parameters', async () => {
      await bad('q=');
      await bad(`q=${'a'.repeat(65)}`);
      await bad(`admin_id=${adminId}`);
      await bad('foo=1');
    });
  });

  describe('affiliate referred transactions: summary', () => {
    interface Page {
      items: { transaction_id: string }[];
      total: number;
      limit: number;
      offset: number;
      summary: Record<string, unknown>;
    }
    const OCTOBER = 'date_from=2026-10-01&date_to=2026-10-31';
    let profileA: string;

    const page = async (path: string, token: string, query: string) =>
      (
        (
          await http()
            .get(`/api/v1${path}?${query}`)
            .set(auth(token))
            .expect(200)
        ).body as { data: Page }
      ).data;
    const asAffiliate = (query = '') =>
      page('/affiliate/transactions', affiliateToken, query);
    const asAdmin = (query = '') =>
      page(`/admin/affiliates/${profileA}/transactions`, superToken, query);

    /** One paid (or other) transaction at a WIB time, with its commission log. */
    async function addTransaction(
      id: string,
      row: {
        code: string;
        profile: string;
        at: string;
        gross?: string;
        commission?: string;
        status?: string;
        method?: string;
      },
    ) {
      await db.query(
        `INSERT INTO transactions (id, target_user_id, referral_code, gross_amount, payment_status, payment_method, created_at)
         VALUES ($1, 'u777', $2, $3, $4, $5, ($6::timestamptz AT TIME ZONE current_setting('TimeZone')))`,
        [
          id,
          row.code,
          row.gross ?? '10000.10',
          row.status ?? 'paid',
          row.method ?? 'linkqu',
          row.at,
        ],
      );
      if (row.commission) await addCommission(row.profile, id, row.commission);
    }

    const addCommission = (profile: string, id: string, amount: string) =>
      db.query(
        `INSERT INTO commission_logs (affiliator_id, transaction_id, type, amount, balance_after)
         VALUES ($1, $2, 'credit', $3, 0)`,
        [profile, id, amount],
      );

    beforeAll(async () => {
      const profiles = await db.query<
        { id: string; email: string; affiliate_code: string }[]
      >(
        `SELECT ap.id::text AS id, u.email, ap.affiliate_code FROM affiliator_profiles ap JOIN users u ON u.id = ap.user_id`,
      );
      const a = profiles.find((p) => p.email.startsWith('filters-a'))!;
      const b = profiles.find((p) => p.email.startsWith('filters-b'))!;
      profileA = a.id;
      const own = { code: a.affiliate_code, profile: a.id };

      // 25 gateway orders: more than a page, with cents that floats get wrong.
      for (let i = 1; i <= 25; i += 1) {
        await addTransaction(`SUM-G${i}`, {
          ...own,
          at: `2026-10-${String(i).padStart(2, '0')}T10:00:00+07:00`,
          commission: '450.01',
        });
      }
      await addTransaction('SUM-ORDER', {
        ...own,
        at: '2026-10-31T23:30:00+07:00',
        gross: '20037.00',
        commission: '1000.00',
        method: 'manual_qris',
      });
      await addTransaction('SUM-PENDING', {
        ...own,
        at: '2026-10-10T10:00:00+07:00',
        status: 'pending',
      });
      await addTransaction('SUM-EXPIRED', {
        ...own,
        at: '2026-10-10T10:00:00+07:00',
        status: 'expired',
      });
      // Outside October in WIB, the second one still 31 October in UTC.
      await addTransaction('SUM-BEFORE', {
        ...own,
        at: '2026-09-30T23:30:00+07:00',
        commission: '450.01',
      });
      await addTransaction('SUM-AFTER', {
        ...own,
        at: '2026-11-01T00:30:00+07:00',
        commission: '450.01',
      });
      // Another affiliate, in range.
      await addTransaction('SUM-OTHER', {
        code: b.affiliate_code,
        profile: b.id,
        at: '2026-10-10T10:00:00+07:00',
        commission: '450.01',
      });

      await db.query(
        `INSERT INTO manual_topups (id, momo_user_id, total_amount, amount_per_send, status, referral_code, created_by)
         VALUES ('MTU-SUM', 'u777', 300, 300, 'completed', $1, $2)`,
        [a.affiliate_code, adminId],
      );
      const [send] = await db.query<{ id: string }[]>(
        `INSERT INTO manual_topup_sends (manual_topup_id, amount, status, sent_at)
         VALUES ('MTU-SUM', 300, 'success', ('2026-10-15T10:00:00+07:00'::timestamptz AT TIME ZONE current_setting('TimeZone')))
         RETURNING id`,
      );
      await addCommission(a.id, `MTU-SUM#${send.id}`, '13.50');
    });

    const october = {
      transaction_count: 27,
      gross_amount: '270039.50', // 25 x 10000.10 + 20037
      manual_coin: '300.00',
      commission: '12263.75', // 25 x 450.01 + 1000 + 13.50
    };

    it('totals the whole range, not the page, and keeps the old fields', async () => {
      const data = await asAffiliate(`${OCTOBER}&limit=5`);
      expect(data.items).toHaveLength(5);
      expect(data).toMatchObject({ total: 29, limit: 5, offset: 0 });
      expect(data.summary).toEqual(october);
      expect(
        (await asAffiliate(`${OCTOBER}&limit=5&offset=25`)).summary,
      ).toEqual(october);
    });

    it('is the same for every status filter and on both endpoints', async () => {
      for (const status of ['', '&status=paid', '&status=pending']) {
        const own = await asAffiliate(OCTOBER + status);
        expect(own.summary).toEqual(october);
        expect(await asAdmin(OCTOBER + status)).toEqual(own);
      }
      expect((await asAffiliate(`${OCTOBER}&status=pending`)).total).toBe(1);
    });

    it('follows source, search and amount filters', async () => {
      expect((await asAffiliate(`${OCTOBER}&source=manual`)).summary).toEqual({
        transaction_count: 1,
        gross_amount: '0.00',
        manual_coin: '300.00',
        commission: '13.50',
      });
      expect(
        (await asAffiliate(`${OCTOBER}&source=manual_order`)).summary,
      ).toEqual({
        transaction_count: 1,
        gross_amount: '20037.00',
        manual_coin: '0.00',
        commission: '1000.00',
      });
      expect((await asAffiliate('search=SUM-BEFORE')).summary).toEqual({
        transaction_count: 1,
        gross_amount: '10000.10',
        manual_coin: '0.00',
        commission: '450.01',
      });
      expect(
        (await asAffiliate(`${OCTOBER}&amount_min=20000`)).summary
          .transaction_count,
      ).toBe(1);
      expect((await asAffiliate('search=SUM-OTHER')).summary).toEqual({
        transaction_count: 0,
        gross_amount: '0.00',
        manual_coin: '0.00',
        commission: '0.00',
      });
    });

    it('all time equals the sum of the commission logs of its transactions', async () => {
      const [{ sum }] = await db.query<{ sum: string }[]>(
        `SELECT sum(amount) FROM commission_logs WHERE affiliator_id = $1 AND type = 'credit' AND transaction_id IS NOT NULL`,
        [profileA],
      );
      expect((await asAffiliate()).summary.commission).toBe(sum);
    });

    it('a later rate change, balance adjustment or withdrawal refund changes nothing', async () => {
      const before = (await asAffiliate()).summary;
      const admin = `/api/v1/admin`;
      await http()
        .patch(`${admin}/affiliates/${profileA}/commission-rate`)
        .set(auth(superToken))
        .send({ commission_rate: 50 })
        .expect(200);
      await http()
        .patch(`${admin}/affiliates/${profileA}/commission-balance`)
        .set(auth(superToken))
        .send({ amount: 1000000 })
        .expect(200);
      const withdrawal = await http()
        .post('/api/v1/affiliate/withdraw')
        .set(auth(affiliateToken))
        .send({ amount: 500000 })
        .expect(201);
      const { withdrawal_id: id } = (
        withdrawal.body as { data: { withdrawal_id: string } }
      ).data;
      await http()
        .post(`${admin}/withdrawals/${id}/reject`)
        .set(auth(superToken))
        .send({})
        .expect(201);
      const [{ n }] = await db.query<{ n: string }[]>(
        `SELECT count(*) AS n FROM commission_logs WHERE affiliator_id = $1 AND type = 'credit' AND transaction_id IS NULL`,
        [profileA],
      );
      expect(Number(n)).toBe(2); // the adjustment and the refund
      expect((await asAffiliate()).summary).toEqual(before);
    });
  });

  describe('affiliate commission history: summary', () => {
    interface Page {
      items: { type: string; transaction_id: string | null }[];
      total: number;
      limit: number;
      offset: number;
      summary: Record<string, unknown>;
    }
    const AUGUST = 'date_from=2026-08-01&date_to=2026-08-31';
    const MID_AUGUST = '2026-08-15T10:00:00+07:00';
    const WIB_TIME = (n: number) =>
      `($${n}::timestamptz AT TIME ZONE current_setting('TimeZone'))`;
    let profileA: string;

    const page = async (path: string, token: string, query: string) =>
      (
        (
          await http()
            .get(`/api/v1${path}?${query}`)
            .set(auth(token))
            .expect(200)
        ).body as { data: Page }
      ).data;
    const asAffiliate = (query: string) =>
      page('/affiliate/commissions', affiliateToken, query);
    const asAdmin = (query: string) =>
      page(`/admin/affiliates/${profileA}/commissions`, superToken, query);

    const addLog = (
      profile: string,
      log: {
        tx?: string;
        withdrawal?: string;
        type?: string;
        amount: string;
        at: string;
      },
    ) =>
      db.query(
        `INSERT INTO commission_logs (affiliator_id, transaction_id, withdrawal_id, type, amount, balance_after, created_at)
         VALUES ($1, $2, $3, $4, $5, 0, ${WIB_TIME(6)})`,
        [
          profile,
          log.tx ?? null,
          log.withdrawal ?? null,
          log.type ?? 'credit',
          log.amount,
          log.at,
        ],
      );

    /** A paid transaction made at `madeAt` whose commission was credited at `at`. */
    async function addPaid(
      id: string,
      owner: { code: string; profile: string },
      row: {
        at: string;
        madeAt?: string;
        gross?: string;
        commission?: string;
        method?: string;
      },
    ) {
      await db.query(
        `INSERT INTO transactions (id, target_user_id, referral_code, gross_amount, payment_status, payment_method, created_at)
         VALUES ($1, 'u888', $2, $3, 'paid', $4, ${WIB_TIME(5)})`,
        [
          id,
          owner.code,
          row.gross ?? '10000.10',
          row.method ?? 'linkqu',
          row.madeAt ?? row.at,
        ],
      );
      await addLog(owner.profile, {
        tx: id,
        amount: row.commission ?? '450.01',
        at: row.at,
      });
    }

    beforeAll(async () => {
      const profiles = await db.query<
        { id: string; email: string; affiliate_code: string }[]
      >(
        `SELECT ap.id::text AS id, u.email, ap.affiliate_code FROM affiliator_profiles ap JOIN users u ON u.id = ap.user_id`,
      );
      const owner = (email: string) => {
        const p = profiles.find((x) => x.email.startsWith(email))!;
        return { code: p.affiliate_code, profile: p.id };
      };
      const a = owner('filters-a');
      profileA = a.profile;

      // 25 gateway commissions: more than a page, with cents floats get wrong.
      for (let i = 1; i <= 25; i += 1) {
        await addPaid(`COM-G${i}`, a, {
          at: `2026-08-${String(i).padStart(2, '0')}T10:00:00+07:00`,
        });
      }
      await addPaid('COM-ORDER', a, {
        at: '2026-08-31T23:30:00+07:00',
        gross: '20037.00',
        commission: '1000.00',
        method: 'manual_qris',
      });
      // Made in July, credited in August: in. Made in August, credited in September: out.
      await addPaid('COM-LATE', a, {
        madeAt: '2026-07-31T23:30:00+07:00',
        at: '2026-08-01T00:30:00+07:00',
        gross: '5000.00',
        commission: '200.00',
      });
      await addPaid('COM-NEXT', a, {
        madeAt: '2026-08-31T23:30:00+07:00',
        at: '2026-09-01T00:30:00+07:00',
      });
      // Made under the affiliate's older referral code.
      await addPaid(
        'COM-OLD-CODE',
        { ...a, code: 'AFF-OLDCODE' },
        { at: MID_AUGUST, gross: '7000.00', commission: '70.00' },
      );
      await addPaid('COM-OTHER', owner('filters-b'), { at: MID_AUGUST });

      await db.query(
        `INSERT INTO manual_topups (id, momo_user_id, total_amount, amount_per_send, status, referral_code, created_by)
         VALUES ('MTU-COM', 'u888', 300, 300, 'completed', $1, $2)`,
        [a.code, adminId],
      );
      const [send] = await db.query<{ id: string }[]>(
        `INSERT INTO manual_topup_sends (manual_topup_id, amount, status, sent_at)
         VALUES ('MTU-COM', 300, 'success', ${WIB_TIME(1)}) RETURNING id`,
        [MID_AUGUST],
      );
      await addLog(a.profile, {
        tx: `MTU-COM#${send.id}`,
        amount: '13.50',
        at: MID_AUGUST,
      });

      // Withdrawal, its refund, and superadmin balance adjustments.
      await addLog(a.profile, {
        withdrawal: 'WD-COM',
        type: 'debit',
        amount: '50000.00',
        at: MID_AUGUST,
      });
      await addLog(a.profile, {
        withdrawal: 'WD-COM',
        amount: '50000.00',
        at: MID_AUGUST,
      });
      await addLog(a.profile, { amount: '90000.00', at: MID_AUGUST });
      await addLog(a.profile, {
        type: 'debit',
        amount: '80000.00',
        at: MID_AUGUST,
      });
    });

    const august = {
      transaction_count: 29,
      gross_amount: '282039.50', // 25 x 10000.10 + 20037 + 5000 + 7000
      manual_coin: '300.00',
      commission: '12533.75', // 25 x 450.01 + 1000 + 200 + 70 + 13.50
    };

    it('totals the whole range, not the page, and keeps the old fields', async () => {
      const data = await asAffiliate(`${AUGUST}&limit=5`);
      expect(data.items).toHaveLength(5);
      // 29 commissions + withdrawal, refund and 2 adjustments
      expect(data).toMatchObject({ total: 33, limit: 5, offset: 0 });
      expect(data.summary).toEqual(august);
      expect(
        (await asAffiliate(`${AUGUST}&limit=5&offset=30`)).summary,
      ).toEqual(august);
    });

    it('is the same for every type filter and on both endpoints', async () => {
      for (const type of ['', '&type=credit', '&type=debit']) {
        const own = await asAffiliate(AUGUST + type);
        expect(own.summary).toEqual(august);
        expect(await asAdmin(AUGUST + type)).toEqual(own);
      }
      const debit = await asAffiliate(`${AUGUST}&type=debit`);
      expect(debit.items.map((i) => i.type)).toEqual(['debit', 'debit']);
    });

    it('dates are when the commission was credited', async () => {
      const day = async (d: string) =>
        (await asAffiliate(`date_from=${d}&date_to=${d}`)).summary;
      // COM-LATE (made 31 July) and COM-G1.
      expect(await day('2026-08-01')).toEqual({
        transaction_count: 2,
        gross_amount: '15000.10',
        manual_coin: '0.00',
        commission: '650.01',
      });
      expect((await day('2026-07-31')).transaction_count).toBe(0);
      // COM-NEXT (made 31 August).
      expect((await day('2026-09-01')).commission).toBe('450.01');
    });

    it('follows search and amount filters; other affiliates never count', async () => {
      const one = async (query: string) => (await asAffiliate(query)).summary;
      expect(await one('search=COM-OLD-CODE')).toEqual({
        transaction_count: 1,
        gross_amount: '7000.00',
        manual_coin: '0.00',
        commission: '70.00',
      });
      expect(await one('search=MTU-COM')).toEqual({
        transaction_count: 1,
        gross_amount: '0.00',
        manual_coin: '300.00',
        commission: '13.50',
      });
      expect(await one(`${AUGUST}&amount_min=1000`)).toMatchObject({
        transaction_count: 1,
        gross_amount: '20037.00',
      });
      expect(await one('search=COM-OTHER')).toEqual({
        transaction_count: 0,
        gross_amount: '0.00',
        manual_coin: '0.00',
        commission: '0.00',
      });
    });
  });
});
