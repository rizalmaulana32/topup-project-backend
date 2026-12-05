import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AffiliatesModule } from '../affiliates/affiliates.module';
import { BonusTiersModule } from '../bonus-tiers/bonus-tiers.module';
import { ManualTopupModule } from '../manual-topup/manual-topup.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { ProviderModule } from '../provider/provider.module';
import { SettingsModule } from '../settings/settings.module';
import { TopupModule } from '../topup/topup.module';
import { Transaction } from '../transactions/entities/transaction.entity';
import { TransactionsModule } from '../transactions/transactions.module';
import { ApprovalDelegationController } from './approval-delegation.controller';
import { ApprovalDelegationService } from './approval-delegation.service';
import { ManualCheckoutController } from './manual-checkout.controller';
import { ManualCheckoutService } from './manual-checkout.service';
import { ManualOrdersController } from './manual-orders.controller';
import { ManualOrdersService } from './manual-orders.service';
import { PaymentProofService } from './payment-proof.service';

/** Manual (QRIS statis / transfer bank) orders, PRD 2026-11-23. */
@Module({
  imports: [
    SettingsModule,
    BonusTiersModule,
    ProviderModule,
    TopupModule,
    NotificationsModule,
    AffiliatesModule,
    ManualTopupModule,
    TransactionsModule,
    TypeOrmModule.forFeature([Transaction]),
  ],
  controllers: [
    ManualCheckoutController,
    ManualOrdersController,
    ApprovalDelegationController,
  ],
  providers: [
    ManualCheckoutService,
    ManualOrdersService,
    ApprovalDelegationService,
    PaymentProofService,
  ],
})
export class ManualOrdersModule {}
