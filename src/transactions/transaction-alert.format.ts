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

export function formatSuccessAlert(t: Transaction): string {
  const manual = isManualPaymentMethod(t.paymentMethod);
  const coin =
    t.coinAmount ??
    Number(t.product?.coinAmount ?? 0) + Number(t.product?.bonusCoin ?? 0);
  const bonus = t.bonusCoin ?? t.product?.bonusCoin ?? 0;
  const when = t.completedAt ?? t.paidAt ?? t.createdAt;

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
        (t.uniqueCode != null ? ` (kode unik ${t.uniqueCode})` : ''),
    ],
    ['Koin', `${num(coin)} (bonus ${num(bonus)})`],
    [
      'Metode',
      manual ? methodText(t) : `LinkQu · ref ${t.linkQuReference ?? '-'}`,
    ],
  ];
  if (manual) rows.push(['Diproses', t.handler?.name ?? '-']);
  rows.push(['Referral', t.referralCode ?? '-']);

  const body = rows.map(([k, v]) => k.padEnd(10) + v).join('\n');
  return `✅ <b>Transaksi Berhasil</b> · ${manual ? 'Manual' : 'LinkQu'}\n<pre>\n${esc(body)}\n</pre>`;
}
