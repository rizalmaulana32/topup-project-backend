import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

export class PaymentTokenDto {
  /** The payment_token returned once by checkout-manual. */
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  payment_token: string;
}
