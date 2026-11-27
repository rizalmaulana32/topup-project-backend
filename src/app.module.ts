import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { ScheduleModule } from '@nestjs/schedule';
import { ThrottlerModule } from '@nestjs/throttler';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AppController } from './app.controller';
import { ServerStatusController } from './server-status.controller';
import { AppService } from './app.service';
import { Product } from './products/entities/product.entity';
import { Transaction } from './transactions/entities/transaction.entity';
import { TopupModule } from './topup/topup.module';
import { UsersModule } from './users/users.module';
import { AuthModule } from './auth/auth.module';
import { AffiliatesModule } from './affiliates/affiliates.module';
import { SettingsModule } from './settings/settings.module';
import { AdminModule } from './admin/admin.module';
import { ContactModule } from './contact/contact.module';
import { ManualTopupModule } from './manual-topup/manual-topup.module';
import { SuperAffiliatesModule } from './super-affiliates/super-affiliates.module';
import { NotificationsModule } from './notifications/notifications.module';
import { ManualOrdersModule } from './manual-orders/manual-orders.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    ScheduleModule.forRoot(),
    ThrottlerModule.forRoot([{ ttl: 60000, limit: 10 }]),
    TypeOrmModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (config: ConfigService) => ({
        type: 'postgres',
        host: config.get<string>('DB_HOST', 'localhost'),
        port: config.get<number>('DB_PORT', 5432),
        username: config.getOrThrow<string>('DB_USERNAME'),
        password: config.getOrThrow<string>('DB_PASSWORD'),
        database: config.getOrThrow<string>('DB_NAME'),
        entities: [Product, Transaction],
        autoLoadEntities: true,
        // Schema is owned by TypeORM migrations (see src/data-source.ts,
        // src/migrations/) - run `npm run migration:run` after building.
        synchronize: false,
      }),
    }),
    TopupModule,
    UsersModule,
    AuthModule,
    AffiliatesModule,
    SettingsModule,
    AdminModule,
    ContactModule,
    ManualTopupModule,
    SuperAffiliatesModule,
    NotificationsModule,
    ManualOrdersModule,
  ],
  controllers: [AppController, ServerStatusController],
  providers: [AppService],
})
export class AppModule {}
