import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import * as bcrypt from 'bcrypt';
import request from 'supertest';
import { App } from 'supertest/types';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import { User, UserRole, UserStatus } from '../src/users/entities/user.entity';

/**
 * The superadmin changes the login email of an affiliate, a super affiliate
 * and an admin.
 * Run ONLY with DB_NAME pointing at a throwaway database: this suite TRUNCATEs.
 */
const TRUNCATE =
  'TRUNCATE TABLE affiliator_profiles, super_affiliate_profiles, admin_profiles, platform_settings, users RESTART IDENTITY CASCADE';
const PASSWORD = 'super-secret';
const KINDS = ['affiliate', 'super_affiliate', 'admin'] as const;
type Kind = (typeof KINDS)[number];

type Data = Record<string, unknown>;
const dataOf = <T = Data>(res: { body: unknown }) =>
  (res.body as { data: T }).data;

describe('Superadmin changes an account email (e2e)', () => {
  let app: INestApplication<App>;
  let db: DataSource;
  let superadmin: string;
  let counter = 0;

  const http = () => request(app.getHttpServer());
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const login = (email: string, password = PASSWORD) =>
    http().post('/api/v1/auth/login').send({ email, password });
  const tokenOf = async (email: string) =>
    dataOf<{ access_token: string }>(await login(email).expect(201))
      .access_token;
  const newEmail = (prefix: string) => `${prefix}${(counter += 1)}@example.com`;

  const PATHS: Record<Kind, (id: string) => string> = {
    affiliate: (id) => `/api/v1/admin/affiliates/${id}/email`,
    super_affiliate: (id) => `/api/v1/admin/super-affiliates/${id}`,
    admin: (id) => `/api/v1/admin/manual-admins/${id}`,
  };
  const DELETE_PATHS: Record<Kind, (id: string) => string> = {
    affiliate: (id) => `/api/v1/admin/affiliates/${id}`,
    super_affiliate: PATHS.super_affiliate,
    admin: PATHS.admin,
  };
  const patch = (kind: Kind, id: string, body: Data, token = superadmin) =>
    http().patch(PATHS[kind](id)).set(auth(token)).send(body);

  /** Creates an account through its own admin endpoint; returns the profile id. */
  async function create(kind: Kind, email: string): Promise<string> {
    const bank = {
      phone_number: '0811',
      bank_name: 'BCA',
      account_number: '999',
      account_holder: 'Holder',
    };
    const base = { name: 'Original', email, password: PASSWORD };
    const [path, body] = {
      affiliate: ['affiliates', { ...base, ...bank }],
      super_affiliate: ['super-affiliates', { ...base, ...bank }],
      admin: ['manual-admins', { ...base, coin_limit: 0 }],
    }[kind] as [string, Data];
    await http()
      .post(`/api/v1/admin/${path}`)
      .set(auth(superadmin))
      .send(body)
      .expect(201);
    return (await stored(email)).profile_id;
  }

  /** The account as the database has it. */
  async function stored(email: string) {
    const rows = await db.query<
      {
        profile_id: string;
        name: string;
        code: string;
        status: string;
        approved_at: Date | null;
      }[]
    >(
      `SELECT COALESCE(af.id, sa.id, ad.id)::text AS profile_id, u.name, u.status,
              COALESCE(af.affiliate_code, sa.referral_code, ad.referral_code) AS code, af.approved_at
       FROM users u
       LEFT JOIN affiliator_profiles af ON af.user_id = u.id
       LEFT JOIN super_affiliate_profiles sa ON sa.user_id = u.id
       LEFT JOIN admin_profiles ad ON ad.user_id = u.id
       WHERE u.email = $1`,
      [email],
    );
    expect(rows).toHaveLength(1);
    return rows[0];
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
    await db.query(TRUNCATE);
    const users = db.getRepository(User);
    await users.save(
      users.create({
        name: 'Root',
        email: 'root@example.com',
        passwordHash: await bcrypt.hash(PASSWORD, 4),
        role: UserRole.SUPERADMIN,
        status: UserStatus.ACTIVE,
      }),
    );
    superadmin = await tokenOf('root@example.com');
  });

  afterAll(async () => {
    await db.query(TRUNCATE);
    await app.close();
  });

  describe.each(KINDS)('%s', (kind) => {
    it('logs in with the new email only, with the same password', async () => {
      const old = newEmail('old');
      const id = await create(kind, old);
      const before = await stored(old);
      const email = newEmail('baru');

      const res = await patch(kind, id, {
        email: `  ${email.replace('baru', 'Baru').replace('example', 'Example')} `,
      }).expect(200);

      if (kind === 'affiliate') {
        expect(dataOf(res)).toEqual({ profile_id: id, email });
      } else {
        expect(dataOf(res).email).toBe(email);
      }
      expect(await stored(email)).toEqual(before);
      await login(email).expect(201);
      await login(old).expect(401);
      await login(email, 'wrong-password').expect(401);
    });

    it('a token issued before the change still works', async () => {
      const old = newEmail('old');
      const id = await create(kind, old);
      const token = await tokenOf(old);
      await patch(kind, id, { email: newEmail('baru') }).expect(200);
      const own = {
        affiliate: 'affiliate/dashboard',
        super_affiliate: 'super-affiliate/dashboard',
        admin: 'admin-panel/me',
      }[kind];
      await http().get(`/api/v1/${own}`).set(auth(token)).expect(200);
    });

    it("accepts the account's own email", async () => {
      const email = newEmail('own');
      const id = await create(kind, email);
      await patch(kind, id, { email }).expect(200);
      await login(email).expect(201);
    });

    it.each([...KINDS, 'superadmin'] as const)(
      'refuses an email used by a %s with 409',
      async (other) => {
        const email = newEmail('mine');
        const id = await create(kind, email);
        let taken = 'root@example.com';
        if (other !== 'superadmin') {
          taken = newEmail('taken');
          await create(other, taken);
        }
        const res = await patch(kind, id, { email: taken }).expect(409);
        expect((res.body as { message: string }).message).toBe(
          `Email ${taken} is already registered`,
        );
        await login(email).expect(201);
      },
    );

    it('two accounts asking for one email in parallel: one 200, one 409', async () => {
      const ids = [
        await create(kind, newEmail('race')),
        await create(kind, newEmail('race')),
      ];
      const email = newEmail('won');
      const results = await Promise.all(
        ids.map((id) => patch(kind, id, { email })),
      );
      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    });

    it.each([['not-an-email'], [''], ['   '], [null], [123]])(
      'rejects email %p with 400',
      async (value) => {
        const email = newEmail('valid');
        const id = await create(kind, email);
        await patch(kind, id, { email: value }).expect(400);
        await login(email).expect(201);
      },
    );

    it('only the superadmin may do it', async () => {
      const email = newEmail('guard');
      const id = await create(kind, email);
      for (const other of KINDS) {
        const otherEmail = newEmail('caller');
        await create(other, otherEmail);
        const token = await tokenOf(otherEmail);
        await patch(kind, id, { email: newEmail('nope') }, token).expect(403);
      }
      await http().patch(PATHS[kind](id)).send({ email }).expect(401);
      await login(email).expect(201);
    });

    it('404 for an unknown or deleted profile', async () => {
      await patch(kind, '999999', { email: newEmail('nope') }).expect(404);
      const id = await create(kind, newEmail('gone'));
      await http()
        .delete(DELETE_PATHS[kind](id))
        .set(auth(superadmin))
        .expect(200);
      await patch(kind, id, { email: newEmail('nope') }).expect(404);
    });
  });

  it.each(['super_affiliate', 'admin'] as const)(
    '%s: a taken email saves none of the other fields',
    async (kind) => {
      const email = newEmail('atomic');
      const id = await create(kind, email);
      const before = await stored(email);
      await patch(kind, id, {
        name: 'Changed',
        referral_code: `CHANGED-${id}`,
        email: 'root@example.com',
      }).expect(409);
      expect(await stored(email)).toEqual(before);
    },
  );

  it.each(['super_affiliate', 'admin'] as const)(
    '%s: a taken referral code does not save the email either',
    async (kind) => {
      const other = newEmail('owner');
      await create('affiliate', other);
      const email = newEmail('atomic');
      const id = await create(kind, email);
      const before = await stored(email);
      await patch(kind, id, {
        name: 'Changed',
        referral_code: (await stored(other)).code,
        email: newEmail('nope'),
      }).expect(409);
      expect(await stored(email)).toEqual(before);
    },
  );

  it('super affiliate: name, email, code and rate can change in one request', async () => {
    const id = await create('super_affiliate', newEmail('all'));
    const email = newEmail('all');
    const res = await patch('super_affiliate', id, {
      name: 'Renamed',
      email,
      referral_code: 'SA-RENAMED',
      commission_rate: 2,
    }).expect(200);
    expect(dataOf(res)).toMatchObject({
      name: 'Renamed',
      email,
      referral_code: 'SA-RENAMED',
      commission_rate: '2.00',
    });
  });

  it.each([UserStatus.PENDING_APPROVAL, UserStatus.INACTIVE])(
    'affiliate: a %s account keeps its status and approval',
    async (status) => {
      const old = newEmail('status');
      const id = await create('affiliate', old);
      await db.query('UPDATE users SET status = $1 WHERE email = $2', [
        status,
        old,
      ]);
      await db.query(
        'UPDATE affiliator_profiles SET approved_at = NULL, approved_by = NULL WHERE id = $1',
        [id],
      );
      const before = await stored(old);
      const email = newEmail('status');
      await patch('affiliate', id, { email }).expect(200);
      expect(before).toMatchObject({ status, approved_at: null });
      expect(await stored(email)).toEqual(before);
    },
  );
});
