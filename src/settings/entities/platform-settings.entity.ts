import { Column, Entity, PrimaryColumn, UpdateDateColumn } from 'typeorm';

/** Stored and served exactly in this shape (GET /topup/config, /admin/settings). */
export interface ManualBankAccount {
  bank_name: string;
  account_number: string;
  account_holder: string;
}

/**
 * Singleton row (id is always 1) holding global, superadmin-configurable
 * platform rules (SRS-ADM-02, SRS-ADM-03). Per-affiliate commission
 * overrides live on AffiliatorProfile.commission_rate instead.
 */
@Entity('platform_settings')
export class PlatformSettings {
  @PrimaryColumn({ type: 'int', default: 1 })
  id: number;

  @Column({
    name: 'global_commission_rate',
    type: 'decimal',
    precision: 5,
    scale: 2,
    default: 10,
  })
  globalCommissionRate: string;

  @Column({
    name: 'minimum_withdrawal_amount',
    type: 'decimal',
    precision: 14,
    scale: 2,
    default: 100000,
  })
  minimumWithdrawalAmount: string;

  /**
   * Optional additional platform cut on adjustable-amount top-ups
   * (topup/checkout-custom), layered on top of the published 1:1 +
   * bonus-tier rate (see custom-amount-pricing.util.ts). Defaults to 0 so
   * the system exactly matches the client's real published pricing poster
   * ("YAY AGENCY - TOPUP RESMI KOIN MOMO LIVE", confirmed 2026-10-05) out
   * of the box; adjustable without a redeploy if the business wants a cut
   * later.
   */
  @Column({
    name: 'custom_amount_margin_rate',
    type: 'decimal',
    precision: 5,
    scale: 2,
    default: 0,
  })
  customAmountMarginRate: string;

  /**
   * Whether custom-amount top-ups add the 0.7% extra coin
   * (CUSTOM_AMOUNT_EXTRA_COIN_PER_MILLE). Off by default (client via Ricky
   * 2026-11-05: "ekstra disable dulu"); flip back on without a redeploy.
   */
  @Column({
    name: 'custom_amount_extra_coin_enabled',
    type: 'boolean',
    default: false,
  })
  customAmountExtraCoinEnabled: boolean;

  /**
   * UNUSED since 2026-11-05 - the referral discount/bonus was dropped; a
   * referred purchase now charges the user's tier bonus to the affiliate's
   * commission instead (see AffiliatesService.creditCommissionForTransaction).
   * Kept only so existing admin clients sending it don't break.
   *
   * Percentage of a referred order's original price passed back to the
   * CUSTOMER as an upfront checkout discount, funded by reducing the
   * affiliate's commission by the same amount (client request 2026-10-31:
   * referred purchase should split the commission rate between affiliate
   * and customer, not pay the affiliate the full rate - see
   * AffiliatesService.creditCommissionForTransaction). Defaults to 0 so
   * existing commission behavior is unchanged until a superadmin sets it.
   */
  @Column({
    name: 'customer_discount_rate',
    type: 'decimal',
    precision: 5,
    scale: 2,
    default: 0,
  })
  customerDiscountRate: string;

  /**
   * Minimum transaction amount (sellingPrice) for customerDiscountRate to
   * apply at all - below this, a referred purchase pays the affiliate the
   * full commission rate with no customer discount (client request via
   * Ricky 2026-10-31: "soale 350 munggah onok bonus e" - the bonus only
   * exists from Rp350.000 up). Defaults to 350000 to match that.
   */
  @Column({
    name: 'customer_discount_min_amount',
    type: 'decimal',
    precision: 14,
    scale: 2,
    default: 350000,
  })
  customerDiscountMinAmount: string;

  /**
   * Flat Rupiah fee deducted from every affiliate withdrawal payout
   * (client request via Ricky 2026-11-03) - the affiliate's commission
   * balance is still debited the full requested amount, but only
   * (amount - withdrawal_admin_fee) is actually owed/transferred to them;
   * see CommissionWithdrawal.netAmount. Defaults to 0 so existing
   * withdrawal behavior is unchanged until a superadmin sets it.
   */
  @Column({
    name: 'withdrawal_admin_fee',
    type: 'decimal',
    precision: 14,
    scale: 2,
    default: 0,
  })
  withdrawalAdminFee: string;

  /**
   * The platform's own accumulated revenue (sellingPrice - basePrice -
   * commission paid, credited on every successfully-injected paid
   * transaction — see PlatformService.creditRevenueForTransaction),
   * withdrawable by the superadmin to adminBankName/adminAccountNumber
   * via the same LinkQu disbursement flow used for affiliate withdrawals.
   */
  @Column({
    name: 'platform_balance',
    type: 'decimal',
    precision: 14,
    scale: 2,
    default: 0,
  })
  platformBalance: string;

  /**
   * The superadmin's own payout destination — set directly via
   * PATCH /admin/settings (no self-registration form, unlike affiliate
   * bank details) since there's exactly one of these per platform.
   */
  @Column({ name: 'admin_bank_name', type: 'varchar', nullable: true })
  adminBankName: string | null;

  @Column({ name: 'admin_account_number', type: 'varchar', nullable: true })
  adminAccountNumber: string | null;

  @Column({ name: 'admin_account_holder', type: 'varchar', nullable: true })
  adminAccountHolder: string | null;

  /**
   * Static QRIS image shown on the top-up page as a manual payment option.
   * select: false so the blob isn't loaded on every settings read; fetch it
   * via SettingsService.getManualQris. mimeType is non-null iff an image is
   * uploaded (derived from magic bytes, never the client's header).
   */
  @Column({
    name: 'manual_qris_image',
    type: 'bytea',
    nullable: true,
    select: false,
  })
  manualQrisImage: Buffer | null;

  @Column({ name: 'manual_qris_mime_type', type: 'varchar', nullable: true })
  manualQrisMimeType: string | null;

  /** Whether the manual QRIS is shown publicly (GET /topup/config, /topup/manual-qris). */
  @Column({ name: 'manual_qris_enabled', type: 'boolean', default: false })
  manualQrisEnabled: boolean;

  /** Bank accounts for manual transfer orders (max 5); Transfer Bank is offered iff non-empty. */
  @Column({
    name: 'manual_bank_accounts',
    type: 'jsonb',
    default: () => "'[]'",
  })
  manualBankAccounts: ManualBankAccount[];

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt: Date;
}
