import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Header,
  Inject,
  Logger,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Patch,
  Put,
  Post,
  Query,
  Req,
  StreamableFile,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ConfigService } from '@nestjs/config';
import {
  ApiBearerAuth,
  ApiBody,
  ApiConsumes,
  ApiOperation,
  ApiParam,
  ApiTags,
} from '@nestjs/swagger';
import { Request } from 'express';
import { PlatformSettings } from '../settings/entities/platform-settings.entity';
import { parseWhatsappNumber } from '../settings/whatsapp-number';
import { UsersService } from '../users/users.service';
import { UpdateMeDto } from './dto/update-me.dto';
import { toJakartaTime, toXlsxFile } from '../common/utils/xlsx.util';
import { toDateRange } from '../common/utils/list-query.util';
import {
  AffiliatesService,
  toLinkedAdmin,
  toLinkedSuperAffiliate,
} from '../affiliates/affiliates.service';
import {
  CommissionWithdrawal,
  WithdrawalMethod,
  WithdrawalStatus,
} from '../affiliates/entities/commission-withdrawal.entity';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { AuthenticatedUser } from '../auth/types/jwt-payload';
import { BonusTiersService } from '../bonus-tiers/bonus-tiers.service';
import { BonusTier } from '../bonus-tiers/entities/bonus-tier.entity';
import { ContactService } from '../contact/contact.service';
import { LinkQuService } from '../linkqu/linkqu.service';
import { PlatformService } from '../platform/platform.service';
import { CoinSendGuard } from '../provider/coin-send-guard.service';
import {
  CoinSend,
  MANUAL_COIN_SEND_SOURCES,
} from '../provider/entities/coin-send.entity';
import { PROVIDER_TOP_UP_PORT } from '../provider/provider-top-up.port';
import type {
  CheckIdResult,
  ProviderTopUpPort,
} from '../provider/provider-top-up.port';
import {
  ManualPaymentMethodsService,
  toManualMethodResponse,
} from '../settings/manual-payment-methods.service';
import {
  PAYMENT_PROVIDERS,
  toProviderResponse,
} from '../settings/payment-providers';
import { SettingsService } from '../settings/settings.service';
import { TopupService } from '../topup/topup.service';
import { PaymentStatus } from '../transactions/entities/transaction.entity';
import { TransactionsService } from '../transactions/transactions.service';
import { UserRole } from '../users/entities/user.entity';
import { AdjustCommissionBalanceDto } from './dto/adjust-commission-balance.dto';
import { ApproveAffiliateDto } from './dto/approve-affiliate.dto';
import { CreateAffiliateDto } from '../affiliates/dto/create-affiliate.dto';
import { CommissionSummaryDto } from './dto/commission-summary.dto';
import { CreateBonusTierDto } from './dto/create-bonus-tier.dto';
import { ListAffiliatesDto } from './dto/list-affiliates.dto';
import { CoinSendDetailService } from './coin-send-detail.service';
import { TopUsersDto, UserSummaryDto } from './dto/user-summary.dto';
import { TopUsersService } from './top-users.service';
import { UserSummaryService } from './user-summary.service';
import { CoinSendChartDto } from './dto/coin-send-chart.dto';
import { ListCoinSendsDto } from './dto/list-coin-sends.dto';
import { ListContactMessagesDto } from './dto/list-contact-messages.dto';
import { ListPlatformWithdrawalsDto } from '../platform/dto/list-platform-withdrawals.dto';
import { ListTransactionsDto } from './dto/list-transactions.dto';
import { ListWithdrawalsDto } from './dto/list-withdrawals.dto';
import {
  ListHistoryDto,
  toHistoryFilter,
} from '../affiliates/dto/list-history.dto';
import { WITHDRAWAL_STATUS_FILTERS } from '../affiliates/withdrawal.util';
import { MoveUplineDto } from './dto/move-upline.dto';
import { PlatformWithdrawDto } from '../platform/dto/platform-withdraw.dto';
import { ProcessWithdrawalDto } from './dto/process-withdrawal.dto';
import { UpdateAffiliateEmailDto } from './dto/update-affiliate-email.dto';
import { UpdateReferralCodeDto } from './dto/update-referral-code.dto';
import { ProviderCoinTransferDto } from './dto/provider-coin-transfer.dto';
import { ResetAffiliatePasswordDto } from './dto/reset-affiliate-password.dto';
import { SetTieredCommissionDto } from './dto/set-tiered-commission.dto';
import { UpdateCommissionRateDto } from './dto/update-commission-rate.dto';
import { UpdateBonusTierDto } from './dto/update-bonus-tier.dto';
import { UpdateSettingsDto } from './dto/update-settings.dto';
import {
  CreateManualPaymentMethodDto,
  ReorderManualPaymentMethodsDto,
  UpdateManualPaymentMethodDto,
} from './dto/manual-payment-method.dto';

const toSettingsResponse = (settings: PlatformSettings) => ({
  global_commission_rate: settings.globalCommissionRate,
  minimum_withdrawal_amount: settings.minimumWithdrawalAmount,
  custom_amount_margin_rate: settings.customAmountMarginRate,
  custom_amount_extra_coin_enabled: settings.customAmountExtraCoinEnabled,
  customer_discount_rate: settings.customerDiscountRate,
  customer_discount_min_amount: settings.customerDiscountMinAmount,
  withdrawal_admin_fee: settings.withdrawalAdminFee,
  admin_bank_name: settings.adminBankName,
  admin_account_number: settings.adminAccountNumber,
  admin_account_holder: settings.adminAccountHolder,
  payment_mode: settings.paymentMode,
  cs_whatsapp_number: settings.csWhatsappNumber,
  approval_whatsapp_number: settings.approvalWhatsappNumber,
  partner_whatsapp_number: settings.partnerWhatsappNumber,
  payment_proof_required: settings.paymentProofRequired,
});

@ApiTags('admin')
@ApiBearerAuth()
@Controller('admin')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.SUPERADMIN)
export class AdminController {
  private readonly logger = new Logger(AdminController.name);

  constructor(
    private readonly affiliatesService: AffiliatesService,
    private readonly settingsService: SettingsService,
    private readonly transactionsService: TransactionsService,
    private readonly contactService: ContactService,
    @Inject(PROVIDER_TOP_UP_PORT)
    private readonly providerTopUp: ProviderTopUpPort,
    private readonly linkQuService: LinkQuService,
    private readonly platformService: PlatformService,
    private readonly topupService: TopupService,
    private readonly configService: ConfigService,
    private readonly bonusTiersService: BonusTiersService,
    private readonly coinSendGuard: CoinSendGuard,
    private readonly coinSendDetailService: CoinSendDetailService,
    private readonly manualPaymentMethods: ManualPaymentMethodsService,
    private readonly usersService: UsersService,
    private readonly userSummaryService: UserSummaryService,
    private readonly topUsersService: TopUsersService,
  ) {}

  @Get('me')
  @ApiOperation({
    summary:
      "The caller's own account { id, name, email, role } - same shape as login's user, so a client can pick up a name changed on another device without logging in again.",
  })
  async getMe(@Req() request: Request & { user: AuthenticatedUser }) {
    return { success: true, data: await this.me(request.user.id) };
  }

