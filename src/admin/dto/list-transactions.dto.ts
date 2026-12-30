import { Transform, Type } from 'class-transformer';
import {
  IsDateString,
  IsEnum,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  Min,
} from 'class-validator';
import { NormalizeReferralCode } from '../../common/utils/referral-code.util';
import {
  PaymentMethod,
  PaymentStatus,
} from '../../transactions/entities/transaction.entity';

// An empty query value (?amount_min=) means "not filled in", not 0 or "":
// a blank filter must not apply (it would also hide manual top-ups).
const blankToUndefined = ({ value }: { value: unknown }) =>
  value === '' ? undefined : value;
const optionalNumber = ({ value }: { value: unknown }) =>
  value === '' || value === undefined ? undefined : Number(value);

// "sukses"/"success" accepted as aliases for "paid" - the stored status
// value is "paid" (matches PaymentStatus.PAID), but that's not the term an
// admin naturally reaches for when asking "show me the successful ones".
const STATUS_ALIASES: Record<string, PaymentStatus> = {
  sukses: PaymentStatus.PAID,
  success: PaymentStatus.PAID,
};

export class ListTransactionsDto {
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' && value in STATUS_ALIASES
      ? STATUS_ALIASES[value]
      : value,
  )
  @IsEnum(PaymentStatus)
  status?: PaymentStatus;

  /** linkqu | manual_qris | manual_transfer | manual_ewallet. */
  @IsOptional()
  @Transform(blankToUndefined)
  @IsEnum(PaymentMethod)
  payment_method?: PaymentMethod;

  /**
   * Ignored: fixed products were removed (2026-11-09). Still accepted so an
   * older frontend that sends `product_id=` doesn't get a 400.
   */
  @IsOptional()
  @IsString()
  product_id?: string;

  // "Dari Tanggal" - inclusive start of the created_at range, e.g. 2026-11-01.
  @IsOptional()
  @IsDateString()
  date_from?: string;

  // "Sampai Tanggal" - inclusive end of the created_at range.
  @IsOptional()
  @IsDateString()
  date_to?: string;

  // Transaction ID, exact match. Trimmed and a leading '#' dropped, since
  // admins copy it from the table, which shows it as "#TRX-...".
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim().replace(/^#/, '') : value,
  )
  @IsString()
  transaction_id?: string;

  // "Referral Code" filter in the admin UI. Any letter case.
  @IsOptional()
  @NormalizeReferralCode()
  @IsString()
  referral_code?: string;

  // Momo user ID the coin went to, exact match.
  @IsOptional()
  @IsString()
  target_user_id?: string;

  // "Jumlah Min (Rp)" - inclusive lower bound on gross_amount.
  @IsOptional()
  @Transform(optionalNumber)
  @IsNumber()
  @Min(0)
  amount_min?: number;

  // "Jumlah Max (Rp)" - inclusive upper bound on gross_amount.
  @IsOptional()
  @Transform(optionalNumber)
  @IsNumber()
  @Min(0)
  amount_max?: number;

  /** all (default) | transaction | manual_topup (manual_topups rows, id MTU-...). */
  @IsOptional()
  @IsIn(['all', 'transaction', 'manual_topup'])
  source?: 'all' | 'transaction' | 'manual_topup';

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number = 20;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  offset?: number = 0;
}
