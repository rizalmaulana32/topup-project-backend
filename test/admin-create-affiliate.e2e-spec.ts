import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import * as bcrypt from 'bcrypt';
import request from 'supertest';
import { App } from 'supertest/types';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import { User, UserRole, UserStatus } from '../src/users/entities/user.entity';

/**
 * Public affiliate sign-up is closed (2026-11-30): only the superadmin
 * creates affiliates, active at once, in one DB transaction.
 * Run ONLY with DB_NAME pointing at a throwaway database: this suite TRUNCATEs.
 */
describe('Superadmin creates affiliates (e2e)', () => {
  let app: INestApplication<App>;
  let db: DataSource;
  let superadmin: string;
  let superadminId: string;
  let admin: string;
  let adminCode: string;

  const http = () => request(app.getHttpServer());
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const body = (email: string, extra: Record<string, unknown> = {}) => ({
    name: 'Ana Affiliate',
    email,
    password: 'super-secret',
    bank_name: 'BCA',
    account_number: '1234567890',
    account_holder: 'Ana Affiliate',
    phone_number: '081234567890',
    ...extra,
  });
  const create = (token: string, payload: Record<string, unknown>) =>
    http().post('/api/v1/admin/affiliates').set(auth(token)).send(payload);
  const countByEmail = async (email: string) => {
    const [row] = await db.query<{ users: string; profiles: string }[]>(
      `SELECT (SELECT count(*) FROM users WHERE email = $1) AS users,
              (SELECT count(*) FROM affiliator_profiles ap JOIN users u ON u.id = ap.user_id WHERE u.email = $1) AS profiles`,
      [email],
    );
    return { users: Number(row.users), profiles: Number(row.profiles) };
  };

  async function login(email: string, password: string): Promise<string> {
    const res = await http()
      .post('/api/v1/auth/login')
      .send({ email, password })
      .expect(201);
    return (res.body as { data: { access_token: string } }).data.access_token;
  }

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
    await db.query(
      'TRUNCATE TABLE commission_logs, commission_withdrawals, affiliator_profiles, admin_profiles, platform_settings, users RESTART IDENTITY CASCADE',
    );

    const users = db.getRepository(User);
    const root = await users.save(
      users.create({
        name: 'Root',
        email: 'root.create-affiliate.e2e@example.com',
        passwordHash: await bcrypt.hash('secret-password', 4),
        role: UserRole.SUPERADMIN,
        status: UserStatus.ACTIVE,
      }),
    );
    superadminId = root.id;
    superadmin = await login(root.email, 'secret-password');

    await http()
      .post('/api/v1/admin/manual-admins')
      .set(auth(superadmin))
      .send({
        name: 'Admin Budi',
        email: 'budi.create-affiliate.e2e@example.com',
        password: 'admin-password',
        coin_limit: 100000,
      })
      .expect(201);
    admin = await login(
      'budi.create-affiliate.e2e@example.com',
      'admin-password',
    );
    [{ referral_code: adminCode }] = await db.query<
      { referral_code: string }[]
    >(
      `SELECT ap.referral_code FROM admin_profiles ap JOIN users u ON u.id = ap.user_id WHERE u.email = $1`,
      ['budi.create-affiliate.e2e@example.com'],
    );
  });

  afterAll(async () => {
    await db.query(
      'TRUNCATE TABLE commission_logs, commission_withdrawals, affiliator_profiles, admin_profiles, platform_settings, users RESTART IDENTITY CASCADE',
    );
    await app.close();
  });

  it('has no public sign-up or email check any more', async () => {
    await http()
      .post('/api/v1/affiliate/register')
      .send(body('public.e2e@example.com'))
      .expect(404);
    await http()
      .get('/api/v1/affiliate/check-email')
      .query({ email: 'public.e2e@example.com' })
      .expect(404);
    expect(await countByEmail('public.e2e@example.com')).toEqual({
      users: 0,
      profiles: 0,
    });
  });

  it('creates an active affiliate under the given upline, approved by the superadmin', async () => {
    const res = await create(
      superadmin,
      body('ana.e2e@example.com', { referral_code: adminCode }),
    ).expect(201);
    const data = (res.body as { data: Record<string, unknown> }).data;
    expect(data).toMatchObject({
      profile_id: expect.any(String) as string,
      email: 'ana.e2e@example.com',
      status: UserStatus.ACTIVE,
    });
    expect(data.affiliate_code).toMatch(/^AFF/);

    const [row] = await db.query<
      {
        approved_by: string;
        approved_at: Date | null;
        admin_profile_id: string | null;
        commission_rate: string;
        global_rate: string;
      }[]
    >(
      `SELECT ap.approved_by::text, ap.approved_at, ap.admin_profile_id::text, ap.commission_rate,
              (SELECT global_commission_rate FROM platform_settings LIMIT 1) AS global_rate
       FROM affiliator_profiles ap WHERE ap.id = $1`,
      [data.profile_id],
    );
    expect(row.approved_by).toBe(String(superadminId));
    expect(row.approved_at).not.toBeNull();
    expect(row.admin_profile_id).not.toBeNull();
    if (row.global_rate !== null) {
      expect(row.commission_rate).toBe(row.global_rate);
    }

    // Logs in and reaches the dashboard straight away.
    const token = await login('ana.e2e@example.com', 'super-secret');
    await http()
      .get('/api/v1/affiliate/dashboard')
      .set(auth(token))
      .expect(200);
  });

  it('matches GET /admin/affiliates/:id', async () => {
    const res = await create(superadmin, body('sari.e2e@example.com')).expect(
      201,
    );
    const created = (res.body as { data: { profile_id: string } }).data;
    const detail = await http()
      .get(`/api/v1/admin/affiliates/${created.profile_id}`)
      .set(auth(superadmin))
      .expect(200);
    expect(created).toEqual((detail.body as { data: unknown }).data);
  });

  it('is superadmin only', async () => {
    const affiliate = await login('ana.e2e@example.com', 'super-secret');
    for (const token of [admin, affiliate]) {
      await create(token, body('nope.e2e@example.com')).expect(403);
    }
    expect(await countByEmail('nope.e2e@example.com')).toEqual({
      users: 0,
      profiles: 0,
    });
  });

  it('rejects a taken email with 409 and leaves nothing behind', async () => {
    const res = await create(
      superadmin,
      body('ana.e2e@example.com', { name: 'Ana Kedua' }),
    ).expect(409);
    expect((res.body as { message: string }).message).toBe(
      'Email ana.e2e@example.com is already registered',
    );
    expect(await countByEmail('ana.e2e@example.com')).toEqual({
      users: 1,
      profiles: 1,
    });
    const [{ n }] = await db.query<{ n: string }[]>(
      `SELECT count(*) AS n FROM users WHERE name = 'Ana Kedua'`,
    );
    expect(Number(n)).toBe(0);
  });

  it('rejects an unknown upline code with 400 and leaves nothing behind', async () => {
    await create(
      superadmin,
      body('lost.e2e@example.com', { referral_code: 'ADM-NOPE' }),
    ).expect(400);
    expect(await countByEmail('lost.e2e@example.com')).toEqual({
      users: 0,
      profiles: 0,
    });
  });

  it('still approves an old pending affiliate', async () => {
    const res = await create(superadmin, body('old.e2e@example.com')).expect(
      201,
    );
    const { profile_id: profileId, user_id: userId } = (
      res.body as { data: { profile_id: string; user_id: string } }
    ).data;
    // Shape of an application made before sign-up was closed.
    await db.query(
      `UPDATE users SET status = 'pending_approval' WHERE id = $1`,
      [userId],
    );
    await db.query(
      `UPDATE affiliator_profiles SET affiliate_code = NULL, approved_by = NULL, approved_at = NULL WHERE id = $1`,
      [profileId],
    );

    const approved = await http()
      .post(`/api/v1/admin/affiliates/${profileId}/approve`)
      .set(auth(superadmin))
      .send({})
      .expect(201);
    expect(
      (approved.body as { data: { affiliate_code: string } }).data
        .affiliate_code,
    ).toMatch(/^AFF/);
    const [{ status }] = await db.query<{ status: string }[]>(
      'SELECT status FROM users WHERE id = $1',
      [userId],
    );
    expect(status).toBe(UserStatus.ACTIVE);
  });
});
