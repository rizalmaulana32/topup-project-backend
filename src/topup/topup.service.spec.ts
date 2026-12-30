import {
  BadRequestException,
  ConflictException,
  HttpException,
  NotFoundException,
} from '@nestjs/common';
import type { ProviderTopUpPort } from '../provider/provider-top-up.port';
import { CoinSendGuard } from '../provider/coin-send-guard.service';
import { AffiliatesService } from '../affiliates/affiliates.service';
import { BonusTiersService } from '../bonus-tiers/bonus-tiers.service';
import { SuperAffiliatesService } from '../super-affiliates/super-affiliates.service';
import { PlatformService } from '../platform/platform.service';
import { SettingsService } from '../settings/settings.service';
import { ManualPaymentMethodsService } from '../settings/manual-payment-methods.service';
import { PaymentMode } from '../settings/entities/platform-settings.entity';
import { TransactionsService } from '../transactions/transactions.service';
import { LinkQuService } from '../linkqu/linkqu.service';
import { TopupService } from './topup.service';
import { ProductStatus } from '../products/entities/product.entity';
import {
  PaymentMethod,
  PaymentStatus,
} from '../transactions/entities/transaction.entity';

describe('TopupService', () => {
  // Kept as separate jest.Mock handles (rather than reading them off
  // `provider`) so assertions like expect(checkIdMock) don't trip
  // @typescript-eslint/unbound-method, which flags bare references to
  // interface methods.
  let checkIdMock: jest.Mock;
  let injectCoinMock: jest.Mock;
  let getBalanceMock: jest.Mock;
  let provider: jest.Mocked<ProviderTopUpPort>;
  let transactionsService: jest.Mocked<
    Pick<
      TransactionsService,
      | 'createPendingCustomAmount'
      | 'attachLinkQuReference'
      | 'findByExternalId'
      | 'markPaid'
      | 'markExpired'
      | 'markFailed'
      | 'markProviderResult'
      | 'setProviderFee'
    >
  >;
  let linkQuService: jest.Mocked<
    Pick<LinkQuService, 'createInvoice' | 'checkTransactionStatus'>
  >;
  let creditCommissionMock: jest.Mock;
  let checkCodeValidityMock: jest.Mock;
  let affiliatesService: jest.Mocked<
    Pick<
      AffiliatesService,
      'creditCommissionForTransaction' | 'checkCodeValidity' | 'grossCommission'
    >
  >;
  let creditRevenueMock: jest.Mock;
  let platformService: jest.Mocked<
    Pick<PlatformService, 'creditRevenueForTransaction'>
  >;
  let settingsService: jest.Mocked<Pick<SettingsService, 'get'>>;
  let bonusTiersService: jest.Mocked<Pick<BonusTiersService, 'findAll'>>;
  let creditSuperAffiliateMock: jest.Mock;
  let hasRecentSendMock: jest.Mock;
  let findActiveMethodsMock: jest.Mock;
  let service: TopupService;

  const product = {
    id: '1',
    name: '120 Diamonds',
    providerCode: 'ml_120',
    basePrice: '15000',
    sellingPrice: '20000',
    coinAmount: '120',
    bonusCoin: '0',
    flag: null,
    status: ProductStatus.ACTIVE,
    createdAt: new Date(),
  };

  beforeEach(() => {
    checkIdMock = jest.fn();
    injectCoinMock = jest.fn();
    getBalanceMock = jest.fn();
    provider = {
      checkId: checkIdMock,
      injectCoin: injectCoinMock,
      getBalance: getBalanceMock,
    };
    transactionsService = {
      createPendingCustomAmount: jest.fn(),
      attachLinkQuReference: jest.fn(),
      findByExternalId: jest.fn(),
      markPaid: jest.fn().mockResolvedValue(true),
      markExpired: jest.fn(),
      markFailed: jest.fn(),
      markProviderResult: jest.fn(),
      setProviderFee: jest.fn(),
    };
    linkQuService = {
      createInvoice: jest.fn(),
      checkTransactionStatus: jest.fn(),
    };
    creditCommissionMock = jest.fn().mockResolvedValue('0.00');
    checkCodeValidityMock = jest
      .fn()
      .mockResolvedValue({ valid: false, affiliateName: null });
    affiliatesService = {
      creditCommissionForTransaction: creditCommissionMock,
      checkCodeValidity: checkCodeValidityMock,
      grossCommission: jest.fn().mockResolvedValue(0),
    };
    creditRevenueMock = jest.fn();
    platformService = {
      creditRevenueForTransaction: creditRevenueMock,
    };
    settingsService = {
      get: jest.fn().mockResolvedValue({
        customAmountMarginRate: '0',
        customerDiscountRate: '0',
      }),
    };

    creditSuperAffiliateMock = jest
      .fn()
      .mockResolvedValue({ amount: '0.00', bonusCharged: false });
    hasRecentSendMock = jest.fn().mockResolvedValue(false);

    // Same as the migration seed.
    bonusTiersService = {
      findAll: jest.fn().mockResolvedValue([
        {
          minAmount: 350000,
          maxAmount: 1000000,
          bonusPercent: 1,
          isActive: true,
        },
        {
          minAmount: 1000000,
          maxAmount: null,
          bonusPercent: 2,
          isActive: true,
        },
      ]),
    };

    service = new TopupService(
      provider,
      transactionsService as unknown as TransactionsService,
      linkQuService as unknown as LinkQuService,
      affiliatesService as unknown as AffiliatesService,
      platformService as unknown as PlatformService,
      settingsService as unknown as SettingsService,
      bonusTiersService as unknown as BonusTiersService,
      {
        creditCommissionForTransaction: creditSuperAffiliateMock,
      } as unknown as SuperAffiliatesService,
      { hasRecentSend: hasRecentSendMock } as unknown as CoinSendGuard,
      {
        findActive: (findActiveMethodsMock = jest.fn().mockResolvedValue([])),
      } as unknown as ManualPaymentMethodsService,
    );
  });

  describe('creditReferralCommission', () => {
    it('credits nothing and returns 0.00 without a referral code', async () => {
      await expect(
        service.creditReferralCommission(
          { id: 'TRX-1', referralCode: null, grossAmount: '50137.00' } as any,
          500,
        ),
      ).resolves.toBe('0.00');
      expect(creditCommissionMock).not.toHaveBeenCalled();
      expect(creditSuperAffiliateMock).not.toHaveBeenCalled();
    });

    it('returns affiliate + super affiliate commission; the SA that took the bonus spares the affiliate', async () => {
      creditSuperAffiliateMock.mockResolvedValue({
        amount: '120.00',
        bonusCharged: true,
      });
      creditCommissionMock.mockResolvedValue('380.00');

      await expect(
        service.creditReferralCommission(
          { id: 'TRX-1', referralCode: 'AFF1', grossAmount: '50137.00' } as any,
          500,
        ),
      ).resolves.toBe('500.00');
      expect(creditSuperAffiliateMock).toHaveBeenCalledWith(
        expect.objectContaining({
          referralCode: 'AFF1',
          transactionId: 'TRX-1',
          grossAmount: '50137.00',
          bonusDeduction: '500.00',
        }),
      );
      expect(creditCommissionMock).toHaveBeenCalledWith({
        referralCode: 'AFF1',
        transactionId: 'TRX-1',
        originalAmount: '50137.00',
        bonusDeduction: '0.00',
      });
    });
  });

  describe('checkId', () => {
    it('delegates to the provider and echoes the request identifiers, including the avatar', async () => {
      checkIdMock.mockResolvedValue({
        username: 'Player_1',
        avatarUrl: 'https://example.com/avatar.png',
      });

      const result = await service.checkId({
        game_code: 'mobile_legends',
        user_id: '1',
        zone_id: '99',
      });

      expect(checkIdMock).toHaveBeenCalledWith('mobile_legends', '1', '99');
      expect(result).toEqual({
        username: 'Player_1',
        avatar_url: 'https://example.com/avatar.png',
        user_id: '1',
        zone_id: '99',
      });
    });
  });

  describe('getTransactionStatus', () => {
    it('returns only the public status fields, from the DB alone (no LinkQu call per poll)', async () => {
      const createdAt = new Date('2026-08-05T03:00:00Z');
      transactionsService.findByExternalId.mockResolvedValue({
        id: 'TRX-20260805-0001',
        paymentStatus: PaymentStatus.PENDING,
        providerStatus: 'pending',
        linkQuReference: 'DS3460326ABC',
        grossAmount: '300000.00',
        coinAmount: '302100.00',
        costBasis: '290000.00',
        referralCode: 'AFF123',
        targetUserId: '7100006',
        product: null,
        createdAt,
        paidAt: null,
        completedAt: null,
        paymentMethod: PaymentMethod.LINKQU,
        uniqueCode: null,
        uniqueCodeWaived: false,
        paymentProofUploadedAt: null,
        customerConfirmedAt: null,
        rejectReason: null,
      } as any);

      const result = await service.getTransactionStatus('TRX-20260805-0001');

      expect(linkQuService.checkTransactionStatus).not.toHaveBeenCalled();
      expect(result).toEqual({
        transaction_id: 'TRX-20260805-0001',
        payment_status: 'pending',
        provider_status: 'pending',
        product_name: null,
        coin_amount: '302100.00',
        gross_amount: '300000.00',
        target_user_id: '7100006',
        created_at: createdAt,
        expired_at: new Date('2026-08-06T03:00:00Z'),
        paid_at: null,
        completed_at: null,
        payment_method: 'linkqu',
        customer_confirmed_at: null,
        unique_code: null,
        unique_code_waived: false,
        payment_proof_uploaded: false,
        reject_reason: null,
      });
    });

    it('reports a manual order with its own 10-minute deadline, expired as soon as it passes', async () => {
      const createdAt = new Date(Date.now() - 11 * 60_000);
      transactionsService.findByExternalId.mockResolvedValue({
        id: 'TRX-20261123-0123',
        paymentStatus: PaymentStatus.PENDING,
        providerStatus: 'pending',
        grossAmount: '50137.00',
        coinAmount: '50637.00',
        targetUserId: '1000007',
        product: null,
        createdAt,
        paidAt: null,
        completedAt: null,
        paymentMethod: PaymentMethod.MANUAL_QRIS,
        uniqueCode: 137,
        customerConfirmedAt: null,
        rejectReason: null,
      } as any);

      const result = await service.getTransactionStatus('TRX-20261123-0123');

      expect(result).toMatchObject({
        payment_method: 'manual_qris',
        payment_status: 'expired',
        unique_code: 137,
        customer_confirmed_at: null,
        reject_reason: null,
        expired_at: new Date(createdAt.getTime() + 10 * 60_000),
      });
      expect(Object.keys(result)).not.toContain('payment_token_hash');
    });

    it.each([
      [PaymentStatus.REJECTED, 'Transfer tidak ditemukan'],
      [PaymentStatus.PAID, null],
    ])('shows the reject reason of a %s order as %s', async (status, shown) => {
      transactionsService.findByExternalId.mockResolvedValue({
        id: 'TRX-20261201-0001',
        paymentStatus: status,
        paymentMethod: PaymentMethod.MANUAL_QRIS,
        customerConfirmedAt: null,
        createdAt: new Date(),
        rejectReason: 'Transfer tidak ditemukan',
      } as any);
      const result = await service.getTransactionStatus('TRX-20261201-0001');
      expect(result.reject_reason).toBe(shown);
    });

    it('reports a catalog product transaction as product coin + bonus coin', async () => {
      transactionsService.findByExternalId.mockResolvedValue({
        id: 'TRX-20260805-0002',
        paymentStatus: PaymentStatus.PAID,
        providerStatus: 'success',
        grossAmount: '10000.00',
        coinAmount: null,
        product: { name: 'ML 120', coinAmount: '100.00', bonusCoin: '20.00' },
        createdAt: new Date(),
      } as any);

      const result = await service.getTransactionStatus('TRX-20260805-0002');

      expect(result.coin_amount).toBe('120.00');
      expect(result.product_name).toBe('ML 120');
    });
  });

  describe('getPublicConfig', () => {
    it('reports the extra-coin toggle, its rate, the minimum amount and no manual methods in linkqu mode', async () => {
      settingsService.get.mockResolvedValue({
        customAmountExtraCoinEnabled: true,
        paymentMode: PaymentMode.LINKQU,
        csWhatsappNumber: '6281111111111',
        approvalWhatsappNumber: '6282222222222',
        partnerWhatsappNumber: '6283333333333',
        paymentProofRequired: true,
      } as any);

      await expect(service.getPublicConfig()).resolves.toEqual({
        extra_coin_enabled: true,
        extra_coin_percent: 0.7,
        min_custom_amount: 1000,
        payment_mode: 'linkqu',
        manual_payment_methods: [],
        manual_order_expiry_minutes: 10,
        cs_whatsapp_number: '6281111111111',
        approval_whatsapp_number: '6282222222222',
        partner_whatsapp_number: '6283333333333',
        payment_proof_required: true,
      });
      expect(findActiveMethodsMock).not.toHaveBeenCalled();
    });

    it('lists the active methods in manual mode, with an image URL for QRIS', async () => {
      settingsService.get.mockResolvedValue({
        paymentMode: PaymentMode.MANUAL,
      } as any);
      findActiveMethodsMock.mockResolvedValue([
        {
          id: 'q1',
          type: 'qris',
          name: 'QRIS',
          provider: null,
          accountNumber: null,
          accountHolder: null,
          imageMimeType: 'image/png',
          updatedAt: new Date(1700000000000),
        },
        {
          id: 'e1',
          type: 'ewallet',
          name: 'DANA',
          provider: 'dana',
          accountNumber: '081234567890',
          accountHolder: 'YAY',
          imageMimeType: null,
          updatedAt: new Date(),
        },
      ]);

      await expect(service.getPublicConfig()).resolves.toMatchObject({
        payment_mode: 'manual',
        manual_payment_methods: [
          {
            id: 'q1',
            type: 'qris',
            name: 'QRIS',
            account_number: null,
            account_holder: null,
            image_url:
              '/api/v1/topup/manual-payment-methods/q1/image?v=1700000000000',
          },
          {
            id: 'e1',
            type: 'ewallet',
            name: 'DANA',
            provider: 'dana',
            logo_url: '/api/v1/topup/payment-providers/dana/logo',
            account_number: '081234567890',
            account_holder: 'YAY',
            image_url: null,
          },
        ],
      });
    });
  });

  describe('estimateCustomAmount', () => {
    it('derives coin_amount/bonus_coin from a given amount', async () => {
      const result = await service.estimateCustomAmount({ amount: 500000 });

      expect(result).toEqual({
        amount: 500000,
        coin_amount: 508500,
        bonus_coin: 5000,
        extra_coin: 3500,
      });
    });

    it('treats `coin` as an alias for `amount` - same forward calculation, not a reverse target', async () => {
      const result = await service.estimateCustomAmount({ coin: 370000 });

      // 370000 is itself the nominal (coin and rupiah are the same input
      // by design) - 1% tier -> +3700 bonus, +2590 (0.7%) extra.
      expect(result).toEqual({
        amount: 370000,
        coin_amount: 376290,
        bonus_coin: 3700,
        extra_coin: 2590,
      });
    });

    it('reads the margin rate from settings, same as checkout', async () => {
      settingsService.get.mockResolvedValue({
        customAmountMarginRate: '10',
      } as any);

      const result = await service.estimateCustomAmount({ amount: 25000 });

      // full value = 25000 + 175 extra (no bonus); 10% cut -> floor(25175*0.9) = 22657
      expect(result).toEqual({
        amount: 25000,
        coin_amount: 22657,
        bonus_coin: 0,
        extra_coin: 175,
      });
    });

    it('rejects when neither amount nor coin is provided', async () => {
      await expect(service.estimateCustomAmount({})).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });

    it('rejects when both amount and coin are provided', async () => {
      await expect(
        service.estimateCustomAmount({ amount: 25000, coin: 25000 }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('checkoutCustomAmount', () => {
    it('refuses with LINKQU_DISABLED while payment_mode is manual, before creating anything', async () => {
      settingsService.get.mockResolvedValue({
        customAmountMarginRate: '0',
        customerDiscountRate: '0',
        paymentMode: PaymentMode.MANUAL,
      } as any);

      const err = await service
        .checkoutCustomAmount({ amount: 25000, target_user_id: '1' })
        .catch((e: HttpException) => e);
      expect((err as HttpException).getResponse()).toMatchObject({
        code: 'LINKQU_DISABLED',
      });
      expect(
        transactionsService.createPendingCustomAmount,
      ).not.toHaveBeenCalled();
      expect(linkQuService.createInvoice).not.toHaveBeenCalled();
    });
    it('refuses checkout when the same coin amount was just sent to that ID', async () => {
      hasRecentSendMock.mockResolvedValue(true);

      await expect(
        service.checkoutCustomAmount({ amount: 25000, target_user_id: '1' }),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(hasRecentSendMock).toHaveBeenCalledWith('1', 25175);
      expect(
        transactionsService.createPendingCustomAmount,
      ).not.toHaveBeenCalled();
    });
    it('pays out 1:1 (no bonus, no cut) below the lowest published tier, creates a pending transaction, and requests a LinkQu payment link for the full nominal amount', async () => {
      transactionsService.createPendingCustomAmount.mockResolvedValue({
        id: 'TRX-20260805-0020',
        createdAt: new Date('2026-08-05T03:00:00Z'),
      } as any);
      linkQuService.createInvoice.mockResolvedValue({
        invoiceId: '800',
        invoiceUrl: 'https://cognos.linkqu.id/pay/custom-amount-test',
        status: '00',
      });

      const result = await service.checkoutCustomAmount({
        amount: 25000,
        target_user_id: '1',
        target_zone_id: '99',
        affiliate_code: 'AFF123',
      });

      expect(
        transactionsService.createPendingCustomAmount,
      ).toHaveBeenCalledWith({
        grossAmount: '25000.00',
        coinAmount: '25175',
        costBasis: '25175',
        bonusCoin: '0',
        targetUserId: '1',
        targetZoneId: '99',
        referralCode: 'AFF123',
      });
      expect(linkQuService.createInvoice).toHaveBeenCalledWith({
        externalId: 'TRX-20260805-0020',
        amount: 25000,
        description: 'Top-up 25175 coin for 1',
        // 24h after the transaction row - the same deadline the customer sees.
        expiresAt: new Date('2026-08-06T03:00:00Z'),
      });
      expect(result).toEqual({
        transaction_id: 'TRX-20260805-0020',
        coin_amount: 25175,
        bonus_coin: 0,
        extra_coin: 175,
        linkqu_reference: '800',
        invoice_url: 'https://cognos.linkqu.id/pay/custom-amount-test',
        expired_at: new Date('2026-08-06T03:00:00Z'),
      });
    });

    it('applies the published bonus tier for a qualifying amount', async () => {
      transactionsService.createPendingCustomAmount.mockResolvedValue({
        id: 'TRX-20260805-0025',
        createdAt: new Date('2026-08-05T03:00:00Z'),
      } as any);
      linkQuService.createInvoice.mockResolvedValue({
        invoiceId: '802',
        invoiceUrl: 'https://cognos.linkqu.id/pay/custom-amount-bonus',
        status: '00',
      });

      await service.checkoutCustomAmount({
        amount: 500000,
        target_user_id: '1',
      });

      // 1% tier -> +5,000 bonus, snapshotted on the transaction
      expect(
        transactionsService.createPendingCustomAmount,
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          coinAmount: '508500',
          costBasis: '508500',
          bonusCoin: '5000',
        }),
      );
    });

    it('reads the margin rate from settings on every call, so an admin update takes effect without a redeploy', async () => {
      settingsService.get.mockResolvedValue({
        customAmountMarginRate: '20',
      } as any);
      transactionsService.createPendingCustomAmount.mockResolvedValue({
        id: 'TRX-20260805-0030',
        createdAt: new Date('2026-08-05T03:00:00Z'),
      } as any);
      linkQuService.createInvoice.mockResolvedValue({
        invoiceId: '801',
        invoiceUrl: 'https://cognos.linkqu.id/pay/custom-amount-test-2',
        status: '00',
      });

      await service.checkoutCustomAmount({
        amount: 10000,
        target_user_id: '1',
      });

      // full value = 10000 + 70 extra (no bonus); 20% cut -> floor(10070*0.8) = 8056
      expect(
        transactionsService.createPendingCustomAmount,
      ).toHaveBeenCalledWith(
        expect.objectContaining({ coinAmount: '8056', costBasis: '8056' }),
      );
    });

    it('a referral code does not change the coin, and the 0.7% extra is off when settings disable it (2026-11-05: Rp1.000.000 -> 1.000.000 + 20.000 tier bonus)', async () => {
      checkCodeValidityMock.mockResolvedValue({
        valid: true,
        affiliateName: 'Hanabi',
      });
      settingsService.get.mockResolvedValue({
        customAmountMarginRate: '0',
        customAmountExtraCoinEnabled: false,
      } as any);
      transactionsService.createPendingCustomAmount.mockResolvedValue({
        id: 'TRX-20261105-0001',
        createdAt: new Date('2026-08-05T03:00:00Z'),
      } as any);
      linkQuService.createInvoice.mockResolvedValue({
        invoiceId: '900',
        invoiceUrl: 'https://cognos.linkqu.id/pay/custom-amount-referral',
        status: '00',
      });

      const result = await service.checkoutCustomAmount({
        amount: 1000000,
        target_user_id: '1',
        affiliate_code: 'HANABI',
      });

      expect(
        transactionsService.createPendingCustomAmount,
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          grossAmount: '1000000.00',
          coinAmount: '1020000',
          costBasis: '1020000',
        }),
      );
      expect(linkQuService.createInvoice).toHaveBeenCalledWith(
        expect.objectContaining({ amount: 1000000 }),
      );
      expect(result).toEqual(
        expect.objectContaining({
          coin_amount: 1020000,
          bonus_coin: 20000,
          extra_coin: 0,
        }),
      );
    });
  });

  describe('handleInvoicePaid', () => {
    it('uses coinAmount/costBasis directly for a custom-amount transaction with no linked product', async () => {
      const transaction = {
        id: 'TRX-20260805-0021',
        paymentStatus: PaymentStatus.PENDING,
        targetUserId: '1',
        targetZoneId: '99',
        referralCode: null,
        grossAmount: '25000.00',
        product: null,
        coinAmount: '225',
        costBasis: '22500',
      };
      transactionsService.findByExternalId.mockResolvedValue(
        transaction as any,
      );
      injectCoinMock.mockResolvedValue({
        success: true,
        response: '{"mock":true}',
      });
      linkQuService.checkTransactionStatus.mockResolvedValue({
        statusCode: 'success',
        statusMessage: 'SUCCESS',
        fee: '500.00',
      });

      await service.handleInvoicePaid('TRX-20260805-0021');

      expect(injectCoinMock).toHaveBeenCalledWith({
        productProviderCode: 'custom-amount',
        targetUserId: '1',
        targetZoneId: '99',
        coin: 225,
        refId: 'TRX-20260805-0021',
      });
      expect(creditRevenueMock).toHaveBeenCalledWith({
        transactionId: 'TRX-20260805-0021',
        grossAmount: '25000.00',
        baseCost: '22500',
        commissionPaid: '0.00',
        providerFee: '500.00',
      });
    });

    it('charges the bonus snapshotted at checkout to the affiliate commission, not one recomputed from the current tiers', async () => {
      const transaction = {
        id: 'TRX-20261105-0010',
        paymentStatus: PaymentStatus.PENDING,
        targetUserId: '1',
        targetZoneId: '99',
        referralCode: 'HANABI',
        grossAmount: '1000000.00',
        product: null,
        coinAmount: '1015000',
        costBasis: '1015000',
        // Shown at checkout; current tiers would give 20000.
        bonusCoin: '15000.00',
      };
      transactionsService.findByExternalId.mockResolvedValue(
        transaction as any,
      );
      injectCoinMock.mockResolvedValue({
        success: true,
        response: '{"mock":true}',
      });
      creditCommissionMock.mockResolvedValue('30000.00');
      linkQuService.checkTransactionStatus.mockResolvedValue({
        statusCode: 'success',
        statusMessage: 'SUCCESS',
        fee: '1000.00',
      });

      await service.handleInvoicePaid('TRX-20261105-0010');

      expect(bonusTiersService.findAll).not.toHaveBeenCalled();
      expect(creditCommissionMock).toHaveBeenCalledWith({
        referralCode: 'HANABI',
        transactionId: 'TRX-20261105-0010',
        originalAmount: '1000000.00',
        bonusDeduction: '15000.00',
      });
    });

    it('throws BadRequestException when a transaction has neither a product nor custom-amount pricing', async () => {
      const transaction = {
        id: 'TRX-20260805-0022',
        paymentStatus: PaymentStatus.PENDING,
        targetUserId: '1',
        targetZoneId: '99',
        referralCode: null,
        grossAmount: '25000.00',
        product: null,
        coinAmount: null,
        costBasis: null,
      };
      transactionsService.findByExternalId.mockResolvedValue(
        transaction as any,
      );

      await expect(
        service.handleInvoicePaid('TRX-20260805-0022'),
      ).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('handleInvoicePaid (legacy product transaction still pending at deploy)', () => {
    it('marks the transaction paid, injects coin, and credits platform revenue (no referral code, no commission credit)', async () => {
      const transaction = {
        id: 'TRX-20260805-0001',
        paymentStatus: PaymentStatus.PENDING,
        targetUserId: '1',
        targetZoneId: '99',
        referralCode: null,
        grossAmount: '20000.00',
        product,
      };
      transactionsService.findByExternalId.mockResolvedValue(
        transaction as any,
      );
      injectCoinMock.mockResolvedValue({
        success: true,
        response: '{"mock":true}',
      });
      linkQuService.checkTransactionStatus.mockResolvedValue({
        statusCode: 'success',
        statusMessage: 'SUCCESS',
        fee: '1000.00',
      });

      await service.handleInvoicePaid('TRX-20260805-0001');

      expect(transactionsService.markPaid).toHaveBeenCalledWith(
        'TRX-20260805-0001',
      );
      expect(injectCoinMock).toHaveBeenCalledWith({
        productProviderCode: 'ml_120',
        targetUserId: '1',
        targetZoneId: '99',
        coin: 120,
        refId: 'TRX-20260805-0001',
      });
      expect(transactionsService.markProviderResult).toHaveBeenCalledWith(
        'TRX-20260805-0001',
        { success: true, response: '{"mock":true}' },
      );
      expect(creditCommissionMock).not.toHaveBeenCalled();
      expect(transactionsService.setProviderFee).toHaveBeenCalledWith(
        'TRX-20260805-0001',
        '1000.00',
      );
      expect(creditRevenueMock).toHaveBeenCalledWith({
        transactionId: 'TRX-20260805-0001',
        grossAmount: '20000.00',
        baseCost: '15000',
        commissionPaid: '0.00',
        providerFee: '1000.00',
      });
    });

    it('credits platform revenue with fee=0 if the LinkQu fee lookup fails, without blocking the coin injection already recorded', async () => {
      const transaction = {
        id: 'TRX-20260805-0010',
        paymentStatus: PaymentStatus.PENDING,
        targetUserId: '1',
        targetZoneId: '99',
        referralCode: null,
        grossAmount: '20000.00',
        product,
      };
      transactionsService.findByExternalId.mockResolvedValue(
        transaction as any,
      );
      injectCoinMock.mockResolvedValue({
        success: true,
        response: '{"mock":true}',
      });
      linkQuService.checkTransactionStatus.mockRejectedValue(
        new Error('LinkQu checkstatus request failed: HTTP 500'),
      );

      await service.handleInvoicePaid('TRX-20260805-0010');

      expect(transactionsService.setProviderFee).not.toHaveBeenCalled();
      expect(creditRevenueMock).toHaveBeenCalledWith({
        transactionId: 'TRX-20260805-0010',
        grossAmount: '20000.00',
        baseCost: '15000',
        commissionPaid: '0.00',
        providerFee: '0.00',
      });
    });

    it('credits commission and platform revenue when the transaction has a referral code and injection succeeded', async () => {
      const transaction = {
        id: 'TRX-20260805-0003',
        paymentStatus: PaymentStatus.PENDING,
        targetUserId: '1',
        targetZoneId: '99',
        referralCode: 'AFF-ABC123',
        grossAmount: '20000.00',
        product,
      };
      transactionsService.findByExternalId.mockResolvedValue(
        transaction as any,
      );
      injectCoinMock.mockResolvedValue({
        success: true,
        response: '{"mock":true}',
      });
      creditCommissionMock.mockResolvedValue('2000.00');
      linkQuService.checkTransactionStatus.mockResolvedValue({
        statusCode: 'success',
        statusMessage: 'SUCCESS',
        fee: '1000.00',
      });

      await service.handleInvoicePaid('TRX-20260805-0003');

      expect(creditCommissionMock).toHaveBeenCalledWith({
        referralCode: 'AFF-ABC123',
        transactionId: 'TRX-20260805-0003',
        originalAmount: '20000.00',
        bonusDeduction: '0.00',
      });
      expect(creditRevenueMock).toHaveBeenCalledWith({
        transactionId: 'TRX-20260805-0003',
        grossAmount: '20000.00',
        baseCost: '15000',
        commissionPaid: '2000.00',
        providerFee: '1000.00',
      });
    });

    it('adds the super affiliate commission to commissionPaid so platform revenue shrinks by both', async () => {
      transactionsService.findByExternalId.mockResolvedValue({
        id: 'TRX-SA-1',
        paymentStatus: PaymentStatus.PENDING,
        targetUserId: '1',
        targetZoneId: '99',
        referralCode: 'AFF-ABC123',
        grossAmount: '20000.00',
        product,
      } as any);
      injectCoinMock.mockResolvedValue({ success: true, response: 'ok' });
      creditCommissionMock.mockResolvedValue('2000.00');
      creditSuperAffiliateMock.mockResolvedValue({
        amount: '200.00',
        bonusCharged: false,
      });
      linkQuService.checkTransactionStatus.mockResolvedValue({
        statusCode: 'success',
        statusMessage: 'SUCCESS',
        fee: '1000.00',
      });

      await service.handleInvoicePaid('TRX-SA-1');

      expect(creditSuperAffiliateMock).toHaveBeenCalledWith(
        expect.objectContaining({
          referralCode: 'AFF-ABC123',
          transactionId: 'TRX-SA-1',
          grossAmount: '20000.00',
        }),
      );
      expect(creditRevenueMock).toHaveBeenCalledWith(
        expect.objectContaining({ commissionPaid: '2200.00' }),
      );
    });

    it('skips the bonus deduction on the affiliate when the super affiliate absorbed it', async () => {
      transactionsService.findByExternalId.mockResolvedValue({
        id: 'TRX-SA-2',
        paymentStatus: PaymentStatus.PENDING,
        targetUserId: '1',
        targetZoneId: '99',
        referralCode: 'AFF-ABC123',
        grossAmount: '1000000.00',
        product: { ...product, bonusCoin: 20000 },
      } as any);
      injectCoinMock.mockResolvedValue({ success: true, response: 'ok' });
      (affiliatesService.grossCommission as jest.Mock).mockResolvedValue(10000);
      creditSuperAffiliateMock.mockResolvedValue({
        amount: '30000.00',
        bonusCharged: true,
      });
      creditCommissionMock.mockResolvedValue('10000.00');
      linkQuService.checkTransactionStatus.mockResolvedValue({
        statusCode: 'success',
        statusMessage: 'SUCCESS',
        fee: '0.00',
      });

      await service.handleInvoicePaid('TRX-SA-2');

      expect(creditSuperAffiliateMock).toHaveBeenCalledWith(
        expect.objectContaining({ affiliateGross: 10000 }),
      );
      expect(creditCommissionMock).toHaveBeenCalledWith(
        expect.objectContaining({ bonusDeduction: '0.00' }),
      );
      expect(creditRevenueMock).toHaveBeenCalledWith(
        expect.objectContaining({ commissionPaid: '40000.00' }),
      );
    });

    it("charges the product's bonusCoin to the affiliate commission for a fixed-catalog transaction", async () => {
      const transaction = {
        id: 'TRX-20261105-0011',
        paymentStatus: PaymentStatus.PENDING,
        targetUserId: '1',
        targetZoneId: '99',
        referralCode: 'AFF-ABC123',
        grossAmount: '20000.00',
        product: { ...product, bonusCoin: '500' },
      };
      transactionsService.findByExternalId.mockResolvedValue(
        transaction as any,
      );
      injectCoinMock.mockResolvedValue({
        success: true,
        response: '{"mock":true}',
      });
      linkQuService.checkTransactionStatus.mockResolvedValue({
        statusCode: 'success',
        statusMessage: 'SUCCESS',
        fee: '1000.00',
      });

      await service.handleInvoicePaid('TRX-20261105-0011');

      expect(injectCoinMock).toHaveBeenCalledWith(
        expect.objectContaining({ coin: 620 }),
      );
      expect(creditCommissionMock).toHaveBeenCalledWith({
        referralCode: 'AFF-ABC123',
        transactionId: 'TRX-20261105-0011',
        originalAmount: '20000.00',
        bonusDeduction: '500.00',
      });
    });

    it('does not credit commission or platform revenue when injection failed, even with a referral code', async () => {
      const transaction = {
        id: 'TRX-20260805-0004',
        paymentStatus: PaymentStatus.PENDING,
        targetUserId: '1',
        targetZoneId: '99',
        referralCode: 'AFF-ABC123',
        grossAmount: '20000.00',
        product,
      };
      transactionsService.findByExternalId.mockResolvedValue(
        transaction as any,
      );
      injectCoinMock.mockResolvedValue({
        success: false,
        response: '{"error":"provider down"}',
      });

      await service.handleInvoicePaid('TRX-20260805-0004');

      expect(creditCommissionMock).not.toHaveBeenCalled();
      expect(creditRevenueMock).not.toHaveBeenCalled();
    });

    it('is idempotent: a second callback for an already-paid transaction is ignored', async () => {
      const transaction = {
        id: 'TRX-20260805-0001',
        paymentStatus: PaymentStatus.PAID,
        targetUserId: '1',
        targetZoneId: '99',
        product,
      };
      transactionsService.findByExternalId.mockResolvedValue(
        transaction as any,
      );
      // The real guard is the atomic conditional UPDATE, not a prior read -
      // markPaid itself reports "no row transitioned" when already paid.
      transactionsService.markPaid.mockResolvedValue(false);

      await service.handleInvoicePaid('TRX-20260805-0001');

      expect(injectCoinMock).not.toHaveBeenCalled();
    });

    it('is race-safe: two concurrent callbacks for the same pending transaction only inject coin once', async () => {
      const transaction = {
        id: 'TRX-20260805-0011',
        paymentStatus: PaymentStatus.PENDING,
        targetUserId: '1',
        targetZoneId: '99',
        referralCode: null,
        grossAmount: '20000.00',
        product,
      };
      transactionsService.findByExternalId.mockResolvedValue(
        transaction as any,
      );
      // Simulates the DB-level reality: only the first conditional UPDATE
      // actually transitions PENDING -> PAID and returns true; a
      // concurrent second call finds 0 rows matched and gets false.
      transactionsService.markPaid
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false);
      injectCoinMock.mockResolvedValue({
        success: true,
        response: '{"mock":true}',
      });
      linkQuService.checkTransactionStatus.mockResolvedValue({
        statusCode: 'success',
        statusMessage: 'SUCCESS',
        fee: '1000.00',
      });

      await Promise.all([
        service.handleInvoicePaid('TRX-20260805-0011'),
        service.handleInvoicePaid('TRX-20260805-0011'),
      ]);

      expect(injectCoinMock).toHaveBeenCalledTimes(1);
    });

    it('throws NotFoundException when the transaction does not exist', async () => {
      transactionsService.findByExternalId.mockResolvedValue(null);

      await expect(service.handleInvoicePaid('missing')).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it('records a failed provider result when injection fails', async () => {
      const transaction = {
        id: 'TRX-20260805-0002',
        paymentStatus: PaymentStatus.PENDING,
        targetUserId: '1',
        targetZoneId: null,
        product,
      };
      transactionsService.findByExternalId.mockResolvedValue(
        transaction as any,
      );
      injectCoinMock.mockResolvedValue({
        success: false,
        response: '{"error":"provider down"}',
      });

      await service.handleInvoicePaid('TRX-20260805-0002');

      expect(transactionsService.markProviderResult).toHaveBeenCalledWith(
        'TRX-20260805-0002',
        { success: false, response: '{"error":"provider down"}' },
      );
    });
  });

  describe('handleInvoiceExpired', () => {
    it('marks a pending transaction as expired', async () => {
      const transaction = {
        id: 'TRX-20260805-0005',
        paymentStatus: PaymentStatus.PENDING,
      };
      transactionsService.findByExternalId.mockResolvedValue(
        transaction as any,
      );

      await service.handleInvoiceExpired('TRX-20260805-0005');

      expect(transactionsService.markExpired).toHaveBeenCalledWith(
        'TRX-20260805-0005',
      );
    });

    it('does not downgrade an already-paid transaction', async () => {
      const transaction = {
        id: 'TRX-20260805-0006',
        paymentStatus: PaymentStatus.PAID,
      };
      transactionsService.findByExternalId.mockResolvedValue(
        transaction as any,
      );

      await service.handleInvoiceExpired('TRX-20260805-0006');

      expect(transactionsService.markExpired).not.toHaveBeenCalled();
    });

    it('is idempotent for a transaction already marked expired', async () => {
      const transaction = {
        id: 'TRX-20260805-0007',
        paymentStatus: PaymentStatus.EXPIRED,
      };
      transactionsService.findByExternalId.mockResolvedValue(
        transaction as any,
      );

      await service.handleInvoiceExpired('TRX-20260805-0007');

      expect(transactionsService.markExpired).not.toHaveBeenCalled();
    });

    it('throws NotFoundException when the transaction does not exist', async () => {
      transactionsService.findByExternalId.mockResolvedValue(null);

      await expect(
        service.handleInvoiceExpired('missing'),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  describe('handleInvoiceFailed', () => {
    it('marks a pending transaction as failed', async () => {
      const transaction = {
        id: 'TRX-20260805-0008',
        paymentStatus: PaymentStatus.PENDING,
      };
      transactionsService.findByExternalId.mockResolvedValue(
        transaction as any,
      );

      await service.handleInvoiceFailed('TRX-20260805-0008');

      expect(transactionsService.markFailed).toHaveBeenCalledWith(
        'TRX-20260805-0008',
      );
    });

    it('does not downgrade an already-paid transaction', async () => {
      const transaction = {
        id: 'TRX-20260805-0009',
        paymentStatus: PaymentStatus.PAID,
      };
      transactionsService.findByExternalId.mockResolvedValue(
        transaction as any,
      );

      await service.handleInvoiceFailed('TRX-20260805-0009');

      expect(transactionsService.markFailed).not.toHaveBeenCalled();
    });

    it('throws NotFoundException when the transaction does not exist', async () => {
      transactionsService.findByExternalId.mockResolvedValue(null);

      await expect(
        service.handleInvoiceFailed('missing'),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });
});