  @Patch('me')
  @ApiOperation({
    summary:
      "Change the caller's own name (trimmed, 1-100 characters); only the account in the token, nothing else. Returns { id, name, email, role } like login's user. Manual orders show the new name as handled_by right away (it is joined, not copied); tokens stay valid (the name is not in the JWT).",
  })
  async updateMe(
    @Body() dto: UpdateMeDto,
    @Req() request: Request & { user: AuthenticatedUser },
  ) {
    await this.usersService.updateAccount(request.user.id, { name: dto.name });
    return { success: true, data: await this.me(request.user.id) };
  }

  private async me(id: string) {
    const user = await this.usersService.findByIdOrFail(id);
    if (!user) throw new NotFoundException('User not found');
    return { id: user.id, name: user.name, email: user.email, role: user.role };
  }

  // Registered before every dynamic route so no ':id' path can claim it.
  @Get('transactions/user-summary')
  @ApiOperation({
    summary:
      "One Momo ID's summary for the transaction monitor. target_user_id (required, trimmed 1-64), period = today (00:00 WIB to now) | week (Monday 00:00 WIB to now) | month (the 1st of this month 00:00 WIB to now) | custom (date_from + date_to required, YYYY-MM-DD inclusive WIB, max 366 days; sending them with today/week/month/all -> 400) | all (everything up to now, date_from null). coin_total/send_count = successful coin sends (coin_sends status success; rejected/unknown/pending never count), split by_source: order (LinkQu checkout + manual order), manual_topup, admin_transfer, each { count, coin }. paid_amount/paid_count = paid transactions by paid_at (rupiah; manual top-ups have none). pending_count = pending transactions + active/paused manual top-ups created in the range. customer_name = latest manual top-up's name for this ID. date_from/date_to = the WIB days actually used. An ID with no data returns zeros, not 404.",
  })
  async userSummary(@Query() query: UserSummaryDto) {
    return {
      success: true,
      data: await this.userSummaryService.summarize(query),
    };
  }

  // Also before every dynamic route.
  @Get('transactions/top-users')
  @ApiOperation({
    summary:
      'Momo IDs ranked by coins received ("Pengguna Teratas"). period = all (default, everything up to now) | today (00:00 WIB to now) | month (the 1st of this month 00:00 WIB to now) | custom (date_from + date_to required, YYYY-MM-DD inclusive WIB, max 366 days; dates with any other period -> 400); limit 1-100 (default 20), offset >= 0. Basis: successful coin sends (coin_sends status success) in the range, grouped by target_user_id; IDs with none are not listed. Order: coin_total DESC, send_count DESC, target_user_id ASC (stable across pages). total = distinct IDs in the range. Each item: rank (offset + position), target_user_id, target_username (null when the lookup fails), customer_name (latest manual top-up), coin_total, send_count, by_source { order (LinkQu + manual order), manual_topup, admin_transfer } -> { count, coin }, paid_amount/paid_count (paid transactions by paid_at in the range, rupiah), last_sent_at (latest successful send in the range).',
  })
  async topUsers(@Query() query: TopUsersDto) {
    return { success: true, data: await this.topUsersService.rank(query) };
  }

  @Get('affiliates')
  @ApiOperation({
    summary:
      'List affiliate registrations. Each item has period_stats - paid referred transactions, their gross amount and commission credited within date_from..date_to (YYYY-MM-DD, inclusive; e.g. periode 1 = 01-15, periode 2 = 16-end of month). Without dates, period_stats covers all time. With date_from and/or date_to, commission_balance is the commission earned in that range; the actual balance is always in current_commission_balance.',
  })
  async listAffiliates(@Query() query: ListAffiliatesDto) {
    if (query.date_from && query.date_to && query.date_from > query.date_to) {
      throw new BadRequestException('date_from must not be after date_to');
    }
    const result = await this.affiliatesService.findAllProfiles({
      status: query.status,
      adminProfileId: query.admin_profile_id,
      superAffiliateProfileId: query.super_affiliate_id,
      search: query.search,
      limit: query.limit ?? 20,
      offset: query.offset ?? 0,
    });
    const hasPeriod = Boolean(query.date_from || query.date_to);
    const periodStats = await this.affiliatesService.getPeriodStats(
      result.items.map((profile) => profile.id),
      { dateFrom: query.date_from, dateTo: query.date_to },
    );
    return {
      success: true,
      data: {
        items: result.items.map((profile) => ({
          profile_id: profile.id,
          user_id: profile.userId,
          name: profile.user.name,
          email: profile.user.email,
          status: profile.user.status,
          affiliate_code: profile.affiliateCode,
          admin: toLinkedAdmin(profile.adminProfile),
          super_affiliate: toLinkedSuperAffiliate(
            profile.superAffiliateProfile,
          ),
          phone_number: profile.phoneNumber,
          commission_rate: profile.commissionRate,
          // With a date range, commission_balance is the commission earned from
          // that range's transactions (client request); the real balance stays
          // available as current_commission_balance.
          commission_balance: hasPeriod
            ? (periodStats.get(profile.id)?.commission ?? '0.00')
            : profile.commissionBalance,
          current_commission_balance: profile.commissionBalance,
          period_stats: {
            transaction_count:
              periodStats.get(profile.id)?.transactionCount ?? 0,
            gross_amount: periodStats.get(profile.id)?.grossAmount ?? '0.00',
            commission: periodStats.get(profile.id)?.commission ?? '0.00',
          },
          created_at: profile.createdAt,
        })),
        period: {
          date_from: query.date_from ?? null,
          date_to: query.date_to ?? null,
        },
        total: result.total,
        limit: query.limit ?? 20,
        offset: query.offset ?? 0,
      },
    };
  }

  @Post('affiliates')
  @ApiOperation({
    summary:
      'Create an affiliate account, active at once (public sign-up is closed; a super affiliate can also register one with POST /super-affiliate/affiliates, which waits for approval). Same fields as the old sign-up; referral_code is the optional upline (admin or super affiliate, check it with GET /affiliate/check-referral-code). An affiliate code is generated and approved_by/approved_at are this superadmin. Returns the GET /admin/affiliates/:id object. 409 when the email is already registered, 400 for an unknown upline code; either way nothing is created.',
  })
  async createAffiliate(
    @Body() dto: CreateAffiliateDto,
    @Req() request: Request & { user: AuthenticatedUser },
  ) {
    const data = await this.affiliatesService.createAffiliate(
      dto,
      request.user.id,
    );
    return { success: true, data };
  }

  @Get('affiliates/:id')
  @ApiOperation({
    summary:
      'Full detail on one affiliate - profile, bank/contact info, commission settings, referred-transaction and commission/withdrawal history',
  })
  @ApiParam({
    name: 'id',
    description:
      'The affiliate PROFILE ID (not user_id) - see profile_id in the GET /admin/affiliates response.',
  })
  async getAffiliateDetail(@Param('id') id: string) {
    const data = await this.affiliatesService.getAdminAffiliateDetail(id);
    return { success: true, data };
  }

