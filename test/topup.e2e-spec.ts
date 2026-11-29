import { INestApplication, ValidationPipe } from '@nestjs/common';
import { getRepositoryToken } from '@nestjs/typeorm';
import { Test, TestingModule } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types';
import { Repository } from 'typeorm';
import { AppModule } from '../src/app.module';
import {
  PaymentStatus,
  ProviderStatus,
  Transaction,
} from '../src/transactions/entities/transaction.entity';
import { LinkQuService } from '../src/linkqu/linkqu.service';

/**
 * Exercises the full customer top-up purchase flow (check-id -> checkout-custom ->
 * LinkQu payment callback -> mock coin injection) against a real Postgres
 * database (via TypeOrmModule, see development/backend/docker-compose.yml).
 * LinkQuService is overridden with a deterministic double because this
 * environment has no real LinkQu credentials; the mock Provider Top-Up
 * service is left as the real implementation since it is already
 * deterministic and is the boundary this slice is meant to validate.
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
}

describe('Topup (e2e)', () => {
  let app: INestApplication<App>;
  let transactionRepository: Repository<Transaction>;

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

    transactionRepository = moduleFixture.get(getRepositoryToken(Transaction));

    await transactionRepository.query(
      'TRUNCATE TABLE transactions, platform_withdrawals, platform_revenue_logs, platform_settings, products RESTART IDENTITY CASCADE',
    );
  });

  afterAll(async () => {
    await transactionRepository.query(
      'TRUNCATE TABLE transactions, platform_withdrawals, platform_revenue_logs, platform_settings, products RESTART IDENTITY CASCADE',
    );
    await app.close();
  });

  it('reports an unknown affiliate code as invalid', async () => {
    const response = await request(app.getHttpServer())
      .get('/api/v1/topup/affiliate-code/NOTAREALCODE')
      .expect(200);

    expect(response.body).toEqual({
      success: true,
      data: { valid: false, affiliate_name: null },
    });
  });

  it('validates the target id via check-id', async () => {
    const response = await request(app.getHttpServer())
      .post('/api/v1/topup/check-id')
      .send({
        game_code: 'mobile_legends',
        user_id: '12345678',
        zone_id: '1234',
      })
      .expect(201);

    expect(response.body).toEqual({
      success: true,
      data: {
        username: 'Player_12345678#1234',
        avatar_url: null,
        user_id: '12345678',
        zone_id: '1234',
      },
    });
  });

  it('returns 404 for an unknown transaction status lookup', async () => {
    await request(app.getHttpServer())
      .get('/api/v1/topup/transactions/TRX-doesnotexist')
      .expect(404);
  });

  it('no longer serves the removed fixed-product catalog/checkout', async () => {
    await request(app.getHttpServer())
      .get('/api/v1/topup/products')
      .expect(404);
    await request(app.getHttpServer())
      .post('/api/v1/topup/checkout')
      .send({ product_id: '1', target_user_id: '12345678' })
      .expect(404);
  });

  it('payment_mode manual turns checkout-custom off; a LinkQu order started before the switch still finishes via the webhook', async () => {
    const setMode = (mode: string) =>
      transactionRepository.query(
        `INSERT INTO platform_settings (id, payment_mode) VALUES (1, $1)
         ON CONFLICT (id) DO UPDATE SET payment_mode = EXCLUDED.payment_mode`,
        [mode],
      );
    await setMode('linkqu');
    const checkoutResponse = await request(app.getHttpServer())
      .post('/api/v1/topup/checkout-custom')
      .send({ amount: 21000, target_user_id: '11223345' })
      .expect(201);
    const { transaction_id } = (
      checkoutResponse.body as { data: { transaction_id: string } }
    ).data;

    await setMode('manual');
    try {
      const refused = await request(app.getHttpServer())
        .post('/api/v1/topup/checkout-custom')
        .send({ amount: 21000, target_user_id: '11223346' })
        .expect(400);
      expect((refused.body as { code: string }).code).toBe('LINKQU_DISABLED');

      await request(app.getHttpServer())
        .post('/api/v1/webhooks/linkqu/payment')
        .send({
          partner_reff: transaction_id,
          amount: 21000,
          va_number: '7136490000031689',
          username: 'LI307GXIN',
          status: 'FAILED',
          signature: TEST_SIGNATURE,
        })
        .expect(200);
      const row = await transactionRepository.findOneByOrFail({
        id: transaction_id,
      });
      expect(row.paymentStatus).toBe(PaymentStatus.FAILED);
    } finally {
      await setMode('linkqu');
    }
  });

  it('marks a transaction failed on a non-success LinkQu callback status', async () => {
    const checkoutResponse = await request(app.getHttpServer())
      .post('/api/v1/topup/checkout-custom')
      .send({
        amount: 20000,
        target_user_id: '11223344',
        target_zone_id: '5566',
      })
      .expect(201);

    const body = checkoutResponse.body as {
      data: { transaction_id: string; linkqu_reference: string };
    };
    const { transaction_id } = body.data;

    await request(app.getHttpServer())
      .post('/api/v1/webhooks/linkqu/payment')
      .send({
        partner_reff: transaction_id,
        amount: 20000,
        va_number: '7136490000031689',
        username: 'LI307GXIN',
        status: 'FAILED',
        signature: TEST_SIGNATURE,
      })
      .expect(200)
      .expect({ response: 'OK' });

    const failedTransaction = await transactionRepository.findOne({
      where: { id: transaction_id },
    });
    expect(failedTransaction?.paymentStatus).toBe(PaymentStatus.FAILED);
  });

  it('runs the full custom-amount checkout -> LinkQu callback -> coin injection path', async () => {
    const checkoutResponse = await request(app.getHttpServer())
      .post('/api/v1/topup/checkout-custom')
      .send({
        amount: 25000,
        target_user_id: '99887766',
        target_zone_id: '4321',
      })
      .expect(201);

    const body = checkoutResponse.body as {
      success: boolean;
      data: {
        transaction_id: string;
        coin_amount: number;
        linkqu_reference: string;
        invoice_url: string;
      };
    };
    const { transaction_id, coin_amount, linkqu_reference, invoice_url } =
      body.data;
    expect(transaction_id).toMatch(/^TRX-\d{8}-\d{4}$/);
    // amount=25000 is below the lowest bonus tier (350000) -> no tier
    // bonus, and the 0.7% extra is off by default -> exactly 1:1.
    expect(coin_amount).toBe(25000);
    expect(linkqu_reference).toBe(`fake-reference-${transaction_id}`);
    expect(invoice_url).toContain(transaction_id);

    await request(app.getHttpServer())
      .post('/api/v1/webhooks/linkqu/payment')
      .send({
        partner_reff: transaction_id,
        amount: 25000,
        va_number: '7136490000031689',
        username: 'LI307GXIN',
        status: 'SUCCESS',
        signature: TEST_SIGNATURE,
      })
      .expect(200)
      .expect({ response: 'OK' });

    const paidTransaction = await transactionRepository.findOne({
      where: { id: transaction_id },
    });
    expect(paidTransaction?.paymentStatus).toBe(PaymentStatus.PAID);
    expect(paidTransaction?.providerStatus).toBe(ProviderStatus.SUCCESS);
    expect(paidTransaction?.coinAmount).toBe('25000.00');

    const statusResponse = await request(app.getHttpServer())
      .get(`/api/v1/topup/transactions/${transaction_id}`)
      .expect(200);
    const statusBody = statusResponse.body as {
      data: { payment_status: string; product_name: string | null };
    };
    expect(statusBody.data.payment_status).toBe(PaymentStatus.PAID);
    expect(statusBody.data.product_name).toBeNull();
  });

  it('rejects a custom-amount checkout below the minimum', async () => {
    await request(app.getHttpServer())
      .post('/api/v1/topup/checkout-custom')
      .send({
        amount: 5000,
        target_user_id: '12345678',
      })
      .expect(400);
  });

  it('estimates coin from a given amount', async () => {
    const response = await request(app.getHttpServer())
      .get('/api/v1/topup/estimate')
      .query({ amount: 500000 })
      .expect(200);

    expect(response.body).toEqual({
      success: true,
      data: {
        amount: 500000,
        coin_amount: 505000,
        bonus_coin: 5000,
        extra_coin: 0,
      },
    });
  });

  it('treats coin as an alias for amount - the typed number is the nominal paid, bonus added on top', async () => {
    const response = await request(app.getHttpServer())
      .get('/api/v1/topup/estimate')
      .query({ coin: 370000 })
      .expect(200);

    expect(response.body).toEqual({
      success: true,
      data: {
        amount: 370000,
        coin_amount: 373700,
        bonus_coin: 3700,
        extra_coin: 0,
      },
    });
  });

  it('rejects an estimate request with neither amount nor coin', async () => {
    await request(app.getHttpServer())
      .get('/api/v1/topup/estimate')
      .expect(400);
  });

  it('rejects an estimate request with both amount and coin', async () => {
    await request(app.getHttpServer())
      .get('/api/v1/topup/estimate')
      .query({ amount: 25000, coin: 25000 })
      .expect(400);
  });

  it('rejects a LinkQu callback with an invalid signature', async () => {
    await request(app.getHttpServer())
      .post('/api/v1/webhooks/linkqu/payment')
      .send({
        partner_reff: 'TRX-doesnotmatter',
        amount: 20000,
        va_number: '7136490000031689',
        username: 'LI307GXIN',
        status: 'SUCCESS',
        signature: 'wrong-signature',
      })
      .expect(401);
  });
});
