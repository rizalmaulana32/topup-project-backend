import { ApiProperty } from '@nestjs/swagger';
import { Allow } from 'class-validator';

export class ApprovePreviewDto {
  /** Whole Rupiah actually transferred. Checked by the service, for its INVALID_RECEIVED_AMOUNT. */
  @ApiProperty({ type: 'integer', example: 20000 })
  @Allow()
  received_amount: unknown;
}
