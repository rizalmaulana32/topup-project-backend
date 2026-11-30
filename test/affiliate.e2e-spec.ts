import { INestApplication, ValidationPipe } from '@nestjs/common';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Test, TestingModule } from '@nestjs/testing';
import * as bcrypt from 'bcrypt';
import request from 'supertest';
import { App } from 'supertest/types';
import { Repository } from 'typeorm';
import { AppModule } from '../src/app.module';
import { AffiliatorProfile } from '../src/affiliates/entities/affiliator-profile.entity';
import { generateReferralCode } from '../src/common/utils/id-generator.util';
import { User, UserRole, UserStatus } from '../src/users/entities/user.entity';

/**
 * Exercises an old pending affiliate application + the JWT-guarded
 * dashboard against a real Postgres database. Public sign-up is closed
 * (superadmin creates affiliates, see admin-create-affiliate.e2e-spec.ts),
 * so the pending row and its activation are written through repositories.
 */
describe('Affiliate (e2e)', () => {
  let app: INestApplication<App>;
  let userRepository: Repository<User>;
  let profileRepository: Repository<AffiliatorProfile>;

  const registrationPayload = {
    name: 'Ana Affiliate',
    email: 'ana.affiliate.e2e@example.com',
    password: 'super-secret-password',
    bank_name: 'BCA',
    account_number: '1234567890',
    account_holder: 'Ana Affiliate',
    phone_number: '081234567890',
  };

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
    await app.init();

    userRepository = moduleFixture.get(getRepositoryToken(User));
    profileRepository = moduleFixture.get(
      getRepositoryToken(AffiliatorProfile),
    );

    await userRepository.query(
      'TRUNCATE TABLE affiliator_profiles, commission_logs, users RESTART IDENTITY CASCADE',
    );
  });

  afterAll(async () => {
    await userRepository.query(
      'TRUNCATE TABLE affiliator_profiles, commission_logs, users RESTART IDENTITY CASCADE',
    );
    await app.close();
  });

  it('rejects dashboard access without a token', async () => {
    await request(app.getHttpServer())
      .get('/api/v1/affiliate/dashboard')
      .expect(401);
  });

  it('has no public sign-up endpoint', async () => {
    await request(app.getHttpServer())
      .post('/api/v1/affiliate/register')
      .send(registrationPayload)
      .expect(404);
  });

  it('keeps an old pending application (made before sign-up closed)', async () => {
    const user = await userRepository.save(
      userRepository.create({
        name: registrationPayload.name,
        email: registrationPayload.email,
        passwordHash: await bcrypt.hash(registrationPayload.password, 4),
        role: UserRole.AFFILIATOR,
        status: UserStatus.PENDING_APPROVAL,
      }),
    );
    await profileRepository.save(
      profileRepository.create({
        userId: user.id,
        bankName: registrationPayload.bank_name,
        accountNumber: registrationPayload.account_number,
        accountHolder: registrationPayload.account_holder,
        phoneNumber: registrationPayload.phone_number,
        commissionRate: '10.00',
      }),
    );
  });

  it('rejects login and dashboard access while still pending approval', async () => {
    const loginResponse = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({
        email: registrationPayload.email,
        password: registrationPayload.password,
      })
      .expect(201);

    const loginBody = loginResponse.body as {
      data: { access_token: string };
    };

    await request(app.getHttpServer())
      .get('/api/v1/affiliate/dashboard')
      .set('Authorization', `Bearer ${loginBody.data.access_token}`)
      .expect(403);
  });

  it('returns dashboard data once the affiliate is approved and activated', async () => {
    const user = await userRepository.findOneOrFail({
      where: { email: registrationPayload.email },
    });
    await userRepository.update(user.id, { status: UserStatus.ACTIVE });

    const profile = await profileRepository.findOneOrFail({
      where: { userId: user.id },
    });
    const referralCode = generateReferralCode();
    await profileRepository.update(profile.id, {
      affiliateCode: referralCode,
      approvedAt: new Date(),
    });

    const loginResponse = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({
        email: registrationPayload.email,
        password: registrationPayload.password,
      })
      .expect(201);

    const loginBody = loginResponse.body as {
      data: { access_token: string; refresh_token: string };
    };
    expect(loginBody.data.access_token).toEqual(expect.any(String));
    expect(loginBody.data.refresh_token).toEqual(expect.any(String));

    const dashboardResponse = await request(app.getHttpServer())
      .get('/api/v1/affiliate/dashboard')
      .set('Authorization', `Bearer ${loginBody.data.access_token}`)
      .expect(200);

    const dashboardBody = dashboardResponse.body as {
      success: boolean;
      data: {
        affiliate_code: string;
        phone_number: string;
        commission_balance: string;
        referred_transaction_count: number;
        commission_history: unknown[];
      };
    };
    expect(dashboardBody.success).toBe(true);
    expect(dashboardBody.data.affiliate_code).toBe(referralCode);
    expect(dashboardBody.data.phone_number).toBe(
      registrationPayload.phone_number,
    );
    expect(dashboardBody.data.commission_balance).toBe('0.00');
    expect(dashboardBody.data.referred_transaction_count).toBe(0);
    expect(dashboardBody.data.commission_history).toEqual([]);

    const refreshResponse = await request(app.getHttpServer())
      .post('/api/v1/auth/refresh')
      .send({ refresh_token: loginBody.data.refresh_token })
      .expect(201);

    const refreshBody = refreshResponse.body as {
      success: boolean;
      data: { access_token: string };
    };
    expect(refreshBody.success).toBe(true);
    expect(refreshBody.data.access_token).toEqual(expect.any(String));
  });

  it('rejects updating bank details without a token', async () => {
    await request(app.getHttpServer())
      .patch('/api/v1/affiliate/bank-details')
      .send({ account_holder: 'Someone Else' })
      .expect(401);
  });

  it('lets the approved affiliate update their own bank details, reflected on the dashboard', async () => {
    const loginResponse = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({
        email: registrationPayload.email,
        password: registrationPayload.password,
      })
      .expect(201);
    const loginBody = loginResponse.body as {
      data: { access_token: string };
    };
    const token = loginBody.data.access_token;

    const updateResponse = await request(app.getHttpServer())
      .patch('/api/v1/affiliate/bank-details')
      .set('Authorization', `Bearer ${token}`)
      .send({
        bank_name: 'BNI',
        account_number: '9988776655',
        account_holder: 'Ana Affiliate Updated',
      })
      .expect(200);

    const updateBody = updateResponse.body as {
      success: boolean;
      data: {
        bank_name: string;
        account_number: string;
        account_holder: string;
        phone_number: string | null;
      };
    };
    expect(updateBody.success).toBe(true);
    expect(updateBody.data).toEqual({
      bank_name: 'BNI',
      account_number: '9988776655',
      account_holder: 'Ana Affiliate Updated',
      // Unchanged - this request didn't touch phone_number.
      phone_number: registrationPayload.phone_number,
    });

    // Self-service: an affiliate who registered before phone_number existed
    // (or just wants to change it) can add/update it on its own, without
    // touching bank details.
    const phoneOnlyResponse = await request(app.getHttpServer())
      .patch('/api/v1/affiliate/bank-details')
      .set('Authorization', `Bearer ${token}`)
      .send({ phone_number: '089900011122' })
      .expect(200);
    const phoneOnlyBody = phoneOnlyResponse.body as {
      data: { bank_name: string; phone_number: string };
    };
    expect(phoneOnlyBody.data.phone_number).toBe('089900011122');
    expect(phoneOnlyBody.data.bank_name).toBe('BNI');

    const dashboardResponse = await request(app.getHttpServer())
      .get('/api/v1/affiliate/dashboard')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    const dashboardBody = dashboardResponse.body as {
      data: { bank_name: string; account_number: string };
    };
    expect(dashboardBody.data.bank_name).toBe('BNI');
    expect(dashboardBody.data.account_number).toBe('9988776655');
  });

  it('rejects login with a wrong password', async () => {
    await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email: registrationPayload.email, password: 'wrong-password' })
      .expect(401);
  });
});
