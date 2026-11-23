import {
  BadRequestException,
  HttpStatus,
  Inject,
  Injectable,
} from '@nestjs/common';
import { DataSource } from 'typeorm';
import { BonusTiersService } from '../bonus-tiers/bonus-tiers.service';
import { codedError } from '../common/coded-error.util';
import { insertWithOrderId } from '../common/utils/id-generator.util';
import { PROVIDER_TOP_UP_PORT } from '../provider/provider-top-up.port';
import type { ProviderTopUpPort } from '../provider/provider-top-up.port';
import { SettingsService } from '../settings/settings.service';
import { TopupService } from '../topup/topup.service';
import {
  PaymentMethod,
  PaymentStatus,
  ProviderStatus,
  Transaction,
} from '../transactions/entities/transaction.entity';
import {
  LIVE_FOR_CODE_SQL,
  MANUAL_SQL,
  manualExpiresAt,
  manualOrderPricing,
  MAX_UNIQUE_CODE,
  newPaymentToken,
  pickUniqueCode,
  RUNNING_SQL,
} from '../transactions/manual-order.util';
import { CheckoutManualDto } from './dto/checkout-manual.dto';

interface RunningOrderRow {
  id: string;
  gross_amount: string;
  payment_method: PaymentMethod;
  created_at: Date;
  customer_confirmed_at: Date | null;
}

/** Customer side of manual orders (no login): checkout. */
@Injectable()
export class ManualCheckoutService {
  constructor(
    @Inject(PROVIDER_TOP_UP_PORT)
    private readonly provider: ProviderTopUpPort,
    private readonly dataSource: DataSource,
    private readonly settingsService: SettingsService,
    private readonly bonusTiersService: BonusTiersService,
    private readonly topupService: TopupService,
  ) {}

  async checkout(dto: CheckoutManualDto) {
    const settings = await this.settingsService.get();
    const enabled =
      dto.payment_method === PaymentMethod.MANUAL_QRIS
        ? this.topupService.isManualQrisShown(settings)
        : settings.manualBankAccounts.length > 0;
    if (!enabled) {
      throw codedError(
        HttpStatus.BAD_REQUEST,
        'MANUAL_METHOD_DISABLED',
        `${dto.payment_method} is not enabled`,
      );
    }

    await this.provider.checkId('', dto.target_user_id, dto.target_zone_id);

    const tiers = await this.bonusTiersService.findAll();
    const marginRate = Number(settings.customAmountMarginRate);
    if (
      Number(manualOrderPricing(dto.amount, tiers, marginRate, 0).coinAmount) <=
      0
    ) {
      throw new BadRequestException(
        `amount ${dto.amount} is too small to convert to any coin`,
      );
    }

    const { token, hash } = newPaymentToken();
    // One lock for all manual checkouts: the running-order check, the code
    // pick and the insert must not interleave (§5.2, §5.3).
    // ponytail: global lock serializes every manual checkout (5/10 min/IP keeps it small); key it per amount bucket if it ever queues.
    const order = await this.dataSource.transaction(async (manager) => {
      await manager.query(
        `SELECT pg_advisory_xact_lock(hashtext('manual-checkout'))`,
      );

      const [running] = await manager.query<RunningOrderRow[]>(
        `SELECT t.id, t.gross_amount, t.payment_method, t.created_at, t.customer_confirmed_at
         FROM transactions t
         WHERE ${MANUAL_SQL} AND t.target_user_id = $1 AND ${RUNNING_SQL}
         ORDER BY t.created_at DESC LIMIT 1`,
        [dto.target_user_id],
      );
      if (running) {
        throw codedError(
          HttpStatus.CONFLICT,
          'ACTIVE_MANUAL_ORDER',
          `${dto.target_user_id} already has a manual order in progress`,
          {
            transaction_id: running.id,
            gross_amount: running.gross_amount,
            payment_method: running.payment_method,
            expires_at: manualExpiresAt(running.created_at),
            customer_confirmed: running.customer_confirmed_at !== null,
          },
        );
      }

      const taken = await manager.query<{ code: number }[]>(
        `SELECT (t.gross_amount - $1)::int AS code
         FROM transactions t
         WHERE ${MANUAL_SQL} AND ${LIVE_FOR_CODE_SQL}
           AND t.gross_amount BETWEEN $1 + 1 AND $1 + ${MAX_UNIQUE_CODE}`,
        [dto.amount],
      );
      const uniqueCode = pickUniqueCode(taken.map((row) => row.code));
      if (uniqueCode === null) {
        throw codedError(
          HttpStatus.SERVICE_UNAVAILABLE,
          'UNIQUE_CODE_EXHAUSTED',
          `No unique code left for amount ${dto.amount}; try a slightly different amount`,
        );
      }

      const pricing = manualOrderPricing(
        dto.amount,
        tiers,
        marginRate,
        uniqueCode,
      );
      return insertWithOrderId(manager, Transaction, 'TRX', {
        productId: null,
        targetUserId: dto.target_user_id,
        targetZoneId: dto.target_zone_id ?? null,
        referralCode: dto.affiliate_code ?? null,
        ...pricing,
        paymentStatus: PaymentStatus.PENDING,
        providerStatus: ProviderStatus.PENDING,
        paymentMethod: dto.payment_method,
        uniqueCode,
        paymentTokenHash: hash,
      });
    });

    return {
      transaction_id: order.id,
      payment_token: token,
      payment_method: order.paymentMethod,
      amount: dto.amount.toFixed(2),
      unique_code: order.uniqueCode,
      gross_amount: order.grossAmount,
      coin_amount: order.coinAmount,
      bonus_coin: order.bonusCoin,
      expires_at: manualExpiresAt(order.createdAt),
    };
  }
}