  @Get('affiliates/:id/transactions')
  @ApiOperation({
    summary:
      "One page of an affiliate's referred transactions (gateway + manual orders + manual sends), same items as referred_transactions in GET /admin/affiliates/:id. Filters: search, status, source, date_from/date_to, weekday, amount_min/amount_max. summary = totals over every matching paid transaction, not just this page and whatever the status filter: { transaction_count, gross_amount (Rupiah, gateway + manual_order), manual_coin (coins, manual), commission (Rupiah really credited for those transactions, without balance adjustments and withdrawal refunds) }. Dates use the transaction created_at, while GET /admin/commission-summary uses the day the commission was credited, so the figures can differ around midnight.",
  })
  @ApiParam({ name: 'id', description: 'The affiliate PROFILE ID' })
  async listAffiliateTransactions(
    @Param('id') id: string,
    @Query() query: ListHistoryDto,
  ) {
    const profile = await this.affiliatesService.findProfileByIdOrFail(id);
    const data = await this.affiliatesService.listReferredTransactions(
      profile,
      { ...toHistoryFilter(query), type: undefined },
    );
    return { success: true, data };
  }

  @Get('affiliates/:id/commissions')
  @ApiOperation({
    summary:
      "One page of an affiliate's commission history, same items as commission_history in GET /admin/affiliates/:id. Filters: search, type, date_from/date_to, weekday, amount_min/amount_max. summary = totals over every matching referral commission, not just this page and whatever the type filter: { transaction_count (transactions that earned one), gross_amount (their Rupiah, gateway + manual_order), manual_coin (coins, manual sends), commission (Rupiah credited) }. Withdrawals, refunds and balance adjustments never count; transactions under an older referral code do. Dates use the day the commission was credited, as in this list, not the day the transaction was made (that is the summary of the transactions list).",
  })
  @ApiParam({ name: 'id', description: 'The affiliate PROFILE ID' })
  async listAffiliateCommissions(
    @Param('id') id: string,
    @Query() query: ListHistoryDto,
  ) {
    const profile = await this.affiliatesService.findProfileByIdOrFail(id);
    const data = await this.affiliatesService.listCommissionHistory(profile, {
      ...toHistoryFilter(query),
      status: undefined,
      source: undefined,
    });
    return { success: true, data };
  }

  @Post('affiliates/:id/approve')
  @ApiOperation({
    summary:
      "Approve an affiliate and generate their referral code - optionally pass referral_code to use a custom one instead of auto-generating (must be unique). Also usable to REACTIVATE a previously-rejected affiliate (keeps the affiliate's existing code unless referral_code overrides it).",
  })
  @ApiParam({
    name: 'id',
    description:
      'The affiliate PROFILE ID (not user_id) - see profile_id in the GET /admin/affiliates response, listed side by side with user_id.',
  })
  async approveAffiliate(
    @Param('id') id: string,
    @Body() dto: ApproveAffiliateDto,
    @Req() request: Request & { user: AuthenticatedUser },
  ) {
    const profile = await this.affiliatesService.approve(
      id,
      request.user.id,
      dto.referral_code,
    );
    return {
      success: true,
      data: {
        profile_id: profile.id,
        affiliate_code: profile.affiliateCode,
        approved_at: profile.approvedAt,
      },
    };
  }

  @Patch('affiliates/:id/upline')
  @ApiOperation({
    summary:
      'Move an affiliate under another admin or super affiliate by its referral_code, or detach with referral_code: null. An affiliate has one upline only; only future transactions are affected.',
  })
  @ApiParam({
    name: 'id',
    description: 'The affiliate PROFILE ID (not user_id).',
  })
  async moveAffiliateUpline(
    @Param('id') id: string,
    @Body() dto: MoveUplineDto,
  ) {
    const profile = await this.affiliatesService.moveUpline(
      id,
      dto.referral_code,
    );
    return {
      success: true,
      data: {
        profile_id: profile.id,
        admin: toLinkedAdmin(profile.adminProfile),
        super_affiliate: toLinkedSuperAffiliate(profile.superAffiliateProfile),
      },
    };
  }

  @Patch('affiliates/:id/referral-code')
  @ApiOperation({
    summary:
      "Change an affiliate's referral code directly, without affecting approval status/date (unlike POST .../approve, which would overwrite approved_by/approved_at)",
  })
  @ApiParam({
    name: 'id',
    description:
      'The affiliate PROFILE ID (not user_id) - see profile_id in the GET /admin/affiliates response, listed side by side with user_id.',
  })
  async updateAffiliateReferralCode(
    @Param('id') id: string,
    @Body() dto: UpdateReferralCodeDto,
  ) {
    const profile = await this.affiliatesService.updateReferralCode(
      id,
      dto.referral_code,
    );
    return {
      success: true,
      data: {
        profile_id: profile.id,
        affiliate_code: profile.affiliateCode,
      },
    };
  }

  @Patch('affiliates/:id/email')
  @ApiOperation({
    summary:
      "Change an affiliate's login email, whatever their status (pending, active or inactive); status, approval, password and running sessions stay. The email is trimmed and lowercased. Returns { profile_id, email }. 409 when another account uses it, 404 for an unknown or deleted affiliate.",
  })
  @ApiParam({
    name: 'id',
    description: 'The affiliate PROFILE ID (not user_id).',
  })
  async updateAffiliateEmail(
    @Param('id') id: string,
    @Body() dto: UpdateAffiliateEmailDto,
  ) {
    const profile = await this.affiliatesService.findProfileByIdOrFail(id);
    await this.usersService.updateAccount(profile.userId, {
      email: dto.email,
    });
    return {
      success: true,
      data: { profile_id: profile.id, email: dto.email },
    };
  }

  @Post('affiliates/:id/reject')
  @ApiOperation({
    summary:
      'Reject a pending affiliate registration. Also usable to DEACTIVATE an already-approved/active affiliate at any time (sets status to inactive) - use POST .../approve on the same profile_id to reactivate them later.',
  })
  @ApiParam({
    name: 'id',
    description:
      'The affiliate PROFILE ID (not user_id) - see profile_id in the GET /admin/affiliates response, listed side by side with user_id.',
  })
  async rejectAffiliate(@Param('id') id: string) {
    await this.affiliatesService.reject(id);
    return { success: true };
  }

  @Delete('affiliates/:id')
  @ApiOperation({
    summary:
      'Soft-delete an affiliate (hidden from listings and dashboard access, underlying user deactivated; not removed from the database - historical commission/withdrawal records referencing this affiliate remain intact and traceable)',
  })
  @ApiParam({
    name: 'id',
    description:
      'The affiliate PROFILE ID (not user_id) - see profile_id in the GET /admin/affiliates response, listed side by side with user_id.',
  })
  async deleteAffiliate(@Param('id') id: string) {
    await this.affiliatesService.softDelete(id);
    return { success: true };
  }

  @Patch('affiliates/:id/commission-rate')
  @ApiOperation({ summary: "Override one affiliate's commission rate" })
  @ApiParam({
    name: 'id',
    description:
      'The affiliate PROFILE ID (not user_id) - see profile_id in the GET /admin/affiliates response, listed side by side with user_id.',
  })
  async updateAffiliateCommissionRate(
    @Param('id') id: string,
    @Body() dto: UpdateCommissionRateDto,
  ) {
    const profile = await this.affiliatesService.updateCommissionRate(
      id,
      dto.commission_rate,
    );
    return {
      success: true,
      data: {
        profile_id: profile.id,
        commission_rate: profile.commissionRate,
      },
    };
  }

