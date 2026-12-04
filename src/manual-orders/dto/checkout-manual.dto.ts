import { IsOptional, IsString, IsUUID } from 'class-validator';
import { CheckoutCustomAmountDto } from '../../topup/dto/checkout-custom-amount.dto';

/** Same amount / ID / referral rules as checkout-custom, plus the chosen method from /topup/config. */
export class CheckoutManualDto extends CheckoutCustomAmountDto {
  @IsUUID()
  manual_payment_method_id: string;

  /** From POST /topup/manual-code: the order gets the code shown to the customer. */
  @IsOptional()
  @IsString()
  reservation_token?: string;
}
