import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { AffiliatesService } from '../affiliates/affiliates.service';
import {
  COIN_SOURCE_AGGREGATES,
  toBySource,
  userSummaryRange,
} from './user-summary.service';

type TopUserRow = Parameters<typeof toBySource>[0] & {
  target_user_id: string;
  coin_total: number;
  send_count: number;
  last_sent_at: string;
  paid_amount: number;
  paid_count: number;
  customer_name: string | null;
};

/** Momo IDs ranked by coins received (successful coin_sends) in a period. */
@Injectable()
export class TopUsersService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly affiliatesService: AffiliatesService,
  ) {}

  async rank(query: {
    period?: 'all' | 'today' | 'month' | 'custom';
    date_from?: string;
    date_to?: string;
    limit?: number;
    offset?: number;
  }) {
    const period = query.period ?? 'all';
    const limit = query.limit ?? 20;
    const offset = query.offset ?? 0;
    const range = userSummaryRange(
      period,
      new Date(),
      query.date_from,
      query.date_to,
    );

    // One round trip: per-user aggregates, the page (sorted and cut in the
    // DB, target_user_id as the final tie-break so pages never overlap),
    // then paid rupiah and the latest customer name for that page only.
    const [result] = await this.dataSource.query<
      { total: string; items: TopUserRow[] }[]
    >(
      `WITH per_user AS (
         SELECT target_user_id,
                SUM(coin) AS coin_total,
                COUNT(*) AS send_count,
                MAX(created_at) AS last_sent_at,
                ${COIN_SOURCE_AGGREGATES}
         FROM coin_sends
         WHERE status = 'success' AND created_at >= $1 AND created_at < $2
         GROUP BY target_user_id
       ),
       page AS (
         SELECT * FROM per_user
         ORDER BY coin_total DESC, send_count DESC, target_user_id ASC
         LIMIT $3 OFFSET $4
       )
       SELECT
         (SELECT COUNT(*) FROM per_user) AS total,
         COALESCE((
           SELECT json_agg(r ORDER BY r.coin_total DESC, r.send_count DESC, r.target_user_id ASC)
           FROM (
             SELECT page.*, paid.paid_amount, paid.paid_count, name.customer_name
             FROM page
             LEFT JOIN LATERAL (
               SELECT COALESCE(SUM(t.gross_amount), 0) AS paid_amount, COUNT(*) AS paid_count
               FROM transactions t
               WHERE t.target_user_id = page.target_user_id AND t.payment_status = 'paid'
                 AND t.paid_at >= $1 AND t.paid_at < $2
             ) paid ON true
             LEFT JOIN LATERAL (
               SELECT m.customer_name FROM manual_topups m
               WHERE m.momo_user_id = page.target_user_id AND m.customer_name IS NOT NULL
               ORDER BY m.created_at DESC LIMIT 1
             ) name ON true
           ) r
         ), '[]'::json) AS items`,
      [range.from, range.to, limit, offset],
    );

    // Live MomoLive lookup for this page's IDs only; null when it fails.
    const momoUsers = await this.affiliatesService.lookupMomoUsers(
      result.items.map((r) => r.target_user_id),
    );
    return {
      period,
      date_from: range.dateFrom,
      date_to: range.dateTo,
      total: Number(result.total),
      limit,
      offset,
      items: result.items.map((r, i) => ({
        rank: offset + i + 1,
        target_user_id: r.target_user_id,
        target_username: momoUsers.get(r.target_user_id)?.username ?? null,
        customer_name: r.customer_name,
        coin_total: Number(r.coin_total),
        send_count: Number(r.send_count),
        by_source: toBySource(r),
        paid_amount: Number(r.paid_amount),
        paid_count: Number(r.paid_count),
        last_sent_at: new Date(r.last_sent_at).toISOString(),
      })),
    };
  }
}
