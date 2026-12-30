import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import * as bcrypt from 'bcrypt';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import request from 'supertest';
import { App } from 'supertest/types';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import { PaymentProofService } from '../src/manual-orders/payment-proof.service';
import { NotificationsService } from '../src/notifications/notifications.service';
import { PROVIDER_TOP_UP_PORT } from '../src/provider/provider-top-up.port';
import { SettingsService } from '../src/settings/settings.service';
import { User, UserRole, UserStatus } from '../src/users/entities/user.entity';

/**
 * Manual orders without a unique code, and payment proofs. Run ONLY with
 * DB_NAME pointing at a throwaway database: this suite TRUNCATEs.
 */
describe('Unique code waiver and payment proof (e2e)', () => {
  let app: INestApplication<App>;
  let dataSource: DataSource;
  let proofs: PaymentProofService;
  let methodId: string;
  let adminAuth: string;
  const proofDir = mkdtempSync(join(tmpdir(), 'payment-proofs-'));

  const provider = {
    checkId: jest.fn((_game: string, id: string) =>
      Promise.resolve({ username: `Player_${id}`, avatarUrl: null }),
    ),
    injectCoin: jest.fn(),
    getBalance: jest.fn(() => Promise.resolve(1_000_000)),
  };
  const notifier = {
    notifyManualOrderConfirmed: jest.fn(),
    notifyManualOrderHandled: jest.fn(),
    registerDevice: jest.fn(),
    unregisterDevice: jest.fn(),
  };

  let counter = 0;
  /** A fresh client IP per call, so the per-IP throttles never interfere. */
  const ip = () => {
    counter += 1;
    return `10.8.${Math.floor(counter / 250)}.${(counter % 250) + 1}`;
  };
  const momoId = () => {
    counter += 1;
    return `77${String(counter).padStart(5, '0')}`;
  };
  const http = () => request(app.getHttpServer());

  type Order = {
    transaction_id: string;
    payment_token: string;
    unique_code: number | null;
    unique_code_waived: boolean;
    gross_amount: string;
    coin_amount: string;
  };
  const checkout = (body: Record<string, unknown>) =>
    http()
      .post('/api/v1/topup/checkout-manual')
      .set('CF-Connecting-IP', ip())
      .send({
        manual_payment_method_id: methodId,
        target_user_id: momoId(),
        ...body,
      });
  const ordered = async (body: Record<string, unknown>) =>
    ((await checkout(body).expect(201)).body as { data: Order }).data;

  const upload = (order: Order, image: Buffer, token = order.payment_token) =>
    http()
      .post(`/api/v1/topup/transactions/${order.transaction_id}/payment-proof`)
      .set('CF-Connecting-IP', ip())
      .field('payment_token', token)
      .attach('file', image, {
        filename: 'struk.jpg',
        contentType: 'image/jpeg',
      });
  const confirm = (order: Order) =>
    http()
      .post(
        `/api/v1/topup/transactions/${order.transaction_id}/confirm-payment`,
      )
      .set('CF-Connecting-IP', ip())
      .send({ payment_token: order.payment_token });
  const status = async (id: string) =>
    (
      (
        await http()
          .get(`/api/v1/topup/transactions/${id}`)
          .set('CF-Connecting-IP', ip())
          .expect(200)
      ).body as { data: Record<string, unknown> }
    ).data;
  const adminOrder = async (id: string) =>
    (
      (
        await http()
          .get(`/api/v1/admin/manual-orders/${id}`)
          .set('Authorization', adminAuth)
          .expect(200)
      ).body as { data: Record<string, unknown> }
    ).data;
  const adminProof = (id: string) =>
    http()
      .get(`/api/v1/admin/manual-orders/${id}/payment-proof`)
      .set('Authorization', adminAuth)
      .buffer(true)
      .parse((res, done) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => done(null, Buffer.concat(chunks)));
      });
  const proofRow = async (id: string) =>
    (
      await dataSource.query<
        {
          payment_proof_mime: string | null;
          payment_proof_uploaded_at: Date | null;
          payment_proof_deleted_at: Date | null;
        }[]
      >(
        `SELECT payment_proof_mime, payment_proof_uploaded_at, payment_proof_deleted_at FROM transactions WHERE id = $1`,
        [id],
      )
    )[0];

  const jpeg = (size = 2048, fill = 1) =>
    Buffer.concat([
      Buffer.from('ffd8ffe000104a464946', 'hex'),
      Buffer.alloc(size, fill),
    ]);
  const png = Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    Buffer.alloc(512, 7),
  ]);

  beforeAll(async () => {
    process.env.PAYMENT_PROOF_DIR = proofDir;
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
    await app.listen(0, '127.0.0.1');
    dataSource = moduleFixture.get(DataSource);
    proofs = moduleFixture.get(PaymentProofService);

    await dataSource.query(
      'TRUNCATE TABLE manual_code_reservations, transactions, manual_payment_methods, platform_settings, coin_sends, device_tokens, admin_profiles, users RESTART IDENTITY CASCADE',
    );
    await moduleFixture.get(SettingsService).get();
    await dataSource.query(
      `UPDATE platform_settings SET payment_mode = 'manual'`,
    );
    [{ id: methodId }] = await dataSource.query<{ id: string }[]>(
      `INSERT INTO manual_payment_methods (type, name, image, image_mime_type, is_active)
       VALUES ('qris', 'QRIS', '\\x89504e47'::bytea, 'image/png', true) RETURNING id`,
    );
    const users = dataSource.getRepository(User);
    await users.save(
      users.create({
        name: 'Root',
        email: 'root.payment-proof.e2e@example.com',
        passwordHash: await bcrypt.hash('secret-password', 4),
        role: UserRole.SUPERADMIN,
        status: UserStatus.ACTIVE,
      }),
    );
    const login = await http()
      .post('/api/v1/auth/login')
      .set('CF-Connecting-IP', ip())
      .send({
        email: 'root.payment-proof.e2e@example.com',
        password: 'secret-password',
      })
      .expect(201);
    adminAuth = `Bearer ${(login.body as { data: { access_token: string } }).data.access_token}`;
  });

  afterAll(async () => {
    await app.close();
    rmSync(proofDir, { recursive: true, force: true });
  });

  // Every test starts without live orders, so totals never collide across tests.
  beforeEach(() =>
    dataSource.query(
      `TRUNCATE TABLE manual_code_reservations, transactions RESTART IDENTITY CASCADE`,
    ),
  );

  describe('without_unique_code', () => {
    it('orders 100.000 without a code: gross 100.000, no code coin, waived; lets the held code go', async () => {
      const withCode = await ordered({ amount: 100000 });
      const held = (
        (
          await http()
            .post('/api/v1/topup/manual-code')
            .set('CF-Connecting-IP', ip())
            .send({ amount: 100000, target_user_id: '7799999' })
            .expect(200)
        ).body as { data: { reservation_token: string } }
      ).data;

      const order = await ordered({
        amount: 100000,
        target_user_id: '7799999',
        without_unique_code: true,
        reservation_token: held.reservation_token,
      });
      expect(order).toMatchObject({
        unique_code: null,
        unique_code_waived: true,
        gross_amount: '100000.00',
        coin_amount: (
          Number(withCode.coin_amount) - (withCode.unique_code as number)
        ).toFixed(2),
      });
      expect(withCode.unique_code_waived).toBe(false);

      const [reservation] = await dataSource.query<
        { used_at: Date | null; transaction_id: string | null }[]
      >(
        `SELECT used_at, transaction_id FROM manual_code_reservations WHERE target_user_id = '7799999'`,
      );
      expect(reservation.used_at).not.toBeNull();
      expect(reservation.transaction_id).toBe(order.transaction_id);

      expect(await status(order.transaction_id)).toMatchObject({
        unique_code: null,
        unique_code_waived: true,
        payment_proof_uploaded: false,
        gross_amount: '100000.00',
      });
      expect(await adminOrder(order.transaction_id)).toMatchObject({
        amount: '100000.00',
        unique_code: null,
        unique_code_waived: true,
        payment_proof: null,
      });
    });

    it('409 TOTAL_IN_USE when 100.000 is the total of a live order with a code (99.970 + 30)', async () => {
      await dataSource.query(
        `INSERT INTO transactions (id, target_user_id, gross_amount, payment_status, provider_status, payment_method, unique_code, created_at)
         VALUES ('TRX-LIVE-30', 'other', 100000, 'pending', 'pending', 'manual_qris', 30, now() - interval '1 minute')`,
      );
      const response = await checkout({
        amount: 100000,
        without_unique_code: true,
      }).expect(409);
      expect(response.body).toMatchObject({
        code: 'TOTAL_IN_USE',
        message:
          'Nominal ini sedang dipakai order lain, ubah sedikit nominal atau pakai kode unik',
      });
    });

    it('409 TOTAL_IN_USE when another order without a code holds 100.000', async () => {
      await ordered({ amount: 100000, without_unique_code: true });
      const response = await checkout({
        amount: 100000,
        without_unique_code: true,
      }).expect(409);
      expect(response.body).toMatchObject({ code: 'TOTAL_IN_USE' });
    });

    it("409 TOTAL_IN_USE when another customer's held code makes 100.000", async () => {
      await dataSource.query(
        `INSERT INTO manual_code_reservations (target_user_id, amount, unique_code, token_hash, expires_at)
         VALUES ('other', 99990, 10, 'x', now() + interval '10 minutes')`,
      );
      const response = await checkout({
        amount: 100000,
        without_unique_code: true,
      }).expect(409);
      expect(response.body).toMatchObject({ code: 'TOTAL_IN_USE' });
    });

    it('an order without a code keeps its total taken: 99.950 does not get code 50, and the sequence does not move', async () => {
      // The newest order with a code has 49, so the next code would be 50.
      await dataSource.query(
        `INSERT INTO transactions (id, target_user_id, gross_amount, payment_status, provider_status, payment_method, unique_code, created_at)
         VALUES ('TRX-LAST-49', 'other', 10049, 'cancelled', 'pending', 'manual_qris', 49, now() - interval '1 minute')`,
      );
      await ordered({ amount: 100000, without_unique_code: true });
      const next = await ordered({ amount: 99950 });
      expect(next.unique_code).toBe(1);
      expect(next.gross_amount).toBe('99951.00');
    });

    it('is ignored from Rp 300.000', async () => {
      const order = await ordered({
        amount: 300000,
        without_unique_code: true,
      });
      expect(order).toMatchObject({
        unique_code: null,
        unique_code_waived: false,
        gross_amount: '300000.00',
      });
      // No proof needed: confirm works as before.
      await confirm(order).expect(200);
    });

    it('rejects a non-boolean without_unique_code', async () => {
      await checkout({ amount: 100000, without_unique_code: 'ya' }).expect(400);
    });
  });

  describe('payment_proof_required (setting)', () => {
    const setting = (value: unknown) =>
      http()
        .patch('/api/v1/admin/settings')
        .set('Authorization', adminAuth)
        .send({ payment_proof_required: value });
    const requiredInConfig = async () =>
      (
        (await http().get('/api/v1/topup/config').expect(200)).body as {
          data: { payment_proof_required: boolean };
        }
      ).data.payment_proof_required;

    afterEach(() => setting(false).expect(200));

    it('is off by default: an order with a code confirms without a proof', async () => {
      expect(await requiredInConfig()).toBe(false);
      const order = await ordered({ amount: 100000 });
      expect(await status(order.transaction_id)).toMatchObject({
        payment_proof_required: false,
      });
      await confirm(order).expect(200);
    });

    it.each([
      ['with a unique code', 100000],
      ['from Rp 300.000', 300000],
    ])('on: an order %s needs a proof first', async (_name, amount) => {
      const res = await setting(true).expect(200);
      expect(
        (res.body as { data: Record<string, unknown> }).data
          .payment_proof_required,
      ).toBe(true);
      expect(await requiredInConfig()).toBe(true);

      const order = await ordered({ amount });
      expect(await status(order.transaction_id)).toMatchObject({
        unique_code_waived: false,
        payment_proof_required: true,
      });
      const refused = await confirm(order).expect(409);
      expect((refused.body as { code: string }).code).toBe(
        'PAYMENT_PROOF_REQUIRED',
      );
      await upload(order, jpeg()).expect(200);
      await confirm(order).expect(200);
    });

    it('switching it changes only new orders', async () => {
      const before = await ordered({ amount: 100000 });
      await setting(true).expect(200);
      const during = await ordered({ amount: 110000 });
      await confirm(before).expect(200);
      await setting(false).expect(200);
      await confirm(during).expect(409);
    });

    it('off still needs a proof when the customer waived the code', async () => {
      const order = await ordered({
        amount: 100000,
        without_unique_code: true,
      });
      expect(await status(order.transaction_id)).toMatchObject({
        payment_proof_required: true,
      });
      await confirm(order).expect(409);
    });

    it('other settings leave it alone, and it must be a boolean', async () => {
      await setting(true).expect(200);
      await http()
        .patch('/api/v1/admin/settings')
        .set('Authorization', adminAuth)
        .send({ minimum_withdrawal_amount: 50000 })
        .expect(200);
      expect(await requiredInConfig()).toBe(true);
      for (const value of [null, 'true', 1]) {
        await setting(value).expect(400);
      }
    });
  });

  describe('payment proof', () => {
    it('order without a code: confirm needs the proof first', async () => {
      const order = await ordered({ amount: 50000, without_unique_code: true });
      const refused = await confirm(order).expect(409);
      expect(refused.body).toMatchObject({ code: 'PAYMENT_PROOF_REQUIRED' });

      const uploaded = await upload(order, jpeg()).expect(200);
      expect(
        (uploaded.body as { data: Record<string, unknown> }).data,
      ).toMatchObject({
        transaction_id: order.transaction_id,
        payment_proof_uploaded: true,
      });
      await confirm(order).expect(200);
      expect(notifier.notifyManualOrderConfirmed).toHaveBeenCalled();
    });

    it('order with a code: proof optional', async () => {
      const order = await ordered({ amount: 50000 });
      await confirm(order).expect(200);
      // Still accepted after confirming, while the order is pending.
      await upload(order, jpeg()).expect(200);
    });

    it('wrong token 403, 1.5 MB refused, PDF refused, nothing stored', async () => {
      const order = await ordered({ amount: 50000, without_unique_code: true });
      const forbidden = await upload(order, jpeg(), 'wrong-token').expect(403);
      expect(forbidden.body).toMatchObject({ code: 'INVALID_PAYMENT_TOKEN' });

      await upload(order, jpeg(1.5 * 1024 * 1024)).expect(413);

      const pdf = Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n');
      const invalid = await upload(order, pdf).expect(400);
      expect(invalid.body).toMatchObject({ code: 'INVALID_PROOF_IMAGE' });

      expect(
        (await proofRow(order.transaction_id)).payment_proof_mime,
      ).toBeNull();
      await adminProof(order.transaction_id).expect(404);
    });

    it('a new upload replaces the old file; the admin gets the same bytes', async () => {
      const order = await ordered({ amount: 50000, without_unique_code: true });
      await upload(order, png).expect(200);
      const pngPath = join(proofDir, `${order.transaction_id}.png`);
      expect(existsSync(pngPath)).toBe(true);

      const photo = jpeg(4096, 9);
      await upload(order, photo).expect(200);
      expect(existsSync(pngPath)).toBe(false);
      expect(
        readFileSync(join(proofDir, `${order.transaction_id}.jpg`)).equals(
          photo,
        ),
      ).toBe(true);

      const fetched = await adminProof(order.transaction_id).expect(200);
      expect(fetched.headers['content-type']).toBe('image/jpeg');
      expect(fetched.headers['x-content-type-options']).toBe('nosniff');
      expect(fetched.headers['cache-control']).toBe('private, no-store');
      expect((fetched.body as Buffer).equals(photo)).toBe(true);

      await http()
        .get(
          `/api/v1/admin/manual-orders/${order.transaction_id}/payment-proof`,
        )
        .expect(401);

      const detail = await adminOrder(order.transaction_id);
      expect(detail.payment_proof).toMatchObject({
        deleted_at: null,
        available: true,
      });
      const proof = detail.payment_proof as {
        uploaded_at: string;
        delete_at: string;
      };
      expect(new Date(proof.delete_at).getTime()).toBeGreaterThan(
        new Date(proof.uploaded_at).getTime(),
      );
      // Sunday 23:59 WIB = Sunday 16:59 UTC.
      expect(new Date(proof.delete_at).getUTCDay()).toBe(0);
      expect(proof.delete_at).toMatch(/T16:59:00\.000Z$/);
    });

    it('409 ORDER_NOT_ACCEPTING_PROOF once approved, rejected, cancelled or older than 24 h', async () => {
      let amount = 50000;
      for (const change of [
        `payment_status = 'paid'`,
        `payment_status = 'rejected'`,
        `payment_status = 'cancelled'`,
        `payment_status = 'expired', created_at = now() - interval '25 hours'`,
      ]) {
        // Another amount each time: a paid order with its send pending still holds its total.
        amount += 1000;
        const order = await ordered({ amount, without_unique_code: true });
        await dataSource.query(
          `UPDATE transactions SET ${change} WHERE id = $1`,
          [order.transaction_id],
        );
        const response = await upload(order, jpeg()).expect(409);
        expect(response.body).toMatchObject({
          code: 'ORDER_NOT_ACCEPTING_PROOF',
        });
      }
    });

    it('accepts a late proof on an order expired less than 24 h ago', async () => {
      const order = await ordered({ amount: 50000, without_unique_code: true });
      await dataSource.query(
        `UPDATE transactions SET payment_status = 'expired', created_at = now() - interval '2 hours' WHERE id = $1`,
        [order.transaction_id],
      );
      await upload(order, jpeg()).expect(200);
      await confirm(order).expect(200);
    });

    it('the weekly purge deletes proofs past their delete_at, file and columns, and leaves newer ones', async () => {
      const old = await ordered({ amount: 50000, without_unique_code: true });
      const fresh = await ordered({ amount: 60000, without_unique_code: true });
      await upload(old, jpeg()).expect(200);
      await upload(fresh, png).expect(200);
      await dataSource.query(
        `UPDATE transactions SET payment_proof_uploaded_at = now() - interval '8 days' WHERE id = $1`,
        [old.transaction_id],
      );
      // A file already gone is not an error.
      const ghost = await ordered({ amount: 70000, without_unique_code: true });
      await dataSource.query(
        `UPDATE transactions SET payment_proof_mime = 'image/webp', payment_proof_uploaded_at = now() - interval '9 days' WHERE id = $1`,
        [ghost.transaction_id],
      );

      expect(await proofs.purgeExpiredProofs()).toBe(2);

      expect(existsSync(join(proofDir, `${old.transaction_id}.jpg`))).toBe(
        false,
      );
      const row = await proofRow(old.transaction_id);
      expect(row.payment_proof_mime).toBeNull();
      expect(row.payment_proof_deleted_at).not.toBeNull();
      await adminProof(old.transaction_id).expect(404);
      expect(
        (await adminOrder(old.transaction_id)).payment_proof,
      ).toMatchObject({
        available: false,
      });
      expect(
        (
          (await adminOrder(old.transaction_id)).payment_proof as {
            deleted_at: string | null;
          }
        ).deleted_at,
      ).not.toBeNull();
      // The customer side still knows a proof was sent: confirm works.
      await confirm(old).expect(200);

      expect(existsSync(join(proofDir, `${fresh.transaction_id}.png`))).toBe(
        true,
      );
      await adminProof(fresh.transaction_id).expect(200);
      expect(
        (await proofRow(ghost.transaction_id)).payment_proof_mime,
      ).toBeNull();
    });

    it('lists payment_proof and unique_code_waived in the admin list', async () => {
      const order = await ordered({ amount: 50000, without_unique_code: true });
      await upload(order, jpeg()).expect(200);
      const list = (
        (
          await http()
            .get('/api/v1/admin/manual-orders?tab=awaiting_payment')
            .set('Authorization', adminAuth)
            .expect(200)
        ).body as { data: { items: Record<string, unknown>[] } }
      ).data;
      const [item] = list.items.filter((i) => i.id === order.transaction_id);
      expect(item).toMatchObject({
        unique_code_waived: true,
        payment_proof: { deleted_at: null, available: true },
      });
    });
  });
});
