import {
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { AffiliatesService } from '../affiliates/affiliates.service';
import { AuthenticatedUser } from '../auth/types/jwt-payload';
import { BonusTiersService } from '../bonus-tiers/bonus-tiers.service';
import { codedError } from '../common/coded-error.util';
import { AdminProfile } from '../manual-topup/entities/admin-profile.entity';
import {
  InsufficientCoinLimitError,
  ManualTopupService,
} from '../manual-topup/manual-topup.service';
import { NotificationsService } from '../notifications/notifications.service';
import { PROVIDER_TOP_UP_PORT } from '../provider/provider-top-up.port';
import type {
  InjectCoinResult,
  ProviderTopUpPort,
} from '../provider/provider-top-up.port';
import { SettingsService } from '../settings/settings.service';
import { TopupService } from '../topup/topup.service';
import {
  AmountAdjustment,
  PaymentStatus,
  Transaction,
} from '../transactions/entities/transaction.entity';
import {
  APPROVABLE_SQL,
  effectivePaymentStatus,
  HANDLEABLE_SQL,
  isApprovable,
  isHandleable,
  isRejectionOverridable,
  MANUAL_SQL,
  MANUAL_STATUSES,
  manualExpiresAt,
  proofDeleteAt,
  manualOrderPricing,
  ManualStatus,
  manualStatusOf,
  TAB_SQL,
  UNHANDLED_STATUS_SQL,
} from '../transactions/manual-order.util';
import { TransactionsService } from '../transactions/transactions.service';
import { UserRole } from '../users/entities/user.entity';
import { lockMayApprove } from './approval-holder.guard';
import { affectedRows } from './manual-checkout.service';
import { PaymentProofService } from './payment-proof.service';

/** coin_sends.source of an Approve; listed in MANUAL_COIN_SEND_SOURCES. */
const MANUAL_ORDER_PROVIDER_CODE = 'MANUAL_ORDER';

/** The conditional UPDATE found the order changed under us (another handler, or the customer). */
class ClaimLost extends Error {}

/** The order row as it was when approve() locked it, just before its claim. */
interface LockedOrder {
  payment_status: PaymentStatus;
  handled_by: string | null;
  /** text: a JS Date would drop the microseconds. */
  handled_at: string | null;
  reject_reason: string | null;
  gross_amount: string;
  unique_code: number | null;
  coin_amount: string | null;
  bonus_coin: string | null;
  cost_basis: string | null;
  caller_name: string | null;
}

/** What approving sends and records; `adjusted` = another amount than ordered. */
interface ApprovalAmounts {
  adjusted: boolean;
  grossAmount: string;
  coinAmount: string;
  bonusCoin: string;
  costBasis: string | null;
}

/** An admin may type at most this many times the order's total (an extra zero is a typo). */
const MAX_RECEIVED_FACTOR = 2;

const invalidReceivedAmount = (message: string) =>
  codedError(HttpStatus.BAD_REQUEST, 'INVALID_RECEIVED_AMOUNT', message);

export interface ApproveOptions {
  overrideRejection?: boolean;
  /** Straight from the request; both or neither. */
  receivedAmount?: unknown;
  expectedCoinAmount?: string;
}

/** PRD §7.2 ManualOrder. */
export function toManualOrder(
  t: Transaction,
  targetUsername: string | null,
  now = new Date(),
) {
  return {
    id: t.id,
    payment_method: t.paymentMethod,
    payment_status: effectivePaymentStatus(t, now),
    provider_status: t.providerStatus,
    manual_status: manualStatusOf(t, now),
    target_user_id: t.targetUserId,
    target_username: targetUsername,
    amount: (Number(t.grossAmount) - (t.uniqueCode ?? 0)).toFixed(2),
    unique_code: t.uniqueCode,
    unique_code_waived: t.uniqueCodeWaived,
    gross_amount: t.grossAmount,
    coin_amount: t.coinAmount,
    bonus_coin: t.bonusCoin,
    referral_code: t.referralCode,
    created_at: t.createdAt,
    expires_at: manualExpiresAt(t.createdAt),
    customer_confirmed_at: t.customerConfirmedAt,
    paid_at: t.paidAt,
    completed_at: t.completedAt,
    handled_by: t.handler ? { id: t.handler.id, name: t.handler.name } : null,
    handled_at: t.handledAt,
    reject_reason: t.rejectReason,
    manual_payment: t.manualPaymentSnapshot,
    can_approve: isApprovable(t),
    can_reject: isHandleable(t, now),
    amount_adjustment: t.amountAdjustment
      ? {
          original_gross_amount: t.amountAdjustment.gross_amount,
          original_unique_code: t.amountAdjustment.unique_code,
          original_coin_amount: t.amountAdjustment.coin_amount,
          adjusted_by: t.amountAdjustment.adjusted_by,
          adjusted_at: t.amountAdjustment.adjusted_at,
        }
      : null,
    can_approve_rejected: isRejectionOverridable(t),
    payment_proof: t.paymentProofUploadedAt
      ? {
          uploaded_at: t.paymentProofUploadedAt,
          delete_at: proofDeleteAt(t.paymentProofUploadedAt),
          deleted_at: t.paymentProofDeletedAt,
          available: t.paymentProofMime !== null,
        }
      : null,
  };
}

export type ManualOrder = ReturnType<typeof toManualOrder>;

/** Admin/superadmin side of manual orders: Order Manual list, detail, Approve, Reject. */
@Injectable()
export class ManualOrdersService {
  private readonly logger = new Logger(ManualOrdersService.name);

  constructor(
    @InjectRepository(Transaction)
    private readonly transactionRepository: Repository<Transaction>,
    private readonly affiliatesService: AffiliatesService,
    private readonly dataSource: DataSource,
    @Inject(PROVIDER_TOP_UP_PORT)
    private readonly provider: ProviderTopUpPort,
    private readonly manualTopupService: ManualTopupService,
    private readonly topupService: TopupService,
    private readonly transactionsService: TransactionsService,
    private readonly notificationsService: NotificationsService,
    private readonly bonusTiersService: BonusTiersService,
    private readonly settingsService: SettingsService,
    private readonly proofs: PaymentProofService,
  ) {}

  async list(params: {
    tab: ManualStatus;
    mine: boolean;
    userId: string;
    limit: number;
    offset: number;
  }) {
    const mineSql = params.mine ? ' AND t.handled_by = :userId' : '';
    const base = () =>
      this.transactionRepository
        .createQueryBuilder('t')
        .where(`${MANUAL_SQL}${mineSql}`, { userId: params.userId });

    const confirmedFirst = params.tab === 'awaiting_confirmation';
    const [rows, total] = await base()
      .leftJoinAndSelect('t.handler', 'handler')
      .andWhere(TAB_SQL[params.tab])
      .orderBy(
        confirmedFirst ? 't.customerConfirmedAt' : 't.createdAt',
        confirmedFirst ? 'ASC' : 'DESC',
      )
      .addOrderBy('t.id', 'ASC')
      .take(params.limit)
      .skip(params.offset)
      .getManyAndCount();

    const countRow = await base()
      .select(
        MANUAL_STATUSES.map(
          (tab) => `COUNT(*) FILTER (WHERE ${TAB_SQL[tab]})::int AS "${tab}"`,
        ),
      )
      .getRawOne<Record<ManualStatus, number>>();
    const counts = Object.fromEntries(
      MANUAL_STATUSES.map((tab) => [tab, countRow?.[tab] ?? 0]),
    ) as Record<ManualStatus, number>;

    const momoUsers = await this.affiliatesService.lookupMomoUsers(
      rows.map((t) => t.targetUserId),
    );
    const now = new Date();
    return {
      items: rows.map((t) =>
        toManualOrder(t, momoUsers.get(t.targetUserId)?.username ?? null, now),
      ),
      total,
      limit: params.limit,
      offset: params.offset,
      counts,
    };
  }

  async findOne(id: string): Promise<ManualOrder> {
    const order = await this.findManualOrFail(id);
    const momoUsers = await this.affiliatesService.lookupMomoUsers([
      order.targetUserId,
    ]);
    return toManualOrder(
      order,
      momoUsers.get(order.targetUserId)?.username ?? null,
    );
  }

  /** The payment proof image; 404 when the order has none (or it was purged). */
  async paymentProof(id: string) {
    return this.proofs.read(await this.findManualOrFail(id));
  }

  /** What approve with this received_amount would send. Read-only; a rejected order may be previewed too. */
  async previewApprove(id: string, receivedAmount: unknown) {
    const order = await this.findManualOrFail(id);
    if (!isApprovable(order) && !isRejectionOverridable(order)) {
      throw this.notHandleable(order, 'ORDER_NOT_APPROVABLE');
    }
    const received =
      typeof receivedAmount === 'string' && /^\d{1,15}$/.test(receivedAmount)
        ? Number(receivedAmount)
        : null;
    const amounts = await this.amountsFor(order, received);
    return {
      order_amount: order.grossAmount,
      received_amount: amounts.grossAmount,
      difference: (
        Number(amounts.grossAmount) - Number(order.grossAmount)
      ).toFixed(2),
      coin_amount: amounts.coinAmount,
      bonus_coin: amounts.bonusCoin,
      unique_code_dropped: amounts.adjusted && order.uniqueCode !== null,
    };
  }

  /**
   * The one calculation behind preview and approve. Without a received
   * amount, or with exactly the order's total: the order's own snapshot,
   * never recalculated. Otherwise today's tiers and margin on what was
   * received, without a unique code.
   */
  private async amountsFor(
    order: Transaction,
    received: unknown,
  ): Promise<ApprovalAmounts> {
    const gross = Number(order.grossAmount);
    if (received === undefined || received === gross) {
      return {
        adjusted: false,
        grossAmount: order.grossAmount,
        coinAmount: order.coinAmount ?? '0.00',
        bonusCoin: order.bonusCoin ?? '0.00',
        costBasis: order.costBasis,
      };
    }
    if (
      typeof received !== 'number' ||
      !Number.isInteger(received) ||
      received < 1 ||
      received > gross * MAX_RECEIVED_FACTOR
    ) {
      throw invalidReceivedAmount(
        `received_amount must be a whole number from 1 to ${gross * MAX_RECEIVED_FACTOR}`,
      );
    }
    const [tiers, settings] = await Promise.all([
      this.bonusTiersService.findAll(),
      this.settingsService.get(),
    ]);
    const pricing = manualOrderPricing(
      received,
      tiers,
      Number(settings.customAmountMarginRate),
      0,
    );
    if (Number(pricing.coinAmount) <= 0) {
      throw invalidReceivedAmount(
        `received_amount ${received} is too small to convert to any coin`,
      );
    }
    return { adjusted: true, ...pricing };
  }

  /**
   * PRD §5.5. One atomic claim (UPDATE ... WHERE still unhandled) decides
   * which of two concurrent Approve/Reject wins. A delegated admin's approval
   * and coin_limit are checked in the same transaction, so a lost claim gives
   * the limit back. The coin send runs after the commit - never inside a DB
   * transaction. overrideRejection also claims a rejected
   * order; without it, a reject that commits first always wins. With a
   * receivedAmount other than the total, the claim also writes the new amounts.
   */
  async approve(
    id: string,
    caller: AuthenticatedUser,
    {
      overrideRejection = false,
      receivedAmount,
      expectedCoinAmount,
    }: ApproveOptions = {},
  ): Promise<ManualOrder> {
    if ((receivedAmount === undefined) !== (expectedCoinAmount === undefined)) {
      throw invalidReceivedAmount(
        'received_amount and expected_coin_amount must be sent together',
      );
    }
    const order = await this.findManualOrFail(id);
    if (
      !isApprovable(order) &&
      !(overrideRejection && isRejectionOverridable(order))
    ) {
      throw this.notHandleable(order, 'ORDER_NOT_APPROVABLE');
    }
    const amounts = await this.amountsFor(order, receivedAmount);
    if (
      expectedCoinAmount !== undefined &&
      Number(expectedCoinAmount) !== Number(amounts.coinAmount)
    ) {
      throw codedError(
        HttpStatus.CONFLICT,
        'AMOUNT_CHANGED',
        `The coin for ${amounts.grossAmount} is now ${amounts.coinAmount}, not ${expectedCoinAmount}`,
      );
    }
    const coin = Number(amounts.coinAmount);
    const chargesLimit = caller.role !== UserRole.SUPERADMIN;

    let before: LockedOrder;
    try {
      // Lock order: settings, admin_profiles, transactions (the refund below too).
      before = await this.dataSource.transaction(async (manager) => {
        await lockMayApprove(manager, caller);
        if (chargesLimit) {
          await this.manualTopupService.reserveBudget(caller.id, coin, manager);
        }
        // Waits for a concurrent handler, so this is the state being claimed.
        const [locked] = await manager.query<LockedOrder[]>(
          `SELECT t.payment_status, t.handled_by, t.handled_at::text AS handled_at, t.reject_reason,
             t.gross_amount, t.unique_code, t.coin_amount, t.bonus_coin, t.cost_basis,
             (SELECT u.name FROM users u WHERE u.id = $2) AS caller_name
           FROM transactions t WHERE t.id = $1 FOR UPDATE OF t`,
          [id, caller.id],
        );
        if (!locked) throw new ClaimLost();
        // The amounts above were worked out from the unlocked read.
        if (
          locked.gross_amount !== order.grossAmount ||
          locked.coin_amount !== order.coinAmount
        ) {
          throw new ClaimLost();
        }
        const wasRejected = locked.payment_status === PaymentStatus.REJECTED;
        if (wasRejected && !overrideRejection) throw new ClaimLost();
        const claimable = wasRejected
          ? `t.payment_status = 'rejected'`
          : `t.handled_by IS NULL AND ${APPROVABLE_SQL}`;
        const adjustment: AmountAdjustment | null = amounts.adjusted
          ? {
              gross_amount: locked.gross_amount,
              unique_code: locked.unique_code,
              coin_amount: locked.coin_amount,
              bonus_coin: locked.bonus_coin,
              cost_basis: locked.cost_basis,
              adjusted_by: { id: caller.id, name: locked.caller_name ?? '' },
              adjusted_at: new Date().toISOString(),
            }
          : null;
        const claimed = await affectedRows(
          manager,
          `UPDATE transactions t SET payment_status = 'paid', paid_at = now(), handled_by = $2, handled_at = now()${
            adjustment
              ? ', gross_amount = $3, unique_code = NULL, coin_amount = $4, bonus_coin = $5, cost_basis = $6, amount_adjustment = $7::jsonb'
              : ''
          }
           WHERE t.id = $1 AND ${MANUAL_SQL} AND ${claimable}`,
          [
            id,
            caller.id,
            ...(adjustment
              ? [
                  amounts.grossAmount,
                  amounts.coinAmount,
                  amounts.bonusCoin,
                  amounts.costBasis,
                  JSON.stringify(adjustment),
                ]
              : []),
          ],
        );
        if (!claimed) throw new ClaimLost();
        return locked;
      });
    } catch (error) {
      if (error instanceof InsufficientCoinLimitError) {
        throw codedError(
          HttpStatus.BAD_REQUEST,
          'INSUFFICIENT_COIN_LIMIT',
          error.message,
          { coin_limit: error.coinLimit, needed: amounts.coinAmount },
        );
      }
      if (error instanceof ClaimLost) {
        throw this.notHandleable(
          await this.findManualOrFail(id),
          'ORDER_NOT_APPROVABLE',
        );
      }
      throw error;
    }

    const wasRejected = before.payment_status === PaymentStatus.REJECTED;
    if (wasRejected) {
      this.logger.warn(
        `Manual order ${id}: rejected by user ${before.handled_by} at ${before.handled_at} (reason: ${JSON.stringify(before.reject_reason)}), approve claimed by user ${caller.id}`,
      );
    }

    if (amounts.adjusted) {
      this.logger.warn(
        `Manual order ${id}: amount ${before.gross_amount} -> ${amounts.grossAmount}, coin ${before.coin_amount} -> ${amounts.coinAmount}, by user ${caller.id}`,
      );
    }

    let result: InjectCoinResult;
    try {
      result = await this.provider.injectCoin({
        productProviderCode: MANUAL_ORDER_PROVIDER_CODE,
        targetUserId: order.targetUserId,
        targetZoneId: order.targetZoneId,
        coin,
        refId: order.id,
        adminId: caller.id,
        reason: 'manual_order',
      });
    } catch (error) {
      // A throw is a network/unknown failure: the coin may have arrived.
      result = {
        success: false,
        response: error instanceof Error ? error.message : 'unknown error',
      };
    }

    // Success or unknown: the order is done with. Refused: back to "Perlu
    // dicek" (or to rejected), its notification stays. Never throws; not awaited (FCM latency).
    if (!result.rejected) {
      void this.notificationsService.notifyManualOrderHandled(id);
    }

    if (result.success) {
      await this.afterSend(id, 'recording the send', () =>
        this.transactionsService.markProviderResult(id, result),
      );
      if (chargesLimit) {
        await this.afterSend(id, 'adding total_coin_sent', () =>
          this.dataSource.manager.increment(
            AdminProfile,
            { userId: caller.id },
            'totalCoinSent',
            coin,
          ),
        );
      }
      await this.afterSend(
        id,
        `crediting commission (code ${order.referralCode})`,
        () =>
          this.topupService.creditReferralCommission(
            { ...order, grossAmount: amounts.grossAmount },
            Number(amounts.bonusCoin),
          ),
      );
      return this.findOne(id);
    }

    if (result.rejected) {
      // Provider definitely sent nothing: undo the claim and the limit.
      try {
        await this.dataSource.transaction(async (manager) => {
          if (chargesLimit) {
            await manager.increment(
              AdminProfile,
              { userId: caller.id },
              'coinLimit',
              coin,
            );
          }
          if (amounts.adjusted) {
            await manager.query(
              `UPDATE transactions t SET gross_amount = $2, unique_code = $3, coin_amount = $4, bonus_coin = $5, cost_basis = $6, amount_adjustment = NULL WHERE t.id = $1`,
              [
                id,
                before.gross_amount,
                before.unique_code,
                before.coin_amount,
                before.bonus_coin,
                before.cost_basis,
              ],
            );
          }
          if (wasRejected) {
            await manager.query(
              `UPDATE transactions t SET payment_status = 'rejected', paid_at = NULL, handled_by = $2, handled_at = $3::timestamptz, reject_reason = $4 WHERE t.id = $1`,
              [id, before.handled_by, before.handled_at, before.reject_reason],
            );
            return;
          }
          await manager.query(
            `UPDATE transactions t SET payment_status = ${UNHANDLED_STATUS_SQL}, paid_at = NULL, handled_by = NULL, handled_at = NULL WHERE t.id = $1`,
            [id],
          );
        });
        this.logger.warn(
          `Manual order ${id}: coin send refused, order restored: ${result.response}`,
        );
      } catch (error) {
        // Still answer the refusal: the admin must know no coin went out.
        this.logger.error(
          `Manual order ${id}: coin send refused (${result.response}) but restoring the order failed - it stays paid with no coin sent${chargesLimit ? ` and ${coin} off the coin_limit of user ${caller.id}` : ''}, fix it manually: ${error instanceof Error ? error.message : 'unknown error'}`,
        );
      }
      throw result.duplicate
        ? codedError(
            HttpStatus.CONFLICT,
            'DUPLICATE_COIN_SEND',
            result.response,
          )
        : codedError(
            HttpStatus.BAD_GATEWAY,
            'COIN_SEND_REJECTED',
            `The provider refused the coin send: ${result.response}`,
          );
    }

    // Timeout / 5xx: like LinkQu, stays paid with provider_status failed and the limit spent.
    await this.transactionsService.markProviderResult(id, result);
    this.logger.error(
      `Manual order ${id}: coin send outcome unknown (${result.response}) - check Riwayat Kirim Koin before resending`,
    );
    throw codedError(
      HttpStatus.BAD_GATEWAY,
      'COIN_SEND_UNKNOWN',
      'Cek Riwayat Kirim Koin sebelum mengirim ulang.',
    );
  }

  /** PRD §5.6; same claim rule as approve, but no coin_limit. */
  async reject(
    id: string,
    caller: AuthenticatedUser,
    reason?: string,
  ): Promise<ManualOrder> {
    const order = await this.findManualOrFail(id);
    if (!isHandleable(order)) {
      throw this.notHandleable(order, 'ORDER_NOT_REJECTABLE');
    }
    const rejected = await this.dataSource.transaction(async (manager) => {
      await lockMayApprove(manager, caller);
      return affectedRows(
        manager,
        `UPDATE transactions t SET payment_status = 'rejected', handled_by = $2, handled_at = now(), reject_reason = $3
         WHERE t.id = $1 AND t.handled_by IS NULL AND ${MANUAL_SQL} AND ${HANDLEABLE_SQL}`,
        [id, caller.id, reason ?? null],
      );
    });
    if (!rejected) {
      throw this.notHandleable(
        await this.findManualOrFail(id),
        'ORDER_NOT_REJECTABLE',
      );
    }
    void this.notificationsService.notifyManualOrderHandled(id);
    return this.findOne(id);
  }

  /**
   * After coins went out nothing may fail the approve: the admin would see an
   * error for a send that happened. Logged for a manual fix instead.
   */
  private async afterSend(
    id: string,
    step: string,
    fn: () => Promise<unknown>,
  ): Promise<void> {
    try {
      await fn();
    } catch (error) {
      this.logger.error(
        `Manual order ${id}: coins were sent but ${step} failed - fix it manually: ${error instanceof Error ? error.message : 'unknown error'}`,
      );
    }
  }

  /** Paid/rejected: someone handled it first. Otherwise too old (or it changed mid-request). */
  private notHandleable(
    order: Transaction,
    code: 'ORDER_NOT_APPROVABLE' | 'ORDER_NOT_REJECTABLE',
  ): HttpException {
    if (
      order.paymentStatus === PaymentStatus.PAID ||
      order.paymentStatus === PaymentStatus.REJECTED
    ) {
      return codedError(
        HttpStatus.CONFLICT,
        'ORDER_ALREADY_HANDLED',
        `Order was already handled by ${order.handler?.name ?? 'another admin'}`,
        {
          handled_by: order.handler
            ? { id: order.handler.id, name: order.handler.name }
            : null,
          manual_status: manualStatusOf(order),
        },
      );
    }
    return codedError(
      HttpStatus.CONFLICT,
      code,
      `Manual order ${order.id} can no longer be ${code === 'ORDER_NOT_APPROVABLE' ? 'approved' : 'rejected'}`,
    );
  }

  /** 404 for LinkQu transactions and cancelled orders - neither is in Order Manual. */
  private async findManualOrFail(id: string): Promise<Transaction> {
    const order = await this.transactionRepository.findOne({
      where: { id },
      relations: { handler: true },
    });
    if (!order || manualStatusOf(order) === null) {
      throw new NotFoundException(`Manual order ${id} not found`);
    }
    return order;
  }
}