  @Patch('affiliates/:id/commission-balance')
  @ApiOperation({
    summary:
      "Manually add to or deduct from one affiliate's commission balance - amount is added, pass a negative number to deduct",
  })
  @ApiParam({
    name: 'id',
    description:
      'The affiliate PROFILE ID (not user_id) - see profile_id in the GET /admin/affiliates response.',
  })
  async adjustAffiliateCommissionBalance(
    @Param('id') id: string,
    @Body() dto: AdjustCommissionBalanceDto,
  ) {
    const profile = await this.affiliatesService.adjustCommissionBalance(
      id,
      dto.amount,
      dto.reason,
    );
    return {
      success: true,
      data: {
        profile_id: profile.id,
        commission_balance: profile.commissionBalance,
        total_commission_earned: profile.totalCommissionEarned,
      },
    };
  }

  @Patch('affiliates/:id/tiered-commission')
  @ApiOperation({
    summary:
      'Switch an affiliate between flat commission_rate and the opt-in 1% below Rp 10jt / 5% above Rp 10jt monthly-volume tiers',
  })
  @ApiParam({
    name: 'id',
    description:
      'The affiliate PROFILE ID (not user_id) - see profile_id in the GET /admin/affiliates response.',
  })
  async setAffiliateTieredCommission(
    @Param('id') id: string,
    @Body() dto: SetTieredCommissionDto,
  ) {
    const profile = await this.affiliatesService.setTieredCommissionEnabled(
      id,
      dto.enabled,
    );
    return {
      success: true,
      data: {
        profile_id: profile.id,
        tiered_commission_enabled: profile.tieredCommissionEnabled,
        current_period_month: profile.currentPeriodMonth,
        current_period_volume: profile.currentPeriodVolume,
      },
    };
  }

  @Post('affiliates/:id/reset-password')
  @ApiOperation({
    summary:
      "Reset a locked-out affiliate's password (no self-service forgot-password flow exists yet)",
  })
  @ApiParam({
    name: 'id',
    description:
      'The affiliate PROFILE ID (not user_id) - see profile_id in the GET /admin/affiliates response.',
  })
  async resetAffiliatePassword(
    @Param('id') id: string,
    @Body() dto: ResetAffiliatePasswordDto,
  ) {
    await this.affiliatesService.resetPassword(id, dto.new_password);
    return { success: true };
  }

  @Get('settings')
  @ApiOperation({
    summary:
      'View global settings: commission, withdrawal, custom amount, admin payout bank, payment_mode, payment_proof_required, cs_whatsapp_number, approval_whatsapp_number and partner_whatsapp_number',
  })
  async getSettings() {
    const settings = await this.settingsService.get();
    return {
      success: true,
      data: toSettingsResponse(settings),
    };
  }

  @Patch('settings')
  @ApiOperation({
    summary:
      'Update global commission rate / minimum withdrawal amount / admin payout bank details / payment_mode (linkqu|manual: which checkout the top-up page offers; checkout-custom itself ignores it) / payment_proof_required (every new manual order needs a payment proof before confirm-payment; orders already made keep their rule) / cs_whatsapp_number, approval_whatsapp_number and partner_whatsapp_number (spaces, - and + removed, leading 0 -> 62, must then be 62 + 8-13 digits, else 400 INVALID_WHATSAPP_NUMBER; cannot be cleared; returned normalized). Only the fields sent change. payment_mode manual without an active manual payment method -> 400 NO_ACTIVE_MANUAL_METHOD.',
  })
  async updateSettings(@Body() dto: UpdateSettingsDto) {
    // Validated before anything is written, so a 400 changes nothing.
    const csWhatsappNumber =
      dto.cs_whatsapp_number === undefined
        ? undefined
        : parseWhatsappNumber('cs_whatsapp_number', dto.cs_whatsapp_number);
    const approvalWhatsappNumber =
      dto.approval_whatsapp_number === undefined
        ? undefined
        : parseWhatsappNumber(
            'approval_whatsapp_number',
            dto.approval_whatsapp_number,
          );
    const partnerWhatsappNumber =
      dto.partner_whatsapp_number === undefined
        ? undefined
        : parseWhatsappNumber(
            'partner_whatsapp_number',
            dto.partner_whatsapp_number,
          );
    // First, so a 400 NO_ACTIVE_MANUAL_METHOD leaves the other fields alone too.
    if (dto.payment_mode !== undefined) {
      await this.manualPaymentMethods.setPaymentMode(dto.payment_mode);
    }
    const settings = await this.settingsService.update({
      globalCommissionRate: dto.global_commission_rate,
      minimumWithdrawalAmount: dto.minimum_withdrawal_amount,
      customAmountMarginRate: dto.custom_amount_margin_rate,
      customAmountExtraCoinEnabled: dto.custom_amount_extra_coin_enabled,
      customerDiscountRate: dto.customer_discount_rate,
      customerDiscountMinAmount: dto.customer_discount_min_amount,
      withdrawalAdminFee: dto.withdrawal_admin_fee,
      adminBankName: dto.admin_bank_name,
      adminAccountNumber: dto.admin_account_number,
      adminAccountHolder: dto.admin_account_holder,
      csWhatsappNumber,
      approvalWhatsappNumber,
      partnerWhatsappNumber,
      paymentProofRequired: dto.payment_proof_required,
    });
    return {
      success: true,
      data: toSettingsResponse(settings),
    };
  }

  @Get('manual-payment-methods')
  @ApiOperation({
    summary:
      'Manual payment methods (qris/bank/ewallet), active and inactive, not deleted, by sort_order then created_at',
  })
  async listManualPaymentMethods() {
    const methods = await this.manualPaymentMethods.list();
    return { success: true, data: methods.map(toManualMethodResponse) };
  }

  // Before any manual-payment-methods/:id route.
  @Get('manual-payment-methods/providers')
  @ApiOperation({
    summary:
      'Bank and e-wallet catalog for the dropdown, in display order: [{ code, type bank|ewallet, name, logo_url }]. logo_url is null when there is no logo file (show initials).',
  })
  listPaymentProviders() {
    return { success: true, data: PAYMENT_PROVIDERS.map(toProviderResponse) };
  }

  @Post('manual-payment-methods')
  @ApiOperation({
    summary:
      'Add a manual payment method (max 10). bank/ewallet: provider (catalog code of the same type, else 400 UNKNOWN_PAYMENT_PROVIDER), account_number (5-30 digits) and account_holder required; name is not sent, it becomes the catalog name - except provider `other` (Bank Lainnya, last bank in the catalog, no logo), which needs a typed name (max 50). qris: name required, no provider or account fields; is_active true only after its image is uploaded (400 QRIS_IMAGE_REQUIRED). 400 MANUAL_METHOD_LIMIT.',
  })
  async createManualPaymentMethod(@Body() dto: CreateManualPaymentMethodDto) {
    const method = await this.manualPaymentMethods.create(dto);
    return { success: true, data: toManualMethodResponse(method) };
  }

  @Put('manual-payment-methods/order')
  @ApiOperation({
    summary:
      'Reorder manual payment methods: body { ids } lists every not-deleted method exactly once in the new order (sort_order becomes 0..n-1). Returns the list. 400 METHOD_ORDER_MISMATCH otherwise.',
  })
  async reorderManualPaymentMethods(
    @Body() dto: ReorderManualPaymentMethodsDto,
  ) {
    const methods = await this.manualPaymentMethods.reorder(dto.ids);
    return { success: true, data: methods.map(toManualMethodResponse) };
  }

