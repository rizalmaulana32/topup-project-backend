import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AffiliatesService } from '../affiliates/affiliates.service';
import { Transaction } from '../transactions/entities/transaction.entity';
import {
  effectivePaymentStatus,
  isHandleable,
  MANUAL_SQL,
  MANUAL_STATUSES,
  manualExpiresAt,
  ManualStatus,
  manualStatusOf,
  TAB_SQL,
} from '../transactions/manual-order.util';

/** PRD §7.2 ManualOrder. */
export function toManualOrder(
  t: Transaction,
  targetUsername: string | null,
  now = new Date(),
) {
  const handleable = isHandleable(t, now);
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
    can_approve: handleable,
    can_reject: handleable,
  };
}

export type ManualOrder = ReturnType<typeof toManualOrder>;

/** Admin/superadmin side of manual orders: the Order Manual list and detail. */
@Injectable()
export class ManualOrdersService {
  constructor(
    @InjectRepository(Transaction)
    private readonly transactionRepository: Repository<Transaction>,
    private readonly affiliatesService: AffiliatesService,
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
