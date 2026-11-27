import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ManualPaymentMethod } from './entities/manual-payment-method.entity';
import { PlatformSettings } from './entities/platform-settings.entity';
import { ManualPaymentMethodsService } from './manual-payment-methods.service';
import { SettingsService } from './settings.service';

@Module({
  imports: [TypeOrmModule.forFeature([PlatformSettings, ManualPaymentMethod])],
  providers: [SettingsService, ManualPaymentMethodsService],
  exports: [SettingsService, ManualPaymentMethodsService],
})
export class SettingsModule {}
