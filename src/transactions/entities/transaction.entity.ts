import {
  Column,
  CreateDateColumn,
  Entity,
  JoinColumn,
  ManyToOne,
  PrimaryColumn,
} from 'typeorm';
import { Product } from '../../products/entities/product.entity';
import { User } from '../../users/entities/user.entity';

export enum PaymentStatus {
  PENDING = 'pending',
  PAID = 'paid',
  FAILED = 'failed',
  EXPIRED = 'expired',
  /** Manual order turned down by an admin (reject_reason may say why). */
  REJECTED = 'rejected',
  /** Manual order cancelled by the customer before confirming payment. */
  CANCELLED = 'cancelled',
}

export enum PaymentMethod {
  LINKQU = 'linkqu',
  /** Manual orders, by the type of the chosen manual_payment_methods row; checked by an admin. */
  MANUAL_QRIS = 'manual_qris',
  MANUAL_TRANSFER = 'manual_transfer',
  MANUAL_EWALLET = 'manual_ewallet',
}

export type ManualPaymentMethod =
  | PaymentMethod.MANUAL_QRIS
  | PaymentMethod.MANUAL_TRANSFER
  | PaymentMethod.MANUAL_EWALLET;

/** The chosen manual method as it was at checkout; served as manual_payment. */
export interface ManualPaymentSnapshot {
  method_id: string;
  type: 'qris' | 'bank' | 'ewallet';
  name: string;
  account_number: string | null;
  account_holder: string | null;
  image_url: string | null;
  /** Absent on orders made before providers existed. */
  provider?: string | null;
  logo_url?: string | null;
  /** The QRIS with this order's gross_amount in it and its merchant name; null when the method does not do that. Absent on older orders. */
  qris_payload?: string | null;
  qris_merchant?: string | null;
  /** The method's QRIS image and where its QR is (fractions: x and size of the width, y of the height), to put the QR of qris_payload there. image_url is 404 once the image is replaced. */
  qris_frame?: {
    image_url: string;
    x: number;
    y: number;
    size: number;
  } | null;
}

/** A manual order's values before an admin approved it for the amount really transferred. */
export interface AmountAdjustment {
  gross_amount: string;
  unique_code: number | null;
  coin_amount: string | null;
  bonus_coin: string | null;
  cost_basis: string | null;
  adjusted_by: { id: string; name: string };
  adjusted_at: string;
}

export enum ProviderStatus {
  PENDING = 'pending',
  SUCCESS = 'success',
  FAILED = 'failed',
}

/**
 * user_id and affiliator_id from the source ERD (dev-doc/topup-affiliate-platform/database-diagram.md)
 * are deferred: this slice has no Users/Auth or Affiliate module yet (customer checkout is
 * unauthenticated per SRS-USR). `referralCode` captures the raw affiliate_code input so a later
 * slice can resolve it to an affiliator_id and credit commission without losing data.
 */
@Entity('transactions')
export class Transaction {
  @PrimaryColumn()
  id: string;

  @Column({ name: 'product_id', nullable: true })
  productId: string | null;

  @ManyToOne(() => Product, { eager: true, nullable: true })
  @JoinColumn({ name: 'product_id' })
  product: Product | null;

  /**
   * Coin payout for a custom-amount checkout (no product row) - null for
   * fixed-catalog transactions, which derive coin from product instead.
   */
  @Column({
    name: 'coin_amount',
    type: 'decimal',
    precision: 14,
    scale: 2,
    nullable: true,
  })
  coinAmount: string | null;

  /**
   * Rupiah-equivalent cost basis for a custom-amount checkout, valued at
   * the MomoLive benchmark rate on the coin actually delivered - stands in
   * for product.basePrice when computing platform revenue.
   */
  @Column({
    name: 'cost_basis',
    type: 'decimal',
    precision: 14,
    scale: 2,
    nullable: true,
  })
  costBasis: string | null;

  /**
   * Tier bonus (pre-cut, already inside coinAmount) shown to the customer
   * at checkout for a custom-amount transaction - snapshotted so the
   * affiliate commission deduction at payment uses this exact number even
   * if a superadmin edits bonus_tiers in between. Null for products.
   */
  @Column({
    name: 'bonus_coin',
    type: 'decimal',
    precision: 14,
    scale: 2,
    nullable: true,
  })
  bonusCoin: string | null;

  @Column({ name: 'target_user_id' })
  targetUserId: string;

  @Column({ name: 'target_zone_id', type: 'varchar', nullable: true })
  targetZoneId: string | null;

  @Column({ name: 'referral_code', type: 'varchar', nullable: true })
  referralCode: string | null;

  @Column({ name: 'gross_amount', type: 'decimal', precision: 14, scale: 2 })
  grossAmount: string;

  /**
   * Rupiah discount actually given to the customer at checkout for using a
   * referral code (grossAmount is what was actually charged/invoiced -
   * this plus grossAmount recovers the pre-discount price). Snapshotted
   * here rather than re-derived from the live settings rate at payment
   * time, same reasoning as AffiliatorProfile.commissionRate being a
   * snapshot: the rate used must match what the customer actually saw at
   * checkout, not whatever the superadmin may have changed it to since.
   */
  @Column({
    name: 'customer_discount_amount',
    type: 'decimal',
    precision: 14,
    scale: 2,
    default: 0,
  })
  customerDiscountAmount: string;

