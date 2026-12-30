import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import {
  BonusTierRange,
  calculateCustomAmountPricing,
} from '../topup/custom-amount-pricing.util';
import {
  ManualPaymentMethod,
  PaymentMethod,
  PaymentStatus,
  Transaction,
} from './entities/transaction.entity';

/**
 * Rules for manual (QRIS / transfer bank / e-wallet) orders, PRD §5. Every JS
 * rule here has an SQL twin below that must say the same thing: the JS one
 * answers for a loaded row, the SQL one filters or guards an UPDATE.
 */

/** Time the customer has to press "Saya sudah bayar". A constant, not a setting. */
export const MANUAL_ORDER_EXPIRY_MINUTES = 10;
/** How long an expired order can still be confirmed (late) or rejected; approving has no limit. */
export const MANUAL_ORDER_HANDLING_HOURS = 24;
/** How long a code shown before checkout (POST /topup/manual-code) stays held, from the last call. A constant, not a setting. */
export const MANUAL_CODE_RESERVATION_MINUTES = 15;
export const MAX_UNIQUE_CODE = 50;
/** From this amount (before the code) an order gets no unique code: gross_amount = amount. */
export const UNIQUE_CODE_BELOW_AMOUNT = 300000;
export const needsUniqueCode = (amount: number) =>
  amount < UNIQUE_CODE_BELOW_AMOUNT;

/** Whether this order can only be confirmed after a payment proof was uploaded. */
export const needsPaymentProof = (order: {
  uniqueCodeWaived: boolean;
  paymentProofRequired: boolean;
}) => order.uniqueCodeWaived || order.paymentProofRequired;

const WIB_OFFSET_MS = 7 * 3_600_000;
const WEEK_MS = 7 * 86_400_000;

/**
 * When a payment proof is deleted: the first Sunday 23:59 WIB strictly after
 * uploadedAt (the weekly purge cron). WIB is a fixed UTC+7, no DST.
 */
export function proofDeleteAt(uploadedAt: Date): Date {
  // The UTC fields of this shifted date are the WIB wall clock.
  const wib = new Date(uploadedAt.getTime() + WIB_OFFSET_MS);
  const sunday =
    Date.UTC(
      wib.getUTCFullYear(),
      wib.getUTCMonth(),
      wib.getUTCDate() + ((7 - wib.getUTCDay()) % 7),
      23,
      59,
    ) - WIB_OFFSET_MS;
  return new Date(sunday > uploadedAt.getTime() ? sunday : sunday + WEEK_MS);
}

export type ManualStatus =
  | 'awaiting_confirmation'
  | 'awaiting_payment'
  | 'expired'
  | 'paid'
  | 'rejected';

export const MANUAL_STATUSES: ManualStatus[] = [
  'awaiting_confirmation',
  'awaiting_payment',
  'expired',
  'paid',
  'rejected',
];

export type ManualFields = Pick<
  Transaction,
  'paymentMethod' | 'paymentStatus' | 'customerConfirmedAt' | 'createdAt'
>;

const MINUTE_MS = 60_000;
const HANDLING_MS = MANUAL_ORDER_HANDLING_HOURS * 60 * MINUTE_MS;

export const isManualPaymentMethod = (
  method: PaymentMethod,
): method is ManualPaymentMethod => method !== PaymentMethod.LINKQU;

export const manualExpiresAt = (createdAt: Date) =>
  new Date(createdAt.getTime() + MANUAL_ORDER_EXPIRY_MINUTES * MINUTE_MS);

/** The stored status, except an unconfirmed pending order past its 10 minutes is already expired (the cron may lag). */
export function effectivePaymentStatus(
  t: ManualFields,
  now = new Date(),
): PaymentStatus {
  const stale =
    isManualPaymentMethod(t.paymentMethod) &&
    t.paymentStatus === PaymentStatus.PENDING &&
    t.customerConfirmedAt === null &&
    now >= manualExpiresAt(t.createdAt);
  return stale ? PaymentStatus.EXPIRED : t.paymentStatus;
}

