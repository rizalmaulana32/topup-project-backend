import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import * as bcrypt from 'bcrypt';
import request from 'supertest';
import { App } from 'supertest/types';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import { LinkQuService } from '../src/linkqu/linkqu.service';
import { User, UserRole, UserStatus } from '../src/users/entities/user.entity';

/**
 * A super affiliate registers affiliates under themselves with a 0-5%
 * commission; they wait for the superadmin's approval.
 * Run ONLY with DB_NAME pointing at a throwaway database: this suite TRUNCATEs.
 */
const TEST_SIGNATURE = 'e2e-test-signature';

class FakeLinkQuService {
  createInvoice(params: { externalId: string }) {
    return Promise.resolve({
      invoiceId: `fake-reference-${params.externalId}`,
      invoiceUrl: `https://cognos.linkqu.id/pay/fake-reference-${params.externalId}`,
      status: '00',
    });
  }

  verifyInvoiceCallbackSignature(params: { signature: string | undefined }) {
    return params.signature === TEST_SIGNATURE;
  }
}

const TRUNCATE =
  'TRUNCATE TABLE coin_sends, super_affiliate_withdrawals, super_affiliate_commission_logs, commission_withdrawals, commission_logs, transactions, affiliator_profiles, super_affiliate_profiles, admin_profiles, platform_withdrawals, platform_revenue_logs, platform_settings, users RESTART IDENTITY CASCADE';

type Data = Record<string, unknown>;
const dataOf = <T = Data>(res: { body: unknown }) =>
  (res.body as { data: T }).data;

interface DownlineItem {
  affiliator_id: string;
  email: string;
  status: string;
  affiliate_code: string | null;
  commission_rate: string;
  approved_at: string | null;
}

