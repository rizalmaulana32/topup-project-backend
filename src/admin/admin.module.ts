import { UsersModule } from '../users/users.module';
import { Module } from '@nestjs/common';
import { AffiliatesModule } from '../affiliates/affiliates.module';
import { AuthModule } from '../auth/auth.module';
import { BonusTiersModule } from '../bonus-tiers/bonus-tiers.module';
import { ContactModule } from '../contact/contact.module';
import { LinkQuModule } from '../linkqu/linkqu.module';
import { PlatformModule } from '../platform/platform.module';
import { ProviderModule } from '../provider/provider.module';
import { SettingsModule } from '../settings/settings.module';
import { TopupModule } from '../topup/topup.module';
import { TransactionsModule } from '../transactions/transactions.module';
import { AdminController } from './admin.controller';
import { CoinSendDetailService } from './coin-send-detail.service';
import { TopUsersService } from './top-users.service';
import { UserSummaryService } from './user-summary.service';

@Module({
  imports: [
    AffiliatesModule,
    SettingsModule,
    TransactionsModule,
    AuthModule,
    UsersModule,
    ContactModule,
    ProviderModule,
    LinkQuModule,
    PlatformModule,
    TopupModule,
    BonusTiersModule,
  ],
  controllers: [AdminController],
  providers: [CoinSendDetailService, UserSummaryService, TopUsersService],
})
export class AdminModule {}
