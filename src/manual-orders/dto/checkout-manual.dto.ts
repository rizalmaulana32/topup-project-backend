import { IsIn } from 'class-validator';
import { CheckoutCustomAmountDto } from '../../topup/dto/checkout-custom-amount.dto';
import { PaymentMethod } from '../../transactions/entities/transaction.entity';
import type { ManualPaymentMethod } from '../../transactions/entities/transaction.entity';

/** Same amount / ID / referral rules as checkout-custom, plus the manual method. */
export class CheckoutManualDto extends CheckoutCustomAmountDto {
  @IsIn([PaymentMethod.MANUAL_QRIS, PaymentMethod.MANUAL_TRANSFER])
  payment_method: ManualPaymentMethod;
}
