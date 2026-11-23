import { Module } from '@nestjs/common';
import { BonusTiersModule } from '../bonus-tiers/bonus-tiers.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { ProviderModule } from '../provider/provider.module';
import { SettingsModule } from '../settings/settings.module';
import { TopupModule } from '../topup/topup.module';
import { ManualCheckoutController } from './manual-checkout.controller';
import { ManualCheckoutService } from './manual-checkout.service';

/** Manual (QRIS statis / transfer bank) orders, PRD 2026-11-23. */
@Module({
  imports: [
    SettingsModule,
    BonusTiersModule,
    ProviderModule,
    TopupModule,
    NotificationsModule,
  ],
  controllers: [ManualCheckoutController],
  providers: [ManualCheckoutService],
})
export class ManualOrdersModule {}
