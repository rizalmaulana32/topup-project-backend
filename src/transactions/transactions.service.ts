import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Not, Repository } from 'typeorm';
import { insertWithOrderId } from '../common/utils/id-generator.util';
import { whereJakartaDate } from '../common/utils/list-query.util';
import {
  ManualTopup,
  ManualTopupStatus,
} from '../manual-topup/entities/manual-topup.entity';
import {
  PaymentMethod,
  PaymentStatus,
  ProviderStatus,
  Transaction,
} from './entities/transaction.entity';
import { TransactionAlertService } from './transaction-alert.service';

type FindAllParams = {
  status?: PaymentStatus;
  transactionId?: string;
  paymentMethod?: PaymentMethod;
  dateFrom?: string;
  dateTo?: string;
  referralCode?: string;
  targetUserId?: string;
  amountMin?: number;
  amountMax?: number;
  limit: number;
  offset: number;
};

export type TransactionSource = 'transaction' | 'manual_topup';

/** A manual_topups row shaped like a monitor transaction item. */
export interface ManualTopupMonitorItem {
  id: string;
  source: 'manual_topup';
  targetUserId: string;
  customerName: string | null;
  coinAmount: string;
  amountSent: string;
  paymentStatus: PaymentStatus;
  manualTopupStatus: ManualTopupStatus;
  // A manual top-up has no rupiah amount, payment method or product.
  grossAmount: null;
  paymentMethod: null;
  product: null;
  linkQuReference: null;
  referralCode: string | null;
  createdBy: string;
  createdAt: Date;
}

export type MonitorItem =
  (Transaction & { source: 'transaction' }) | ManualTopupMonitorItem;

const MANUAL_TOPUP_PAYMENT_STATUS: Record<ManualTopupStatus, PaymentStatus> = {
  [ManualTopupStatus.COMPLETED]: PaymentStatus.PAID,
  [ManualTopupStatus.ACTIVE]: PaymentStatus.PENDING,
  [ManualTopupStatus.PAUSED]: PaymentStatus.PENDING,
  [ManualTopupStatus.CANCELLED]: PaymentStatus.CANCELLED,
};

interface CreatePendingCustomAmountTransactionParams {
  grossAmount: string;
  coinAmount: string;
  costBasis: string;
  bonusCoin: string;
  targetUserId: string;
  targetZoneId?: string | null;
  referralCode?: string | null;
}

@Injectable()
export class TransactionsService {
  constructor(
    @InjectRepository(Transaction)
    private readonly transactionRepository: Repository<Transaction>,
    private readonly alerts: TransactionAlertService,
  ) {}

  async createPendingCustomAmount(
    params: CreatePendingCustomAmountTransactionParams,
  ): Promise<Transaction> {
    return insertWithOrderId(
      this.transactionRepository.manager,
      Transaction,
      'TRX',
      {
        productId: null,
        targetUserId: params.targetUserId,
        targetZoneId: params.targetZoneId ?? null,
        referralCode: params.referralCode ?? null,
        grossAmount: params.grossAmount,
        coinAmount: params.coinAmount,
        costBasis: params.costBasis,
        bonusCoin: params.bonusCoin,
        paymentStatus: PaymentStatus.PENDING,
        providerStatus: ProviderStatus.PENDING,
      },
    );
  }

  /** Last step of a LinkQu checkout (invoice created), so it also sends the "Transaksi Dibuat" alert. */
  async attachLinkQuReference(
    transactionId: string,
    linkQuReference: string,
  ): Promise<void> {
    await this.transactionRepository.update(transactionId, {
      linkQuReference,
    });
    this.alerts.transactionCreated(transactionId);
  }

  async findByLinkQuReference(
    linkQuReference: string,
  ): Promise<Transaction | null> {
    return this.transactionRepository.findOne({
      where: { linkQuReference },
    });
  }

  async findByExternalId(externalId: string): Promise<Transaction | null> {
    return this.transactionRepository.findOne({
      where: { id: externalId },
    });
  }

  async findByIds(ids: string[]): Promise<Transaction[]> {
    if (ids.length === 0) return [];
    return this.transactionRepository.find({ where: { id: In(ids) } });
  }

  async findByReferralCode(referralCode: string): Promise<Transaction[]> {
    return this.transactionRepository.find({
      where: { referralCode },
      order: { createdAt: 'DESC' },
    });
  }