  @Patch('manual-payment-methods/:id')
  @ApiOperation({
    summary:
      'Edit a manual payment method. type may change: the new type needs its own fields in the same request, as on create (qris: name, and is_active false until an image is uploaded; bank/ewallet: provider, account_number, account_holder); old orders keep their snapshot. bank/ewallet: provider may change within the same type (name follows); name is rejected, except for provider `other` (Bank Lainnya), where name is required when switching to it and editable after; an old row without provider must get one on its first edit. qris_auto_amount (qris only, else 400; off by default): new orders get manual_payment.qris_payload, a QRIS with their gross_amount filled in, made from the uploaded image (merchant name in qris_merchant); it only saves typing, payments are still checked and approved by hand. Turning it on reads an image uploaded earlier; 400 QRIS_NOT_READABLE when that holds no static Rupiah QRIS, and then nothing is saved. Deactivating the last active method while payment_mode is manual -> 400 NO_ACTIVE_MANUAL_METHOD.',
  })
  async updateManualPaymentMethod(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateManualPaymentMethodDto,
  ) {
    const method = await this.manualPaymentMethods.update(id, dto);
    return { success: true, data: toManualMethodResponse(method) };
  }

  @Delete('manual-payment-methods/:id')
  @ApiOperation({
    summary:
      'Soft-delete a manual payment method: gone from lists and checkout, but old orders keep its snapshot and the public image URL keeps working. Deleting the last active method while payment_mode is manual -> 400 NO_ACTIVE_MANUAL_METHOD.',
  })
  async deleteManualPaymentMethod(@Param('id', ParseUUIDPipe) id: string) {
    await this.manualPaymentMethods.remove(id);
    return { success: true };
  }

  @Get('manual-payment-methods/:id/image')
  @ApiOperation({
    summary:
      "Preview a method's QRIS image (also while inactive). 404 if none uploaded.",
  })
  @Header('X-Content-Type-Options', 'nosniff')
  async getManualPaymentMethodImage(
    @Param('id', ParseUUIDPipe) id: string,
  ): Promise<StreamableFile> {
    const found = await this.manualPaymentMethods.getImage(id, false);
    if (!found) {
      throw new NotFoundException('No image uploaded for this method');
    }
    return new StreamableFile(found.image, { type: found.mimeType });
  }