  @Column({
    name: 'affiliate_commission',
    type: 'decimal',
    precision: 14,
    scale: 2,
    nullable: true,
  })
  affiliateCommission: string | null;

  @Column({
    name: 'linkqu_reference',
    type: 'varchar',
    unique: true,
    nullable: true,
  })
  linkQuReference: string | null;

  @Column({
    name: 'payment_status',
    type: 'enum',
    enum: PaymentStatus,
    default: PaymentStatus.PENDING,
  })
  paymentStatus: PaymentStatus;

  @Column({
    name: 'provider_status',
    type: 'enum',
    enum: ProviderStatus,
    default: ProviderStatus.PENDING,
  })
  providerStatus: ProviderStatus;

  @Column({ name: 'provider_response', type: 'text', nullable: true })
  providerResponse: string | null;

  /**
   * LinkQu's real admin fee for this payment, persisted at payment time
   * (fetched via LinkQuService.checkTransactionStatus, same call already
   * used for platform revenue crediting) so superadmin totals that need
   * the real amount customers paid - grossAmount + providerFee - don't
   * need a live LinkQu call per transaction to compute.
   */
  @Column({
    name: 'provider_fee',
    type: 'decimal',
    precision: 14,
    scale: 2,
    nullable: true,
  })
  providerFee: string | null;

  @Column({ name: 'paid_at', type: 'timestamptz', nullable: true })
  paidAt: Date | null;

  @Column({ name: 'completed_at', type: 'timestamptz', nullable: true })
  completedAt: Date | null;

  @Column({
    name: 'payment_method',
    type: 'enum',
    enum: PaymentMethod,
    default: PaymentMethod.LINKQU,
  })
  paymentMethod: PaymentMethod;

  /** Manual orders only: 1-50 in sequence, added to grossAmount and to coinAmount. */
  @Column({ name: 'unique_code', type: 'int', nullable: true })
  uniqueCode: number | null;

  /** The customer chose to pay without a unique code (below Rp 300.000 only); a payment proof is then required to confirm. */
  @Column({ name: 'unique_code_waived', type: 'boolean', default: false })
  uniqueCodeWaived: boolean;

  /** payment_proof_required of the settings at checkout. See needsPaymentProof. */
  @Column({ name: 'payment_proof_required', type: 'boolean', default: false })
  paymentProofRequired: boolean;

  /** Set while the proof file (PAYMENT_PROOF_DIR/<id>.<ext>) exists: file there <=> not null. */
  @Column({ name: 'payment_proof_mime', type: 'varchar', nullable: true })
  paymentProofMime: string | null;

  /** Last upload; kept after the weekly purge (then payment_proof_deleted_at is set). */
  @Column({
    name: 'payment_proof_uploaded_at',
    type: 'timestamptz',
    nullable: true,
  })
  paymentProofUploadedAt: Date | null;

  @Column({
    name: 'payment_proof_deleted_at',
    type: 'timestamptz',
    nullable: true,
  })
  paymentProofDeletedAt: Date | null;

  /**
   * SHA-256 (hex) of the manual order's payment_token, which only the
   * customer's browser holds. select: false keeps it out of every listing
   * (GET /admin/transactions spreads the entity); load it explicitly.
   */
  @Column({
    name: 'payment_token_hash',
    type: 'varchar',
    nullable: true,
    select: false,
  })
  paymentTokenHash: string | null;

  /** When the customer pressed "Saya sudah bayar". A confirmed order never expires. */
  @Column({
    name: 'customer_confirmed_at',
    type: 'timestamptz',
    nullable: true,
  })
  customerConfirmedAt: Date | null;

  /** Manual orders: the manual_payment_methods row chosen at checkout (FK, never cascades). */
  @Column({ name: 'manual_payment_method_id', type: 'uuid', nullable: true })
  manualPaymentMethodId: string | null;

  /** Manual orders: that method at checkout time, so later edits/deletes don't change the order. */
  @Column({ name: 'manual_payment_snapshot', type: 'jsonb', nullable: true })
  manualPaymentSnapshot: ManualPaymentSnapshot | null;

  /** Set when approved for another amount than ordered; null otherwise. */
  @Column({ name: 'amount_adjustment', type: 'jsonb', nullable: true })
  amountAdjustment: AmountAdjustment | null;

  /** Admin/superadmin who approved or rejected the manual order. */
  @Column({ name: 'handled_by', type: 'bigint', nullable: true })
  handledBy: string | null;

  @ManyToOne(() => User, { nullable: true })
  @JoinColumn({ name: 'handled_by' })
  handler: User | null;

  @Column({ name: 'handled_at', type: 'timestamptz', nullable: true })
  handledAt: Date | null;

  /** Optional, shown to the customer on the status page. */
  @Column({
    name: 'reject_reason',
    type: 'varchar',
    length: 200,
    nullable: true,
  })
  rejectReason: string | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;
}