  /**
   * Monitor Transaksi: transactions and manual top-ups (manual_topups) in one
   * list, newest first. Filters a manual top-up cannot match (payment_method,
   * amount range, a status it never has) leave the manual top-ups out.
   */
  async findAllWithManualTopups(
    params: FindAllParams & { source?: 'all' | TransactionSource },
  ): Promise<{ items: MonitorItem[]; total: number }> {
    const source = params.source ?? 'all';
    // ponytail: merge di memori, O(offset); ganti ke UNION ALL SQL kalau offset dalam jadi lambat
    const window = { limit: params.offset + params.limit, offset: 0 };
    const [trx, mtu] = await Promise.all([
      source === 'manual_topup'
        ? { items: [] as Transaction[], total: 0 }
        : this.findAll({ ...params, ...window }),
      source === 'transaction'
        ? { items: [] as ManualTopupMonitorItem[], total: 0 }
        : this.findManualTopups(params, window.limit),
    ]);
    const items = [
      ...trx.items.map((t): MonitorItem =>
        Object.assign(t, { source: 'transaction' as const }),
      ),
      ...mtu.items,
    ]
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
      .slice(params.offset, params.offset + params.limit);
    return { items, total: trx.total + mtu.total };
  }

  private async findManualTopups(
    params: FindAllParams,
    take: number,
  ): Promise<{ items: ManualTopupMonitorItem[]; total: number }> {
    const statuses = params.status
      ? (
          Object.keys(MANUAL_TOPUP_PAYMENT_STATUS) as ManualTopupStatus[]
        ).filter((s) => MANUAL_TOPUP_PAYMENT_STATUS[s] === params.status)
      : undefined;
    if (
      params.paymentMethod ||
      params.amountMin !== undefined ||
      params.amountMax !== undefined ||
      statuses?.length === 0
    ) {
      return { items: [], total: 0 };
    }

    const query = this.transactionRepository.manager
      .getRepository(ManualTopup)
      .createQueryBuilder('m')
      .orderBy('m.created_at', 'DESC')
      .take(take);
    if (statuses) {
      query.andWhere('m.status IN (:...statuses)', { statuses });
    }
    if (params.transactionId) {
      query.andWhere('m.id = :transactionId', {
        transactionId: params.transactionId,
      });
    }
    whereJakartaDate(query, 'm.created_at', params.dateFrom, params.dateTo);
    if (params.referralCode) {
      query.andWhere('UPPER(m.referral_code) = :referralCode', {
        referralCode: params.referralCode,
      });
    }
    if (params.targetUserId) {
      query.andWhere('m.momo_user_id = :targetUserId', {
        targetUserId: params.targetUserId,
      });
    }

    const [rows, total] = await query.getManyAndCount();
    return {
      items: rows.map((m) => ({
        id: m.id,
        source: 'manual_topup',
        targetUserId: m.momoUserId,
        customerName: m.customerName,
        coinAmount: m.totalAmount,
        amountSent: m.amountSent,
        paymentStatus: MANUAL_TOPUP_PAYMENT_STATUS[m.status],
        manualTopupStatus: m.status,
        grossAmount: null,
        paymentMethod: null,
        product: null,
        linkQuReference: null,
        referralCode: m.referralCode,
        createdBy: m.createdBy,
        createdAt: m.createdAt,
      })),
      total,
    };
  }

  async findAll(params: FindAllParams): Promise<{
    items: Transaction[];
    total: number;
  }> {
    const query = this.transactionRepository
      .createQueryBuilder('t')
      .leftJoinAndSelect('t.product', 'product')
      .orderBy('t.created_at', 'DESC')
      .take(params.limit)
      .skip(params.offset);

    if (params.status) {
      query.andWhere('t.payment_status = :status', { status: params.status });
    }
    if (params.transactionId) {
      query.andWhere('t.id = :transactionId', {
        transactionId: params.transactionId,
      });
    }
    if (params.paymentMethod) {
      query.andWhere('t.payment_method = :paymentMethod', {
        paymentMethod: params.paymentMethod,
      });
    }
    whereJakartaDate(query, 't.created_at', params.dateFrom, params.dateTo);
    if (params.referralCode) {
      // UPPER: old rows may hold the code in lower case.
      query.andWhere('UPPER(t.referral_code) = :referralCode', {
        referralCode: params.referralCode,
      });
    }
    if (params.targetUserId) {
      query.andWhere('t.target_user_id = :targetUserId', {
        targetUserId: params.targetUserId,
      });
    }
    if (params.amountMin !== undefined) {
      query.andWhere('t.gross_amount >= :amountMin', {
        amountMin: params.amountMin,
      });
    }
    if (params.amountMax !== undefined) {
      query.andWhere('t.gross_amount <= :amountMax', {
        amountMax: params.amountMax,
      });
    }

    const [items, total] = await query.getManyAndCount();
    return { items, total };
  }

