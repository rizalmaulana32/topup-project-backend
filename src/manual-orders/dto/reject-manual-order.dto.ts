import { IsOptional, IsString, MaxLength } from 'class-validator';

export class RejectManualOrderDto {
  /** Optional; shown to the customer on the status page. */
  @IsOptional()
  @IsString()
  @MaxLength(200)
  reason?: string;
}
