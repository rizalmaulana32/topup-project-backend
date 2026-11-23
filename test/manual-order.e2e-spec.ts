import { INestApplication, ValidationPipe } from '@nestjs/common';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Test, TestingModule } from '@nestjs/testing';
import * as bcrypt from 'bcrypt';
import request from 'supertest';
import { App } from 'supertest/types';
import { DataSource, Repository } from 'typeorm';
import { AppModule } from '../src/app.module';
import { AdminProfile } from '../src/manual-topup/entities/admin-profile.entity';
import { NotificationsService } from '../src/notifications/notifications.service';
import {
  InjectCoinParams,
  InjectCoinResult,
  PROVIDER_TOP_UP_PORT,
} from '../src/provider/provider-top-up.port';
import { User, UserRole, UserStatus } from '../src/users/entities/user.entity';

/**
 * Manual orders (PRD 2026-11-23-order-manual-design.md) against a real
 * Postgres. Run ONLY with DB_NAME pointing at a throwaway database: this
 * suite TRUNCATEs. The provider port and the FCM notifier are replaced by
 * spies so coin sends can be counted, delayed and made to fail.
 */
describe('Manual orders (e2e)', () => {
  let app: INestApplication<App>;
  let dataSource: DataSource;
  let superadminToken: string;
  let adminToken: string;
  let adminUserId: string;

  const PNG = Buffer.from(
    '89504e470d0a1a0a0000000d4948445200000001000000010806000000',
    'hex',
  );

  const injectCoin = jest.fn<Promise<InjectCoinResult>, [InjectCoinParams]>();
  const provider = {
    checkId: jest.fn((_game: string, id: string) =>
      Promise.resolve({ username: `Player_${id}`, avatarUrl: null }),
    ),
    injectCoin,
    getBalance: jest.fn(() => Promise.resolve(1_000_000)),
  };
  const notifier = { notifyManualOrderConfirmed: jest.fn() };

  /** A fresh client IP per call, so the per-IP throttles never interfere. */
  let ipCounter = 0;
  const ip = () => {
    ipCounter += 1;
    return `10.${Math.floor(ipCounter / 65000)}.${Math.floor(ipCounter / 250) % 250}.${(ipCounter % 250) + 1}`;
  };

  const http = () => request(app.getHttpServer());
  const asSuperadmin = { Authorization: '' };
  const asAdmin = { Authorization: '' };

  /** Moves an order's creation time back, e.g. ageOrder(id, '11 minutes'). */
  const ageOrder = (id: string, interval: string) =>
    dataSource.query(
      `UPDATE transactions SET created_at = now() - $2::interval WHERE id = $1`,
      [id, interval],
    );

  async function login(email: string, password: string): Promise<string> {
    const response = await http()
      .post('/api/v1/auth/login')
      .send({ email, password })
      .expect(201);
    return (response.body as { data: { access_token: string } }).data
      .access_token;
  }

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
    await app.init();

    dataSource = moduleFixture.get(DataSource);
    const users: Repository<User> = moduleFixture.get(getRepositoryToken(User));
    await dataSource.query(
      'TRUNCATE TABLE manual_topup_sends, manual_topups, admin_profiles, commission_withdrawals, commission_logs, transactions, affiliator_profiles, platform_withdrawals, platform_revenue_logs, platform_settings, coin_sends, device_tokens, users, products RESTART IDENTITY CASCADE',
    );

    const passwordHash = await bcrypt.hash('secret-password', 4);
    const superadmin = await users.save(
      users.create({
        name: 'Root',
        email: 'root.manual-order.e2e@example.com',
        passwordHash,
        role: UserRole.SUPERADMIN,
        status: UserStatus.ACTIVE,
      }),
    );
    const admin = await users.save(
      users.create({
        name: 'Admin Budi',
        email: 'budi.manual-order.e2e@example.com',
        passwordHash,
        role: UserRole.ADMIN,
        status: UserStatus.ACTIVE,
      }),
    );
    adminUserId = admin.id;
    await dataSource.getRepository(AdminProfile).save({
      userId: admin.id,
      coinLimit: '100000.00',
      totalCoinSent: '0.00',
      createdBy: superadmin.id,
    });

    superadminToken = await login(superadmin.email, 'secret-password');
    adminToken = await login(admin.email, 'secret-password');
    asSuperadmin.Authorization = `Bearer ${superadminToken}`;
    asAdmin.Authorization = `Bearer ${adminToken}`;
  });

  beforeEach(() => {
    injectCoin.mockReset();
    injectCoin.mockImplementation(
      (params) =>
        new Promise((resolve) =>
          setTimeout(
            () =>
              resolve({
                success: true,
                response: JSON.stringify({ mock: true, coin: params.coin }),
              }),
            100,
          ),
        ),
    );
    notifier.notifyManualOrderConfirmed.mockReset();
  });

  afterAll(async () => {
    await app.close();
  });

  describe('settings', () => {
    /** 400 from the field's own validation, not from whitelisting an unknown field. */
    const expectFieldError = (body: unknown, fragment: string) => {
      const messages = JSON.stringify((body as { message: unknown }).message);
      expect(messages).not.toContain('should not exist');
      expect(messages).toContain(fragment);
    };

    const account = (n: number) => ({
      bank_name: `Bank ${n}`,
      account_number: `12345${n}`,
      account_holder: `PT Contoh ${n}`,
    });

    it('rejects more than 5 bank accounts', async () => {
      await http()
        .patch('/api/v1/admin/settings')
        .set(asSuperadmin)
        .send({ manual_bank_accounts: [1, 2, 3, 4, 5, 6].map(account) })
        .expect(400)
        .then((res) => expectFieldError(res.body, 'no more than 5'));
    });

    it('rejects an account number with non-digits', async () => {
      await http()
        .patch('/api/v1/admin/settings')
        .set(asSuperadmin)
        .send({
          manual_bank_accounts: [{ ...account(1), account_number: '12a' }],
        })
        .expect(400)
        .then((res) => expectFieldError(res.body, 'account_number'));
    });

    it('rejects an account with a missing field', async () => {
      await http()
        .patch('/api/v1/admin/settings')
        .set(asSuperadmin)
        .send({
          manual_bank_accounts: [
            { bank_name: 'BCA', account_number: '1', account_holder: '' },
          ],
        })
        .expect(400)
        .then((res) => expectFieldError(res.body, 'account_holder'));
    });

    it('stores the list as given and offers manual transfer', async () => {
      const accounts = [account(1), account(2)];
      const patched = await http()
        .patch('/api/v1/admin/settings')
        .set(asSuperadmin)
        .send({ manual_bank_accounts: accounts })
        .expect(200);
      expect(
        (patched.body as { data: { manual_bank_accounts: unknown } }).data
          .manual_bank_accounts,
      ).toEqual(accounts);

      const settings = await http()
        .get('/api/v1/admin/settings')
        .set(asSuperadmin)
        .expect(200);
      expect(
        (settings.body as { data: { manual_bank_accounts: unknown } }).data
          .manual_bank_accounts,
      ).toEqual(accounts);

      const config = await http().get('/api/v1/topup/config').expect(200);
      expect(
        (config.body as { data: Record<string, unknown> }).data,
      ).toMatchObject({
        manual_transfer_enabled: true,
        manual_bank_accounts: accounts,
        manual_order_expiry_minutes: 10,
      });
    });
  });

  // Used by later describe blocks.
  void PNG;
  void ip;
  void ageOrder;
  void adminUserId;
});
