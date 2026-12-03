/**
 * Dev-only demo data for GET /admin/transactions/user-summary.
 *
 *   npm run seed:user-summary-demo
 *
 * Momo ID 9990001 gets transactions, manual top-ups and coin sends at times
 * relative to now (WIB); 9990002 stays empty. Every row of those two IDs is
 * deleted first, so it is safe to re-run; nothing else is touched, except a
 * local superadmin demo.admin@seed.yaytopup.test / password123 that is
 * created if missing (never changed or deleted). Prints the numbers the
 * endpoint should return for today, week and custom.
 */
import { NestFactory } from '@nestjs/core';
import * as bcrypt from 'bcrypt';
import * as dotenv from 'dotenv';
import { DataSource } from 'typeorm';
import { userSummaryRange } from '../src/admin/user-summary.service';
import { AppModule } from '../src/app.module';
import { BonusTiersService } from '../src/bonus-tiers/bonus-tiers.service';
import { jakartaMidnight } from '../src/common/utils/list-query.util';
import { SettingsService } from '../src/settings/settings.service';
import { calculateCustomAmountPricing } from '../src/topup/custom-amount-pricing.util';

const DEMO_ID = '9990001';
const EMPTY_ID = '9990002';
const ADMIN_EMAIL = 'demo.admin@seed.yaytopup.test';
const ADMIN_PASSWORD = 'password123';

function assertLocalDev() {
  dotenv.config();
  const host = process.env.DB_HOST ?? 'localhost';
  const nodeEnv = process.env.NODE_ENV ?? '';
  const vendor = process.env.PROVIDER_TOP_UP_VENDOR ?? 'mock';
  if (
    !['localhost', '127.0.0.1'].includes(host) ||
    nodeEnv === 'production' ||
    vendor !== 'mock'
  ) {
    throw new Error(
      `Refusing to seed: DB_HOST=${host}, NODE_ENV=${nodeEnv || '(unset)'}, PROVIDER_TOP_UP_VENDOR=${vendor}. ` +
        'Local development only (DB_HOST localhost/127.0.0.1, NODE_ENV != production, mock provider).',
    );
  }
}

/** What was inserted, to compute the expected summary from. */
type Fact =
  | {
      kind: 'send';
      source: 'order' | 'manual_topup' | 'admin_transfer' | null;
      coin: number;
      at: Date;
    }
  | { kind: 'paid'; gross: number; at: Date }
  | { kind: 'pending'; at: Date };

