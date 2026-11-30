import { ApiProperty } from '@nestjs/swagger';
import { Matches, ValidateIf } from 'class-validator';

export class ApprovalDelegationDto {
  /** Required: a missing field must not read as null and turn approval On. 18 digits always fit bigint. */
  @ApiProperty({ type: String, nullable: true, example: '3' })
  @ValidateIf((dto: ApprovalDelegationDto) => dto.admin_profile_id !== null)
  @Matches(/^\d{1,18}$/, {
    message: 'admin_profile_id must be an admin profile id or null',
  })
  admin_profile_id: string | null;
}
