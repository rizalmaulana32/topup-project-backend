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
import { TopupService } from '../topup/topup.service';
import {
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
  ManualStatus,
  manualStatusOf,
  TAB_SQL,
  UNHANDLED_STATUS_SQL,
} from '../transactions/manual-order.util';
import { TransactionsService } from '../transactions/transactions.service';
import { UserRole } from '../users/entities/user.entity';
import { lockMayApprove } from './approval-holder.guard';
import { affectedRows } from './manual-checkout.service';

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
    can_approve_rejected: isRejectionOverridable(t),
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

  /**
   * PRD §5.5. One atomic claim (UPDATE ... WHERE still unhandled) decides
   * which of two concurrent Approve/Reject wins. A delegated admin's approval
   * and coin_limit are checked in the same transaction, so a lost claim gives
   * the limit back. The coin send runs after the commit - never inside a DB
   * transaction. overrideRejection also claims a rejected
   * order; without it, a reject that commits first always wins.
   */
  async approve(
    id: string,
    caller: AuthenticatedUser,
    overrideRejection = false,
  ): Promise<ManualOrder> {
    const order = await this.findManualOrFail(id);
    if (
      !isApprovable(order) &&
      !(overrideRejection && isRejectionOverridable(order))
    ) {
      throw this.notHandleable(order, 'ORDER_NOT_APPROVABLE');
    }
    const coin = Number(order.coinAmount);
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
          `SELECT t.payment_status, t.handled_by, t.handled_at::text AS handled_at, t.reject_reason
           FROM transactions t WHERE t.id = $1 FOR UPDATE`,
          [id],
        );
        if (!locked) throw new ClaimLost();
        const wasRejected = locked.payment_status === PaymentStatus.REJECTED;
        if (wasRejected && !overrideRejection) throw new ClaimLost();
        const claimable = wasRejected
          ? `t.payment_status = 'rejected'`
          : `t.handled_by IS NULL AND ${APPROVABLE_SQL}`;
        const claimed = await affectedRows(
          manager,
          `UPDATE transactions t SET payment_status = 'paid', paid_at = now(), handled_by = $2, handled_at = now()
           WHERE t.id = $1 AND ${MANUAL_SQL} AND ${claimable}`,
          [id, caller.id],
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
          { coin_limit: error.coinLimit, needed: order.coinAmount },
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
            order,
            Number(order.bonusCoin ?? 0),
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
