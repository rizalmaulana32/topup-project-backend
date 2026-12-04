import { PickType } from '@nestjs/swagger';
import { IsOptional, IsString } from 'class-validator';
import { CheckoutCustomAmountDto } from '../../topup/dto/checkout-custom-amount.dto';

/** Same amount / ID rules as checkout-custom. */
export class ManualCodeDto extends PickType(CheckoutCustomAmountDto, [
  'amount',
  'target_user_id',
] as const) {
  /** From an earlier POST /topup/manual-code for this ID: keeps its code. */
  @IsOptional()
  @IsString()
  reservation_token?: string;
}
