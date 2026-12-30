import { Transform } from 'class-transformer';
import { IsEmail, IsOptional, IsString, MinLength } from 'class-validator';
import { normalizeReferralCode } from '../../common/utils/referral-code.util';

export class CreateAffiliateDto {
  @IsString()
  @MinLength(1)
  name: string;

  @IsEmail()
  email: string;

  @IsString()
  @MinLength(8)
  password: string;

  @IsString()
  @MinLength(1)
  bank_name: string;

  @IsString()
  @MinLength(1)
  account_number: string;

  @IsString()
  @MinLength(1)
  account_holder: string;

  @IsString()
  @MinLength(1)
  phone_number: string;

  /** Optional upline: referral code of an admin or super affiliate - links the new affiliate to that one upline. Check it first with GET /affiliate/check-referral-code. */
  @IsOptional()
  @Transform(({ value }: { value: unknown }) => {
    const code = normalizeReferralCode(value);
    return code === '' ? undefined : code;
  })
  @IsString()
  referral_code?: string;
}
