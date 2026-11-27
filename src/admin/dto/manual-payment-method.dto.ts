import { OmitType, PartialType } from '@nestjs/swagger';
import {
  IsBoolean,
  IsEnum,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  Min,
} from 'class-validator';
import { ManualMethodType } from '../../settings/entities/manual-payment-method.entity';

/** Per-type rules (bank/ewallet need an account, qris has none) are checked by the service. */
export class CreateManualPaymentMethodDto {
  @IsEnum(ManualMethodType)
  type: ManualMethodType;

  @IsString()
  @IsNotEmpty()
  @MaxLength(50)
  name: string;

  /** bank/ewallet: digits only, 5-30. qris: omit or null. */
  @IsOptional()
  @IsString()
  @Matches(/^\d{5,30}$/, {
    message: 'account_number must be 5-30 digits',
  })
  account_number?: string | null;

  /** bank/ewallet: required, max 100. qris: omit or null. */
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  account_holder?: string | null;

  /** Default false. A qris method can only be active once its image is uploaded. */
  @IsOptional()
  @IsBoolean()
  is_active?: boolean;

  @IsOptional()
  @IsInt()
  @Min(0)
  sort_order?: number;
}

/** type can't change. */
export class UpdateManualPaymentMethodDto extends PartialType(
  OmitType(CreateManualPaymentMethodDto, ['type'] as const),
) {}
