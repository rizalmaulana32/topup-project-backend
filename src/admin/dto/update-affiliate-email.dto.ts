import { IsEmail } from 'class-validator';
import { NormalizeEmail } from '../../common/utils/email.util';

export class UpdateAffiliateEmailDto {
  /** New login email; trimmed and lowercased. */
  @NormalizeEmail()
  @IsEmail()
  email: string;
}