  @Post('manual-payment-methods/:id/image')
  @ApiOperation({
    summary:
      'Upload/replace the QRIS image of a qris method (multipart field `file`, PNG/JPEG/WebP, max 2MB). Other types -> 400. The QRIS on it is read: qris_merchant is its merchant name, or null when it cannot be read; the upload still succeeds then, but qris_auto_amount is turned off.',
  })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['file'],
      properties: { file: { type: 'string', format: 'binary' } },
    },
  })
  @UseInterceptors(
    FileInterceptor('file', { limits: { fileSize: 2 * 1024 * 1024 } }),
  )
  async uploadManualPaymentMethodImage(
    @Param('id', ParseUUIDPipe) id: string,
    @UploadedFile() file?: { buffer: Buffer },
  ) {
    if (!file) {
      throw new BadRequestException('file is required');
    }
    const method = await this.manualPaymentMethods.setImage(id, file.buffer);
    return { success: true, data: toManualMethodResponse(method) };
  }

  @Get('bonus-tiers')
  @ApiOperation({
    summary:
      'List custom-amount bonus tiers (min_amount inclusive, max_amount exclusive, null = no upper bound), ordered by min_amount',
  })
  async listBonusTiers() {
    const tiers = await this.bonusTiersService.findAll();
    return { success: true, data: tiers.map(toBonusTierResponse) };
  }

  @Post('bonus-tiers')
  @ApiOperation({
    summary:
      'Add a bonus tier: bonus = floor(amount x bonus_percent / 100) for min_amount <= amount < max_amount. Rejected with 400 if it overlaps any other tier, inactive ones included.',
  })
  async createBonusTier(@Body() dto: CreateBonusTierDto) {
    const tier = await this.bonusTiersService.create({
      minAmount: dto.min_amount,
      maxAmount: dto.max_amount,
      bonusPercent: dto.bonus_percent,
      isActive: dto.is_active,
    });
    return { success: true, data: toBonusTierResponse(tier) };
  }

  @Patch('bonus-tiers/:id')
  @ApiOperation({
    summary:
      'Edit a bonus tier (all fields optional; max_amount: null removes the upper bound)',
  })
  async updateBonusTier(
    @Param('id') id: string,
    @Body() dto: UpdateBonusTierDto,
  ) {
    const tier = await this.bonusTiersService.update(id, {
      minAmount: dto.min_amount,
      maxAmount: dto.max_amount,
      bonusPercent: dto.bonus_percent,
      isActive: dto.is_active,
    });
    return { success: true, data: toBonusTierResponse(tier) };
  }

  @Delete('bonus-tiers/:id')
  @ApiOperation({ summary: 'Delete a bonus tier' })
  async deleteBonusTier(@Param('id') id: string) {
    await this.bonusTiersService.remove(id);
    return { success: true };
  }

  @Get('commission-summary')
  @ApiOperation({
    summary:
      "Commission overview for one affiliate (affiliator_id = affiliate profile ID, required): commission balance, total commission ever earned, the month's periode 1 (1-15) and periode 2 (16-end) for `month` (YYYY-MM, default current), and an optional date_from..date_to range (YYYY-MM-DD, inclusive). Period figures count referral commission credits only.",
  })
  async commissionSummary(@Query() query: CommissionSummaryDto) {
    if (query.date_from && query.date_to && query.date_from > query.date_to) {
      throw new BadRequestException('date_from must not be after date_to');
    }
    const data = await this.affiliatesService.getCommissionSummary(
      query.affiliator_id,
      { month: query.month, dateFrom: query.date_from, dateTo: query.date_to },
    );
    return { success: true, data };
  }

  @Get('withdrawals/export')
  @ApiOperation({
    summary:
      'Download the successful (paid) commission withdrawals as an .xlsx file. Filters: method, search, affiliator_id, date_from/date_to, as in GET /withdrawals; status is always paid, and limit/offset are ignored (max 10000 rows, newest first). Built in memory per request, nothing is stored on the server.',
  })
  async exportWithdrawals(
    @Query() query: ListWithdrawalsDto,
  ): Promise<StreamableFile> {
    const result = await this.affiliatesService.findAllWithdrawals({
      // Only successful withdrawals are exported (client request, 2026-11-07).
      statuses: [WithdrawalStatus.PAID],
      method: query.method,
      search: query.search,
      affiliatorId: query.affiliator_id,
      dateFrom: query.date_from,
      dateTo: query.date_to,
      limit: 10000,
      offset: 0,
    });
    return toXlsxFile(
      'withdrawals',
      WITHDRAWAL_EXPORT_COLUMNS,
      result.items.map((withdrawal) => {
        const item = toWithdrawalItem(withdrawal, result.momoUsers);
        return {
          ...item,
          amount: Number(item.amount),
          admin_fee: Number(item.admin_fee),
          net_amount: Number(item.net_amount),
          created_at: toJakartaTime(item.created_at),
          approved_at: toJakartaTime(item.approved_at),
          processed_at: toJakartaTime(item.processed_at),
        };
      }),
    );
  }

  @Get('withdrawals')
  @ApiOperation({
    summary:
      'List commission withdrawal requests. status is a tab: pending, processing (approved), success (paid), failed (failed + rejected). counts = per-tab totals with every other filter applied.',
  })
  async listWithdrawals(@Query() query: ListWithdrawalsDto) {
    const result = await this.affiliatesService.findAllWithdrawals({
      statuses: query.status
        ? WITHDRAWAL_STATUS_FILTERS[query.status]
        : undefined,
      method: query.method,
      search: query.search,
      affiliatorId: query.affiliator_id,
      dateFrom: query.date_from,
      dateTo: query.date_to,
      limit: query.limit ?? 20,
      offset: query.offset ?? 0,
    });
    return {
      success: true,
      data: {
        items: result.items.map((withdrawal) =>
          toWithdrawalItem(withdrawal, result.momoUsers),
        ),
        counts: result.counts,
        total: result.total,
        limit: query.limit ?? 20,
        offset: query.offset ?? 0,
      },
    };
  }

  @Post('withdrawals/:id/approve')
  @ApiOperation({
    summary:
      'Approve a withdrawal request (pending -> approved). Nothing is sent here; use /process afterward. Transfer the funds / send the Momo coins manually, then /process marks it paid.',
  })
  async approveWithdrawal(
    @Param('id') id: string,
    @Req() request: Request & { user: AuthenticatedUser },
  ) {
    const withdrawal = await this.affiliatesService.approveWithdrawal(
      id,
      request.user.id,
    );
    return {
      success: true,
      data: {
        withdrawal_id: withdrawal.id,
        method: withdrawal.method,
        status: withdrawal.status,
        approved_by: withdrawal.approvedBy,
        approved_at: withdrawal.approvedAt,
        processed_at: withdrawal.processedAt,
      },
    };
  }

  @Post('withdrawals/:id/process')
  @ApiOperation({
    summary:
      'Mark an approved withdrawal as paid, once only (409 after). For both bank and momo_coin the admin pays out manually first (bank transfer / MomoLive); nothing is sent from here.',
  })
  async processWithdrawal(
    @Param('id') id: string,
    @Body() dto: ProcessWithdrawalDto,
    @Req() request: Request & { user: AuthenticatedUser },
  ) {
    const withdrawal = await this.affiliatesService.markWithdrawalProcessed(
      id,
      request.user.id,
      dto.notes,
    );
    return {
      success: true,
      data: {
        withdrawal_id: withdrawal.id,
        status: withdrawal.status,
        processed_by: withdrawal.processedBy,
        processed_at: withdrawal.processedAt,
        admin_notes: withdrawal.adminNotes,
      },
    };
  }

  @Post('withdrawals/:id/reject')
  @ApiOperation({
    summary:
      'Reject a withdrawal before it is sent to LinkQu and refund the locked balance',
  })
  async rejectWithdrawal(
    @Param('id') id: string,
    @Req() request: Request & { user: AuthenticatedUser },
  ) {
    const withdrawal = await this.affiliatesService.rejectWithdrawal(
      id,
      request.user.id,
    );
    return {
      success: true,
      data: {
        withdrawal_id: withdrawal.id,
        status: withdrawal.status,
      },
    };
  }

  @Get('transactions/totals')
  @ApiOperation({
    summary:
      "Two customer-paid totals for the superadmin dashboard (sum across all paid transactions) - frontend picks which to display. gross_total is the product/nominal price only; total_with_fee includes LinkQu's real admin fee, i.e. what customers actually paid out of pocket.",
  })
  async getTransactionTotals() {
    const data = await this.transactionsService.getPaidTotals();
    return {
      success: true,
      data: {
        gross_total: data.grossTotal,
        total_with_fee: data.totalWithFee,
      },
    };
  }

  @Get('transactions/export')
  @ApiOperation({
    summary:
      'Download the successful (paid) transactions as an .xlsx file. Filters: transaction_id, date_from/date_to, referral_code (any letter case), target_user_id, amount_min/amount_max, payment_method, as in GET /transactions; status is always paid, and limit/offset are ignored (max 10000 rows, newest first). Transactions only: manual top-ups (MTU-...) are never exported and source is ignored. Built in memory per request, nothing is stored on the server.',
  })
  async exportTransactions(
    @Query() query: ListTransactionsDto,
  ): Promise<StreamableFile> {
    const result = await this.transactionsService.findAll({
      // Only successful transactions are exported (client request, 2026-11-07).
      status: PaymentStatus.PAID,
      transactionId: query.transaction_id,
      paymentMethod: query.payment_method,
      dateFrom: query.date_from,
      dateTo: query.date_to,
      referralCode: query.referral_code,
      targetUserId: query.target_user_id,
      amountMin: query.amount_min,
      amountMax: query.amount_max,
      limit: 10000,
      offset: 0,
    });
    const toNumber = (value: string | null) =>
      value === null ? null : Number(value);
    return toXlsxFile(
      'transactions',
      TRANSACTION_EXPORT_COLUMNS,
      result.items.map((t) => ({
        id: t.id,
        created_at: toJakartaTime(t.createdAt),
        paid_at: toJakartaTime(t.paidAt),
        completed_at: toJakartaTime(t.completedAt),
        product: t.product?.name ?? null,
        coin_amount: toNumber(t.coinAmount),
        target_user_id: t.targetUserId,
        referral_code: t.referralCode,
        gross_amount: toNumber(t.grossAmount),
        customer_discount_amount: toNumber(t.customerDiscountAmount),
        affiliate_commission: toNumber(t.affiliateCommission),
        provider_fee: toNumber(t.providerFee),
        cost_basis: toNumber(t.costBasis),
        payment_status: t.paymentStatus,
        payment_method: t.paymentMethod,
        provider_status: t.providerStatus,
        linkqu_reference: t.linkQuReference,
      })),
    );
  }

  @Get('transactions')
  @ApiOperation({
    summary:
      'Monitor transactions: transactions plus manual top-ups (manual_topups, id MTU-...) in one list, newest first. Each item has source = transaction | manual_topup; filter with source=all (default) | transaction | manual_topup. payment_method=linkqu|manual_qris|manual_transfer|manual_ewallet filters by how it was paid; referral_code matches in any letter case; each item carries paymentMethod. A manual_topup item: targetUserId (momo_user_id), targetUsername, customerName, coinAmount (total_amount), amountSent, paymentStatus (completed->paid, active/paused->pending, cancelled->cancelled), manualTopupStatus (raw status), referralCode, createdBy, createdAt; grossAmount, paymentMethod, product and linkQuReference are null (no rupiah amount). payment_method or amount_min/amount_max leave manual top-ups out. /transactions/totals and /transactions/export cover transactions only.',
  })
  async listTransactions(@Query() query: ListTransactionsDto) {
    const result = await this.transactionsService.findAllWithManualTopups({
      source: query.source,
      status: query.status,
      transactionId: query.transaction_id,
      paymentMethod: query.payment_method,
      dateFrom: query.date_from,
      dateTo: query.date_to,
      referralCode: query.referral_code,
      targetUserId: query.target_user_id,
      amountMin: query.amount_min,
      amountMax: query.amount_max,
      limit: query.limit ?? 20,
      offset: query.offset ?? 0,
    });
    // Live MomoLive lookup per distinct ID on the page; null when it fails.
    const momoUsers = await this.affiliatesService.lookupMomoUsers(
      result.items.map((t) => t.targetUserId),
    );
    return {
      success: true,
      data: {
        items: result.items.map((t) => ({
          ...t,
          targetUsername: momoUsers.get(t.targetUserId)?.username ?? null,
        })),
        total: result.total,
        limit: query.limit ?? 20,
        offset: query.offset ?? 0,
      },
    };
  }

  @Post('transactions/:id/simulate-paid')
  @ApiOperation({
    summary:
      'Testing-only: mark a pending transaction as paid and run the real coin-injection/commission/revenue pipeline, without a real LinkQu payment. Disabled unless ALLOW_PAYMENT_SIMULATION=true is set on the server.',
  })
  @ApiParam({
    name: 'id',
    description: 'The transaction ID, e.g. TRX-20261002-6498',
  })
  async simulatePaidTransaction(@Param('id') id: string) {
    if (this.configService.get<string>('ALLOW_PAYMENT_SIMULATION') !== 'true') {
      throw new ForbiddenException(
        'Payment simulation is disabled on this server (set ALLOW_PAYMENT_SIMULATION=true to enable).',
      );
    }

    await this.topupService.handleInvoicePaid(id);
    return { success: true };
  }

  @Get('contact-messages')
  @ApiOperation({
    summary:
      'List support/partnership messages. search = partial match on name, email, message. counts = per-status totals with search applied.',
  })
  async listContactMessages(@Query() query: ListContactMessagesDto) {
    const result = await this.contactService.findAll({
      status: query.status,
      search: query.search,
      limit: query.limit ?? 20,
      offset: query.offset ?? 0,
    });
    return {
      success: true,
      data: {
        items: result.items,
        counts: result.counts,
        total: result.total,
        limit: query.limit ?? 20,
        offset: query.offset ?? 0,
      },
    };
  }

  @Post('contact-messages/:id/resolve')
  @ApiOperation({ summary: 'Mark a support/partnership message resolved' })
  async resolveContactMessage(@Param('id') id: string) {
    const message = await this.contactService.markResolved(id);
    return { success: true, data: message };
  }

  @Delete('contact-messages/:id')
  @ApiOperation({
    summary:
      'Soft-delete a contact message (hidden from listings, not removed from the database)',
  })
  async deleteContactMessage(@Param('id') id: string) {
    await this.contactService.softDelete(id);
    return { success: true };
  }

  @Get('provider/balance')
  @ApiOperation({
    summary:
      "Check the merchant's remaining coin balance with the Provider Top-Up vendor",
  })
  async getProviderBalance() {
    const balance = await this.providerTopUp.getBalance();
    return { success: true, data: { balance } };
  }

  @Get('provider/coin-sends/chart')
  @ApiOperation({
    summary:
      'Successful coin sends for a chart, split linkqu/manual: per hour when date_from = date_to (default: today, Asia/Jakarta), per day otherwise (max 366 days). Empty buckets are 0.',
  })
  async coinSendChart(@Query() query: CoinSendChartDto) {
    const today = new Date().toLocaleDateString('sv-SE', {
      timeZone: 'Asia/Jakarta',
    });
    const { dateFrom, dateTo } = toDateRange(query) ?? {
      dateFrom: today,
      dateTo: today,
    };
    return {
      success: true,
      data: await this.coinSendGuard.successChart(dateFrom, dateTo),
    };
  }

  @Get('provider/coin-sends')
  @ApiOperation({
    summary:
      'Every coin send to MomoLive, newest first: coin sent, merchant balance before/after (null when unknown or failed), split by channel (linkqu = paid checkout, manual = manual top-up or admin transfer). date_from/date_to as in the chart (inclusive, Asia/Jakarta); omitted = all time. q (1-64 chars, trimmed) = target_user_id starting with q, or ref_id exactly q.',
  })
  async listCoinSends(@Query() query: ListCoinSendsDto) {
    const limit = query.limit ?? 20;
    const offset = query.offset ?? 0;
    const [rows, total] = await this.coinSendGuard.list({
      channel: query.channel,
      status: query.status,
      range: toDateRange(query),
      q: query.q,
      limit,
      offset,
    });
    return {
      success: true,
      data: { items: rows.map(toCoinSendItem), total, limit, offset },
    };
  }

  @Get('provider/coin-sends/:id')
  @ApiOperation({
    summary:
      "One coin send with everything behind it: the list item's fields, the buyer's Momo username, the LinkQu transaction or manual top-up it was for, who triggered it (admin), the referral affiliate with their current upline (admin / super affiliate), and the commission credited for it. Sends from before ref_id existed only have the list fields.",
  })
  async getCoinSend(@Param('id') id: string) {
    // Not a bigint id = no such send (404, not 400 or a Postgres out-of-range 500).
    if (!/^\d{1,18}$/.test(id)) {
      throw new NotFoundException(`Coin send ${id} not found`);
    }
    const { send, detail } = await this.coinSendDetailService.findOne(id);
    return { success: true, data: { ...toCoinSendItem(send), ...detail } };
  }

  @Get('linkqu/balance')
  @ApiOperation({
    summary:
      "Check the merchant's LinkQu account balance - saldo_simpanan is LinkQu's own available/withdrawable balance, saldo_ditahan is pending settlement (see LinkQu's 'Data Saya' page for the same two figures)",
  })
  async getLinkQuBalance() {
    const result = await this.linkQuService.checkBalance();
    return {
      success: result.success,
      data: {
        balance: result.balance,
        saldo_simpanan: result.balance,
        unsettle_amount: result.unsettleAmount,
        saldo_ditahan: result.unsettleAmount,
        unsettle_data: result.unsettleData.map((item) => ({
          transaction_date: item.transactionDate,
          settlement_date: item.settlementDate,
          settlement_amount: item.settlementAmount,
          product_name: item.productName,
        })),
        response_code: result.responseCode,
        response_desc: result.responseDesc,
      },
    };
  }

  @Post('provider/coin-transfer')
  @ApiOperation({
    summary:
      'Manually transfer coins to a player via the Provider Top-Up vendor (support/compensation use only, bypasses payment)',
  })
  async transferProviderCoin(
    @Body() dto: ProviderCoinTransferDto,
    @Req() request: Request & { user: AuthenticatedUser },
  ) {
    this.logger.warn(
      `Manual coin transfer by admin ${request.user.id}: ${dto.coin} coin(s) to target_user_id=${dto.target_user_id} target_zone_id=${dto.target_zone_id ?? 'none'} - reason: ${dto.reason}`,
    );

    const result = await this.providerTopUp.injectCoin({
      productProviderCode: 'ADMIN_MANUAL_TRANSFER',
      targetUserId: dto.target_user_id,
      targetZoneId: dto.target_zone_id,
      coin: dto.coin,
      adminId: request.user.id,
      reason: dto.reason,
    });
    if (result.duplicate) {
      throw new ConflictException(result.response);
    }

    return {
      success: result.success,
      data: {
        target_user_id: dto.target_user_id,
        coin: dto.coin,
        provider_response: result.response,
      },
    };
  }

  @Get('platform/balance')
  @ApiOperation({
    summary:
      "Check the platform's own accumulated revenue balance (sellingPrice - basePrice - commission, credited per paid transaction)",
  })
  async getPlatformBalance() {
    const balance = await this.platformService.getBalance();
    return { success: true, data: { balance } };
  }

  @Post('platform/withdraw')
  @ApiOperation({
    summary:
      "Request a withdrawal from the platform's own revenue balance to the admin payout account on file (set via PATCH /admin/settings)",
  })
  async requestPlatformWithdrawal(
    @Body() dto: PlatformWithdrawDto,
    @Req() request: Request & { user: AuthenticatedUser },
  ) {
    const withdrawal = await this.platformService.requestWithdrawal(
      dto.amount,
      request.user.id,
    );
    return {
      success: true,
      data: {
        withdrawal_id: withdrawal.id,
        amount: withdrawal.amount,
        status: withdrawal.status,
      },
    };
  }

  @Post('platform/withdrawals/:id/approve')
  @ApiOperation({
    summary:
      'Approve a platform withdrawal — triggers a real LinkQu disbursement to the admin payout account',
  })
  async approvePlatformWithdrawal(
    @Param('id') id: string,
    @Req() request: Request & { user: AuthenticatedUser },
  ) {
    const withdrawal = await this.platformService.approveWithdrawal(
      id,
      request.user.id,
    );
    return {
      success: true,
      data: {
        withdrawal_id: withdrawal.id,
        status: withdrawal.status,
        linkqu_disbursement_id: withdrawal.linkQuDisbursementId,
      },
    };
  }

  @Post('platform/withdrawals/:id/reject')
  @ApiOperation({
    summary:
      'Reject a platform withdrawal before it is sent to LinkQu and refund the locked balance',
  })
  async rejectPlatformWithdrawal(
    @Param('id') id: string,
    @Req() request: Request & { user: AuthenticatedUser },
  ) {
    const withdrawal = await this.platformService.rejectWithdrawal(
      id,
      request.user.id,
    );
    return {
      success: true,
      data: {
        withdrawal_id: withdrawal.id,
        status: withdrawal.status,
      },
    };
  }

  @Get('platform/withdrawals')
  @ApiOperation({ summary: 'List platform withdrawal requests' })
  async listPlatformWithdrawals(@Query() query: ListPlatformWithdrawalsDto) {
    const result = await this.platformService.findAllWithdrawals({
      status: query.status,
      limit: query.limit ?? 20,
      offset: query.offset ?? 0,
    });
    return {
      success: true,
      data: {
        items: result.items,
        total: result.total,
        limit: query.limit ?? 20,
        offset: query.offset ?? 0,
      },
    };
  }
}

