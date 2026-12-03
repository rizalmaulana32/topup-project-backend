import { Transform } from 'class-transformer';
import {
  IsDateString,
  IsIn,
  IsOptional,
  IsString,
  Length,
} from 'class-validator';
import type { UserSummaryPeriod } from '../user-summary.service';

export class UserSummaryDto {
  /** Momo ID, exact match; trimmed, 1-64 chars. */
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @Length(1, 64)
  target_user_id: string;

  @IsIn(['today', 'week', 'custom', 'all'])
  period: UserSummaryPeriod;

  /** period=custom only (required there): inclusive start, YYYY-MM-DD, Asia/Jakarta. */
  @IsOptional()
  @IsDateString({ strict: true })
  @Length(10, 10, { message: 'date_from must be YYYY-MM-DD' })
  date_from?: string;

  /** period=custom only (required there): inclusive end, YYYY-MM-DD. */
  @IsOptional()
  @IsDateString({ strict: true })
  @Length(10, 10, { message: 'date_to must be YYYY-MM-DD' })
  date_to?: string;
}
