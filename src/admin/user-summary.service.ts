import { BadRequestException, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { AffiliatesService } from '../affiliates/affiliates.service';
import { jakartaMidnight, toDateRange } from '../common/utils/list-query.util';

export type UserSummaryPeriod = 'today' | 'week' | 'month' | 'custom' | 'all';

const DAY_MS = 86_400_000;
/** YYYY-MM-DD of `at` in Asia/Jakarta (fixed UTC+7, no DST). */
const jakartaDate = (at: number) =>
  new Date(at + 7 * 3_600_000).toISOString().slice(0, 10);

/**
 * The WIB window a summary covers. today = 00:00 WIB today to now; week =
 * Monday 00:00 WIB of this week to now; month = the 1st of this month
 * 00:00 WIB to now; custom = date_from 00:00 to the end
 * of date_to (inclusive days, toDateRange rules); all = everything up to now
 * (dateFrom null). `to` is exclusive.
 */
export function userSummaryRange(
  period: UserSummaryPeriod,
  now: Date,
  dateFrom?: string,
  dateTo?: string,
): { dateFrom: string | null; dateTo: string; from: Date; to: Date } {
  if (period === 'custom') {
    if (!dateFrom || !dateTo) {
      throw new BadRequestException(
        'date_from and date_to are required when period=custom',
      );
    }
    const range = toDateRange({ date_from: dateFrom, date_to: dateTo })!;
    return {
      ...range,
      from: jakartaMidnight(range.dateFrom),
      to: jakartaMidnight(range.dateTo, 1),
    };
  }
  if (dateFrom || dateTo) {
    throw new BadRequestException(
      'date_from/date_to are only allowed when period=custom',
    );
  }
  const today = jakartaDate(now.getTime());
  if (period === 'all') {
    return { dateFrom: null, dateTo: today, from: new Date(0), to: now };
  }
  // getUTCDay of the date itself: 0 = Sunday ... 6 = Saturday.
  const daysSinceMonday =
    period === 'week' ? (new Date(today).getUTCDay() + 6) % 7 : 0;
  const start =
    period === 'month'
      ? `${today.slice(0, 8)}01`
      : jakartaDate(Date.parse(today) - daysSinceMonday * DAY_MS);
  return {
    dateFrom: start,
    dateTo: today,
    from: jakartaMidnight(start),
    to: now,
  };
}

/**
 * Per-source SUM/COUNT columns over successful coin_sends rows, shared by the
 * user summary and the top-users ranking. MANUAL_COIN_SEND_SOURCES split:
 * MANUAL_TOPUP and ADMIN_MANUAL_TRANSFER apart; everything else (LinkQu
 * checkouts and MANUAL_ORDER) is an order.
 */
export const COIN_SOURCE_AGGREGATES = `
  COALESCE(SUM(coin) FILTER (WHERE source NOT IN ('MANUAL_TOPUP', 'ADMIN_MANUAL_TRANSFER')), 0) AS order_coin,
  COUNT(*) FILTER (WHERE source NOT IN ('MANUAL_TOPUP', 'ADMIN_MANUAL_TRANSFER')) AS order_count,
  COALESCE(SUM(coin) FILTER (WHERE source = 'MANUAL_TOPUP'), 0) AS manual_topup_coin,
  COUNT(*) FILTER (WHERE source = 'MANUAL_TOPUP') AS manual_topup_count,
  COALESCE(SUM(coin) FILTER (WHERE source = 'ADMIN_MANUAL_TRANSFER'), 0) AS admin_transfer_coin,
  COUNT(*) FILTER (WHERE source = 'ADMIN_MANUAL_TRANSFER') AS admin_transfer_count`;

type SourceRow = Record<
  `${'order' | 'manual_topup' | 'admin_transfer'}_${'coin' | 'count'}`,
  string | number
>;

/** A COIN_SOURCE_AGGREGATES row as by_source { order, manual_topup, admin_transfer } -> { count, coin }. */
export function toBySource(row: SourceRow) {
  const pick = (key: 'order' | 'manual_topup' | 'admin_transfer') => ({
    count: Number(row[`${key}_count`]),
    coin: Number(row[`${key}_coin`]),
  });
  return {
    order: pick('order'),
    manual_topup: pick('manual_topup'),
    admin_transfer: pick('admin_transfer'),
  };
}

@Injectable()
export class UserSummaryService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly affiliatesService: AffiliatesService,
  ) {}

  async summarize(query: {
    target_user_id: string;
    period: UserSummaryPeriod;
    date_from?: string;
    date_to?: string;
  }) {
    const id = query.target_user_id;
    const range = userSummaryRange(
      query.period,
      new Date(),
      query.date_from,
      query.date_to,
    );
    const window = [id, range.from, range.to];

    const [[coins], [rest], momoUsers] = await Promise.all([
      this.dataSource.query<SourceRow[]>(
        `SELECT ${COIN_SOURCE_AGGREGATES}
         FROM coin_sends
         WHERE target_user_id = $1 AND status = 'success'
           AND created_at >= $2 AND created_at < $3`,
        window,
      ),
      // transactions/manual_topups.created_at are TIMESTAMP in the session
      // TimeZone, so the instants are converted into it (as whereJakartaDate).
      this.dataSource.query<Record<string, string | null>[]>(
        `SELECT
           (SELECT COALESCE(SUM(gross_amount), 0) FROM transactions
             WHERE target_user_id = $1 AND payment_status = 'paid'
               AND paid_at >= $2 AND paid_at < $3) AS paid_amount,
           (SELECT COUNT(*) FROM transactions
             WHERE target_user_id = $1 AND payment_status = 'paid'
               AND paid_at >= $2 AND paid_at < $3) AS paid_count,
           (SELECT COUNT(*) FROM transactions
             WHERE target_user_id = $1 AND payment_status = 'pending'
               AND created_at >= $2::timestamptz AT TIME ZONE current_setting('TimeZone')
               AND created_at < $3::timestamptz AT TIME ZONE current_setting('TimeZone'))
           + (SELECT COUNT(*) FROM manual_topups
             WHERE momo_user_id = $1 AND status IN ('active', 'paused')
               AND created_at >= $2::timestamptz AT TIME ZONE current_setting('TimeZone')
               AND created_at < $3::timestamptz AT TIME ZONE current_setting('TimeZone')) AS pending_count,
           (SELECT customer_name FROM manual_topups
             WHERE momo_user_id = $1 AND customer_name IS NOT NULL
             ORDER BY created_at DESC LIMIT 1) AS customer_name`,
        window,
      ),
      this.affiliatesService.lookupMomoUsers([id]),
    ]);

    const bySource = toBySource(coins);
    const sources = Object.values(bySource);
    return {
      target_user_id: id,
      target_username: momoUsers.get(id)?.username ?? null,
      customer_name: rest.customer_name,
      period: query.period,
      date_from: range.dateFrom,
      date_to: range.dateTo,
      coin_total: sources.reduce((sum, s) => sum + s.coin, 0),
      send_count: sources.reduce((sum, s) => sum + s.count, 0),
      by_source: bySource,
      paid_amount: Number(rest.paid_amount),
      paid_count: Number(rest.paid_count),
      pending_count: Number(rest.pending_count),
    };
  }
}