function toCoinSendItem(send: CoinSend) {
  return {
    id: send.id,
    created_at: send.createdAt,
    channel: MANUAL_COIN_SEND_SOURCES.includes(send.source)
      ? 'manual'
      : 'linkqu',
    source: send.source,
    ref_id: send.refId,
    // LinkQu: TRX id; manual top-up: its MTU id (ref_id minus "#sendId"); admin transfer / pre-ref_id rows: null.
    transaction_id: send.refId?.split('#')[0] ?? null,
    target_user_id: send.targetUserId,
    coin: send.coin,
    status: send.status,
    balance_before:
      send.balanceAfter === null
        ? null
        : (Number(send.balanceAfter) + Number(send.coin)).toFixed(2),
    balance_after: send.balanceAfter,
    admin_id: send.adminId,
    reason: send.reason,
    provider_response: send.providerResponse,
  };
}

/** One withdrawal as GET /admin/withdrawals returns it (also the export's rows). */
function toWithdrawalItem(
  withdrawal: CommissionWithdrawal,
  momoUsers: Map<string, CheckIdResult | null>,
) {
  const momoUser = withdrawal.momoUserId
    ? momoUsers.get(withdrawal.momoUserId)
    : null;
  return {
    id: withdrawal.id,
    affiliator_id: withdrawal.affiliatorId,
    affiliator_name: withdrawal.affiliator?.user?.name ?? null,
    affiliator_email: withdrawal.affiliator?.user?.email ?? null,
    amount: withdrawal.amount,
    admin_fee: withdrawal.adminFee,
    net_amount: withdrawal.netAmount,
    method: withdrawal.method,
    momo_user_id: withdrawal.momoUserId,
    momo_username: momoUser?.username ?? null,
    momo_avatar_url: momoUser?.avatarUrl ?? null,
    coin_amount:
      withdrawal.method === WithdrawalMethod.MOMO_COIN
        ? withdrawal.netAmount
        : null,
    bank_name: withdrawal.bankName,
    account_number: withdrawal.accountNumber,
    account_holder: withdrawal.accountHolder,
    status: withdrawal.status,
    admin_notes: withdrawal.adminNotes,
    approved_by: withdrawal.approvedBy,
    approved_at: withdrawal.approvedAt,
    processed_by: withdrawal.processedBy,
    processed_at: withdrawal.processedAt,
    created_at: withdrawal.createdAt,
  };
}

