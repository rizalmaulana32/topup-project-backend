/**
 * Dev-only demo data for GET /admin/transactions/top-users ("Pengguna Teratas").
 *
 *   npm run seed:top-users-demo
 *
 * 25 Wowo IDs 9990101..9990125 ("Demo 01".."Demo 25") with coin sends in the
 * millions, spread over today, earlier this month and last month, so the
 * all / today / month / custom rankings differ. Every row of those IDs is
 * deleted first (safe to re-run); nothing else is touched, except the local
 * superadmin demo.admin@seed.yaytopup.test / password123, created if missing.
 * Prints the expected ranking, computed from the rows it inserted.
 */
import { NestFactory } from '@nestjs/core';
import { DataSource } from 'typeorm';
import { userSummaryRange } from '../src/admin/user-summary.service';
import { AppModule } from '../src/app.module';
import { jakartaMidnight } from '../src/common/utils/list-query.util';
import {
  assertLocalDev,
  DEMO_ADMIN_EMAIL,
  DEMO_ADMIN_PASSWORD,
  ensureDemoAdmin,
} from './local-demo';

const IDS = Array.from({ length: 25 }, (_, i) => String(9990101 + i));
const name = (n: number) => `Demo ${String(n).padStart(2, '0')}`;
const M = 1_000_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

type When = 'today' | 'earlyMonth' | 'lastMonth';
type Kind = 'order' | 'manual_topup' | 'admin_transfer' | 'rejected';
/** One coin send (plus its transaction / manual top-up row). n = 1..25. */
type Event = { n: number; when: When; kind: Kind; coin: number };

/**
 * The demo data. Coins (orders: coin = gross rupiah, to keep the table easy
 * to read) are in the millions so the demo IDs sit above other local data.
 */
function events(): Event[] {
  const list: Event[] = [];
  for (let n = 1; n <= 25; n++) {
    // Last month: a big manual top-up for 01..20, biggest for 01.
    if (n <= 20)
      list.push({
        n,
        when: 'lastMonth',
        kind: 'manual_topup',
        coin: (21 - n) * 2 * M + 10 * M,
      });
    // Earlier this month: a paid order for 06..25, growing with n.
    if (n >= 6)
      list.push({ n, when: 'earlyMonth', kind: 'order', coin: n * 0.5 * M });
    // Today: admin transfers for 15..25, growing fast with n.
    if (n >= 15)
      list.push({
        n,
        when: 'today',
        kind: 'admin_transfer',
        coin: (n - 14) * 3 * M,
      });
    // Today: paid orders for 10..12.
    if (n >= 10 && n <= 12)
      list.push({ n, when: 'today', kind: 'order', coin: 7 * M });
    // Today: manual top-ups for 21..25 (also gives them a customer name).
    if (n >= 21)
      list.push({ n, when: 'today', kind: 'manual_topup', coin: 5 * M });
    // Rejected sends for 01..05: would top today's list if they counted.
    if (n <= 5)
      list.push({ n, when: 'today', kind: 'rejected', coin: 100 * M });
  }
  // Demo 04 copies Demo 03 exactly: a tie in every period (03 ranks first by ID).
  return [
    ...list.filter((e) => e.n !== 4),
    ...list.filter((e) => e.n === 3).map((e) => ({ ...e, n: 4 })),
  ];
}