  /**
   * Transactions that have a LinkQu invoice but never got a paid/failed
   * callback - the reconciliation sweep's input set (see
   * TransactionReconciliationService). Excludes rows with no
   * linkQuReference since those never reached LinkQu at all and have
   * nothing to check status for.
   */
  async findPendingWithLinkQuReference(): Promise<Transaction[]> {
    return this.transactionRepository.find({
      where: {
        paymentStatus: PaymentStatus.PENDING,
        linkQuReference: Not(IsNull()),
      },
      order: { createdAt: 'ASC' },
    });
  }

  /**
   * Atomic conditional transition (PENDING -> PAID): the WHERE clause on
   * paymentStatus makes this a single row-locked UPDATE, so two
   * near-simultaneous paid callbacks for the same transaction (LinkQu
   * retries, or a real callback racing an admin simulate-paid call) can
   * never both win - only one UPDATE actually matches a row and returns
   * true, which is what guards coin injection from running twice.
   */
  async markPaid(transactionId: string): Promise<boolean> {
    const result = await this.transactionRepository.update(
      {
        id: transactionId,
        // Manual orders are paid only by an admin's Approve, never by a
        // LinkQu callback, reconciliation or simulate-paid.
        paymentMethod: PaymentMethod.LINKQU,
        // EXPIRED too: a last-second payment whose callback lands after the
        // reconciliation cron expired it is still money received.
        paymentStatus: In([PaymentStatus.PENDING, PaymentStatus.EXPIRED]),
      },
      { paymentStatus: PaymentStatus.PAID, paidAt: new Date() },
    );
    return (result.affected ?? 0) > 0;
  }

  async markExpired(transactionId: string): Promise<void> {
    await this.transactionRepository.update(transactionId, {
      paymentStatus: PaymentStatus.EXPIRED,
    });
  }

  async markFailed(transactionId: string): Promise<void> {
    await this.transactionRepository.update(transactionId, {
      paymentStatus: PaymentStatus.FAILED,
    });
  }

  async markProviderResult(
    transactionId: string,
    result: { success: boolean; response: string },
  ): Promise<void> {
    await this.transactionRepository.update(transactionId, {
      providerStatus: result.success
        ? ProviderStatus.SUCCESS
        : ProviderStatus.FAILED,
      providerResponse: result.response,
      completedAt: new Date(),
    });
    if (result.success) this.alerts.transactionSucceeded(transactionId);
  }

  async setProviderFee(
    transactionId: string,
    providerFee: string,
  ): Promise<void> {
    await this.transactionRepository.update(transactionId, { providerFee });
  }

  /**
   * Superadmin dashboard totals (2026-10-10 client request): two numbers,
   * frontend picks which to show.
   *  - grossTotal: sum of the product/nominal price only (what the
   *    platform's own catalog charges), e.g. two Rp 10,000 purchases -> 20,000
   *  - totalWithFee: sum including LinkQu's real admin fee - what customers
   *    actually paid out of pocket, e.g. two Rp 14,000 charges -> 28,000
   * Both are read directly off stored columns (grossAmount, providerFee),
   * no live LinkQu calls needed since providerFee is persisted at payment
   * time (see setProviderFee / TopupService.handleInvoicePaid).
   */
  async getPaidTotals(): Promise<{
    grossTotal: string;
    totalWithFee: string;
  }> {
    const result:
      | { gross_total: string | null; total_with_fee: string | null }
      | undefined = await this.transactionRepository
      .createQueryBuilder('t')
      .select('COALESCE(SUM(t.gross_amount), 0)', 'gross_total')
      .addSelect(
        'COALESCE(SUM(t.gross_amount + COALESCE(t.provider_fee, 0)), 0)',
        'total_with_fee',
      )
      .where('t.payment_status = :status', { status: PaymentStatus.PAID })
      .getRawOne();

    return {
      grossTotal: result?.gross_total ?? '0',
      totalWithFee: result?.total_with_fee ?? '0',
    };
  }
}
