import { INestApplication, ValidationPipe } from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';
import { Test, TestingModule } from '@nestjs/testing';
import * as bcrypt from 'bcrypt';
import request from 'supertest';
import { App } from 'supertest/types';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import { ManualTopupService } from '../src/manual-topup/manual-topup.service';
import {
  InjectCoinParams,
  InjectCoinResult,
  PROVIDER_TOP_UP_PORT,
} from '../src/provider/provider-top-up.port';
import { User, UserRole, UserStatus } from '../src/users/entities/user.entity';

interface Limits {
  coin_limit: string;
  total_coin_sent: string;
  coin_sent_since_reset: string;
  coin_limit_reset_at: string | null;
}

/**
 * Superadmin reset of one admin's coin limit. Run ONLY with DB_NAME pointing
 * at a throwaway database: this suite TRUNCATEs. The 1s sweep interval is
 * removed and driven by hand.
 */
describe('Reset admin coin limit (e2e)', () => {
  let app: INestApplication<App>;
  let dataSource: DataSource;
  let manualTopups: ManualTopupService;
  let superadmin: string;
  let adminA: { token: string; profileId: string };
  let adminB: { token: string; profileId: string };

  const injectCoin = jest.fn<Promise<InjectCoinResult>, [InjectCoinParams]>(
    () => Promise.resolve({ success: true, response: 'ok' }),
  );
  const provider = {
    checkId: jest.fn((_game: string, id: string) =>
      Promise.resolve({ username: `Player_${id}`, avatarUrl: null }),
    ),
    injectCoin,
    getBalance: jest.fn(() => Promise.resolve(1_000_000)),
  };

  const http = () => request(app.getHttpServer());
  const auth = (token: string) => ({ Authorization: `Bearer ${token}` });
  const admins = '/api/v1/admin/manual-admins';
  const TRUNCATE =
    'TRUNCATE TABLE manual_topup_sends, manual_topups, admin_profiles, commission_withdrawals, commission_logs, transactions, manual_payment_methods, coin_sends, affiliator_profiles, platform_withdrawals, platform_revenue_logs, platform_settings, users, products RESTART IDENTITY CASCADE';

  async function login(email: string, password: string): Promise<string> {
    const response = await http()
      .post('/api/v1/auth/login')
      .send({ email, password })
      .expect(201);
    return (response.body as { data: { access_token: string } }).data
      .access_token;
  }

  let adminCount = 0;
  async function createAdmin(coinLimit: number) {
    const email = `reset-limit-${++adminCount}.e2e@example.com`;
    const response = await http()
      .post(admins)
      .set(auth(superadmin))
      .send({
        name: email,
        email,
        password: 'admin-password',
        coin_limit: coinLimit,
      })
      .expect(201);
    return {
      profileId: (response.body as { data: { profile_id: string } }).data
        .profile_id,
      token: await login(email, 'admin-password'),
    };
  }

  const reset = (profileId: string, body: object, token = superadmin) =>
    http()
      .post(`${admins}/${profileId}/reset-coin-limit`)
      .set(auth(token))
      .send(body);

  let player = 60000000;
  const send = (token: string, amount: number) =>
    http()
      .post('/api/v1/admin-panel/manual-topups')
      .set(auth(token))
      .send({ momo_user_id: String(++player), total_amount: amount });

  /** The four fields, after checking list, detail and /admin-panel/me agree. */
  async function limits(admin: {
    token: string;
    profileId: string;
  }): Promise<Limits> {
    const pick = (data: Limits): Limits => ({
      coin_limit: data.coin_limit,
      total_coin_sent: data.total_coin_sent,
      coin_sent_since_reset: data.coin_sent_since_reset,
      coin_limit_reset_at: data.coin_limit_reset_at,
    });
    const get = async (url: string, token: string) =>
      (await http().get(url).set(auth(token)).expect(200)).body as {
        data: unknown;
      };
    const me = pick(
      (await get('/api/v1/admin-panel/me', admin.token)).data as Limits,
    );
    const detail = pick(
      (await get(`${admins}/${admin.profileId}`, superadmin)).data as Limits,
    );
    const listed = (
      (await get(admins, superadmin)).data as (Limits & {
        profile_id: string;
      })[]
    ).find((a) => a.profile_id === admin.profileId);
    expect(detail).toEqual(me);
    expect(pick(listed!)).toEqual(me);
    return me;
  }

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(PROVIDER_TOP_UP_PORT)
      .useValue(provider)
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

    const registry = moduleFixture.get(SchedulerRegistry);
    for (const name of registry.getIntervals()) registry.deleteInterval(name);

    dataSource = moduleFixture.get(DataSource);
    manualTopups = moduleFixture.get(ManualTopupService);
    await dataSource.query(TRUNCATE);

    const users = dataSource.getRepository(User);
    await users.save(
      users.create({
        name: 'Root',
        email: 'root.reset-limit.e2e@example.com',
        passwordHash: await bcrypt.hash('root-password', 4),
        role: UserRole.SUPERADMIN,
        status: UserStatus.ACTIVE,
      }),
    );
    superadmin = await login(
      'root.reset-limit.e2e@example.com',
      'root-password',
    );
  });

  beforeEach(async () => {
    adminA = await createAdmin(100000);
    adminB = await createAdmin(100000);
  });

  afterAll(async () => {
    await dataSource.query(TRUNCATE);
    await app.close();
  });

  it('never reset: coin_sent_since_reset equals total_coin_sent', async () => {
    await send(adminA.token, 70000).expect(201);
    expect(await limits(adminA)).toEqual({
      coin_limit: '30000.00',
      total_coin_sent: '70000.00',
      coin_sent_since_reset: '70000.00',
      coin_limit_reset_at: null,
    });
  });

  it('replaces the rest of the limit, restarts the used count and keeps the history', async () => {
    await send(adminA.token, 70000).expect(201);
    await send(adminB.token, 1000).expect(201);
    const b = await limits(adminB);

    const response = await reset(adminA.profileId, {
      coin_limit: 50000,
    }).expect(201);
    const { data } = response.body as { data: Limits };
    expect(data).toEqual({
      profile_id: adminA.profileId,
      coin_limit: '50000.00',
      total_coin_sent: '70000.00',
      coin_sent_since_reset: '0.00',
      coin_limit_reset_at: expect.any(String) as string,
    });
    const age = Date.now() - Date.parse(data.coin_limit_reset_at!);
    expect(Math.abs(age)).toBeLessThan(60_000);

    expect(await limits(adminA)).toEqual({
      coin_limit: '50000.00',
      total_coin_sent: '70000.00',
      coin_sent_since_reset: '0.00',
      coin_limit_reset_at: data.coin_limit_reset_at,
    });
    const transfers = await http()
      .get('/api/v1/admin-panel/transfers')
      .set(auth(adminA.token))
      .expect(200);
    expect(
      (transfers.body as { data: { items: { amount: string }[] } }).data.items,
    ).toEqual([expect.objectContaining({ amount: '70000.00' })]);
    expect(await limits(adminB)).toEqual(b);

    await send(adminA.token, 10000).expect(201);
    expect(await limits(adminA)).toMatchObject({
      coin_limit: '40000.00',
      total_coin_sent: '80000.00',
      coin_sent_since_reset: '10000.00',
    });
  });

  it('PATCH coin-limit after a reset changes only what is left; a second reset counts again from 0', async () => {
    await send(adminA.token, 70000).expect(201);
    await reset(adminA.profileId, { coin_limit: 50000 }).expect(201);
    await send(adminA.token, 10000).expect(201);
    const before = await limits(adminA);

    await http()
      .patch(`${admins}/${adminA.profileId}/coin-limit`)
      .set(auth(superadmin))
      .send({ amount: 5000 })
      .expect(200);
    expect(await limits(adminA)).toEqual({ ...before, coin_limit: '45000.00' });

    await reset(adminA.profileId, { coin_limit: 20000 }).expect(201);
    const second = await limits(adminA);
    expect(second).toMatchObject({
      coin_limit: '20000.00',
      total_coin_sent: '80000.00',
      coin_sent_since_reset: '0.00',
    });
    expect(Date.parse(second.coin_limit_reset_at!)).toBeGreaterThan(
      Date.parse(before.coin_limit_reset_at!),
    );
    await send(adminA.token, 3000).expect(201);
    expect(await limits(adminA)).toMatchObject({
      coin_limit: '17000.00',
      total_coin_sent: '83000.00',
      coin_sent_since_reset: '3000.00',
    });
  });

  it('after a reset to 0 the admin cannot send', async () => {
    await reset(adminA.profileId, { coin_limit: 0 }).expect(201);
    injectCoin.mockClear();
    await send(adminA.token, 1).expect(400);
    expect(injectCoin).not.toHaveBeenCalled();
    expect((await limits(adminA)).coin_limit).toBe('0.00');
  });

  it('accepts the maximum', async () => {
    await reset(adminA.profileId, { coin_limit: 999999999999 }).expect(201);
    expect((await limits(adminA)).coin_limit).toBe('999999999999.00');
  });

  it.each([
    [{}],
    [{ coin_limit: null }],
    [{ coin_limit: -1 }],
    [{ coin_limit: 1.5 }],
    [{ coin_limit: '50000' }],
    [{ coin_limit: 1000000000000 }],
    [{ coin_limit: 50000, total_coin_sent: 0 }],
  ])('refuses %j with 400 and changes nothing', async (body) => {
    await send(adminA.token, 70000).expect(201);
    const before = await limits(adminA);
    await reset(adminA.profileId, body).expect(400);
    expect(await limits(adminA)).toEqual(before);
  });

  it('401 without login, 403 for an admin, 404 for an unknown or deleted admin', async () => {
    const before = await limits(adminA);
    const body = { coin_limit: 5 };
    await http()
      .post(`${admins}/${adminA.profileId}/reset-coin-limit`)
      .send(body)
      .expect(401);
    await reset(adminA.profileId, body, adminA.token).expect(403);
    expect(await limits(adminA)).toEqual(before);

    await reset('999999', body).expect(404);
    await http()
      .delete(`${admins}/${adminB.profileId}`)
      .set(auth(superadmin))
      .expect(200);
    await reset(adminB.profileId, body).expect(404);
    const [deleted] = await dataSource.query<Limits[]>(
      'SELECT coin_limit, coin_limit_reset_at FROM admin_profiles WHERE id = $1',
      [adminB.profileId],
    );
    expect(deleted).toEqual({
      coin_limit: '100000.00',
      coin_limit_reset_at: null,
    });
  });

  it('an active schedule goes on with the new limit; a paused one stays paused until resumed', async () => {
    const schedule = async () =>
      (
        (
          await http()
            .post('/api/v1/admin-panel/manual-topups')
            .set(auth(adminA.token))
            .send({
              momo_user_id: String(++player),
              total_amount: 300,
              amount_per_send: 100,
              interval_seconds: 60,
            })
            .expect(201)
        ).body as { data: { id: string } }
      ).data.id;
    const sweep = async () => {
      await dataSource.query(
        `UPDATE manual_topups SET next_run_at = now() - interval '1 second' WHERE next_run_at IS NOT NULL`,
      );
      await manualTopups.processDueInstallments();
    };
    const row = async (id: string) =>
      (
        await dataSource.query<{ status: string; amount_sent: string }[]>(
          'SELECT status, amount_sent FROM manual_topups WHERE id = $1',
          [id],
        )
      )[0];
    const active = await schedule();
    const paused = await schedule();
    await http()
      .post(`/api/v1/admin-panel/manual-topups/${paused}/pause`)
      .set(auth(adminA.token))
      .expect(201);

    await reset(adminA.profileId, { coin_limit: 1000 }).expect(201);
    await sweep();
    expect(await row(active)).toEqual({
      status: 'active',
      amount_sent: '200.00',
    });
    expect(await row(paused)).toEqual({
      status: 'paused',
      amount_sent: '100.00',
    });
    expect(await limits(adminA)).toMatchObject({
      coin_limit: '900.00',
      coin_sent_since_reset: '100.00',
    });

    await http()
      .post(`/api/v1/admin-panel/manual-topups/${paused}/resume`)
      .set(auth(adminA.token))
      .expect(201);
    await sweep();
    expect((await row(paused)).amount_sent).toBe('200.00');
  });

  it('a manual order approved by the approval admin after a reset counts too', async () => {
    await http()
      .post('/api/v1/admin/manual-payment-methods')
      .set(auth(superadmin))
      .send({
        type: 'bank',
        provider: 'bca',
        account_number: '1234567890',
        account_holder: 'PT Contoh',
        is_active: true,
      })
      .expect(201);
    await http()
      .patch('/api/v1/admin/settings')
      .set(auth(superadmin))
      .send({ payment_mode: 'manual' })
      .expect(200);
    await http()
      .put('/api/v1/admin/approval-delegation')
      .set(auth(superadmin))
      .send({ admin_profile_id: adminA.profileId })
      .expect(200);
    const [{ id: methodId }] = await dataSource.query<{ id: string }[]>(
      'SELECT id FROM manual_payment_methods',
    );

    /** Orders, confirms and approves as admin A; returns the coin sent. */
    const approveOrder = async () => {
      const checkout = await http()
        .post('/api/v1/topup/checkout-manual')
        .send({
          amount: 20000,
          target_user_id: String(++player),
          manual_payment_method_id: methodId,
        })
        .expect(201);
      const { transaction_id, payment_token } = (
        checkout.body as {
          data: { transaction_id: string; payment_token: string };
        }
      ).data;
      await http()
        .post(`/api/v1/topup/transactions/${transaction_id}/confirm-payment`)
        .send({ payment_token })
        .expect(200);
      await http()
        .post(`/api/v1/admin/manual-orders/${transaction_id}/approve`)
        .set(auth(adminA.token))
        .expect(201);
      const [{ coin_amount }] = await dataSource.query<
        { coin_amount: string }[]
      >('SELECT coin_amount FROM transactions WHERE id = $1', [transaction_id]);
      return Number(coin_amount);
    };

    const before = await approveOrder();
    await reset(adminA.profileId, { coin_limit: 50000 }).expect(201);
    const after = await approveOrder();
    expect(after).toBeGreaterThan(0);
    expect(await limits(adminA)).toMatchObject({
      coin_limit: (50000 - after).toFixed(2),
      total_coin_sent: (before + after).toFixed(2),
      coin_sent_since_reset: after.toFixed(2),
    });
  });

  it('a send in flight during the reset: refused refunds to the new limit, delivered counts in the new period', async () => {
    injectCoin.mockImplementationOnce(async () => {
      await reset(adminA.profileId, { coin_limit: 50000 }).expect(201);
      return { success: false, rejected: true, response: 'refused' };
    });
    await send(adminA.token, 1000);
    expect(await limits(adminA)).toMatchObject({
      coin_limit: '51000.00',
      total_coin_sent: '0.00',
      coin_sent_since_reset: '0.00',
    });

    injectCoin.mockImplementationOnce(async () => {
      await reset(adminB.profileId, { coin_limit: 50000 }).expect(201);
      return { success: true, response: 'ok' };
    });
    await send(adminB.token, 1000).expect(201);
    expect(await limits(adminB)).toMatchObject({
      coin_limit: '50000.00',
      total_coin_sent: '1000.00',
      coin_sent_since_reset: '1000.00',
    });
  });
});
