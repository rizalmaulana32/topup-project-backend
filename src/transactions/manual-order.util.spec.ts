import { createHash } from 'crypto';
import { calculateCustomAmountPricing } from '../topup/custom-amount-pricing.util';
import { PaymentMethod, PaymentStatus } from './entities/transaction.entity';
import {
  effectivePaymentStatus,
  isHandleable,
  ManualFields,
  manualExpiresAt,
  manualOrderPricing,
  manualStatusOf,
  newPaymentToken,
  paymentTokenMatches,
  pickUniqueCode,
} from './manual-order.util';

const NOW = new Date('2026-11-23T10:00:00.000Z');
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);

const order = (over: Partial<ManualFields> = {}): ManualFields => ({
  paymentMethod: PaymentMethod.MANUAL_QRIS,
  paymentStatus: PaymentStatus.PENDING,
  customerConfirmedAt: null,
  createdAt: ago(1),
  ...over,
});

const TIER_1_PERCENT = [
  { minAmount: 50000, maxAmount: null, bonusPercent: 1, isActive: true },
];

describe('manualOrderPricing', () => {
  it('adds the unique code to the total and to the coin', () => {
    expect(manualOrderPricing(50000, TIER_1_PERCENT, 0, 137)).toEqual({
      grossAmount: '50137.00',
      coinAmount: '50637.00',
      bonusCoin: '500.00',
      costBasis: '50637.00',
    });
  });

  it('never includes the 0.7% extra coin', () => {
    const noExtra = calculateCustomAmountPricing(100000, [], 0, false);
    expect(manualOrderPricing(100000, [], 0, 9).coinAmount).toBe(
      (noExtra.coinAmount + 9).toFixed(2),
    );
  });
});

describe('pickUniqueCode', () => {
  it('takes the first free code when random is 0', () => {
    expect(pickUniqueCode([1, 2], () => 0)).toBe(3);
  });

  it('returns null when all 500 codes are taken', () => {
    const all = Array.from({ length: 500 }, (_, i) => i + 1);
    expect(pickUniqueCode(all)).toBeNull();
  });

  it('never returns a taken code and stays within 1..500', () => {
    for (let i = 0; i < 200; i += 1) {
      const code = pickUniqueCode([5]);
      expect(code).not.toBe(5);
      expect(code).toBeGreaterThanOrEqual(1);
      expect(code).toBeLessThanOrEqual(500);
    }
  });

  it('can return the last code', () => {
    expect(pickUniqueCode([], () => 0.9999999)).toBe(500);
  });
});

describe('effectivePaymentStatus', () => {
  it('keeps an unconfirmed order pending before 10 minutes', () => {
    expect(effectivePaymentStatus(order({ createdAt: ago(9) }), NOW)).toBe(
      PaymentStatus.PENDING,
    );
  });

  it('expires an unconfirmed order after 10 minutes, without the cron', () => {
    expect(effectivePaymentStatus(order({ createdAt: ago(11) }), NOW)).toBe(
      PaymentStatus.EXPIRED,
    );
  });

  it('never expires a confirmed order', () => {
    expect(
      effectivePaymentStatus(
        order({ createdAt: ago(120), customerConfirmedAt: ago(115) }),
        NOW,
      ),
    ).toBe(PaymentStatus.PENDING);
  });

  it('leaves LinkQu transactions alone', () => {
    expect(
      effectivePaymentStatus(
        order({ paymentMethod: PaymentMethod.LINKQU, createdAt: ago(11) }),
        NOW,
      ),
    ).toBe(PaymentStatus.PENDING);
  });
});

describe('manualStatusOf', () => {
  it.each([
    [order({ customerConfirmedAt: ago(0) }), 'awaiting_confirmation'],
    [order(), 'awaiting_payment'],
    [order({ createdAt: ago(11) }), 'expired'],
    [order({ paymentStatus: PaymentStatus.EXPIRED }), 'expired'],
    [order({ paymentStatus: PaymentStatus.PAID }), 'paid'],
    [order({ paymentStatus: PaymentStatus.REJECTED }), 'rejected'],
    [order({ paymentStatus: PaymentStatus.CANCELLED }), null],
    [order({ paymentMethod: PaymentMethod.LINKQU }), null],
  ])('maps %o to %s', (t, expected) => {
    expect(manualStatusOf(t, NOW)).toBe(expected);
  });
});

describe('isHandleable', () => {
  it.each([
    [
      'expired 23 h ago',
      order({ paymentStatus: PaymentStatus.EXPIRED, createdAt: ago(23 * 60) }),
      true,
    ],
    [
      'expired 25 h ago',
      order({ paymentStatus: PaymentStatus.EXPIRED, createdAt: ago(25 * 60) }),
      false,
    ],
    [
      'stale unconfirmed pending 25 h ago',
      order({ createdAt: ago(25 * 60) }),
      false,
    ],
    ['unconfirmed pending (admin saw the money)', order(), true],
    [
      'confirmed pending 30 h ago',
      order({ createdAt: ago(30 * 60), customerConfirmedAt: ago(29 * 60) }),
      true,
    ],
    ['paid', order({ paymentStatus: PaymentStatus.PAID }), false],
    ['rejected', order({ paymentStatus: PaymentStatus.REJECTED }), false],
    ['cancelled', order({ paymentStatus: PaymentStatus.CANCELLED }), false],
    ['LinkQu pending', order({ paymentMethod: PaymentMethod.LINKQU }), false],
  ])('%s → %s', (_, t, expected) => {
    expect(isHandleable(t, NOW)).toBe(expected);
  });
});

describe('manualExpiresAt', () => {
  it('is 10 minutes after creation', () => {
    expect(manualExpiresAt(NOW).toISOString()).toBe('2026-11-23T10:10:00.000Z');
  });
});

describe('payment token', () => {
  it('is at least 32 random bytes, stored as its SHA-256', () => {
    const { token, hash } = newPaymentToken();
    expect(token).toMatch(/^[A-Za-z0-9_-]{43,}$/);
    expect(hash).toBe(createHash('sha256').update(token).digest('hex'));
    expect(newPaymentToken().token).not.toBe(token);
  });

  it('matches only the right token', () => {
    const { token, hash } = newPaymentToken();
    expect(paymentTokenMatches(token, hash)).toBe(true);
    expect(paymentTokenMatches(`${token}x`, hash)).toBe(false);
    expect(paymentTokenMatches('', hash)).toBe(false);
    expect(paymentTokenMatches(token, null)).toBe(false);
    expect(paymentTokenMatches(token, 'not-hex')).toBe(false);
  });
});
