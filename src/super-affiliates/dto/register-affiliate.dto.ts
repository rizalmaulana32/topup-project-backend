import { OmitType } from '@nestjs/swagger';
import { IsNumber, Max, Min } from 'class-validator';
import { CreateAffiliateDto } from '../../affiliates/dto/create-affiliate.dto';

/** Highest commission rate (percent) a super affiliate may give an affiliate they register. */
export const MAX_REGISTERED_AFFILIATE_RATE = 5;

/** No referral_code: the upline is always the logged-in super affiliate. */
export class RegisterAffiliateDto extends OmitType(CreateAffiliateDto, [
  'referral_code',
] as const) {
  /** Percent of each referred transaction, 0-5, at most 2 decimals. Only the superadmin can change it later. */
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  @Max(MAX_REGISTERED_AFFILIATE_RATE)
  commission_rate: number;
}
