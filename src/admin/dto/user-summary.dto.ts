import { Transform, Type } from 'class-transformer';
import {
  IsDateString,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Length,
  Max,
  Min,
} from 'class-validator';
import type { UserSummaryPeriod } from '../user-summary.service';

/** date_from/date_to for userSummaryRange: required with period=custom, 400 otherwise. */
class SummaryDatesDto {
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

export class UserSummaryDto extends SummaryDatesDto {
  /** Momo ID, exact match; trimmed, 1-64 chars. */
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @Length(1, 64)
  target_user_id: string;

  @IsIn(['today', 'week', 'month', 'custom', 'all'])
  period: UserSummaryPeriod;
}

export class TopUsersDto extends SummaryDatesDto {
  @IsOptional()
  @IsIn(['all', 'today', 'month', 'custom'])
  period?: 'all' | 'today' | 'month' | 'custom' = 'all';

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
