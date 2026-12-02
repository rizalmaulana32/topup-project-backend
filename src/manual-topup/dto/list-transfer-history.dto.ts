import { Transform, Type } from 'class-transformer';
import {
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  Length,
  Matches,
  Max,
  Min,
} from 'class-validator';
import { CoinSendChartDto } from '../../admin/dto/coin-send-chart.dto';
import { ManualTopupSendStatus } from '../entities/manual-topup-send.entity';

/**
 * Manual transaction history filters (admin panel, affiliate, super
 * affiliate, superadmin). date_from/date_to: inclusive YYYY-MM-DD,
 * Asia/Jakarta, on sent_at; only one = that day, none = all time.
 */
export class ListTransferHistoryDto extends CoinSendChartDto {
  @IsOptional()
  @IsEnum(ManualTopupSendStatus)
  status?: ManualTopupSendStatus;

  /** Trimmed, 1-64 chars: momo_user_id starting with q, or customer_name containing q (wildcards literal). */
  @IsOptional()
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString()
  @Length(1, 64)
  q?: string;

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

/** Superadmin only: admin_id narrows to one admin's top-ups; anywhere else it is an unknown parameter (400). */
export class ListManualTransfersDto extends ListTransferHistoryDto {
  @IsOptional()
  @Matches(/^[1-9]\d{0,17}$/, { message: 'admin_id must be a user id' })
  admin_id?: string;
}