/** PRD §7.2 manual_status; null for cancelled/failed orders and LinkQu transactions. */
export function manualStatusOf(
  t: ManualFields,
  now = new Date(),
): ManualStatus | null {
  if (!isManualPaymentMethod(t.paymentMethod)) return null;
  switch (effectivePaymentStatus(t, now)) {
    case PaymentStatus.PENDING:
      return t.customerConfirmedAt
        ? 'awaiting_confirmation'
        : 'awaiting_payment';
    case PaymentStatus.EXPIRED:
      return 'expired';
    case PaymentStatus.PAID:
      return 'paid';
    case PaymentStatus.REJECTED:
      return 'rejected';
    default:
      return null;
  }
}

/** Can an admin still reject it (PRD §5.4-5.6)? */
export function isHandleable(t: ManualFields, now = new Date()): boolean {
  if (!isManualPaymentMethod(t.paymentMethod)) return false;
  if (t.paymentStatus === PaymentStatus.PENDING && t.customerConfirmedAt) {
    return true;
  }
  const young = now.getTime() - t.createdAt.getTime() < HANDLING_MS;
  return (
    young &&
    (t.paymentStatus === PaymentStatus.PENDING ||
      t.paymentStatus === PaymentStatus.EXPIRED)
  );
}

/** Can an admin still approve it without override_rejection? No age limit (2026-12-01), unlike reject. */
export function isApprovable(
  t: Pick<Transaction, 'paymentMethod' | 'paymentStatus'>,
): boolean {
  return (
    isManualPaymentMethod(t.paymentMethod) &&
    (t.paymentStatus === PaymentStatus.PENDING ||
      t.paymentStatus === PaymentStatus.EXPIRED)
  );
}

/** Rejected, so approvable with override_rejection; no age limit (2026-12-01). */
export function isRejectionOverridable(
  t: Pick<Transaction, 'paymentMethod' | 'paymentStatus'>,
): boolean {
  return (
    isManualPaymentMethod(t.paymentMethod) &&
    t.paymentStatus === PaymentStatus.REJECTED
  );
}

/** Custom-amount pricing without the 0.7% extra coin (that is a LinkQu QRIS fee thing); the unique code is paid and sent as coin. */
export function manualOrderPricing(
  amount: number,
  tiers: BonusTierRange[],
  marginRatePercent: number,
  uniqueCode: number,
) {
  const pricing = calculateCustomAmountPricing(
    amount,
    tiers,
    marginRatePercent,
    false,
  );
  const coin = pricing.coinAmount + uniqueCode;
  return {
    grossAmount: (amount + uniqueCode).toFixed(2),
    coinAmount: coin.toFixed(2),
    bonusCoin: pricing.bonusCoin.toFixed(2),
    // Value of the coin actually delivered, as for custom amounts (not used for platform revenue).
    costBasis: coin.toFixed(2),
  };
}

/**
 * The next code in the global 1..50 cycle after lastCode (the newest manual
 * order's, null if none), skipping takenCodes; null when all 50 are taken.
 */
export function pickUniqueCode(
  takenCodes: Iterable<number>,
  lastCode: number | null,
): number | null {
  const taken = new Set(takenCodes);
  for (let step = 0; step < MAX_UNIQUE_CODE; step += 1) {
    const code = (((lastCode ?? 0) + step) % MAX_UNIQUE_CODE) + 1;
    if (!taken.has(code)) return code;
  }
  return null;
}

const sha256 = (value: string) => createHash('sha256').update(value).digest();

/** The SHA-256 hex stored for a payment or reservation token. */
export const tokenHash = (token: string) => sha256(token).toString('hex');

/** The secret only the ordering browser keeps; the DB stores its SHA-256 hex. */
export function newPaymentToken(): { token: string; hash: string } {
  const token = randomBytes(32).toString('base64url');
  return { token, hash: tokenHash(token) };
}

export function paymentTokenMatches(
  token: string,
  hash: string | null,
): boolean {
  if (!hash || !/^[0-9a-f]{64}$/.test(hash)) return false;
  return timingSafeEqual(sha256(token), Buffer.from(hash, 'hex'));
}

