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
  LIVE_RESERVATION_SQL,
  MANUAL_CODE_RESERVATION_MINUTES,
  MANUAL_SQL,
  manualExpiresAt,
  manualOrderPricing,
  MAX_UNIQUE_CODE,
  needsPaymentProof,
  needsUniqueCode,
  newPaymentToken,
  paymentTokenMatches,
  pickUniqueCode,
  RUNNING_SQL,
  STALE_SQL,
  TAB_SQL,
  tokenHash,
} from '../transactions/manual-order.util';
import { CheckoutManualDto } from './dto/checkout-manual.dto';
import { ManualCodeDto } from './dto/manual-code.dto';
import { PaymentProofService } from './payment-proof.service';

interface RunningOrderRow {
  id: string;
  gross_amount: string;
  payment_method: PaymentMethod;
  created_at: Date;
  customer_confirmed_at: Date | null;
}

interface ReservationRow {
  id: string;
  amount: string;
  unique_code: number;
  /** Not used and not expired (LIVE_RESERVATION_SQL). */
  live: boolean;
}

/** Codes whose total (amount + code) is in use, and the code the global sequence goes on from. */
export interface CodeState {
  taken: number[];
  last: number | null;
}

const RESERVATION_TTL = `interval '${MANUAL_CODE_RESERVATION_MINUTES} minutes'`;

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
    private readonly proofs: PaymentProofService,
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
    // ponytail: global lock serializes every manual checkout (also taken by manual-code, 20/10 min/IP; checkout 5/10 min/IP); key it per amount bucket if it ever queues.
    const created = await this.dataSource.transaction(async (manager) => {
      await lockCodes(manager);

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
      let uniqueCode: number | null = null;
      let codeChanged = false;
      let reservation: ReservationRow | undefined;
      // Below Rp 300.000 the customer may pay without a code; a proof then matches the payment.
      const waived =
        needsUniqueCode(dto.amount) && dto.without_unique_code === true;
      if (waived) {
        const found = await findReservation(
          manager,
          dto.reservation_token,
          dto.target_user_id,
        );
        reservation = found?.live ? found : undefined;
        const inUse = await totalsInUse(manager, dto.amount, reservation?.id);
        if (inUse.includes(0)) {
          throw codedError(
            HttpStatus.CONFLICT,
            'TOTAL_IN_USE',
            'Nominal ini sedang dipakai order lain, ubah sedikit nominal atau pakai kode unik',
          );
        }
      } else if (needsUniqueCode(dto.amount)) {
        const found = await findReservation(
          manager,
          dto.reservation_token,
          dto.target_user_id,
        );
        reservation = found?.live ? found : undefined;
        const state = await codeState(manager, dto.amount, reservation?.id);
        // The code shown before checkout, unless the amount changed since.
        const kept =
          reservation &&
          Number(reservation.amount) === dto.amount &&
          !state.taken.includes(reservation.unique_code)
            ? reservation.unique_code
            : null;
        uniqueCode = kept ?? pickCode(state, dto.amount);
        // An expired reservation may still get its code: then nothing changed for the customer.
        codeChanged = uniqueCode !== found?.unique_code;
      }

      const pricing = manualOrderPricing(
        dto.amount,
        tiers,
        marginRate,
        uniqueCode ?? 0,
      );
      const order = await insertWithOrderId(manager, Transaction, 'TRX', {
        productId: null,
        targetUserId: dto.target_user_id,
        targetZoneId: dto.target_zone_id ?? null,
        referralCode: dto.affiliate_code ?? null,
        ...pricing,
        paymentStatus: PaymentStatus.PENDING,
        providerStatus: ProviderStatus.PENDING,
        paymentMethod: PAYMENT_METHOD_OF[method.type],
        uniqueCode,
        uniqueCodeWaived: waived,
        paymentProofRequired: settings.paymentProofRequired,
        paymentTokenHash: hash,
        manualPaymentMethodId: method.id,
        manualPaymentSnapshot: manualPaymentSnapshot(
          method,
          pricing.grossAmount,
        ),
        // Not now(): that is the transaction's start, before the lock wait,
        // so "newest" above could disagree with the order codes were taken.
        createdAt: () => 'clock_timestamp()',
      });
      if (reservation) {
        await manager.query(
          `UPDATE manual_code_reservations SET used_at = clock_timestamp(), transaction_id = $2 WHERE id = $1`,
          [reservation.id, order.id],
        );
      }
      return { order, codeChanged };
    });
    const { order, codeChanged } = created;

    // After the commit above, so the alert reads the saved order.
    this.alerts.transactionCreated(order.id);

    return {
      transaction_id: order.id,
      payment_token: token,
      payment_method: order.paymentMethod,
      amount: dto.amount.toFixed(2),
      unique_code: order.uniqueCode,
      unique_code_waived: order.uniqueCodeWaived,
      gross_amount: order.grossAmount,
      coin_amount: order.coinAmount,
      bonus_coin: order.bonusCoin,
      expires_at: manualExpiresAt(order.createdAt),
      manual_payment: order.manualPaymentSnapshot,
      // Only for a client that sent a reservation: tell the customer the code is not the one shown.
      ...(dto.reservation_token !== undefined && {
        unique_code_changed: codeChanged,
      }),
    };
  }

  /**
   * Shows the code before checkout and holds it for this Momo ID for 15
   * minutes from the last call. Same lock and sequence as checkout, so the
   * code shown is the code the order gets.
   */
  async reserveCode(dto: ManualCodeDto) {
    if (!needsUniqueCode(dto.amount)) {
      return {
        unique_code: null,
        gross_amount: dto.amount.toFixed(2),
        reservation_token: null,
        expires_at: null,
      };
    }
    return this.dataSource.transaction(async (manager) => {
      await lockCodes(manager);
      const found = await findReservation(
        manager,
        dto.reservation_token,
        dto.target_user_id,
      );
      const own = found?.live ? found : undefined;
      if (!own) {
        // One ID, one reservation: an older one is let go.
        await manager.query(
          `DELETE FROM manual_code_reservations WHERE target_user_id = $1 AND used_at IS NULL`,
          [dto.target_user_id],
        );
      }
      const state = await codeState(manager, dto.amount, own?.id);
      // The same code while amount + code is free.
      const code =
        own && !state.taken.includes(own.unique_code)
          ? own.unique_code
          : pickCode(state, dto.amount);

      let token = dto.reservation_token ?? '';
      let saved: { expires_at: Date }[];
      if (own) {
        [saved] = await manager.query<[{ expires_at: Date }[], number]>(
          `UPDATE manual_code_reservations
           SET amount = $2, unique_code = $3, expires_at = clock_timestamp() + ${RESERVATION_TTL}
           WHERE id = $1 RETURNING expires_at`,
          [own.id, dto.amount, code],
        );
      } else {
        const generated = newPaymentToken();
        token = generated.token;
        saved = await manager.query<{ expires_at: Date }[]>(
          `INSERT INTO manual_code_reservations (target_user_id, amount, unique_code, token_hash, expires_at)
           VALUES ($1, $2, $3, $4, clock_timestamp() + ${RESERVATION_TTL}) RETURNING expires_at`,
          [dto.target_user_id, dto.amount, code, generated.hash],
        );
      }
      return {
        unique_code: code,
        gross_amount: (dto.amount + code).toFixed(2),
        reservation_token: token,
        expires_at: saved[0].expires_at,
      };
    });
  }

  /** "Saya sudah bayar": once per order, on time or late (§5.4). Notifies admin phones. */
  async confirmPayment(id: string, token: string) {
    const order = await this.findWithToken(id, token);
    if (needsPaymentProof(order) && order.paymentProofUploadedAt === null) {
      throw codedError(
        HttpStatus.CONFLICT,
        'PAYMENT_PROOF_REQUIRED',
        `Transaction ${id} needs a payment proof: upload it first`,
      );
    }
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

  /** Saves or replaces the order's payment proof; returns the status object. */
  async uploadPaymentProof(id: string, token: string, image: Buffer) {
    await this.findWithToken(id, token);
    await this.proofs.save(id, image);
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
    // Expired code reservations are already free (LIVE_RESERVATION_SQL); this only tidies.
    await this.update(
      `DELETE FROM manual_code_reservations WHERE expires_at < now() - interval '1 day'`,
    );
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

/** One lock for every manual checkout and code reservation (§5.2, §5.3). */
const lockCodes = (manager: EntityManager) =>
  manager.query(`SELECT pg_advisory_xact_lock(hashtext('manual-checkout'))`);

/** The reservation of this token for this Momo ID, live or not. */
async function findReservation(
  manager: EntityManager,
  token: string | undefined,
  targetUserId: string,
): Promise<ReservationRow | undefined> {
  if (!token) return undefined;
  const [row] = await manager.query<ReservationRow[]>(
    `SELECT r.id, r.amount, r.unique_code, (${LIVE_RESERVATION_SQL}) AS live
     FROM manual_code_reservations r
     WHERE r.token_hash = $1 AND r.target_user_id = $2`,
    [tokenHash(token), targetUserId],
  );
  return row;
}

/**
 * Taken codes for this amount (live orders and other customers' live
 * reservations) and the newest manual order's code. ownReservationId is
 * left out of taken. Call under lockCodes.
 */
export async function codeState(
  manager: EntityManager,
  amount: number,
  ownReservationId: string | undefined,
): Promise<CodeState> {
  const taken = (await totalsInUse(manager, amount, ownReservationId)).filter(
    (code) => code > 0,
  );
  // Global sequence: the newest manual order's code + 1 (§5.1, 2026-11-27).
  // A reservation does not move it: only an order does (2026-12-04).
  const [last] = await manager.query<{ unique_code: number }[]>(
    // An order approved for another amount lost its code, but it still took it.
    `SELECT COALESCE(t.unique_code, (t.amount_adjustment->>'unique_code')::int) AS unique_code
     FROM transactions t
     WHERE ${MANUAL_SQL}
       AND COALESCE(t.unique_code, (t.amount_adjustment->>'unique_code')::int) IS NOT NULL
     ORDER BY t.created_at DESC LIMIT 1`,
  );
  return { taken, last: last?.unique_code ?? null };
}

/**
 * Which totals amount + 0..50 are in use (live orders, with or without a
 * code, and other customers' live reservations), as total - amount: 0 means
 * amount itself is taken (for an order without a code), 1..50 the codes.
 * ownReservationId is left out. Call under lockCodes.
 */
export async function totalsInUse(
  manager: EntityManager,
  amount: number,
  ownReservationId: string | undefined,
): Promise<number[]> {
  const rows = await manager.query<{ code: number }[]>(
    // An adjusted order keeps its original total too: a refused send restores it.
    `SELECT (x.total - $1)::int AS code
     FROM (
       SELECT v.total
       FROM transactions t
       CROSS JOIN LATERAL (VALUES
         (t.gross_amount), ((t.amount_adjustment->>'gross_amount')::numeric)
       ) v(total)
       WHERE ${MANUAL_SQL} AND ${LIVE_FOR_CODE_SQL}
       UNION ALL
       SELECT r.amount + r.unique_code
       FROM manual_code_reservations r
       WHERE ${LIVE_RESERVATION_SQL} AND r.id IS DISTINCT FROM $2::uuid
     ) x
     WHERE x.total BETWEEN $1 AND $1 + ${MAX_UNIQUE_CODE}`,
    [amount, ownReservationId ?? null],
  );
  return rows.map((row) => row.code);
}

/** Next free code; 503 when all 50 totals of this amount are in use. */
export function pickCode(state: CodeState, amount: number): number {
  const code = pickUniqueCode(state.taken, state.last);
  if (code === null) {
    throw codedError(
      HttpStatus.SERVICE_UNAVAILABLE,
      'UNIQUE_CODE_EXHAUSTED',
      `No unique code left for amount ${amount}; try a slightly different amount`,
    );
  }
  return code;
}
