import {
  BadRequestException,
  HttpStatus,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { DataSource, EntityManager } from 'typeorm';
import { BonusTiersService } from '../bonus-tiers/bonus-tiers.service';
import { codedError } from '../common/coded-error.util';
import { insertWithOrderId } from '../common/utils/id-generator.util';
import { NotificationsService } from '../notifications/notifications.service';
import { PROVIDER_TOP_UP_PORT } from '../provider/provider-top-up.port';
import type { ProviderTopUpPort } from '../provider/provider-top-up.port';
import { PaymentMode } from '../settings/entities/platform-settings.entity';
import {
  ManualPaymentMethodsService,
  manualPaymentSnapshot,
  PAYMENT_METHOD_OF,
} from '../settings/manual-payment-methods.service';
import { SettingsService } from '../settings/settings.service';
import { TransactionAlertService } from '../transactions/transaction-alert.service';
import { TopupService } from '../topup/topup.service';
import {
  PaymentMethod,
  PaymentStatus,
  ProviderStatus,
  Transaction,
} from '../transactions/entities/transaction.entity';
import {
  CONFIRMABLE_SQL,
  effectivePaymentStatus,
  isManualPaymentMethod,
  LIVE_FOR_CODE_SQL,
  MANUAL_SQL,
  manualExpiresAt,
  manualOrderPricing,
  MAX_UNIQUE_CODE,
  needsUniqueCode,
  newPaymentToken,
  paymentTokenMatches,
  pickUniqueCode,
  RUNNING_SQL,
  STALE_SQL,
  TAB_SQL,
} from '../transactions/manual-order.util';
import { CheckoutManualDto } from './dto/checkout-manual.dto';

interface RunningOrderRow {
  id: string;
  gross_amount: string;
  payment_method: PaymentMethod;
  created_at: Date;
  customer_confirmed_at: Date | null;
}

/** Customer side of manual orders (no login): checkout, confirm, cancel, expiry. */
@Injectable()
export class ManualCheckoutService {
  constructor(
    @Inject(PROVIDER_TOP_UP_PORT)
    private readonly provider: ProviderTopUpPort,
    private readonly dataSource: DataSource,
    private readonly settingsService: SettingsService,
    private readonly bonusTiersService: BonusTiersService,
    private readonly topupService: TopupService,
    private readonly notificationsService: NotificationsService,
    private readonly manualPaymentMethods: ManualPaymentMethodsService,
    private readonly alerts: TransactionAlertService,
  ) {}

  async checkout(dto: CheckoutManualDto) {
    const settings = await this.settingsService.get();
    const method =
      settings.paymentMode === PaymentMode.MANUAL
        ? await this.manualPaymentMethods.findActiveById(
            dto.manual_payment_method_id,
          )
        : null;
    if (!method) {
      throw codedError(
        HttpStatus.BAD_REQUEST,
        'MANUAL_METHOD_DISABLED',
        `Manual payment method ${dto.manual_payment_method_id} is not available`,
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

      // From Rp 300.000 no code (§5.1, 2026-12-01): gross_amount = amount.
      const uniqueCode = needsUniqueCode(dto.amount)
        ? await this.pickCode(manager, dto.amount)
        : null;

      const pricing = manualOrderPricing(
        dto.amount,
        tiers,
        marginRate,
        uniqueCode ?? 0,
      );
      return insertWithOrderId(manager, Transaction, 'TRX', {
        productId: null,
        targetUserId: dto.target_user_id,
        targetZoneId: dto.target_zone_id ?? null,
        referralCode: dto.affiliate_code ?? null,
        ...pricing,
        paymentStatus: PaymentStatus.PENDING,
        providerStatus: ProviderStatus.PENDING,
        paymentMethod: PAYMENT_METHOD_OF[method.type],
        uniqueCode,
        paymentTokenHash: hash,
        manualPaymentMethodId: method.id,
        manualPaymentSnapshot: manualPaymentSnapshot(method),
        // Not now(): that is the transaction's start, before the lock wait,
        // so "newest" above could disagree with the order codes were taken.
        createdAt: () => 'clock_timestamp()',
      });
    });

    // After the commit above, so the alert reads the saved order.
    this.alerts.transactionCreated(order.id);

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
      manual_payment: order.manualPaymentSnapshot,
    };
  }

  /** Next free code for this amount; 503 when all 100 totals are in use. Call under the checkout lock. */
  private async pickCode(
    manager: EntityManager,
    amount: number,
  ): Promise<number> {
    const taken = await manager.query<{ code: number }[]>(
      // An adjusted order keeps its original total too: a refused send restores it.
      `SELECT (x.total - $1)::int AS code
       FROM transactions t
       CROSS JOIN LATERAL (VALUES
         (t.gross_amount), ((t.amount_adjustment->>'gross_amount')::numeric)
       ) x(total)
       WHERE ${MANUAL_SQL} AND ${LIVE_FOR_CODE_SQL}
         AND x.total BETWEEN $1 + 1 AND $1 + ${MAX_UNIQUE_CODE}`,
      [amount],
    );
    // Global sequence: the newest manual order's code + 1 (§5.1, 2026-11-27).
    const [last] = await manager.query<{ unique_code: number }[]>(
      // An order approved for another amount lost its code, but it still took it.
      `SELECT COALESCE(t.unique_code, (t.amount_adjustment->>'unique_code')::int) AS unique_code
       FROM transactions t
       WHERE ${MANUAL_SQL}
         AND COALESCE(t.unique_code, (t.amount_adjustment->>'unique_code')::int) IS NOT NULL
       ORDER BY t.created_at DESC LIMIT 1`,
    );
    const code = pickUniqueCode(
      taken.map((row) => row.code),
      last?.unique_code ?? null,
    );
    if (code === null) {
      throw codedError(
        HttpStatus.SERVICE_UNAVAILABLE,
        'UNIQUE_CODE_EXHAUSTED',
        `No unique code left for amount ${amount}; try a slightly different amount`,
      );
    }
    return code;
  }

  /** "Saya sudah bayar": once per order, on time or late (§5.4). Notifies admin phones. */
  async confirmPayment(id: string, token: string) {
    const order = await this.findWithToken(id, token);
    const confirmed = await this.update(
      `UPDATE transactions t SET payment_status = 'pending', customer_confirmed_at = now()
       WHERE t.id = $1 AND ${MANUAL_SQL} AND ${CONFIRMABLE_SQL}`,
      [id],
    );
    if (!confirmed) {
      const current = await this.findWithToken(id, token);
      throw codedError(
        HttpStatus.CONFLICT,
        'ORDER_NOT_CONFIRMABLE',
        `Transaction ${id} can no longer be confirmed`,
        {
          payment_status: effectivePaymentStatus(current),
          customer_confirmed_at: current.customerConfirmedAt,
        },
      );
    }

    if (isManualPaymentMethod(order.paymentMethod)) {
      // Never throws; not awaited so FCM latency stays off this request.
      void this.notificationsService.notifyManualOrderConfirmed({
        id: order.id,
        grossAmount: order.grossAmount,
        targetUserId: order.targetUserId,
        paymentMethod: order.paymentMethod,
        methodName: order.manualPaymentSnapshot?.name ?? null,
      });
    }
    return this.topupService.getTransactionStatus(id);
  }

  /** Only before confirming, within the 10 minutes (§5.7). */
  async cancel(id: string, token: string) {
    await this.findWithToken(id, token);
    const cancelled = await this.update(
      `UPDATE transactions t SET payment_status = 'cancelled'
       WHERE t.id = $1 AND ${MANUAL_SQL} AND ${TAB_SQL.awaiting_payment}`,
      [id],
    );
    if (!cancelled) {
      throw codedError(
        HttpStatus.CONFLICT,
        'ORDER_NOT_CANCELLABLE',
        `Transaction ${id} can no longer be cancelled`,
      );
    }
    return this.topupService.getTransactionStatus(id);
  }

  /**
   * §6.5. Every endpoint already treats these as expired by time; this only
   * makes the stored status catch up. Confirmed orders never expire.
   */
  @Cron(CronExpression.EVERY_MINUTE)
  async expireStaleOrders(): Promise<number> {
    return this.update(
      `UPDATE transactions t SET payment_status = 'expired' WHERE ${MANUAL_SQL} AND ${STALE_SQL}`,
    );
  }

  /** 404 if missing; 403 unless the token matches (a LinkQu transaction has no token, so always 403). */
  private async findWithToken(id: string, token: string): Promise<Transaction> {
    const order = await this.dataSource
      .getRepository(Transaction)
      .createQueryBuilder('t')
      .addSelect('t.paymentTokenHash')
      .where('t.id = :id', { id })
      .getOne();
    if (!order) {
      throw new NotFoundException(`Transaction ${id} not found`);
    }
    if (!paymentTokenMatches(token, order.paymentTokenHash)) {
      throw codedError(
        HttpStatus.FORBIDDEN,
        'INVALID_PAYMENT_TOKEN',
        'Invalid payment token for this transaction',
      );
    }
    return order;
  }

  private update(sql: string, params: unknown[] = []): Promise<number> {
    return affectedRows(this.dataSource.manager, sql, params);
  }
}

/** Rows changed by a raw UPDATE (TypeORM's postgres driver returns [rows, count]). */
export async function affectedRows(
  manager: EntityManager,
  sql: string,
  params: unknown[] = [],
): Promise<number> {
  const [, count] = await manager.query<[unknown[], number]>(sql, params);
  return count;
}