const WITHDRAWAL_EXPORT_COLUMNS: [string, string][] = [
  ['id', 'Withdrawal ID'],
  ['created_at', 'Created At (WIB)'],
  ['affiliator_id', 'Affiliator ID'],
  ['affiliator_name', 'Affiliator Name'],
  ['affiliator_email', 'Affiliator Email'],
  ['method', 'Method'],
  ['status', 'Status'],
  ['amount', 'Amount'],
  ['admin_fee', 'Admin Fee'],
  ['net_amount', 'Net Amount'],
  ['momo_user_id', 'Momo User ID'],
  ['momo_username', 'Momo Username'],
  ['bank_name', 'Bank'],
  ['account_number', 'Account Number'],
  ['account_holder', 'Account Holder'],
  ['admin_notes', 'Admin Notes'],
  ['approved_at', 'Approved At (WIB)'],
  ['processed_at', 'Processed At (WIB)'],
];

const TRANSACTION_EXPORT_COLUMNS: [string, string][] = [
  ['id', 'Transaction ID'],
  ['created_at', 'Created At (WIB)'],
  ['paid_at', 'Paid At (WIB)'],
  ['completed_at', 'Completed At (WIB)'],
  ['product', 'Product'],
  ['coin_amount', 'Coin Amount'],
  ['target_user_id', 'Target User ID'],
  ['referral_code', 'Referral Code'],
  ['gross_amount', 'Gross Amount'],
  ['customer_discount_amount', 'Customer Discount'],
  ['affiliate_commission', 'Affiliate Commission'],
  ['provider_fee', 'Provider Fee'],
  ['cost_basis', 'Cost Basis'],
  ['payment_status', 'Payment Status'],
  ['payment_method', 'Metode'],
  ['provider_status', 'Provider Status'],
  ['linkqu_reference', 'LinkQu Reference'],
];

function toBonusTierResponse(tier: BonusTier) {
  return {
    id: Number(tier.id),
    min_amount: tier.minAmount,
    max_amount: tier.maxAmount,
    bonus_percent: tier.bonusPercent,
    is_active: tier.isActive,
  };
}
