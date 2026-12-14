/**
 * Server-side filter + page for the affiliate history lists
 * (referred transactions, commission history). They're built in memory
 * (gateway transactions and manual orders merged with manual sends, usernames from a live
 * MomoLive lookup), so they're filtered in memory too.
 * ponytail: loads and looks up the affiliate's whole history per request,
 * same cost as the detail endpoint; move to SQL + a stored username if an
 * affiliate's history grows into the tens of thousands.
 */
export interface HistoryFilter {
  search?: string;
  /** paid = paid/success/settlement, pending, expired = anything else. */
  status?: 'paid' | 'pending' | 'expired';
  /** gateway = LinkQu checkout, manual_order = customer QRIS statis/transfer order, manual = admin coin send. */
  source?: 'gateway' | 'manual_order' | 'manual';
  type?: string;
  /** YYYY-MM-DD, inclusive, Asia/Jakarta. */
  dateFrom?: string;
  dateTo?: string;
  /** 0 = Sunday, Asia/Jakarta. */
  weekday?: number;
  amountMin?: number;
  amountMax?: number;
  limit: number;
  offset: number;
}

interface HistoryItem {
  created_at: Date;
  payment_status?: string;
  source?: string;
  type?: string;
}

const PAID_STATUSES = ['paid', 'success', 'settlement'];
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function jakartaDay(date: Date) {
  return {
    date: date.toLocaleDateString('sv-SE', { timeZone: 'Asia/Jakarta' }),
    weekday: WEEKDAYS.indexOf(
      date.toLocaleDateString('en-US', {
        timeZone: 'Asia/Jakarta',
        weekday: 'short',
      }),
    ),
  };
}

function statusGroup(paymentStatus: string) {
  if (PAID_STATUSES.includes(paymentStatus)) return 'paid';
  return paymentStatus === 'pending' ? 'pending' : 'expired';
}

/**
 * amount(item) is the Rupiah value the amount filters use; searchText(item)
 * lists the strings `search` matches against (case-insensitive, partial).
 */
export function filterHistory<T extends HistoryItem>(
  items: T[],
  filter: HistoryFilter,
  amount: (item: T) => string | number,
  searchText: (item: T) => (string | null | undefined)[],
) {
  const search = filter.search?.trim().toLowerCase();
  const matches = items.filter((item) => {
    if (
      filter.status &&
      statusGroup(item.payment_status ?? '') !== filter.status
    ) {
      return false;
    }
    if (filter.source && item.source !== filter.source) return false;
    if (filter.type && item.type !== filter.type) return false;
    const value = Number(amount(item));
    if (filter.amountMin !== undefined && value < filter.amountMin)
      return false;
    if (filter.amountMax !== undefined && value > filter.amountMax)
      return false;
    if (filter.dateFrom || filter.dateTo || filter.weekday !== undefined) {
      const day = jakartaDay(item.created_at);
      if (filter.dateFrom && day.date < filter.dateFrom) return false;
      if (filter.dateTo && day.date > filter.dateTo) return false;
      if (filter.weekday !== undefined && day.weekday !== filter.weekday) {
        return false;
      }
    }
    if (
      search &&
      !searchText(item).some((text) => text?.toLowerCase().includes(search))
    ) {
      return false;
    }
    return true;
  });
  return {
    items: matches.slice(filter.offset, filter.offset + filter.limit),
    total: matches.length,
    limit: filter.limit,
    offset: filter.offset,
  };
}

interface ReferredItem extends HistoryItem {
  transaction_id: string;
  gross_amount: string;
}

interface CommissionItem {
  type: string;
  amount: string;
  transaction_id: string | null;
}

/** Adds numeric(14,2) strings in whole cents, so no float fraction is left over. */
function sumAmounts(amounts: string[]): string {
  const cents = amounts.reduce(
    (sum, a) => sum + Math.round(Number(a) * 100),
    0,
  );
  return (cents / 100).toFixed(2);
}

/**
 * Totals over every paid transaction matching the filter, whatever its
 * status, limit and offset. Commission is what was really credited for those
 * transactions (logs), never recomputed from a rate; balance adjustments and
 * withdrawal refunds have no transaction_id, so they never count.
 */
export function summarizeTransactions<T extends ReferredItem>(
  items: T[],
  commissions: CommissionItem[],
  filter: HistoryFilter,
  searchText: (item: T) => (string | null | undefined)[],
) {
  const { items: paid } = filterHistory(
    items,
    { ...filter, status: 'paid', limit: Infinity, offset: 0 },
    (t) => t.gross_amount,
    searchText,
  );
  const paidIds = new Set(paid.map((t) => t.transaction_id));
  const grossOf = (manual: boolean) =>
    sumAmounts(
      paid
        .filter((t) => (t.source === 'manual') === manual)
        .map((t) => t.gross_amount),
    );
  return {
    transaction_count: paid.length,
    /** Rupiah: gateway + manual_order. */
    gross_amount: grossOf(false),
    /** Coins: manual sends. */
    manual_coin: grossOf(true),
    commission: sumAmounts(
      commissions
        .filter(
          (c) =>
            c.type === 'credit' &&
            c.transaction_id !== null &&
            paidIds.has(c.transaction_id),
        )
        .map((c) => c.amount),
    ),
  };
}

/**
 * Totals over the referral commissions credited in the filtered range (by the
 * log's created_at), whatever the type, limit and offset. Withdrawals,
 * refunds and balance adjustments have no transaction_id, so they never
 * count. grossByTransaction holds each transaction's amount (coins for a
 * manual send); one that is missing adds 0, its commission still counts.
 */
export function summarizeCommissions<T extends CommissionItem & HistoryItem>(
  items: T[],
  grossByTransaction: Map<string, string>,
  filter: HistoryFilter,
  searchText: (item: T) => (string | null | undefined)[],
) {
  const { items: credits } = filterHistory(
    items.filter((c) => c.transaction_id !== null),
    { ...filter, type: 'credit', limit: Infinity, offset: 0 },
    (c) => c.amount,
    searchText,
  );
  const ids = [...new Set(credits.map((c) => c.transaction_id as string))];
  // A manual send's id is "<top-up id>#<send id>" (manualTopupSendKey).
  const grossOf = (manual: boolean) =>
    sumAmounts(
      ids
        .filter((id) => id.includes('#') === manual)
        .map((id) => grossByTransaction.get(id) ?? '0'),
    );
  return {
    transaction_count: ids.length,
    /** Rupiah: gateway + manual_order. */
    gross_amount: grossOf(false),
    /** Coins: manual sends. */
    manual_coin: grossOf(true),
    commission: sumAmounts(credits.map((c) => c.amount)),
  };
}
