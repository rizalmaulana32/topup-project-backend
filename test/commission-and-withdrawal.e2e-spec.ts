import { INestApplication, ValidationPipe } from '@nestjs/common';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Test, TestingModule } from '@nestjs/testing';
import * as bcrypt from 'bcrypt';
import request from 'supertest';
import { App } from 'supertest/types';
import { Repository } from 'typeorm';
import { AppModule } from '../src/app.module';
import { AffiliatorProfile } from '../src/affiliates/entities/affiliator-profile.entity';
import {
  CommissionLog,
  CommissionLogType,
} from '../src/affiliates/entities/commission-log.entity';
import {
  CommissionWithdrawal,
  WithdrawalStatus,
} from '../src/affiliates/entities/commission-withdrawal.entity';
import { Transaction } from '../src/transactions/entities/transaction.entity';
import { User, UserRole, UserStatus } from '../src/users/entities/user.entity';
import { LinkQuService } from '../src/linkqu/linkqu.service';

/**
 * Exercises the full referred-purchase -> commission-credit -> withdrawal
 * -> LinkQu disbursement lifecycle against a real Postgres database.
 * LinkQuService is overridden with a deterministic double for both Payment
 * Link and disbursement calls (no real LinkQu credentials assumed here);
 * see topup.e2e-spec.ts for the live-checkout-only override and
 * admin.e2e-spec.ts for the affiliate approval flow this test builds on.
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

  verifyInvoiceCallbackSignature(params: {
    signature: string | undefined;
  }): boolean {
    return params.signature === TEST_SIGNATURE;
  }

  verifyDisbursementCallbackSignature(params: {
    signature: string | undefined;
  }): boolean {
    return params.signature === TEST_SIGNATURE;
  }
}

describe('Commission crediting and withdrawal (e2e)', () => {
  let app: INestApplication<App>;
  let userRepository: Repository<User>;
  let profileRepository: Repository<AffiliatorProfile>;
  let transactionRepository: Repository<Transaction>;
  let commissionLogRepository: Repository<CommissionLog>;
  let withdrawalRepository: Repository<CommissionWithdrawal>;

  let superadminToken: string;
  let affiliateToken: string;
  let affiliateProfileId: string;
  let affiliateCode: string;

  async function login(email: string, password: string): Promise<string> {
    const response = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ email, password })
      .expect(201);
    const body = response.body as { data: { access_token: string } };
    return body.data.access_token;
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
    await app.init();

    userRepository = moduleFixture.get(getRepositoryToken(User));
    profileRepository = moduleFixture.get(
      getRepositoryToken(AffiliatorProfile),
    );
    transactionRepository = moduleFixture.get(getRepositoryToken(Transaction));
    commissionLogRepository = moduleFixture.get(
      getRepositoryToken(CommissionLog),
    );
    withdrawalRepository = moduleFixture.get(
      getRepositoryToken(CommissionWithdrawal),
    );

    await userRepository.query(
      'TRUNCATE TABLE commission_withdrawals, commission_logs, transactions, affiliator_profiles, platform_withdrawals, platform_revenue_logs, platform_settings, users, products RESTART IDENTITY CASCADE',
    );

    const adminPasswordHash = await bcrypt.hash('admin-secret-password', 4);
    await userRepository.save(
      userRepository.create({
        name: 'Root Admin',
        email: 'admin.commission.e2e@example.com',
        passwordHash: adminPasswordHash,
        role: UserRole.SUPERADMIN,
        status: UserStatus.ACTIVE,
      }),
    );
    superadminToken = await login(
      'admin.commission.e2e@example.com',
      'admin-secret-password',
    );

    await request(app.getHttpServer())
      .post('/api/v1/admin/affiliates')
      .set('Authorization', `Bearer ${superadminToken}`)
      .send({
        name: 'Commission Affiliate',
        email: 'commission.affiliate.e2e@example.com',
        password: 'super-secret-password',
        bank_name: 'BCA',
        account_number: '1234567890',
        account_holder: 'Commission Affiliate',
        phone_number: '081234567890',
      })
      .expect(201);

    const affiliateUser = await userRepository.findOneOrFail({
      where: { email: 'commission.affiliate.e2e@example.com' },
    });
    const pendingProfile = await profileRepository.findOneOrFail({
      where: { userId: affiliateUser.id },
    });

    const approveResponse = await request(app.getHttpServer())
      .post(`/api/v1/admin/affiliates/${pendingProfile.id}/approve`)
      .set('Authorization', `Bearer ${superadminToken}`)
      .expect(201);
    const approveBody = approveResponse.body as {
      data: { profile_id: string; affiliate_code: string };
    };
    affiliateProfileId = approveBody.data.profile_id;
    affiliateCode = approveBody.data.affiliate_code;

    affiliateToken = await login(
      'commission.affiliate.e2e@example.com',
      'super-secret-password',
    );
  });

  afterAll(async () => {
    await userRepository.query(
      'TRUNCATE TABLE commission_withdrawals, commission_logs, transactions, affiliator_profiles, platform_withdrawals, platform_revenue_logs, platform_settings, users, products RESTART IDENTITY CASCADE',
    );
    await app.close();
  });

  it('reports the real active affiliate code as valid, with the affiliate name', async () => {
    const response = await request(app.getHttpServer())
      .get(`/api/v1/topup/affiliate-code/${affiliateCode}`)
      .expect(200);

    expect(response.body).toEqual({
      success: true,
      data: { valid: true, affiliate_name: 'Commission Affiliate' },
    });
  });

  it('credits commission when a referred purchase is paid and injected', async () => {
    const checkoutResponse = await request(app.getHttpServer())
      .post('/api/v1/topup/checkout-custom')
      .send({
        amount: 2500000,
        target_user_id: '12345678',
        affiliate_code: affiliateCode,
      })
      .expect(201);

    const checkoutBody = checkoutResponse.body as {
      data: { transaction_id: string };
    };
    const transactionId = checkoutBody.data.transaction_id;

    await request(app.getHttpServer())
      .post('/api/v1/webhooks/linkqu/payment')
      .send({
        partner_reff: transactionId,
        amount: 2500000,
        va_number: '7136490000031689',
        username: 'LI307GXIN',
        status: 'SUCCESS',
        signature: TEST_SIGNATURE,
      })
      .expect(200);

    const transaction = await transactionRepository.findOneOrFail({
      where: { id: transactionId },
    });
    // 10% of 2.500.000 = 250.000, minus the 2% tier bonus 50.000.
    expect(transaction.affiliateCommission).toBe('200000.00');

    const profile = await profileRepository.findOneOrFail({
      where: { id: affiliateProfileId },
    });
    expect(profile.commissionBalance).toBe('200000.00');
    expect(profile.totalCommissionEarned).toBe('200000.00');

    const logs = await commissionLogRepository.find({
      where: { affiliatorId: affiliateProfileId },
    });
    expect(logs).toHaveLength(1);
    expect(logs[0].type).toBe('credit');
    expect(logs[0].amount).toBe('200000.00');
  });

  it('pages and filters transaction and commission history (affiliate and admin)', async () => {
    type Page = {
      items: { transaction_id: string; type?: string }[];
      total: number;
      limit: number;
    };
    const get = async (path: string, token: string) =>
      (
        (
          await request(app.getHttpServer())
            .get(path)
            .set('Authorization', `Bearer ${token}`)
            .expect(200)
        ).body as { data: Page }
      ).data;

    const paid = await get(
      '/api/v1/affiliate/transactions?status=paid&limit=1',
      affiliateToken,
    );
    expect(paid.total).toBeGreaterThan(0);
    expect(paid.items).toHaveLength(1);
    expect(
      (
        await get(
          '/api/v1/affiliate/transactions?date_to=2000-01-01',
          affiliateToken,
        )
      ).total,
    ).toBe(0);
    const credits = await get(
      '/api/v1/affiliate/commissions?type=credit',
      affiliateToken,
    );
    expect(credits.total).toBeGreaterThan(0);
    expect(credits.items.every((c) => c.type === 'credit')).toBe(true);

    const admin = await get(
      `/api/v1/admin/affiliates/${affiliateProfileId}/transactions?search=${paid.items[0].transaction_id}`,
      superadminToken,
    );
    expect(admin.items.map((t) => t.transaction_id)).toEqual([
      paid.items[0].transaction_id,
    ]);
    expect(
      (
        await get(
          `/api/v1/admin/affiliates/${affiliateProfileId}/commissions`,
          superadminToken,
        )
      ).total,
    ).toBe(credits.total);
  });

  it('rejects a withdrawal request without an affiliator-role token', async () => {
    await request(app.getHttpServer())
      .post('/api/v1/affiliate/withdraw')
      .set('Authorization', `Bearer ${superadminToken}`)
      .send({ amount: 50000 })
      .expect(403);
  });

  it('requests a withdrawal, locking the amount immediately', async () => {
    const response = await request(app.getHttpServer())
      .post('/api/v1/affiliate/withdraw')
      .set('Authorization', `Bearer ${affiliateToken}`)
      .send({ amount: 100000 })
      .expect(201);

    const body = response.body as {
      data: {
        withdrawal_id: string;
        status: string;
        admin_fee: string;
        net_amount: string;
      };
    };
    expect(body.data.status).toBe(WithdrawalStatus.PENDING);
    expect(body.data.admin_fee).toBe('0.00');
    expect(body.data.net_amount).toBe('100000.00');

    const profile = await profileRepository.findOneOrFail({
      where: { id: affiliateProfileId },
    });
    expect(profile.commissionBalance).toBe('100000.00');
  });

  it('deducts the configured withdrawal admin fee from net_amount, not from the locked balance', async () => {
    await request(app.getHttpServer())
      .patch('/api/v1/admin/settings')
      .set('Authorization', `Bearer ${superadminToken}`)
      .send({ withdrawal_admin_fee: 5000 })
      .expect(200);

    const balanceBefore = await profileRepository.findOneOrFail({
      where: { id: affiliateProfileId },
    });

    const response = await request(app.getHttpServer())
      .post('/api/v1/affiliate/withdraw')
      .set('Authorization', `Bearer ${affiliateToken}`)
      .send({ amount: 20000 })
      .expect(201);

    const body = response.body as {
      data: { withdrawal_id: string; admin_fee: string; net_amount: string };
    };
    expect(body.data.admin_fee).toBe('5000.00');
    expect(body.data.net_amount).toBe('15000.00');

    const balanceAfter = await profileRepository.findOneOrFail({
      where: { id: affiliateProfileId },
    });
    // The full requested amount is locked out of the balance, not just the net.
    expect(Number(balanceAfter.commissionBalance)).toBe(
      Number(balanceBefore.commissionBalance) - 20000,
    );

    // A request too small to cover the fee is rejected outright.
    await request(app.getHttpServer())
      .post('/api/v1/affiliate/withdraw')
      .set('Authorization', `Bearer ${affiliateToken}`)
      .send({ amount: 5000 })
      .expect(400);

    // Reject + reset the fee so this probe doesn't throw off the exact
    // balance assertions later tests in this suite depend on.
    await request(app.getHttpServer())
      .post(`/api/v1/admin/withdrawals/${body.data.withdrawal_id}/reject`)
      .set('Authorization', `Bearer ${superadminToken}`)
      .expect(201);
    await request(app.getHttpServer())
      .patch('/api/v1/admin/settings')
      .set('Authorization', `Bearer ${superadminToken}`)
      .send({ withdrawal_admin_fee: 0 })
      .expect(200);

    const balanceRestored = await profileRepository.findOneOrFail({
      where: { id: affiliateProfileId },
    });
    expect(balanceRestored.commissionBalance).toBe(
      balanceBefore.commissionBalance,
    );
  });

  it('rejects a withdrawal exceeding the available balance', async () => {
    await request(app.getHttpServer())
      .post('/api/v1/affiliate/withdraw')
      .set('Authorization', `Bearer ${affiliateToken}`)
      .send({ amount: 999999 })
      .expect(400);
  });

  it('approving a withdrawal only records sign-off — no LinkQu disbursement, stays APPROVED', async () => {
    const pending = await withdrawalRepository.findOneOrFail({
      where: {
        affiliatorId: affiliateProfileId,
        status: WithdrawalStatus.PENDING,
      },
    });

    const approveResponse = await request(app.getHttpServer())
      .post(`/api/v1/admin/withdrawals/${pending.id}/approve`)
      .set('Authorization', `Bearer ${superadminToken}`)
      .expect(201);
    const approveBody = approveResponse.body as {
      data: { status: string; approved_by: string; approved_at: string };
    };
    expect(approveBody.data.status).toBe(WithdrawalStatus.APPROVED);
    expect(approveBody.data.approved_by).toBeTruthy();
    expect(approveBody.data.approved_at).toBeTruthy();

    const approved = await withdrawalRepository.findOneOrFail({
      where: { id: pending.id },
    });
    expect(approved.status).toBe(WithdrawalStatus.APPROVED);
    expect(approved.linkQuDisbursementId).toBeNull();

    // Balance stays at 100000 — the debit was already recorded at request
    // time; approval alone does not touch the balance further.
    const profile = await profileRepository.findOneOrFail({
      where: { id: affiliateProfileId },
    });
    expect(profile.commissionBalance).toBe('100000.00');
  });

  it('rejects marking a withdrawal processed before it is approved', async () => {
    const pendingOther = await request(app.getHttpServer())
      .post('/api/v1/affiliate/withdraw')
      .set('Authorization', `Bearer ${affiliateToken}`)
      .send({ amount: 10000 })
      .expect(201);
    const pendingOtherBody = pendingOther.body as {
      data: { withdrawal_id: string };
    };

    await request(app.getHttpServer())
      .post(
        `/api/v1/admin/withdrawals/${pendingOtherBody.data.withdrawal_id}/process`,
      )
      .set('Authorization', `Bearer ${superadminToken}`)
      .send({ notes: 'too early' })
      .expect(409);

    // Reject it to refund the lock — keeps this probe isolated from the
    // balance trail the rest of this suite depends on.
    await request(app.getHttpServer())
      .post(
        `/api/v1/admin/withdrawals/${pendingOtherBody.data.withdrawal_id}/reject`,
      )
      .set('Authorization', `Bearer ${superadminToken}`)
      .expect(201);
  });

  it('marks an approved withdrawal as paid once the admin confirms the manual transfer', async () => {
    const approved = await withdrawalRepository.findOneOrFail({
      where: {
        affiliatorId: affiliateProfileId,
        status: WithdrawalStatus.APPROVED,
      },
    });

    const processResponse = await request(app.getHttpServer())
      .post(`/api/v1/admin/withdrawals/${approved.id}/process`)
      .set('Authorization', `Bearer ${superadminToken}`)
      .send({ notes: 'Transferred manually via BCA, ref 123456' })
      .expect(201);
    const processBody = processResponse.body as {
      data: {
        status: string;
        processed_by: string;
        processed_at: string;
        admin_notes: string;
      };
    };
    expect(processBody.data.status).toBe(WithdrawalStatus.PAID);
    expect(processBody.data.processed_by).toBeTruthy();
    expect(processBody.data.processed_at).toBeTruthy();
    expect(processBody.data.admin_notes).toBe(
      'Transferred manually via BCA, ref 123456',
    );

    const paid = await withdrawalRepository.findOneOrFail({
      where: { id: approved.id },
    });
    expect(paid.status).toBe(WithdrawalStatus.PAID);

    const profile = await profileRepository.findOneOrFail({
      where: { id: affiliateProfileId },
    });
    expect(profile.commissionBalance).toBe('100000.00');
  });

  it('lists withdrawals for monitoring, filterable by status', async () => {
    const paidRecord = await withdrawalRepository.findOneOrFail({
      where: {
        affiliatorId: affiliateProfileId,
        status: WithdrawalStatus.PAID,
      },
    });

    const response = await request(app.getHttpServer())
      .get(`/api/v1/admin/withdrawals?status=${WithdrawalStatus.PAID}`)
      .set('Authorization', `Bearer ${superadminToken}`)
      .expect(200);

    const body = response.body as {
      data: { items: { id: string; status: WithdrawalStatus }[] };
    };
    expect(
      body.data.items.every((w) => w.status === WithdrawalStatus.PAID),
    ).toBe(true);
    expect(body.data.items.some((w) => w.id === paidRecord.id)).toBe(true);
  });

  it('accepts "success" as an alias for "paid" when filtering withdrawals', async () => {
    const response = await request(app.getHttpServer())
      .get('/api/v1/admin/withdrawals?status=success')
      .set('Authorization', `Bearer ${superadminToken}`)
      .expect(200);

    const body = response.body as {
      data: { items: { status: WithdrawalStatus }[] };
    };
    expect(
      body.data.items.every((w) => w.status === WithdrawalStatus.PAID),
    ).toBe(true);
  });

  it('filters withdrawals by tab group, search, affiliator and Jakarta date, with per-tab counts', async () => {
    const get = async (qs: string) =>
      (
        (
          await request(app.getHttpServer())
            .get(`/api/v1/admin/withdrawals?${qs}`)
            .set('Authorization', `Bearer ${superadminToken}`)
            .expect(200)
        ).body as {
          data: {
            items: { id: string; status: WithdrawalStatus }[];
            total: number;
            counts: Record<string, number>;
          };
        }
      ).data;
    const today = new Date().toLocaleDateString('sv-SE', {
      timeZone: 'Asia/Jakarta',
    });
    const mine = await withdrawalRepository.find({
      where: { affiliatorId: affiliateProfileId },
    });

    const failed = await get('status=failed');
    expect(failed.items.length).toBeGreaterThan(0);
    expect(
      failed.items.every((w) =>
        [WithdrawalStatus.FAILED, WithdrawalStatus.REJECTED].includes(w.status),
      ),
    ).toBe(true);

    const all = await get('');
    const { all: allCount, ...groups } = all.counts;
    expect(allCount).toBe(all.total);
    expect(Object.values(groups).reduce((a, b) => a + b, 0)).toBe(allCount);
    // counts ignore the status filter itself.
    expect(failed.counts).toEqual(all.counts);

    const byAffiliator = await get(`affiliator_id=${affiliateProfileId}`);
    expect(byAffiliator.total).toBe(mine.length);

    const bySearch = await get(`search=${mine[0].accountNumber}`);
    expect(bySearch.items.some((w) => w.id === mine[0].id)).toBe(true);

    expect((await get(`date_from=${today}&date_to=${today}`)).total).toBe(
      all.total,
    );
    expect((await get('date_to=2000-01-01')).total).toBe(0);
  });

  it('rejects a withdrawal request and refunds the balance without contacting LinkQu', async () => {
    const requestResponse = await request(app.getHttpServer())
      .post('/api/v1/affiliate/withdraw')
      .set('Authorization', `Bearer ${affiliateToken}`)
      .send({ amount: 30000 })
      .expect(201);
    const requestBody = requestResponse.body as {
      data: { withdrawal_id: string };
    };
    const withdrawalId = requestBody.data.withdrawal_id;

    const balanceAfterLock = await profileRepository.findOneOrFail({
      where: { id: affiliateProfileId },
    });
    expect(balanceAfterLock.commissionBalance).toBe('70000.00');

    const rejectResponse = await request(app.getHttpServer())
      .post(`/api/v1/admin/withdrawals/${withdrawalId}/reject`)
      .set('Authorization', `Bearer ${superadminToken}`)
      .expect(201);
    const rejectBody = rejectResponse.body as { data: { status: string } };
    expect(rejectBody.data.status).toBe(WithdrawalStatus.REJECTED);

    const rejected = await withdrawalRepository.findOneOrFail({
      where: { id: withdrawalId },
    });
    expect(rejected.status).toBe(WithdrawalStatus.REJECTED);
    expect(rejected.linkQuDisbursementId).toBeNull();

    const refundedProfile = await profileRepository.findOneOrFail({
      where: { id: affiliateProfileId },
    });
    expect(refundedProfile.commissionBalance).toBe('100000.00');

    const logs = await commissionLogRepository.find({
      where: { affiliatorId: affiliateProfileId, withdrawalId },
    });
    expect(logs).toHaveLength(2);
    const refundLog = logs.find((log) => log.type === CommissionLogType.CREDIT);
    expect(refundLog).toBeDefined();
    expect(refundLog?.amount).toBe('30000.00');
  });

  it('rejects rejecting a withdrawal that is not pending', async () => {
    const paidRecord = await withdrawalRepository.findOneOrFail({
      where: {
        affiliatorId: affiliateProfileId,
        status: WithdrawalStatus.PAID,
      },
    });

    await request(app.getHttpServer())
      .post(`/api/v1/admin/withdrawals/${paidRecord.id}/reject`)
      .set('Authorization', `Bearer ${superadminToken}`)
      .expect(409);
  });

  it('rejects a disbursement webhook with an invalid signature', async () => {
    await request(app.getHttpServer())
      .post('/api/v1/webhooks/linkqu/disbursement')
      .send({
        partner_reff: 'WDW-doesnotmatter',
        amount: 1000,
        accountnumber: '1234567890',
        username: 'LI307GXIN',
        status: 'SUCCESS',
        signature: 'wrong-signature',
      })
      .expect(401);
  });

  // Placed last: credits more commission to the shared affiliate profile,
  // which would throw off every balance assertion earlier in this suite if
  // run out of order.
  it('charges the tier bonus of a referred custom-amount top-up to the affiliate commission, with no extra referral bonus or price cut (2026-11-05)', async () => {
    const checkoutResponse = await request(app.getHttpServer())
      .post('/api/v1/topup/checkout-custom')
      .send({
        amount: 1000000,
        target_user_id: '13572468',
        affiliate_code: affiliateCode,
      })
      .expect(201);
    const checkoutBody = checkoutResponse.body as {
      data: { transaction_id: string; coin_amount: number };
    };
    const transactionId = checkoutBody.data.transaction_id;
    // 1.000.000 nominal + 20.000 tier bonus, 0.7% extra off by default.
    expect(checkoutBody.data.coin_amount).toBe(1020000);

    const pendingTransaction = await transactionRepository.findOneOrFail({
      where: { id: transactionId },
    });
    expect(pendingTransaction.grossAmount).toBe('1000000.00');

    await request(app.getHttpServer())
      .post('/api/v1/webhooks/linkqu/payment')
      .send({
        partner_reff: transactionId,
        amount: 1000000,
        va_number: '7136490000031689',
        username: 'LI307GXIN',
        status: 'SUCCESS',
        signature: TEST_SIGNATURE,
      })
      .expect(200);

    // 1.000.000 * 10% = 100.000, minus the 20.000 bonus = 80.000.
    const paidTransaction = await transactionRepository.findOneOrFail({
      where: { id: transactionId },
    });
    expect(paidTransaction.affiliateCommission).toBe('80000.00');
  });

  it('applies the 1%/5% volume tier once opted in, not retroactive to earlier transactions this month', async () => {
    await request(app.getHttpServer())
      .patch(`/api/v1/admin/affiliates/${affiliateProfileId}/tiered-commission`)
      .set('Authorization', `Bearer ${superadminToken}`)
      .send({ enabled: true })
      .expect(200);

    // 2,000,000 per order; 4 orders (8,000,000) stay under the 10,000,000
    // threshold -> 1% each. The 5th order (10,000,000 running total)
    // crosses it -> 5% on that one, per the non-retroactive rule. Each
    // order's 2% tier bonus (40,000) is charged to the commission, floored
    // at 0 (the platform absorbs the rest).
    const commissions: string[] = [];
    for (let i = 0; i < 5; i++) {
      const checkoutResponse = await request(app.getHttpServer())
        .post('/api/v1/topup/checkout-custom')
        .send({
          amount: 2000000,
          target_user_id: `tier-test-${i}`,
          affiliate_code: affiliateCode,
        })
        .expect(201);
      const transactionId = (
        checkoutResponse.body as { data: { transaction_id: string } }
      ).data.transaction_id;

      await request(app.getHttpServer())
        .post('/api/v1/webhooks/linkqu/payment')
        .send({
          partner_reff: transactionId,
          amount: 2000000,
          va_number: '7136490000031689',
          username: 'LI307GXIN',
          status: 'SUCCESS',
          signature: TEST_SIGNATURE,
        })
        .expect(200);

      const paid = await transactionRepository.findOneOrFail({
        where: { id: transactionId },
      });
      commissions.push(paid.affiliateCommission as string);
    }

    expect(commissions).toEqual([
      '0.00', // 1% of 2,000,000 = 20,000, minus 40,000 bonus -> floored at 0
      '0.00',
      '0.00',
      '0.00',
      '60000.00', // 5% of 2,000,000 = 100,000, minus 40,000 bonus - this order pushed the running total to 10,000,000
    ]);

    const profile = await profileRepository.findOneOrFail({
      where: { id: affiliateProfileId },
    });
    expect(profile.currentPeriodVolume).toBe('10000000.00');
  });
});
