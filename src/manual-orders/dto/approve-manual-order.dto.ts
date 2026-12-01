import { ApiProperty } from '@nestjs/swagger';
import { Allow, IsBoolean, Matches, ValidateIf } from 'class-validator';

export class ApproveManualOrderDto {
  /** true: also approve a rejected order, however old (rejected by mistake). */
  // Not IsOptional: that would let null through.
  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean()
  override_rejection?: boolean;

  /** Whole Rupiah actually transferred, with expected_coin_amount. Checked by the service, for its INVALID_RECEIVED_AMOUNT. */
  @ApiProperty({ type: 'integer', required: false, example: 20000 })
  @Allow()
  received_amount?: unknown;

  /** coin_amount of approve-preview, with received_amount. */
  @ApiProperty({ type: String, required: false, example: '20000.00' })
  @ValidateIf((_, value) => value !== undefined)
  @Matches(/^\d{1,12}(\.\d{1,2})?$/, {
    message: 'expected_coin_amount must be a decimal string',
  })
  expected_coin_amount?: string;
}
