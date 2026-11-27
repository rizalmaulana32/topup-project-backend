import {
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';

export class UnregisterDeviceDto {
  /** FCM registration token of this phone. */
  @IsString()
  @IsNotEmpty()
  @MaxLength(4096)
  token: string;
}

export class RegisterDeviceDto extends UnregisterDeviceDto {
  /** Android only for now. */
  @IsOptional()
  @IsIn(['android'])
  platform?: 'android';
}
