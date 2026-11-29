import { PaymentMethod, Transaction } from './entities/transaction.entity';
import { formatSuccessAlert } from './transaction-alert.format';

const make = (over: Partial<Transaction> = {}) =>
  ({
    id: 'trx-1',
    targetUserId: '12345678',
    targetZoneId: null,
    paymentMethod: PaymentMethod.LINKQU,
    grossAmount: '25000.00',
    coinAmount: '25175.00',
    bonusCoin: '0.00',
    uniqueCode: null,
    referralCode: null,
    linkQuReference: null,
    manualPaymentSnapshot: null,
    handler: null,
    product: null,
    completedAt: new Date('2026-11-29T07:05:00Z'),
    paidAt: null,
    createdAt: new Date('2026-11-29T07:00:00Z'),
    ...over,
  }) as Transaction;

describe('formatSuccessAlert', () => {
  it('LinkQu: all rows, WIB time, Rupiah and coin in id-ID', () => {
    const out = formatSuccessAlert(
      make({
        linkQuReference: '800',
        targetZoneId: '5566',
        referralCode: 'ABC123',
      }),
    );
    expect(out).toContain('· LinkQu');
    expect(out).toContain('Waktu     29/11/2026 14.05 WIB');
    expect(out).toContain('Momo ID   12345678 (5566)');
    expect(out).toContain('Nominal   Rp 25.000');
    expect(out).toContain('Koin      25.175 (bonus 0)');
    expect(out).toContain('Metode    LinkQu · ref 800');
    expect(out).toContain('Referral  ABC123');
    expect(out).not.toContain('Diproses');
  });

  it('Manual bank: method from the snapshot, unique code, handler', () => {
    const out = formatSuccessAlert(
      make({
        paymentMethod: PaymentMethod.MANUAL_TRANSFER,
        uniqueCode: 37,
        grossAmount: '25037.00',
        manualPaymentSnapshot: {
          type: 'bank',
          name: 'Bank Central Asia (BCA)',
          account_number: '1234567890',
        } as Transaction['manualPaymentSnapshot'],
        handler: { name: 'Ricky' } as Transaction['handler'],
      }),
    );
    expect(out).toContain('· Manual');
    expect(out).toContain('Rp 25.037 (kode unik 37)');
    expect(out).toContain(
      'Metode    Transfer Bank · Bank Central Asia (BCA) · 1234567890',
    );
    expect(out).toContain('Diproses  Ricky');
  });

  it('Manual qris without snapshot falls back to the payment_method label', () => {
    const out = formatSuccessAlert(
      make({ paymentMethod: PaymentMethod.MANUAL_QRIS }),
    );
    expect(out).toContain('Metode    QRIS Manual');
  });

  it('escapes HTML in every value', () => {
    const out = formatSuccessAlert(
      make({
        paymentMethod: PaymentMethod.MANUAL_TRANSFER,
        manualPaymentSnapshot: {
          type: 'bank',
          name: 'Bank <A&B>',
          account_number: '1',
        } as Transaction['manualPaymentSnapshot'],
        handler: { name: '<b>x</b>' } as Transaction['handler'],
      }),
    );
    expect(out).toContain('Bank &lt;A&amp;B&gt;');
    expect(out).toContain('&lt;b&gt;x&lt;/b&gt;');
    expect(out).not.toContain('<A&B>');
  });

  it('missing optionals show "-" and old products give the coin', () => {
    const out = formatSuccessAlert(
      make({
        coinAmount: null,
        bonusCoin: null,
        product: {
          coinAmount: '100.00',
          bonusCoin: '10.00',
        } as Transaction['product'],
      }),
    );
    expect(out).toContain('Momo ID   12345678\n');
    expect(out).toContain('Koin      110 (bonus 10)');
    expect(out).toContain('LinkQu · ref -');
    expect(out).toContain('Referral  -');
  });
});
