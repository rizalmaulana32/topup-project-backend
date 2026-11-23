import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

export class ManualBankAccountDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(50)
  bank_name: string;

  /** Digits only. */
  @IsString()
  @Matches(/^\d+$/, { message: 'account_number must contain digits only' })
  @MaxLength(30)
  account_number: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  account_holder: string;
}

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

  @IsOptional()
  @IsBoolean()
  manual_qris_enabled?: boolean;

  /** Bank accounts for manual transfer orders (max 5). Replaces the whole list; [] turns Transfer Bank off. */
  // Not @IsOptional: that would let null through to the service.
  @ValidateIf(
    (dto: UpdateSettingsDto) => dto.manual_bank_accounts !== undefined,
  )
  @IsArray()
  @ArrayMaxSize(5)
  @ValidateNested({ each: true })
  @Type(() => ManualBankAccountDto)
  manual_bank_accounts?: ManualBankAccountDto[];
}
