import { createHash } from 'crypto';
import { calculateCustomAmountPricing } from '../topup/custom-amount-pricing.util';
import { PaymentMethod, PaymentStatus } from './entities/transaction.entity';
import {
  proofDeleteAt,
  effectivePaymentStatus,
  isApprovable,
  isHandleable,
  isRejectionOverridable,
  ManualFields,
  manualExpiresAt,
  manualOrderPricing,
  manualStatusOf,
  needsUniqueCode,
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

describe('needsUniqueCode', () => {
  it.each([
    [299999, true],
    [300000, false],
    [300001, false],
  ])('%i → %s', (amount, expected) => {
    expect(needsUniqueCode(amount)).toBe(expected);
  });
});

describe('pickUniqueCode', () => {
  it('starts at 1 when there is no previous order', () => {
    expect(pickUniqueCode([], null)).toBe(1);
  });

  it('continues after the newest order: 1, 2, 3', () => {
    expect(pickUniqueCode([], 1)).toBe(2);
    expect(pickUniqueCode([], 2)).toBe(3);
  });

  it('wraps from 50 back to 1', () => {
    expect(pickUniqueCode([], 50)).toBe(1);
  });

  it('skips taken codes, wrapping if needed', () => {
    expect(pickUniqueCode([4, 5], 3)).toBe(6);
    expect(pickUniqueCode([50, 1, 2], 49)).toBe(3);
  });

  it('returns null when all 50 codes are taken', () => {
    const all = Array.from({ length: 50 }, (_, i) => i + 1);
    expect(pickUniqueCode(all, 42)).toBeNull();
  });

  it('stays within 1..50 after an old 1-100 code', () => {
    expect(pickUniqueCode([], 87)).toBe(38);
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

describe('isApprovable / isRejectionOverridable', () => {
  it.each([
    [PaymentStatus.PENDING, true, false],
    [PaymentStatus.EXPIRED, true, false],
    [PaymentStatus.REJECTED, false, true],
    [PaymentStatus.PAID, false, false],
    [PaymentStatus.CANCELLED, false, false],
    [PaymentStatus.FAILED, false, false],
  ])(
    '%s: approvable %s, overridable %s, at any age',
    (paymentStatus, approvable, overridable) => {
      const old = order({ paymentStatus, createdAt: ago(60 * 24 * 365) });
      expect(isApprovable(old)).toBe(approvable);
      expect(isRejectionOverridable(old)).toBe(overridable);
      const linkqu = { ...old, paymentMethod: PaymentMethod.LINKQU };
      expect(isApprovable(linkqu)).toBe(false);
      expect(isRejectionOverridable(linkqu)).toBe(false);
    },
  );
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

describe('proofDeleteAt', () => {
  const wib = (local: string) => new Date(`${local}+07:00`);
  it.each([
    [
      'Monday 10:00 WIB -> that week Sunday 23:59',
      wib('2026-12-07T10:00:00'),
      wib('2026-12-13T23:59:00'),
    ],
    [
      'Sunday 23:58 -> the same Sunday 23:59',
      wib('2026-12-13T23:58:00'),
      wib('2026-12-13T23:59:00'),
    ],
    [
      'Sunday 23:59:30 -> next Sunday',
      wib('2026-12-13T23:59:30'),
      wib('2026-12-20T23:59:00'),
    ],
    [
      'exactly Sunday 23:59 -> next Sunday',
      wib('2026-12-13T23:59:00'),
      wib('2026-12-20T23:59:00'),
    ],
    // Still Sunday in UTC, already Monday 00:30 in WIB.
    [
      'UTC Sunday 17:30 = WIB Monday',
      new Date('2026-12-13T17:30:00Z'),
      wib('2026-12-20T23:59:00'),
    ],
    [
      'UTC Sunday 16:58 = WIB Sunday 23:58',
      new Date('2026-12-13T16:58:00Z'),
      wib('2026-12-13T23:59:00'),
    ],
    ['Saturday', wib('2026-12-12T08:00:00'), wib('2026-12-13T23:59:00')],
  ])('%s', (_name, uploadedAt, expected) => {
    expect(proofDeleteAt(uploadedAt).toISOString()).toBe(
      expected.toISOString(),
    );
  });
});