async function main() {
  assertLocalDev();
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error'],
  });
  const db = app.get(DataSource);
  const adminId = await ensureDemoAdmin(db);

  await db.transaction(async (m) => {
    await m.query(`DELETE FROM coin_sends WHERE target_user_id = ANY($1)`, [
      IDS,
    ]);
    await m.query(
      `DELETE FROM manual_topup_sends WHERE manual_topup_id IN
         (SELECT id FROM manual_topups WHERE momo_user_id = ANY($1))`,
      [IDS],
    );
    await m.query(`DELETE FROM manual_topups WHERE momo_user_id = ANY($1)`, [
      IDS,
    ]);
    await m.query(`DELETE FROM transactions WHERE target_user_id = ANY($1)`, [
      IDS,
    ]);
  });

  const now = Date.now();
  const today = new Date(now + 7 * HOUR).toISOString().slice(0, 10);
  const firstOfMonth = `${today.slice(0, 8)}01`;
  const isFirst = today === firstOfMonth;
  const todayStart = jakartaMidnight(today).getTime();
  const monthStart = jakartaMidnight(firstOfMonth).getTime();
  const all = events();
  // Today's sends spread evenly between 00:00 WIB and now, in list order.
  const todayCount = all.filter((e) => e.when === 'today').length;
  let todayIndex = 0;
  const timeOf = (e: Event) => {
    if (e.when === 'today' || (e.when === 'earlyMonth' && isFirst)) {
      return new Date(
        todayStart + ((now - todayStart) * ++todayIndex) / (todayCount + 30),
      );
    }
    if (e.when === 'earlyMonth')
      return new Date(monthStart + 12 * HOUR + e.n * 60_000);
    return new Date(monthStart - 10 * DAY + 12 * HOUR + e.n * 60_000);
  };
  const ymd = (at: Date) =>
    new Date(at.getTime() + 7 * HOUR)
      .toISOString()
      .slice(0, 10)
      .replace(/-/g, '');

  const inserted: (Event & { at: Date })[] = [];
  let seq = 0;
  for (const e of all) {
    const at = timeOf(e);
    const id = IDS[e.n - 1];
    const ref = `${ymd(at)}-T${String(++seq).padStart(3, '0')}`;
    let source = 'custom-amount';
    let refId: string | null = null;
    if (e.kind === 'order') {
      refId = `TRX-${ref}`;
      await db.query(
        `INSERT INTO transactions (id, target_user_id, gross_amount, coin_amount, cost_basis, bonus_coin,
           payment_status, provider_status, provider_response, payment_method, paid_at, completed_at, created_at)
         VALUES ($1, $2, $3, $3, $3, 0, 'paid', 'success', 'seed:top-users-demo', 'linkqu', $4, $4, $4::timestamptz)`,
        [refId, id, e.coin, at],
      );
    } else if (e.kind === 'manual_topup') {
      source = 'MANUAL_TOPUP';
      const mtu = `MTU-${ref}`;
      await db.query(
        `INSERT INTO manual_topups (id, momo_user_id, customer_name, total_amount, amount_per_send, amount_sent,
           interval_seconds, status, created_by, created_at)
         VALUES ($1, $2, $3, $4, $4, $4, NULL, 'completed', $5, $6::timestamptz)`,
        [mtu, id, name(e.n), e.coin, adminId, at],
      );
      const [send] = await db.query<{ id: string }[]>(
        `INSERT INTO manual_topup_sends (manual_topup_id, amount, status, provider_response, sent_at)
         VALUES ($1, $2, 'success', 'seed:top-users-demo', $3::timestamptz) RETURNING id`,
        [mtu, e.coin, at],
      );
      refId = `${mtu}#${send.id}`; // manualTopupSendKey(), as ManualTopupService writes it
    } else {
      source = 'ADMIN_MANUAL_TRANSFER'; // admin transfers (and the rejected ones) have no ref_id
    }
    await db.query(
      `INSERT INTO coin_sends (target_user_id, coin, status, source, ref_id, admin_id, reason, provider_response, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'seed:top-users-demo', $8)`,
      [
        id,
        e.coin,
        e.kind === 'rejected' ? 'rejected' : 'success',
        source,
        refId,
        source === 'ADMIN_MANUAL_TRANSFER' ? adminId : null,
        source === 'ADMIN_MANUAL_TRANSFER' ? 'demo pengguna teratas' : null,
        at,
      ],
    );
    inserted.push({ ...e, at });
  }
  await app.close();

  // Expected ranking among the demo IDs, from the inserted rows.
  const customFrom = new Date(monthStart - 15 * DAY + 7 * HOUR)
    .toISOString()
    .slice(0, 10);
  const customTo = new Date(monthStart - DAY + 7 * HOUR)
    .toISOString()
    .slice(0, 10);
  const ranking = (period: 'all' | 'today' | 'month' | 'custom') => {
    const r = userSummaryRange(
      period,
      new Date(),
      period === 'custom' ? customFrom : undefined,
      period === 'custom' ? customTo : undefined,
    );
    const rows = IDS.map((id, i) => {
      const mine = inserted.filter(
        (e) =>
          e.n === i + 1 &&
          e.kind !== 'rejected' &&
          e.at >= r.from &&
          e.at < r.to,
      );
      return {
        id,
        name: name(i + 1),
        coin_total: mine.reduce((s, e) => s + e.coin, 0),
        send_count: mine.length,
        paid_amount: mine
          .filter((e) => e.kind === 'order')
          .reduce((s, e) => s + e.coin, 0),
      };
    })
      .filter((row) => row.send_count > 0)
      .sort(
        (a, b) =>
          b.coin_total - a.coin_total ||
          b.send_count - a.send_count ||
          a.id.localeCompare(b.id),
      );
    return { range: `${r.dateFrom ?? '(awal)'} .. ${r.dateTo}`, rows };
  };

  console.log(`Seeded ${IDS[0]}..${IDS[24]} ("Demo 01".."Demo 25").`);
  console.log(`Local admin: ${DEMO_ADMIN_EMAIL} / ${DEMO_ADMIN_PASSWORD}`);
  if (isFirst)
    console.log('NOTE: today is the 1st, so "today" and "month" are the same.');
  console.log(
    'Ranks below are among the demo IDs only: a non-demo ID from other local data may appear in between if it received more coins.',
  );
  for (const period of ['all', 'today', 'month', 'custom'] as const) {
    const { range, rows } = ranking(period);
    console.log(
      `\n${period} (${range})${period === 'custom' ? ` -> date_from=${customFrom}&date_to=${customTo}` : ''}: ${rows.length} demo IDs` +
        (period === 'all'
          ? ', limit=10 pages: 1 = ranks 1-10, 2 = 11-20, 3 = 21-25'
          : ''),
    );
    console.table(rows.map((row, i) => ({ rank: i + 1, ...row })));
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