async function main() {
  assertLocalDev();
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error'],
  });
  const db = app.get(DataSource);
  const settings = await app.get(SettingsService).get();
  const tiers = await app.get(BonusTiersService).findAll();
  const coinFor = (gross: number) =>
    calculateCustomAmountPricing(
      gross,
      tiers,
      Number(settings.customAmountMarginRate),
      settings.customAmountExtraCoinEnabled,
    );

  let [admin] = await db.query<{ id: string }[]>(
    `SELECT id FROM users WHERE email = $1`,
    [ADMIN_EMAIL],
  );
  if (!admin) {
    [admin] = await db.query<{ id: string }[]>(
      `INSERT INTO users (name, email, password_hash, role, status)
       VALUES ('Demo Admin', $1, $2, 'superadmin', 'active') RETURNING id`,
      [ADMIN_EMAIL, await bcrypt.hash(ADMIN_PASSWORD, 10)],
    );
  }
  const adminId = String(admin.id);

  const ids = [DEMO_ID, EMPTY_ID];
  await db.transaction(async (m) => {
    await m.query(`DELETE FROM coin_sends WHERE target_user_id = ANY($1)`, [
      ids,
    ]);
    await m.query(
      `DELETE FROM manual_topup_sends WHERE manual_topup_id IN
         (SELECT id FROM manual_topups WHERE momo_user_id = ANY($1))`,
      [ids],
    );
    await m.query(`DELETE FROM manual_topups WHERE momo_user_id = ANY($1)`, [
      ids,
    ]);
    await m.query(`DELETE FROM transactions WHERE target_user_id = ANY($1)`, [
      ids,
    ]);
  });

  const now = Date.now();
  const today = new Date(now + 7 * 3_600_000).toISOString().slice(0, 10);
  const todayStart = jakartaMidnight(today).getTime();
  // n-th of 6 evenly spaced moments between 00:00 WIB today and now.
  const todayAt = (n: number) =>
    new Date(todayStart + ((now - todayStart) * n) / 7);
  const yesterdayNoon = new Date(todayStart - 12 * 3_600_000);
  const tenDaysAgoNoon = new Date(
    todayStart - 10 * 86_400_000 + 12 * 3_600_000,
  );
  const ymd = (at: Date) =>
    new Date(at.getTime() + 7 * 3_600_000)
      .toISOString()
      .slice(0, 10)
      .replace(/-/g, '');
  const facts: Fact[] = [];

  const coinSend = async (
    source: string,
    coin: number,
    status: 'success' | 'rejected',
    at: Date,
    refId: string | null,
    bucket: 'order' | 'manual_topup' | 'admin_transfer',
  ) => {
    await db.query(
      `INSERT INTO coin_sends (target_user_id, coin, status, source, ref_id, admin_id, reason, provider_response, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'seed:user-summary-demo', $8)`,
      [
        DEMO_ID,
        coin,
        status,
        source,
        refId,
        ['ADMIN_MANUAL_TRANSFER', 'MANUAL_ORDER'].includes(source)
          ? adminId
          : null,
        source === 'ADMIN_MANUAL_TRANSFER' ? 'demo kompensasi' : null,
        at,
      ],
    );
    if (status === 'success')
      facts.push({ kind: 'send', source: bucket, coin, at });
  };

  let seq = 0;
  const transaction = async (
    gross: number,
    paid: boolean,
    at: Date,
    method: 'linkqu' | 'manual_qris',
  ) => {
    const pricing = coinFor(gross);
    const id = `TRX-${ymd(at)}-D${String(++seq).padStart(3, '0')}`;
    await db.query(
      `INSERT INTO transactions (id, target_user_id, gross_amount, coin_amount, cost_basis, bonus_coin,
         payment_status, provider_status, provider_response, payment_method, paid_at, completed_at, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'seed:user-summary-demo', $9, $10, $10, $11::timestamptz)`,
      [
        id,
        DEMO_ID,
        gross,
        pricing.coinAmount,
        pricing.costBasis,
        pricing.bonusCoin,
        paid ? 'paid' : 'pending',
        paid ? 'success' : 'pending',
        method,
        paid ? at : null,
        at,
      ],
    );
    if (paid) {
      facts.push({ kind: 'paid', gross, at });
      await coinSend(
        method === 'linkqu' ? 'custom-amount' : 'MANUAL_ORDER',
        pricing.coinAmount,
        'success',
        at,
        id,
        'order',
      );
    } else {
      facts.push({ kind: 'pending', at });
    }
  };

  const manualTopup = async (coin: number, at: Date) => {
    const id = `MTU-${ymd(at)}-D${String(++seq).padStart(3, '0')}`;
    await db.query(
      `INSERT INTO manual_topups (id, momo_user_id, customer_name, total_amount, amount_per_send, amount_sent,
         interval_seconds, status, created_by, created_at)
       VALUES ($1, $2, 'Demo Satu', $3, $3, $3, NULL, 'completed', $4, $5::timestamptz)`,
      [id, DEMO_ID, coin, adminId, at],
    );
    const [sendRow] = await db.query<{ id: string }[]>(
      `INSERT INTO manual_topup_sends (manual_topup_id, amount, status, provider_response, sent_at)
       VALUES ($1, $2, 'success', 'seed:user-summary-demo', $3::timestamptz) RETURNING id`,
      [id, coin, at],
    );
    // ref_id = manualTopupSendKey(id, send id), as ManualTopupService writes it.
    await coinSend(
      'MANUAL_TOPUP',
      coin,
      'success',
      at,
      `${id}#${sendRow.id}`,
      'manual_topup',
    );
  };

  // Today
  await transaction(50000, true, todayAt(1), 'linkqu');
  await transaction(100000, true, todayAt(2), 'linkqu');
  await transaction(75000, false, todayAt(3), 'linkqu');
  await manualTopup(500000, todayAt(4));
  await coinSend(
    'ADMIN_MANUAL_TRANSFER',
    25000,
    'success',
    todayAt(5),
    null,
    'admin_transfer',
  );
  await coinSend(
    'ADMIN_MANUAL_TRANSFER',
    10000,
    'rejected',
    todayAt(6),
    null,
    'admin_transfer',
  );
  // Yesterday
  await transaction(200000, true, yesterdayNoon, 'manual_qris');
  // 10 days ago
  await manualTopup(2000000, tenDaysAgoNoon);

  await app.close();

  // Expected numbers, from `facts` and the endpoint's own range function.
  const tenDaysAgo = new Date(Date.parse(today) - 10 * 86_400_000)
    .toISOString()
    .slice(0, 10);
  const expected = (period: 'today' | 'week' | 'custom') => {
    const r = userSummaryRange(
      period,
      new Date(),
      period === 'custom' ? tenDaysAgo : undefined,
      period === 'custom' ? today : undefined,
    );
    const inRange = facts.filter((f) => f.at >= r.from && f.at < r.to);
    const sends = (source?: string) =>
      inRange.filter(
        (f): f is Extract<Fact, { kind: 'send' }> =>
          f.kind === 'send' && (!source || f.source === source),
      );
    const sum = (list: { coin: number }[]) =>
      list.reduce((s, f) => s + f.coin, 0);
    const paid = inRange.filter(
      (f): f is Extract<Fact, { kind: 'paid' }> => f.kind === 'paid',
    );
    return {
      period,
      range: `${r.dateFrom} .. ${r.dateTo}`,
      coin_total: sum(sends()),
      send_count: sends().length,
      order: `${sends('order').length} / ${sum(sends('order'))}`,
      manual_topup: `${sends('manual_topup').length} / ${sum(sends('manual_topup'))}`,
      admin_transfer: `${sends('admin_transfer').length} / ${sum(sends('admin_transfer'))}`,
      paid_amount: paid.reduce((s, f) => s + f.gross, 0),
      paid_count: paid.length,
      pending_count: inRange.filter((f) => f.kind === 'pending').length,
    };
  };

  console.log(
    `Seeded Momo ID ${DEMO_ID} (customer "Demo Satu"); ${EMPTY_ID} left empty.`,
  );
  console.log(`Local admin: ${ADMIN_EMAIL} / ${ADMIN_PASSWORD}`);
  if (new Date(today).getUTCDay() === 1) {
    console.log(
      'NOTE: today is Monday, so yesterday\'s manual order is NOT in "week".',
    );
  }
  console.log(`Expected for ${DEMO_ID} (by_source columns = count / coin):`);
  console.table((['today', 'week', 'custom'] as const).map(expected));
  console.log(`Expected for ${EMPTY_ID}: every number 0, customer_name null.`);
  console.log(`custom = date_from=${tenDaysAgo}&date_to=${today}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
