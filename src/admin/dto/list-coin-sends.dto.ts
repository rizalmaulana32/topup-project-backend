import { Transform, Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Length,
  Max,
  Min,
} from 'class-validator';
import type { CoinSendStatus } from '../../provider/entities/coin-send.entity';
import { CoinSendChartDto } from './coin-send-chart.dto';

/** date_from/date_to as in the chart, but omitted = all time. */
export class ListCoinSendsDto extends CoinSendChartDto {
  @IsOptional()
  @IsIn(['linkqu', 'manual'])
  channel?: 'linkqu' | 'manual';

  @IsOptional()
  @IsIn(['pending', 'success', 'rejected', 'unknown'])
  status?: CoinSendStatus;

  /** Trimmed, 1-64 chars: target_user_id starting with q, or ref_id exactly q (wildcards literal). */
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
