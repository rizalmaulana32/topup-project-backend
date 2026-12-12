import { IsInt, Max, Min } from 'class-validator';

export class ResetCoinLimitDto {
  /** The new remaining limit, replacing whatever is left (whole coins; the max fits numeric(14,2)). */
  @IsInt()
  @Min(0)
  @Max(999_999_999_999)
  coin_limit: number;
}
