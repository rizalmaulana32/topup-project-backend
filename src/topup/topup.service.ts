import {
  BadRequestException,
  ConflictException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { PROVIDER_TOP_UP_PORT } from '../provider/provider-top-up.port';
import type { ProviderTopUpPort } from '../provider/provider-top-up.port';
import {
  CoinSendGuard,
  DUPLICATE_SEND_WINDOW_MINUTES,
} from '../provider/coin-send-guard.service';
import { AffiliatesService } from '../affiliates/affiliates.service';
import { BonusTiersService } from '../bonus-tiers/bonus-tiers.service';
import { PlatformService } from '../platform/platform.service';
import { SettingsService } from '../settings/settings.service';
import { PaymentMode } from '../settings/entities/platform-settings.entity';
import { codedError } from '../common/coded-error.util';
import { normalizeReferralCode } from '../common/utils/referral-code.util';
import {
  ManualPaymentMethodsService,
  toPublicManualMethod,
} from '../settings/manual-payment-methods.service';
import { SuperAffiliatesService } from '../super-affiliates/super-affiliates.service';
import { TransactionsService } from '../transactions/transactions.service';
import { invoiceExpiresAt, LinkQuService } from '../linkqu/linkqu.service';
import { CheckIdDto } from './dto/check-id.dto';
import { CheckoutCustomAmountDto } from './dto/checkout-custom-amount.dto';
import { EstimateCustomAmountDto } from './dto/estimate-custom-amount.dto';
import {
  calculateCustomAmountPricing,
  CUSTOM_AMOUNT_EXTRA_COIN_PER_MILLE,
  MIN_CUSTOM_AMOUNT_RUPIAH,
} from './custom-amount-pricing.util';
import {
  PaymentStatus,
  Transaction,
} from '../transactions/entities/transaction.entity';
import {
  effectivePaymentStatus,
  isManualPaymentMethod,
  MANUAL_ORDER_EXPIRY_MINUTES,
  manualExpiresAt,
  needsPaymentProof,
} from '../transactions/manual-order.util';

@Injectable()
export class TopupService {
  private readonly logger = new Logger(TopupService.name);

  constructor(
    @Inject(PROVIDER_TOP_UP_PORT)
    private readonly provider: ProviderTopUpPort,
    private readonly transactionsService: TransactionsService,
    private readonly linkQuService: LinkQuService,
    private readonly affiliatesService: AffiliatesService,
    private readonly platformService: PlatformService,
    private readonly settingsService: SettingsService,
    private readonly bonusTiersService: BonusTiersService,
    private readonly superAffiliatesService: SuperAffiliatesService,
    private readonly coinSendGuard: CoinSendGuard,
    private readonly manualPaymentMethods: ManualPaymentMethodsService,
  ) {}

  /**
   * Public check for whether an affiliate/referral code would actually
   * earn commission if used at checkout right now - same criteria
   * creditCommissionForTransaction uses internally (code exists AND the
   * owning affiliate is active). Lets a checkout UI validate/show
   * feedback on a referral code before the customer completes payment.
   */
  async validateAffiliateCode(code: string) {
    const result = await this.affiliatesService.checkCodeValidity(
      normalizeReferralCode(code),
    );
    return { valid: result.valid, affiliate_name: result.affiliateName };
  }

  async getTransactionStatus(transactionId: string) {
    const transaction =
      await this.transactionsService.findByExternalId(transactionId);

    if (!transaction) {
      throw new NotFoundException(`Transaction ${transactionId} not found`);
    }

    // Public and polled every 5s: DB only (no LinkQu call), and nothing the
    // customer didn't already see at checkout (no referral, cost or fee).
    const manual = isManualPaymentMethod(transaction.paymentMethod);
    return {
      transaction_id: transaction.id,
      // A manual order past its 10 minutes reads expired before the cron flips it.
      payment_status: effectivePaymentStatus(transaction),
      provider_status: transaction.providerStatus,
      product_name: transaction.product?.name ?? null,
      // Total coin sent, bonus included - the same sum handleInvoicePaid sends.
      coin_amount: transaction.product
        ? (
            Number(transaction.product.coinAmount) +
            Number(transaction.product.bonusCoin)
          ).toFixed(2)
        : transaction.coinAmount,
      gross_amount: transaction.grossAmount,
      target_user_id: transaction.targetUserId,
      created_at: transaction.createdAt,
      // LinkQu: invoice deadline, pending flips to expired within ~1 min after
      // (reconciliation cron). Manual: the 10 minutes to press "Saya sudah bayar".
      expired_at: manual
        ? manualExpiresAt(transaction.createdAt)
        : invoiceExpiresAt(transaction.createdAt),
      paid_at: transaction.paidAt,
      completed_at: transaction.completedAt,
      payment_method: transaction.paymentMethod,
      customer_confirmed_at: transaction.customerConfirmedAt,
      unique_code: transaction.uniqueCode,
      unique_code_waived: transaction.uniqueCodeWaived,
      payment_proof_required: needsPaymentProof(transaction),
      // Only whether one was sent: the image itself is for admins.
      payment_proof_uploaded: transaction.paymentProofUploadedAt !== null,
      // Kept on an order approved after all (audit trail), but then not shown.
      reject_reason:
        transaction.paymentStatus === PaymentStatus.REJECTED
          ? transaction.rejectReason
          : null,
      manual_payment: transaction.manualPaymentSnapshot,
    };
  }

  async checkId(dto: CheckIdDto) {
    const result = await this.provider.checkId(
      dto.game_code,
      dto.user_id,
      dto.zone_id,
    );

    return {
      username: result.username,
      avatar_url: result.avatarUrl,
      user_id: dto.user_id,
      zone_id: dto.zone_id,
    };
  }

  async getPublicConfig() {
    const settings = await this.settingsService.get();
    return {
      extra_coin_enabled: settings.customAmountExtraCoinEnabled,
      extra_coin_percent: CUSTOM_AMOUNT_EXTRA_COIN_PER_MILLE / 10,
      min_custom_amount: MIN_CUSTOM_AMOUNT_RUPIAH,
      payment_mode: settings.paymentMode,
      manual_payment_methods:
        settings.paymentMode === PaymentMode.MANUAL
          ? (await this.manualPaymentMethods.findActive()).map(
              toPublicManualMethod,
            )
          : [],
      manual_order_expiry_minutes: MANUAL_ORDER_EXPIRY_MINUTES,
      cs_whatsapp_number: settings.csWhatsappNumber,
      approval_whatsapp_number: settings.approvalWhatsappNumber,
      partner_whatsapp_number: settings.partnerWhatsappNumber,
      payment_proof_required: settings.paymentProofRequired,
    };
  }

  /**
   * Read-only calculator for the checkout form: whichever field the
   * customer typed into - a "Rupiah" field or a "Koin" field - the typed
   * number IS the nominal amount paid (confirmed with the client
   * 2026-10-05: coin and rupiah are the same input, never a target final
   * payout to solve backward for). `coin` is accepted purely as an alias
   * for `amount` so the FE doesn't have to relabel the field it sends;
   * both go through the exact same forward pricing function checkout-custom
   * uses, so the preview can never drift from what actually gets charged.
   */
  async estimateCustomAmount(dto: EstimateCustomAmountDto) {
    if ((dto.amount === undefined) === (dto.coin === undefined)) {
      throw new BadRequestException(
        'Provide exactly one of amount or coin, not both or neither',
      );
    }

    const amount = (dto.amount ?? dto.coin) as number;
    const settings = await this.settingsService.get();
    const pricing = calculateCustomAmountPricing(
      amount,
      await this.bonusTiersService.findAll(),
      Number(settings.customAmountMarginRate),
      settings.customAmountExtraCoinEnabled,
    );

    return {
      amount,
      coin_amount: pricing.coinAmount,
      bonus_coin: pricing.bonusCoin,
      extra_coin: pricing.extraCoin,
    };
  }

  /**
   * Adjustable-amount checkout: customer types a nominal instead of picking
   * a fixed catalog product. See custom-amount-pricing.util.ts for the
   * confirmed coin/margin formula.
   */
  async checkoutCustomAmount(dto: CheckoutCustomAmountDto) {
    const settings = await this.settingsService.get();
    // Only one way to pay at a time: manual mode turns LinkQu checkout off.
    if (settings.paymentMode === PaymentMode.MANUAL) {
      throw codedError(
        HttpStatus.BAD_REQUEST,
        'LINKQU_DISABLED',
        'LinkQu checkout is off while payment_mode is manual',
      );
    }
    const { coinAmount, bonusCoin, extraCoin, costBasis } =
      calculateCustomAmountPricing(
        dto.amount,
        await this.bonusTiersService.findAll(),
        Number(settings.customAmountMarginRate),
        settings.customAmountExtraCoinEnabled,
      );

    if (coinAmount <= 0) {
      throw new BadRequestException(
        `amount ${dto.amount} is too small to convert to any coin`,
      );
    }

    // Stop the customer before paying - once paid, a duplicate is only held.
    if (
      await this.coinSendGuard.hasRecentSend(dto.target_user_id, coinAmount)
    ) {
      throw new ConflictException(
        `${coinAmount} coin was just sent to ${dto.target_user_id}; try again in ${DUPLICATE_SEND_WINDOW_MINUTES} minutes`,
      );
    }

    const transaction =
      await this.transactionsService.createPendingCustomAmount({
        grossAmount: dto.amount.toFixed(2),
        coinAmount: String(coinAmount),
        costBasis: String(costBasis),
        bonusCoin: String(bonusCoin),
        targetUserId: dto.target_user_id,
        targetZoneId: dto.target_zone_id,
        referralCode: dto.affiliate_code,
      });

    const expiresAt = invoiceExpiresAt(transaction.createdAt);
    const invoice = await this.linkQuService.createInvoice({
      externalId: transaction.id,
      amount: dto.amount,
      description: `Top-up ${coinAmount} coin for ${dto.target_user_id}`,
      expiresAt,
    });

    await this.transactionsService.attachLinkQuReference(
      transaction.id,
      invoice.invoiceId,
    );

    return {
      transaction_id: transaction.id,
      coin_amount: coinAmount,
      bonus_coin: bonusCoin,
      extra_coin: extraCoin,
      linkqu_reference: invoice.invoiceId,
      invoice_url: invoice.invoiceUrl,
      expired_at: expiresAt,
    };
  }

  /**
   * Called by the LinkQu payment callback controller after the callback
   * signature has already been verified.
   */
  async handleInvoicePaid(externalId: string): Promise<void> {
    const transaction =
      await this.transactionsService.findByExternalId(externalId);

    if (!transaction) {
      throw new NotFoundException(
        `Transaction ${externalId} not found for LinkQu callback`,
      );
    }

    const transitioned = await this.transactionsService.markPaid(
      transaction.id,
    );
    if (!transitioned) {
      this.logger.warn(
        `Duplicate paid callback for ${externalId}, ignoring (idempotent).`,
      );
      return;
    }

    // Fixed-catalog products were removed 2026-11-09 (custom amount +
    // bonus_tiers only); the product branch stays so a product transaction
    // still pending at deploy time completes correctly.
    let coin: number;
    // The bonus coin the customer gets on top of the nominal - charged to
    // the referring affiliate's commission (client via Ricky 2026-11-05).
    let bonusCoin: number;
    let costBasis: string;
    let providerProductCode: string;
    if (transaction.product) {
      coin =
        Number(transaction.product.coinAmount) +
        Number(transaction.product.bonusCoin);
      bonusCoin = Number(transaction.product.bonusCoin);
      costBasis = transaction.product.basePrice;
      providerProductCode = transaction.product.providerCode;
    } else if (transaction.coinAmount && transaction.costBasis) {
      coin = Number(transaction.coinAmount);
      // Snapshotted at checkout, not recomputed: tiers may have changed since.
      bonusCoin = Number(transaction.bonusCoin ?? 0);
      costBasis = transaction.costBasis;
      providerProductCode = 'custom-amount';
    } else {
      throw new BadRequestException(
        `Transaction ${externalId} has neither a linked product nor custom-amount pricing; cannot inject coin`,
      );
    }

    const injectResult = await this.provider.injectCoin({
      productProviderCode: providerProductCode,
      targetUserId: transaction.targetUserId,
      targetZoneId: transaction.targetZoneId,
      coin,
      refId: transaction.id,
    });

    await this.transactionsService.markProviderResult(transaction.id, {
      success: injectResult.success,
      response: injectResult.response,
    });

    if (injectResult.duplicate) {
      this.logger.error(
        `Transaction ${transaction.id} is paid but its coin send was held as a duplicate - check MomoLive before sending manually: ${injectResult.response}`,
      );
    }

    if (injectResult.success) {
      const commissionPaid = await this.creditReferralCommission(
        transaction,
        bonusCoin,
      );

      let linkQuFee = '0.00';
      try {
        const status = await this.linkQuService.checkTransactionStatus(
          transaction.id,
        );
        linkQuFee = status.fee ?? '0.00';
        await this.transactionsService.setProviderFee(
          transaction.id,
          linkQuFee,
        );
      } catch (error) {
        // The platform revenue credit is best-effort on the fee - a failed
        // lookup must not block a coin injection that already succeeded.
        // Falling back to 0 understates the real LinkQu cost for this one
        // transaction (better than blocking the webhook), and is logged
        // loudly so it's not silently wrong.
        this.logger.warn(
          `Could not fetch LinkQu fee for platform revenue credit on ${transaction.id}, crediting with fee=0: ${error instanceof Error ? error.message : 'unknown error'}`,
        );
      }

      await this.platformService.creditRevenueForTransaction({
        transactionId: transaction.id,
        grossAmount: transaction.grossAmount,
        baseCost: costBasis,
        commissionPaid,
        providerFee: linkQuFee,
      });
    }
  }

  /**
   * Credits the affiliate and super affiliate for a paid, delivered
   * transaction and returns their total (0.00 without a referral code).
   * Shared by the LinkQu webhook and the manual-order Approve; LinkQu's fee
   * and platform revenue stay in handleInvoicePaid.
   */
  async creditReferralCommission(
    transaction: Pick<Transaction, 'id' | 'referralCode' | 'grossAmount'>,
    bonusCoin: number,
  ): Promise<string> {
    if (!transaction.referralCode) {
      return '0.00';
    }
    // The bonus coin is charged to whichever of the affiliate / super
    // affiliate earns the bigger gross commission (tie -> affiliate), so
    // the SA is credited first to settle who absorbs it.
    const sa = await this.superAffiliatesService.creditCommissionForTransaction(
      {
        referralCode: transaction.referralCode,
        transactionId: transaction.id,
        grossAmount: transaction.grossAmount,
        bonusDeduction: bonusCoin.toFixed(2),
        affiliateGross: await this.affiliatesService.grossCommission(
          transaction.referralCode,
          transaction.grossAmount,
        ),
      },
    );
    const affiliateCommission =
      await this.affiliatesService.creditCommissionForTransaction({
        referralCode: transaction.referralCode,
        transactionId: transaction.id,
        originalAmount: transaction.grossAmount,
        bonusDeduction: sa.bonusCharged ? '0.00' : bonusCoin.toFixed(2),
      });
    return (Number(affiliateCommission) + Number(sa.amount)).toFixed(2);
  }

  /**
   * Marks a transaction expired. Reachability from a real LinkQu callback
   * is unconfirmed this session (no real Payment Link transaction was run
   * end-to-end) - kept as a real, tested method so a future reconciliation
   * job (polling checkTransactionStatus for old pending transactions) has
   * somewhere to call into either way. A transaction that already paid
   * must never be downgraded back to expired.
   */
  async handleInvoiceExpired(externalId: string): Promise<void> {
    const transaction =
      await this.transactionsService.findByExternalId(externalId);

    if (!transaction) {
      throw new NotFoundException(
        `Transaction ${externalId} not found for LinkQu callback`,
      );
    }

    if (transaction.paymentStatus !== PaymentStatus.PENDING) {
      this.logger.warn(
        `Expired callback for ${externalId} ignored: transaction is already ${transaction.paymentStatus}.`,
      );
      return;
    }

    await this.transactionsService.markExpired(transaction.id);
  }

  /**
   * Called by the LinkQu payment callback controller when status
   * indicates the payment failed (not the success case).
   */
  async handleInvoiceFailed(externalId: string): Promise<void> {
    const transaction =
      await this.transactionsService.findByExternalId(externalId);

    if (!transaction) {
      throw new NotFoundException(
        `Transaction ${externalId} not found for LinkQu callback`,
      );
    }

    if (transaction.paymentStatus !== PaymentStatus.PENDING) {
      this.logger.warn(
        `Failed callback for ${externalId} ignored: transaction is already ${transaction.paymentStatus}.`,
      );
      return;
    }

    await this.transactionsService.markFailed(transaction.id);
  }
}
