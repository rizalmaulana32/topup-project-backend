import { IsString, MinLength } from 'class-validator';
import { NormalizeReferralCode } from '../../common/utils/referral-code.util';

export class CheckReferralCodeDto {
  @NormalizeReferralCode()
  @IsString()
  @MinLength(1)
  code: string;
}
