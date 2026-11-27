import { Transform, Type } from 'class-transformer';
import { IsBoolean, IsIn, IsInt, IsOptional, Max, Min } from 'class-validator';
import { MANUAL_STATUSES } from '../../transactions/manual-order.util';
import type { ManualStatus } from '../../transactions/manual-order.util';

export class ListManualOrdersDto {
  /** Tab; "Perlu dicek" (awaiting_confirmation) by default. */
  @IsOptional()
  @IsIn(MANUAL_STATUSES)
  tab: ManualStatus = 'awaiting_confirmation';

  /** true: only orders the caller approved/rejected ("Diproses oleh saya"); counts follow. */
  @IsOptional()
  @Transform(
    ({ value }: { value: unknown }) => value === true || value === 'true',
  )
  @IsBoolean()
  mine: boolean = false;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit: number = 20;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  offset: number = 0;
}
