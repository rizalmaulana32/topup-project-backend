import { IsString, Matches } from 'class-validator';
import { NormalizeReferralCode } from '../../common/utils/referral-code.util';

export class UpdateReferralCodeDto {
  /** Any letter case; stored in upper case. */
  @NormalizeReferralCode()
  @IsString()
  @Matches(/^[A-Z0-9-]{3,32}$/, {
    message:
      'referral_code must be 3-32 characters, uppercase letters/digits/hyphens only',
  })
  referral_code: string;
}
