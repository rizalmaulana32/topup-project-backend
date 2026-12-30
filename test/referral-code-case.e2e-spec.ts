import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import * as bcrypt from 'bcrypt';
import * as ExcelJS from 'exceljs';
import request from 'supertest';
import { App } from 'supertest/types';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import { LinkQuService } from '../src/linkqu/linkqu.service';
import { NotificationsService } from '../src/notifications/notifications.service';
import { SettingsService } from '../src/settings/settings.service';
import { User, UserRole, UserStatus } from '../src/users/entities/user.entity';

/**
 * Referral codes are accepted in any letter case, with spaces around them,
 * and always stored in upper case.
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
  'TRUNCATE TABLE manual_topup_sends, manual_topups, manual_code_reservations, manual_payment_methods, coin_sends, super_affiliate_commission_logs, commission_logs, transactions, affiliator_profiles, super_affiliate_profiles, admin_profiles, platform_revenue_logs, platform_settings, users RESTART IDENTITY CASCADE';

type Data = Record<string, unknown>;
const dataOf = <T = Data>(res: { body: unknown }) =>
  (res.body as { data: T }).data;

describe('Referral codes in any letter case (e2e)', () => {
  let app: INestApplication<App>;
  let db: DataSource;
  let superadmin: string;
  let saId: string;
  let affiliateId: string;
  let methodId: string;
  let counter = 0;

  const http = () => request(app.getHttpServer());
  const send = (
    method: 'get' | 'post' | 'patch',
    path: string,
    body?: Data,
  ) => {
    const req = http()
      [method](`/api/v1/admin/${path}`)
      .set('Authorization', `Bearer ${superadmin}`);
    return body ? req.send(body) : req;
  };
  const checkout = (path: string, body: Data) =>
    http()
      .post(`/api/v1/topup/${path}`)
      .set('CF-Connecting-IP', `10.5.0.${(counter += 1)}`)
      .send({ target_user_id: String(50000000 + counter), ...body });
  const paymentMode = (mode: string) =>
    db.query('UPDATE platform_settings SET payment_mode = $1', [mode]);

  const bank = {
    password: 'super-secret',
    phone_number: '0811',
    bank_name: 'BCA',
    account_number: '999',
    account_holder: 'Holder',
  };
  const createAffiliate = async (extra: Data = {}) =>
    dataOf<{ profile_id: string }>(
      await send('post', 'affiliates', {
        ...bank,
        name: 'Aff',
        email: `aff${(counter += 1)}@example.com`,
        ...extra,
      }).expect(201),
    ).profile_id;

  const affiliateRow = async (id: string) =>
    (
      await db.query<
        { code: string; sa: string | null; admin: string | null }[]
      >(
        `SELECT affiliate_code AS code, super_affiliate_profile_id::text AS sa, admin_profile_id::text AS admin
         FROM affiliator_profiles WHERE id = $1`,
        [id],
      )
    )[0];

  /** The transaction's stored code and what each side earned from it. */
  async function outcome(id: string) {
    const [row] = await db.query<
      { code: string | null; status: string; aff: string; sa: string }[]
    >(
      `SELECT t.referral_code AS code, t.payment_status AS status,
              COALESCE((SELECT sum(amount) FROM commission_logs WHERE transaction_id = t.id AND type = 'credit'), 0) AS aff,
              COALESCE((SELECT sum(amount) FROM super_affiliate_commission_logs WHERE transaction_id = t.id AND type = 'credit'), 0) AS sa
       FROM transactions t WHERE t.id = $1`,
      [id],
    );
    return { ...row, aff: Number(row.aff), sa: Number(row.sa) };
  }

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(LinkQuService)
      .useClass(FakeLinkQuService)
      .overrideProvider(NotificationsService)
      .useValue({
        notifyManualOrderConfirmed: jest.fn(),
        notifyManualOrderHandled: jest.fn(),
      })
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
    await moduleFixture.get(SettingsService).get();
    [{ id: methodId }] = await db.query<{ id: string }[]>(
      `INSERT INTO manual_payment_methods (type, name, image, image_mime_type, is_active)
       VALUES ('qris', 'QRIS', '\\x89504e47'::bytea, 'image/png', true) RETURNING id`,
    );
    const users = db.getRepository(User);
    await users.save(
      users.create({
        name: 'Root',
        email: 'root@example.com',
        passwordHash: await bcrypt.hash('super-secret', 4),
        role: UserRole.SUPERADMIN,
        status: UserStatus.ACTIVE,
      }),
    );
    superadmin = dataOf<{ access_token: string }>(
      await http()
        .post('/api/v1/auth/login')
        .send({ email: 'root@example.com', password: 'super-secret' })
        .expect(201),
    ).access_token;

    saId = dataOf<{ id: string }>(
      await send('post', 'super-affiliates', {
        ...bank,
        name: 'SA',
        email: 'sa@example.com',
        referral_code: 'SA-CASE',
        commission_rate: 1,
        threshold_amount: 0,
      }).expect(201),
    ).id;
    affiliateId = await createAffiliate({ referral_code: 'SA-CASE' });
    await send('patch', `affiliates/${affiliateId}/commission-rate`, {
      commission_rate: 5,
    }).expect(200);
    await send('patch', `affiliates/${affiliateId}/referral-code`, {
      referral_code: 'AFF-CASE1',
    }).expect(200);
  });

  afterAll(async () => {
    await db.query(TRUNCATE);
    await app.close();
  });

  it('super affiliate and affiliate creation accept lowercase codes', async () => {
    const { id } = dataOf<{ id: string }>(
      await send('post', 'super-affiliates', {
        ...bank,
        name: 'SA 2',
        email: 'sa2@example.com',
        referral_code: ' sa-Two ',
      }).expect(201),
    );
    const [sa] = await db.query<{ referral_code: string }[]>(
      'SELECT referral_code FROM super_affiliate_profiles WHERE id = $1',
      [id],
    );
    expect(sa.referral_code).toBe('SA-TWO');
    const downline = await createAffiliate({ referral_code: 'sa-two' });
    expect((await affiliateRow(downline)).sa).toBe(id);
  });

  it('the public code check accepts any case and spaces', async () => {
    for (const code of ['aff-case1', 'Aff-Case1', '%20aff-case1%20']) {
      const res = await http()
        .get(`/api/v1/topup/affiliate-code/${code}`)
        .expect(200);
      expect(dataOf(res)).toEqual({ valid: true, affiliate_name: 'Aff' });
    }
  });

  it('LinkQu checkout: stored in upper case; affiliate and SA are both credited', async () => {
    await paymentMode('linkqu');
    const { transaction_id: id } = dataOf<{ transaction_id: string }>(
      await checkout('checkout-custom', {
        amount: 100000,
        affiliate_code: ' aff-case1 ',
      }).expect(201),
    );
    expect((await outcome(id)).code).toBe('AFF-CASE1');
    await http()
      .post('/api/v1/webhooks/linkqu/payment')
      .send({
        partner_reff: id,
        amount: 100000,
        va_number: '7136490000031689',
        username: 'LI307GXIN',
        status: 'SUCCESS',
        signature: TEST_SIGNATURE,
      })
      .expect(200);
    expect(await outcome(id)).toEqual({
      code: 'AFF-CASE1',
      status: 'paid',
      aff: 5000,
      sa: 1000,
    });
  });

  it('a blank code is still no code', async () => {
    await paymentMode('linkqu');
    for (const code of ['', '  ']) {
      const { transaction_id: id } = dataOf<{ transaction_id: string }>(
        await checkout('checkout-custom', {
          amount: 100000,
          affiliate_code: code,
        }).expect(201),
      );
      expect((await outcome(id)).code || null).toBeNull();
    }
  });

  it('manual checkout: stored in upper case; affiliate and SA are both credited', async () => {
    await paymentMode('manual');
    const order = dataOf<{
      transaction_id: string;
      payment_token: string;
      gross_amount: string;
    }>(
      await checkout('checkout-manual', {
        amount: 300000, // no unique code from here on, so round commissions
        affiliate_code: 'aff-case1',
        manual_payment_method_id: methodId,
      }).expect(201),
    );
    const id = order.transaction_id;
    expect((await outcome(id)).code).toBe('AFF-CASE1');
    await http()
      .post(`/api/v1/topup/transactions/${id}/confirm-payment`)
      .send({ payment_token: order.payment_token })
      .expect(200);
    await send('post', `manual-orders/${id}/approve`, {}).expect(201);
    expect(await outcome(id)).toEqual({
      code: 'AFF-CASE1',
      status: 'paid',
      aff: 15000,
      sa: 3000,
    });
  });

  it('manual top-up accepts a lowercase code and stores it in upper case', async () => {
    const { id } = dataOf<{ id: string }>(
      await send('post', 'manual-topups', {
        momo_user_id: '60000001',
        total_amount: 1000,
        referral_code: 'aff-case1',
      }).expect(201),
    );
    const [row] = await db.query<{ referral_code: string }[]>(
      'SELECT referral_code FROM manual_topups WHERE id = $1',
      [id],
    );
    expect(row.referral_code).toBe('AFF-CASE1');
  });

  it('approving and changing a code store upper case; the same code in another case is 409', async () => {
    const id = await createAffiliate();
    await send('post', `affiliates/${id}/approve`, {
      referral_code: 'aff-approved',
    }).expect(201);
    expect((await affiliateRow(id)).code).toBe('AFF-APPROVED');

    for (const taken of ['aff-case1', 'Sa-Case']) {
      await send('patch', `affiliates/${id}/referral-code`, {
        referral_code: taken,
      }).expect(409);
      await send('post', `affiliates/${id}/approve`, {
        referral_code: taken,
      }).expect(409);
    }
    // Its own code in another case is not a conflict.
    await send('patch', `affiliates/${id}/referral-code`, {
      referral_code: 'aff-approved',
    }).expect(200);
    expect((await affiliateRow(id)).code).toBe('AFF-APPROVED');
    await send('patch', `affiliates/${id}/referral-code`, {
      referral_code: 'aff_bad',
    }).expect(400);
  });

  it('admins and super affiliates: created and edited codes follow the same rule', async () => {
    const admin = { name: 'Admin', password: 'super-secret', coin_limit: 0 };
    const { profile_id: adminId } = dataOf<{ profile_id: string }>(
      await send('post', 'manual-admins', {
        ...admin,
        email: 'admin@example.com',
        referral_code: 'adm-case',
      }).expect(201),
    );
    await send('post', 'manual-admins', {
      ...admin,
      email: 'admin2@example.com',
      referral_code: 'Aff-Case1',
    }).expect(409);
    const edited = await send('patch', `manual-admins/${adminId}`, {
      referral_code: 'adm-case2',
    }).expect(200);
    expect(dataOf(edited).referral_code).toBe('ADM-CASE2');
    await send('patch', `super-affiliates/${saId}`, {
      referral_code: 'adm-Case2',
    }).expect(409);
    // Its own code in another case changes nothing.
    const own = await send('patch', `super-affiliates/${saId}`, {
      referral_code: 'sa-case',
    }).expect(200);
    expect(dataOf(own).referral_code).toBe('SA-CASE');
  });

  it('moving an upline accepts a lowercase code; null still detaches', async () => {
    const id = await createAffiliate();
    await send('patch', `affiliates/${id}/upline`, {
      referral_code: 'sa-case',
    }).expect(200);
    expect((await affiliateRow(id)).sa).toBe(saId);
    await send('patch', `affiliates/${id}/upline`, {
      referral_code: null,
    }).expect(200);
    expect(await affiliateRow(id)).toMatchObject({ sa: null, admin: null });
  });

  it('the monitor filter finds rows in any case, old lowercase ones included', async () => {
    await db.query(
      `INSERT INTO transactions (id, target_user_id, gross_amount, payment_status, provider_status, payment_method, referral_code)
       VALUES ('TRX-OLD', '1', 10000, 'paid', 'pending', 'linkqu', 'aff-old'), ('TRX-NEW', '1', 10000, 'paid', 'pending', 'linkqu', 'AFF-OLD'),
              ('TRX-OTHER', '1', 10000, 'paid', 'pending', 'linkqu', 'AFF-OLD2')`,
    );
    await db.query(
      `INSERT INTO manual_topups (id, momo_user_id, total_amount, amount_per_send, status, referral_code, created_by)
       VALUES ('MTU-OLD', '1', 100, 100, 'completed', 'Aff-old', 1), ('MTU-NEW', '1', 100, 100, 'completed', 'AFF-OLD', 1),
              ('MTU-OTHER', '1', 100, 100, 'completed', 'AFF-OLD2', 1)`,
    );
    for (const code of ['aff-old', 'AFF-OLD', '%20Aff-Old']) {
      const res = await send(
        'get',
        `transactions?referral_code=${code}`,
      ).expect(200);
      const { items, total } = dataOf<{
        items: { id: string }[];
        total: number;
      }>(res);
      expect(items.map((i) => i.id).sort()).toEqual([
        'MTU-NEW',
        'MTU-OLD',
        'TRX-NEW',
        'TRX-OLD',
      ]);
      expect(total).toBe(4);
    }

    const file = await send('get', 'transactions/export?referral_code=aff-old')
      .buffer(true)
      .parse((response, done) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => done(null, Buffer.concat(chunks)));
      })
      .expect(200);
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(file.body as ExcelJS.Buffer);
    const ids = (workbook.worksheets[0].getColumn(1).values as unknown[])
      .filter((v) => typeof v === 'string' && v.startsWith('TRX-'))
      .sort();
    expect(ids).toEqual(['TRX-NEW', 'TRX-OLD']);
  });
});
