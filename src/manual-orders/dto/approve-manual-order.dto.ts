import { IsBoolean, ValidateIf } from 'class-validator';

export class ApproveManualOrderDto {
  /** true: also approve a rejected order, however old (rejected by mistake). */
  // Not IsOptional: that would let null through.
  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean()
  override_rejection?: boolean;
}
