import {
  Column,
  CreateDateColumn,
  DeleteDateColumn,
  Entity,
  JoinColumn,
  OneToOne,
  PrimaryGeneratedColumn,
} from 'typeorm';
import { User } from '../../users/entities/user.entity';

/**
 * The coin budget attached to a UserRole.ADMIN account (client request via
 * Ricky 2026-11-02: "akan ada batasan limit coin bisa transaksikan").
 * coinLimit is the remaining balance: decremented by each send the admin
 * makes, adjusted by the superadmin (ManualTopupService.adjustCoinLimit) or
 * replaced by a reset (resetCoinLimit). totalCoinSent is a lifetime counter,
 * never decremented and not zeroed by a reset; used since the last reset =
 * totalCoinSent - coinSentAtReset.
 */
@Entity('admin_profiles')
export class AdminProfile {
  @PrimaryGeneratedColumn('increment', { type: 'bigint' })
  id: string;

  @Column({ name: 'user_id', unique: true })
  userId: string;

  @OneToOne(() => User)
  @JoinColumn({ name: 'user_id' })
  user: User;

  @Column({
    name: 'coin_limit',
    type: 'decimal',
    precision: 14,
    scale: 2,
    default: 0,
  })
  coinLimit: string;

  @Column({
    name: 'total_coin_sent',
    type: 'decimal',
    precision: 14,
    scale: 2,
    default: 0,
  })
  totalCoinSent: string;

  /** totalCoinSent at the last reset; 0 = never reset. */
  @Column({
    name: 'coin_sent_at_reset',
    type: 'decimal',
    precision: 14,
    scale: 2,
    default: 0,
  })
  coinSentAtReset: string;

  @Column({
    name: 'coin_limit_reset_at',
    type: 'timestamptz',
    nullable: true,
  })
  coinLimitResetAt: Date | null;

  @Column({ name: 'created_by', type: 'bigint' })
  createdBy: string;

  /**
   * Entered by a new affiliate at registration to link them to this admin
   * (AffiliatorProfile.adminProfileId). Not a checkout code - no discount or
   * commission.
   */
  @Column({
    name: 'referral_code',
    type: 'varchar',
    unique: true,
    nullable: true,
  })
  referralCode: string | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;

  @DeleteDateColumn({ name: 'deleted_at' })
  deletedAt: Date | null;
}
