import {
  IsBoolean,
  IsEnum,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Min,
  ValidateIf,
} from 'class-validator';
import { PaymentMode } from '../../settings/entities/platform-settings.entity';

export class UpdateSettingsDto {
  @IsOptional()
  @IsNumber()
  @Min(0)
  global_commission_rate?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  minimum_withdrawal_amount?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  custom_amount_margin_rate?: number;

  @IsOptional()
  @IsBoolean()
  custom_amount_extra_coin_enabled?: boolean;

  @IsOptional()
  @IsNumber()
  @Min(0)
  customer_discount_rate?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  customer_discount_min_amount?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  withdrawal_admin_fee?: number;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  admin_bank_name?: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  admin_account_number?: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  admin_account_holder?: string;

  /** Which checkout the top-up page offers. manual needs an active manual payment method. */
  @IsOptional()
  @IsEnum(PaymentMode)
  payment_mode?: PaymentMode;

  /** Every new manual order needs a payment proof. Orders already made keep their rule. */
  // Not IsOptional: that would let null through.
  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean()
  payment_proof_required?: boolean;

  /** Normalized by the controller: spaces, '-', '+' out, 0 -> 62; else 400 INVALID_WHATSAPP_NUMBER. Cannot be cleared. */
  @IsOptional()
  cs_whatsapp_number?: string;

  /** Same rules as cs_whatsapp_number. */
  @IsOptional()
  approval_whatsapp_number?: string;

  /** Same rules as cs_whatsapp_number. */
  @IsOptional()
  partner_whatsapp_number?: string;
}
