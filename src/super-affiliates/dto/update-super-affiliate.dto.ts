import { PickType, PartialType } from '@nestjs/swagger';
import { IsEmail, IsIn, IsOptional, ValidateIf } from 'class-validator';
import { NormalizeEmail } from '../../common/utils/email.util';
import { UserStatus } from '../../users/entities/user.entity';
import { CreateSuperAffiliateDto } from './create-super-affiliate.dto';

/** Only the fields sent are changed. Rate/threshold changes apply to future transactions only. */
export class UpdateSuperAffiliateDto extends PartialType(
  PickType(CreateSuperAffiliateDto, [
    'name',
    'referral_code',
    'commission_rate',
    'threshold_mode',
    'threshold_amount',
  ] as const),
) {
  /** New login email; trimmed and lowercased (account creation does not do that, so it is not picked above). */
  // Not IsOptional: that would let null through.
  @ValidateIf((_, value) => value !== undefined)
  @NormalizeEmail()
  @IsEmail()
  email?: string;

  @IsOptional()
  @IsIn([UserStatus.ACTIVE, UserStatus.INACTIVE])
  status?: UserStatus.ACTIVE | UserStatus.INACTIVE;
}