describe('Super affiliate registers affiliates (e2e)', () => {
  let app: INestApplication<App>;
  let db: DataSource;
  let superadmin: string;
  let admin: string;
  let saA: { id: string; token: string };
  let saB: { id: string; token: string };
  let ipCounter = 0;
  let targetCounter = 10000000;

  const http = () => request(app.getHttpServer());
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const body = (email: string, extra: Data = {}): Data => ({
    name: 'Dina Downline',
    email,
    password: 'super-secret',
    bank_name: 'BCA',
    account_number: '1234567890',
    account_holder: 'Dina Downline',
    phone_number: '081234567890',
    commission_rate: 4.5,
    ...extra,
  });
  /** Its own client IP per call, so the 10/min limit only matters where it is tested. */
  const register = (
    token: string | null,
    payload: Data,
    ip = `10.1.0.${(ipCounter += 1)}`,
  ) =>
    http()
      .post('/api/v1/super-affiliate/affiliates')
      .set({ 'cf-connecting-ip': ip, ...(token && auth(token)) })
      .send(payload);
  const get = async <T = Data>(token: string, path: string) =>
    dataOf<T>(await http().get(`/api/v1${path}`).set(auth(token)).expect(200));
  const adminPost = (path: string, payload: Data = {}) =>
    http().post(`/api/v1${path}`).set(auth(superadmin)).send(payload);

  async function login(email: string, password: string): Promise<string> {
    const res = await http()
      .post('/api/v1/auth/login')
      .send({ email, password })
      .expect(201);
    return dataOf<{ access_token: string }>(res).access_token;
  }

  async function counts() {
    const [row] = await db.query<{ users: string; profiles: string }[]>(
      'SELECT (SELECT count(*) FROM users) AS users, (SELECT count(*) FROM affiliator_profiles) AS profiles',
    );
    return { users: Number(row.users), profiles: Number(row.profiles) };
  }

  async function createSuperAffiliate(email: string) {
    const { id } = dataOf<{ id: string }>(
      await adminPost('/admin/super-affiliates', {
        name: `SA ${email}`,
        email,
        password: 'super-secret',
        phone_number: '0811',
        bank_name: 'BCA',
        account_number: '999',
        account_holder: 'SA',
      }).expect(201),
    );
    return { id, token: await login(email, 'super-secret') };
  }

  async function registerOk(sa: { token: string }, payload: Data) {
    return dataOf<{ affiliator_id: string }>(
      await register(sa.token, payload).expect(201),
    ).affiliator_id;
  }

  const downlineItem = async (sa: { token: string }, id: string) =>
    (await get<DownlineItem[]>(sa.token, '/super-affiliate/affiliates')).find(
      (a) => a.affiliator_id === id,
    );

  /** downline_count as the SA, the admin list and the admin detail show it. */
  async function downlineCounts(sa: { id: string; token: string }) {
    const dash = await get(sa.token, '/super-affiliate/dashboard');
    const list = await get<Data[]>(superadmin, '/admin/super-affiliates');
    const detail = await get(superadmin, `/admin/super-affiliates/${sa.id}`);
    return [
      dash.downline_count,
      list.find((s) => s.id === sa.id)?.downline_count,
      detail.downline_count,
    ];
  }

  /** checkout-custom + paid webhook; returns both commissions of the transaction. */
  async function pay(amount: number, affiliateCode: string) {
    const { transaction_id: id } = dataOf<{ transaction_id: string }>(
      await http()
        .post('/api/v1/topup/checkout-custom')
        .send({
          amount,
          target_user_id: String((targetCounter += 1)),
          affiliate_code: affiliateCode,
        })
        .expect(201),
    );
    await http()
      .post('/api/v1/webhooks/linkqu/payment')
      .send({
        partner_reff: id,
        amount,
        va_number: '7136490000031689',
        username: 'LI307GXIN',
        status: 'SUCCESS',
        signature: TEST_SIGNATURE,
      })
      .expect(200);
    const [row] = await db.query<{ status: string; aff: string; sa: string }[]>(
      `SELECT t.payment_status AS status, t.affiliate_commission AS aff,
              COALESCE((SELECT sum(amount) FROM super_affiliate_commission_logs WHERE transaction_id = t.id AND type = 'credit'), 0) AS sa
       FROM transactions t WHERE t.id = $1`,
      [id],
    );
    return {
      status: row.status,
      affiliate: Number(row.aff),
      superAffiliate: Number(row.sa),
    };
  }

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(LinkQuService)
      .useClass(FakeLinkQuService)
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
    db = moduleFixture.get(DataSource);
    await db.query(TRUNCATE);

    const users = db.getRepository(User);
    await users.save(
      users.create({
        name: 'Root',
        email: 'root.register.e2e@example.com',
        passwordHash: await bcrypt.hash('super-secret', 4),
        role: UserRole.SUPERADMIN,
        status: UserStatus.ACTIVE,
      }),
    );
    superadmin = await login('root.register.e2e@example.com', 'super-secret');
    await adminPost('/admin/manual-admins', {
      name: 'Admin Budi',
      email: 'budi.register.e2e@example.com',
      password: 'super-secret',
      coin_limit: 0,
    }).expect(201);
    admin = await login('budi.register.e2e@example.com', 'super-secret');
    saA = await createSuperAffiliate('sa.a.register.e2e@example.com');
    saB = await createSuperAffiliate('sa.b.register.e2e@example.com');
  });

  afterAll(async () => {
    await db.query(TRUNCATE);
    await app.close();
  });

  it('registers a pending affiliate under the SA with the given rate', async () => {
    const res = await register(saA.token, body('dina.e2e@example.com')).expect(
      201,
    );
    expect(dataOf(res)).toEqual({
      affiliator_id: expect.any(String) as string,
      name: 'Dina Downline',
      email: 'dina.e2e@example.com',
      status: 'pending_approval',
      commission_rate: '4.50',
      joined_at: expect.any(String) as string,
    });

    const [row] = await db.query<Data[]>(
      `SELECT u.status, u.role, ap.commission_rate, ap.super_affiliate_profile_id::text AS sa, ap.admin_profile_id AS admin,
              ap.affiliate_code, ap.approved_by, ap.approved_at
       FROM affiliator_profiles ap JOIN users u ON u.id = ap.user_id WHERE ap.id = $1`,
      [dataOf(res).affiliator_id],
    );
    expect(row).toEqual({
      status: 'pending_approval',
      role: 'affiliator',
      commission_rate: '4.50',
      sa: saA.id,
      admin: null,
      affiliate_code: null,
      approved_by: null,
      approved_at: null,
    });

    const pending = await get<{ items: { profile_id: string }[] }>(
      superadmin,
      '/admin/affiliates?status=pending_approval',
    );
    expect(pending.items.map((a) => a.profile_id)).toEqual([
      dataOf(res).affiliator_id,
    ]);
  });

  it.each([
    [0, '0.00'],
    [5, '5.00'],
  ])('accepts commission_rate %p', async (rate, stored) => {
    const res = await register(
      saB.token,
      body(`rate${rate}.e2e@example.com`, { commission_rate: rate }),
    ).expect(201);
    expect(dataOf(res).commission_rate).toBe(stored);
  });

  it.each([
    ['commission_rate 5.01', { commission_rate: 5.01 }],
    ['commission_rate 6', { commission_rate: 6 }],
    ['commission_rate -1', { commission_rate: -1 }],
    ['commission_rate 1.234', { commission_rate: 1.234 }],
    ['commission_rate "5"', { commission_rate: '5' }],
    ['commission_rate null', { commission_rate: null }],
    ['no commission_rate', { commission_rate: undefined }],
    ['referral_code', { referral_code: 'SA-OTHER' }],
    ['status', { status: 'active' }],
    ['super_affiliate_id', { super_affiliate_id: '2' }],
    ['a 7-character password', { password: '1234567' }],
  ])('rejects %s with 400 and creates nothing', async (_name, extra) => {
    const before = await counts();
    await register(saA.token, body('bad.e2e@example.com', extra)).expect(400);
    expect(await counts()).toEqual(before);
  });

  it('pending: no dashboard; approved: active with a code and the same rate, and both earn commission', async () => {
    const id = await registerOk(saA, body('eka.e2e@example.com'));
    const pendingToken = await login('eka.e2e@example.com', 'super-secret');
    await http()
      .get('/api/v1/affiliate/dashboard')
      .set(auth(pendingToken))
      .expect(403);

    const before = await downlineCounts(saA);
    await adminPost(`/admin/affiliates/${id}/approve`).expect(201);
    const item = await downlineItem(saA, id);
    expect(item).toMatchObject({ status: 'active', commission_rate: '4.50' });
    expect(item?.affiliate_code).toMatch(/^AFF/);
    expect(item?.approved_at).not.toBeNull();
    expect(await downlineCounts(saA)).toEqual(before.map((n) => Number(n) + 1));
    await get(pendingToken, '/affiliate/dashboard');

    // SA rule (default): 1%, only from Rp 1.000.000 per transaction.
    const code = item?.affiliate_code as string;
    expect(await pay(100000, code)).toEqual({
      status: 'paid',
      affiliate: 4500,
      superAffiliate: 0,
    });
    await http()
      .patch(`/api/v1/admin/super-affiliates/${saA.id}`)
      .set(auth(superadmin))
      .send({ threshold_amount: 100000 })
      .expect(200);
    expect(await pay(100000, code)).toEqual({
      status: 'paid',
      affiliate: 4500,
      superAffiliate: 1000,
    });
  });

  it('rejected: inactive, approved_at null, no dashboard, not counted', async () => {
    const before = await downlineCounts(saA);
    const id = await registerOk(saA, body('fajar.e2e@example.com'));
    expect(await downlineCounts(saA)).toEqual(before);
    await adminPost(`/admin/affiliates/${id}/reject`).expect(201);
    expect(await downlineItem(saA, id)).toMatchObject({
      status: 'inactive',
      approved_at: null,
      affiliate_code: null,
      commission_rate: '4.50',
    });
    expect(await downlineCounts(saA)).toEqual(before);

    const token = await login('fajar.e2e@example.com', 'super-secret');
    await http()
      .get('/api/v1/affiliate/dashboard')
      .set(auth(token))
      .expect(403);
    const [profile] = await db.query<Data[]>(
      'SELECT commission_balance, total_commission_earned FROM affiliator_profiles WHERE id = $1',
      [id],
    );
    expect(profile).toEqual({
      commission_balance: '0.00',
      total_commission_earned: '0.00',
    });
  });

  it('a taken email is 409 and leaves nothing behind, also for parallel requests', async () => {
    const before = await counts();
    await register(saB.token, body('dina.e2e@example.com')).expect(409);
    expect(await counts()).toEqual(before);

    const results = await Promise.all([
      register(saA.token, body('gita.e2e@example.com')),
      register(saB.token, body('gita.e2e@example.com')),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await counts()).toEqual({
      users: before.users + 1,
      profiles: before.profiles + 1,
    });
  });

  it('only a logged-in super affiliate may register', async () => {
    const before = await counts();
    const affiliator = await login('eka.e2e@example.com', 'super-secret');
    for (const token of [affiliator, admin, superadmin]) {
      await register(token, body('nope.e2e@example.com')).expect(403);
    }
    await register(null, body('nope.e2e@example.com')).expect(401);
    expect(await counts()).toEqual(before);
  });

  it('refuses an inactive or deleted SA who still has a token', async () => {
    const sa = await createSuperAffiliate('sa.c.register.e2e@example.com');
    const before = await counts();
    await http()
      .patch(`/api/v1/admin/super-affiliates/${sa.id}`)
      .set(auth(superadmin))
      .send({ status: 'inactive' })
      .expect(200);
    await register(sa.token, body('nope.e2e@example.com')).expect(403);
    await http()
      .delete(`/api/v1/admin/super-affiliates/${sa.id}`)
      .set(auth(superadmin))
      .expect(200);
    await register(sa.token, body('nope.e2e@example.com')).expect(404);
    expect(await counts()).toEqual(before);
  });

  it("SA A does not see SA B's registrations", async () => {
    const id = await registerOk(saB, body('hana.e2e@example.com'));
    expect(await downlineItem(saB, id)).toBeDefined();
    expect(await downlineItem(saA, id)).toBeUndefined();
  });

  it('an SA cannot change a commission rate afterwards', async () => {
    const [{ id }] = await db.query<{ id: string }[]>(
      `SELECT ap.id::text AS id FROM affiliator_profiles ap JOIN users u ON u.id = ap.user_id WHERE u.email = 'eka.e2e@example.com'`,
    );
    await http()
      .patch(`/api/v1/admin/affiliates/${id}/commission-rate`)
      .set(auth(saA.token))
      .send({ commission_rate: 5 })
      .expect(403);
    expect((await downlineItem(saA, id))?.commission_rate).toBe('4.50');
  });

  it('allows 10 requests a minute per client IP', async () => {
    const ip = '10.2.0.1';
    for (let i = 0; i < 10; i += 1) {
      await register(saA.token, {}, ip).expect(400);
    }
    await register(saA.token, {}, ip).expect(429);
    await register(saA.token, {}, '10.2.0.2').expect(400);
  });
});
