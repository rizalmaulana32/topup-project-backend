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
    'TRUNCATE TABLE coin_sends, manual_topup_sends, manual_topups, commission_logs, commission_withdrawals, affiliator_profiles, super_affiliate_profiles, admin_profiles, users RESTART IDENTITY CASCADE';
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
});
