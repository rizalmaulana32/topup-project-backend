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

/**
 * Partial Berjangka (scheduled sends) for the admin role via /admin-panel.
 * Run ONLY with DB_NAME pointing at a throwaway database: this suite
 * TRUNCATEs. The 1s sweep interval is removed and driven by hand (sweep()),
 * so every installment in here is one we asked for.
 */
describe('Admin-panel scheduled sends (e2e)', () => {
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
  const sendsTo = (momoId: string) =>
    injectCoin.mock.calls.filter(([p]) => p.targetUserId === momoId).length;
  const row = async (id: string) =>
    (
      await dataSource.query<
        { status: string; amount_sent: string; next_run_at: Date | null }[]
      >(
        'SELECT status, amount_sent, next_run_at FROM manual_topups WHERE id = $1',
        [id],
      )
    )[0];
  const coinLimit = async (token: string) =>
    (
      (await http().get('/api/v1/admin-panel/me').set(auth(token)).expect(200))
        .body as { data: { coin_limit: string } }
    ).data.coin_limit;

  /** Makes the schedule due now and runs one sweep. */
  async function sweep(id: string) {
    await dataSource.query(
      `UPDATE manual_topups SET next_run_at = now() - interval '1 second' WHERE id = $1 AND next_run_at IS NOT NULL`,
      [id],
    );
    await manualTopups.processDueInstallments();
  }

  async function login(email: string, password: string): Promise<string> {
    const response = await http()
      .post('/api/v1/auth/login')
      .send({ email, password })
      .expect(201);
    return (response.body as { data: { access_token: string } }).data
      .access_token;
  }

  async function createAdmin(email: string, coinLimitValue: number) {
    const response = await http()
      .post('/api/v1/admin/manual-admins')
      .set(auth(superadmin))
      .send({
        name: email,
        email,
        password: 'admin-password',
        coin_limit: coinLimitValue,
      })
      .expect(201);
    return {
      profileId: (response.body as { data: { profile_id: string } }).data
        .profile_id,
      token: await login(email, 'admin-password'),
    };
  }

  async function schedule(
    token: string,
    body: Record<string, unknown>,
  ): Promise<{ id: string; status: string }> {
    const response = await http()
      .post('/api/v1/admin-panel/manual-topups')
      .set(auth(token))
      .send(body)
      .expect(201);
    return (response.body as { data: { id: string; status: string } }).data;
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
    await dataSource.query(
      'TRUNCATE TABLE manual_topup_sends, manual_topups, admin_profiles, commission_withdrawals, commission_logs, transactions, affiliator_profiles, platform_withdrawals, platform_revenue_logs, platform_settings, users, products RESTART IDENTITY CASCADE',
    );

    const users = dataSource.getRepository(User);
    await users.save(
      users.create({
        name: 'Root',
        email: 'root.admin-panel-schedule.e2e@example.com',
        passwordHash: await bcrypt.hash('root-password', 4),
        role: UserRole.SUPERADMIN,
        status: UserStatus.ACTIVE,
      }),
    );
    superadmin = await login(
      'root.admin-panel-schedule.e2e@example.com',
      'root-password',
    );
    adminA = await createAdmin('a.admin-panel-schedule.e2e@example.com', 100);
    adminB = await createAdmin('b.admin-panel-schedule.e2e@example.com', 1000);
  });

  afterAll(async () => {
    await dataSource.query(
      'TRUNCATE TABLE manual_topup_sends, manual_topups, admin_profiles, commission_withdrawals, commission_logs, transactions, affiliator_profiles, platform_withdrawals, platform_revenue_logs, platform_settings, users, products RESTART IDENTITY CASCADE',
    );
    await app.close();
  });

  let scheduleA: string;

  it('admin creates a schedule: active, fields stored, first send immediate, limit cut per send', async () => {
    const response = await http()
      .post('/api/v1/admin-panel/manual-topups')
      .set(auth(adminA.token))
      .send({
        momo_user_id: '70000001',
        total_amount: 100,
        amount_per_send: 40,
        interval_seconds: 5,
      })
      .expect(201);
    const data = (
      response.body as {
        data: {
          id: string;
          status: string;
          amount_per_send: string;
          interval_seconds: number;
          amount_sent: string;
          next_run_at: string | null;
        };
      }
    ).data;
    expect(data).toMatchObject({
      status: 'active',
      amount_per_send: '40.00',
      interval_seconds: 5,
      amount_sent: '40.00',
    });
    expect(data.next_run_at).not.toBeNull();
    expect(sendsTo('70000001')).toBe(1);
    expect(await coinLimit(adminA.token)).toBe('60.00');
    scheduleA = data.id;
  });

  it('validates like the superadmin endpoint', async () => {
    const post = (body: Record<string, unknown>, status: number) =>
      http()
        .post('/api/v1/admin-panel/manual-topups')
        .set(auth(adminA.token))
        .send({ momo_user_id: '70000002', ...body })
        .expect(status);
    await post(
      { total_amount: 50, amount_per_send: 10, interval_seconds: 4 },
      422,
    );
    await post({ total_amount: 50, amount_per_send: 10 }, 400);
    await post(
      { total_amount: 50, amount_per_send: 60, interval_seconds: 5 },
      400,
    );
    await post(
      { total_amount: 61, amount_per_send: 10, interval_seconds: 5 },
      400,
    );
    expect(sendsTo('70000002')).toBe(0);
  });

  it('pauses when the limit runs out mid-schedule and continues after a top-up + resume', async () => {
    await http()
      .patch(`/api/v1/admin/manual-admins/${adminA.profileId}/coin-limit`)
      .set(auth(superadmin))
      .send({ amount: -50 })
      .expect(200); // 60 -> 10, next send needs 40

    await sweep(scheduleA);
    expect((await row(scheduleA)).status).toBe('paused');
    expect(sendsTo('70000001')).toBe(1);
    await sweep(scheduleA);
    expect(sendsTo('70000001')).toBe(1);
    expect(await coinLimit(adminA.token)).toBe('10.00');

    await http()
      .patch(`/api/v1/admin/manual-admins/${adminA.profileId}/coin-limit`)
      .set(auth(superadmin))
      .send({ amount: 50 })
      .expect(200); // 10 -> 60
    const resumed = await http()
      .post(`/api/v1/admin-panel/manual-topups/${scheduleA}/resume`)
      .set(auth(adminA.token))
      .expect(201);
    expect((resumed.body as { data: { status: string } }).data.status).toBe(
      'active',
    );

    await sweep(scheduleA);
    expect(sendsTo('70000001')).toBe(2);
    expect((await row(scheduleA)).amount_sent).toBe('80.00');
    expect(await coinLimit(adminA.token)).toBe('20.00');
  });

  let scheduleB: string;

  it("can't touch another admin's schedule: 404 and the schedule is unchanged", async () => {
    scheduleB = (
      await schedule(adminB.token, {
        momo_user_id: '70000003',
        total_amount: 500,
        amount_per_send: 100,
        interval_seconds: 60,
      })
    ).id;
    const before = await row(scheduleB);

    for (const action of ['pause', 'resume', 'cancel']) {
      await http()
        .post(`/api/v1/admin-panel/manual-topups/${scheduleB}/${action}`)
        .set(auth(adminA.token))
        .expect(404);
    }
    await http()
      .get(`/api/v1/admin-panel/manual-topups/${scheduleB}/sends`)
      .set(auth(adminA.token))
      .expect(404);
    expect(await row(scheduleB)).toEqual(before);
  });

  it('rejects resuming a cancelled schedule with 409', async () => {
    const { id } = await schedule(adminA.token, {
      momo_user_id: '70000004',
      total_amount: 10,
      amount_per_send: 5,
      interval_seconds: 60,
    });
    await http()
      .post(`/api/v1/admin-panel/manual-topups/${id}/cancel`)
      .set(auth(adminA.token))
      .expect(201);
    await http()
      .post(`/api/v1/admin-panel/manual-topups/${id}/resume`)
      .set(auth(adminA.token))
      .expect(409);
  });

  it("superadmin sees the admin's schedules under manual-admins/:id/topups", async () => {
    const response = await http()
      .get(`/api/v1/admin/manual-admins/${adminA.profileId}/topups`)
      .set(auth(superadmin))
      .expect(200);
    const items = (
      response.body as {
        data: { items: { id: string; interval_seconds: number | null }[] };
      }
    ).data.items;
    expect(items.find((i) => i.id === scheduleA)?.interval_seconds).toBe(5);
  });

  it('deleting an admin cancels their unfinished schedules and the sweep stops sending', async () => {
    const paused = await schedule(adminB.token, {
      momo_user_id: '70000005',
      total_amount: 300,
      amount_per_send: 100,
      interval_seconds: 60,
    });
    await http()
      .post(`/api/v1/admin-panel/manual-topups/${paused.id}/pause`)
      .set(auth(adminB.token))
      .expect(201);

    await http()
      .delete(`/api/v1/admin/manual-admins/${adminB.profileId}`)
      .set(auth(superadmin))
      .expect(200);

    expect((await row(scheduleB)).status).toBe('cancelled');
    expect((await row(paused.id)).status).toBe('cancelled');
    await dataSource.query(
      `UPDATE manual_topups SET next_run_at = now() - interval '1 second' WHERE id = $1`,
      [scheduleB],
    );
    await manualTopups.processDueInstallments();
    expect(sendsTo('70000003')).toBe(1);
    expect(sendsTo('70000005')).toBe(1);
  });
});
