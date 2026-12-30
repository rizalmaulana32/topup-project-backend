import {
  Column,
  CreateDateColumn,
  DeleteDateColumn,
  Entity,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import type { QrisFrame } from '../../common/utils/qris.util';

export enum ManualMethodType {
  QRIS = 'qris',
  BANK = 'bank',
  EWALLET = 'ewallet',
}

/**
 * A way to pay a manual order, managed by the superadmin. Soft-deleted so an
 * old order's status page can still show it (and its QRIS image).
 */
@Entity('manual_payment_methods')
export class ManualPaymentMethod {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'enum', enum: ManualMethodType })
  type: ManualMethodType;

  /** bank/ewallet: the catalog name of provider. qris: free text. */
  @Column({ type: 'varchar', length: 50 })
  name: string;

  /** Catalog code (payment-providers.ts) for bank/ewallet; null for qris and unmatched old rows. */
  @Column({ type: 'varchar', length: 30, nullable: true })
  provider: string | null;

  /** Digits; null for qris. */
  @Column({
    name: 'account_number',
    type: 'varchar',
    length: 30,
    nullable: true,
  })
  accountNumber: string | null;

  @Column({
    name: 'account_holder',
    type: 'varchar',
    length: 100,
    nullable: true,
  })
  accountHolder: string | null;

  /** Kept after a change away from qris, for old orders. select: false keeps the blob out of every listing. */
  @Column({ type: 'bytea', nullable: true, select: false })
  image: Buffer | null;

  /** Non-null iff a QRIS image is uploaded (from magic bytes, never the client's header). A type change clears it. */
  @Column({ name: 'image_mime_type', type: 'varchar', nullable: true })
  imageMimeType: string | null;

  /** Text of the static QRIS on the image; null when it could not be read, or was uploaded before this column existed and not read yet. */
  @Column({ name: 'qris_payload', type: 'text', nullable: true })
  qrisPayload: string | null;

  /** Where the QR is on the image; null when unknown, or not usable as a frame for another QR. */
  @Column({ name: 'qris_frame', type: 'jsonb', nullable: true })
  qrisFrame: QrisFrame | null;

  /** qris only: orders get a QRIS with their gross_amount filled in. Never true without qrisPayload. */
  @Column({ name: 'qris_auto_amount', type: 'boolean', default: false })
  qrisAutoAmount: boolean;

  @Column({ name: 'is_active', type: 'boolean', default: false })
  isActive: boolean;

  @Column({ name: 'sort_order', type: 'int', default: 0 })
  sortOrder: number;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;

  @DeleteDateColumn({ name: 'deleted_at', type: 'timestamptz' })
  deletedAt: Date | null;
}
