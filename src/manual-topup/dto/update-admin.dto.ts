import {
  IsEmail,
  IsOptional,
  IsString,
  Matches,
  MinLength,
  ValidateIf,
} from 'class-validator';
import { NormalizeEmail } from '../../common/utils/email.util';
import { NormalizeReferralCode } from '../../common/utils/referral-code.util';
import {
  ADMIN_REFERRAL_CODE_MESSAGE,
  ADMIN_REFERRAL_CODE_PATTERN,
} from './create-admin.dto';

/** All fields optional - only the ones sent are changed. Coin budget has its own endpoint (PATCH /admin/manual-admins/:id/coin-limit). */
export class UpdateAdminDto {
  @IsOptional()
  @IsString()
  @MinLength(1)
  name?: string;

  /** New login email; trimmed and lowercased. */
  // Not IsOptional: that would let null through.
  @ValidateIf((_, value) => value !== undefined)
  @NormalizeEmail()
  @IsEmail()
  email?: string;

  @IsOptional()
  @IsString()
  @MinLength(8)
  password?: string;

  /** Any letter case; stored in upper case. */
  @IsOptional()
  @NormalizeReferralCode()
  @Matches(ADMIN_REFERRAL_CODE_PATTERN, {
    message: ADMIN_REFERRAL_CODE_MESSAGE,
  })
  referral_code?: string;
}
