import { isManualPaymentMethod } from './manual-order.util';
import { PaymentMethod, Transaction } from './entities/transaction.entity';

const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const num = (x: string | number) =>
  Math.round(Number(x)).toLocaleString('id-ID');

const SNAPSHOT_LABEL = {
  qris: 'QRIS Manual',
  bank: 'Transfer Bank',
  ewallet: 'E-Wallet',
} as const;

const METHOD_LABEL: Record<string, string> = {
  [PaymentMethod.MANUAL_QRIS]: SNAPSHOT_LABEL.qris,
  [PaymentMethod.MANUAL_TRANSFER]: SNAPSHOT_LABEL.bank,
  [PaymentMethod.MANUAL_EWALLET]: SNAPSHOT_LABEL.ewallet,
};

const methodText = (t: Transaction): string => {
  const s = t.manualPaymentSnapshot;
  if (!s) return METHOD_LABEL[t.paymentMethod] ?? t.paymentMethod;
  const parts = [SNAPSHOT_LABEL[s.type], s.name];
  if (s.type !== 'qris' && s.account_number) parts.push(s.account_number);
  return parts.join(' · ');
};

const wib = (d: Date) =>
  d
    .toLocaleString('id-ID', {
      timeZone: 'Asia/Jakarta',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
    .replace(', ', ' ');

/** created = checkout finished (LinkQu invoice ready / manual order saved); succeeded = coin delivered. */
export type AlertKind = 'created' | 'succeeded';

const TITLE: Record<AlertKind, string> = {
  created: '🆕 <b>Transaksi Dibuat</b>',
  succeeded: '✅ <b>Transaksi Berhasil</b>',
};

export function formatTransactionAlert(
  t: Transaction,
  kind: AlertKind,
): string {
  const manual = isManualPaymentMethod(t.paymentMethod);
  const coin =
    t.coinAmount ??
    Number(t.product?.coinAmount ?? 0) + Number(t.product?.bonusCoin ?? 0);
  const bonus = t.bonusCoin ?? t.product?.bonusCoin ?? 0;
  const when =
    kind === 'created'
      ? t.createdAt
      : (t.completedAt ?? t.paidAt ?? t.createdAt);

  const rows: [string, string][] = [
    ['ID', t.id],
    ['Waktu', `${wib(when)} WIB`],
    [
      'Momo ID',
      t.targetUserId + (t.targetZoneId ? ` (${t.targetZoneId})` : ''),
    ],
    [
      'Nominal',
      `Rp ${num(t.grossAmount)}` +
        (t.uniqueCode != null ? ` (kode unik ${t.uniqueCode})` : '') +
        (t.amountAdjustment
          ? ` (order Rp ${num(t.amountAdjustment.gross_amount)})`
          : ''),
    ],
    ['Koin', `${num(coin)} (bonus ${num(bonus)})`],
    [
      'Metode',
      manual ? methodText(t) : `LinkQu · ref ${t.linkQuReference ?? '-'}`,
    ],
  ];
  if (manual && kind === 'succeeded') {
    rows.push(['Diproses', t.handler?.name ?? '-']);
  }
  rows.push(['Referral', t.referralCode ?? '-']);

  const body = rows.map(([k, v]) => k.padEnd(10) + v).join('\n');
  return `${TITLE[kind]} · ${manual ? 'Manual' : 'LinkQu'}\n<pre>\n${esc(body)}\n</pre>`;
}