// SQL twins (table alias `t`). transactions.created_at is a `timestamp`
// without time zone, so windows are computed by Postgres against now().
const EXPIRY = `interval '${MANUAL_ORDER_EXPIRY_MINUTES} minutes'`;
const HANDLING = `interval '${MANUAL_ORDER_HANDLING_HOURS} hours'`;
const UNCONFIRMED_PENDING = `t.payment_status = 'pending' AND t.customer_confirmed_at IS NULL`;

export const MANUAL_SQL = `t.payment_method <> 'linkqu'`;

/** §5.3: an order still running for its Momo ID. */
export const RUNNING_SQL = `t.payment_status = 'pending' AND (t.customer_confirmed_at IS NOT NULL OR t.created_at > now() - ${EXPIRY})`;

/** Same rule as isApprovable (combine with MANUAL_SQL). */
export const APPROVABLE_SQL = `t.payment_status IN ('pending', 'expired')`;

/**
 * §5.2: orders whose total another checkout may not reuse. Includes an
 * approve whose coin send is in flight (paid, provider pending): a refused
 * send restores it to pending/expired/rejected, and its total must still be
 * its own. Expired and rejected orders hold theirs for 24 h only, although
 * they stay approvable: 50 codes per amount would run out otherwise.
 */
export const LIVE_FOR_CODE_SQL = `(t.payment_status = 'pending' OR (t.payment_status = 'expired' AND t.created_at > now() - ${HANDLING}) OR (t.payment_status = 'paid' AND t.provider_status = 'pending') OR (t.payment_status = 'rejected' AND t.handled_at > now() - ${HANDLING}))`;

/**
 * A code reservation (alias `r`) still holding its total: not used, not
 * expired. Past expires_at it is free at once; the purge cron only tidies.
 */
export const LIVE_RESERVATION_SQL = `r.used_at IS NULL AND r.expires_at > now()`;

/** Same rule as isHandleable. */
export const HANDLEABLE_SQL = `((t.payment_status = 'pending' AND t.customer_confirmed_at IS NOT NULL) OR (t.payment_status IN ('pending', 'expired') AND t.created_at > now() - ${HANDLING}))`;

/**
 * An unhandled order's status by its own rule (effectivePaymentStatus):
 * confirmed or within 10 minutes = pending, else expired. A refused send
 * restores this, not the status read before the claim, which a cron run or
 * a late confirm may have changed meanwhile.
 */
export const UNHANDLED_STATUS_SQL = `(CASE WHEN t.customer_confirmed_at IS NOT NULL OR t.created_at > now() - ${EXPIRY} THEN 'pending' ELSE 'expired' END)::transactions_payment_status_enum`;

/** §5.4: "Saya sudah bayar" - on time, or late on an order expired less than 24 h ago. */
export const CONFIRMABLE_SQL = `t.customer_confirmed_at IS NULL AND t.payment_status IN ('pending', 'expired') AND t.created_at > now() - ${HANDLING}`;

/** A payment proof may be (re)uploaded: not handled or cancelled, confirmed or not, within the 24 h a late confirm has. */
export const PROOF_UPLOADABLE_SQL = `t.payment_status IN ('pending', 'expired') AND t.created_at > now() - ${HANDLING}`;

/** §6.5: what the expiry cron flips to expired (same rule as effectivePaymentStatus). */
export const STALE_SQL = `${UNCONFIRMED_PENDING} AND t.created_at <= now() - ${EXPIRY}`;

export const TAB_SQL: Record<ManualStatus, string> = {
  awaiting_confirmation: `t.payment_status = 'pending' AND t.customer_confirmed_at IS NOT NULL`,
  awaiting_payment: `${UNCONFIRMED_PENDING} AND t.created_at > now() - ${EXPIRY}`,
  expired: `(t.payment_status = 'expired' OR (${UNCONFIRMED_PENDING} AND t.created_at <= now() - ${EXPIRY}))`,
  paid: `t.payment_status = 'paid'`,
  rejected: `t.payment_status = 'rejected'`,
};
