import { PartialType } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsEnum,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';
import { ManualMethodType } from '../../settings/entities/manual-payment-method.entity';

/** Per-type rules (bank/ewallet need provider and an account, qris a name and no account) are checked by the service. */
export class CreateManualPaymentMethodDto {
  @IsEnum(ManualMethodType)
  type: ManualMethodType;

  /** qris and provider `other` (Bank Lainnya): required. Other bank/ewallet: omit; the name comes from provider. */
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(50)
  name?: string;

  /** bank/ewallet only (required): a code from GET admin/manual-payment-methods/providers of the same type. */
  @IsOptional()
  @IsString()
  @MaxLength(30)
  provider?: string;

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

/** Every field optional. A new type needs the new type's fields in the same request (as on create). */
export class UpdateManualPaymentMethodDto extends PartialType(
  CreateManualPaymentMethodDto,
) {
  /** qris only: orders get a QRIS with the amount filled in, made from the uploaded image. 400 QRIS_NOT_READABLE when the image holds no static Rupiah QRIS. */
  // Not IsOptional: that would let null through.
  @ValidateIf((_, value) => value !== undefined)
  @IsBoolean()
  qris_auto_amount?: boolean;
}

export class ReorderManualPaymentMethodsDto {
  /** Every not-deleted method id exactly once, in the new display order. */
  @IsArray()
  @ArrayMaxSize(10)
  @IsUUID('all', { each: true })
  ids: string[];
}
