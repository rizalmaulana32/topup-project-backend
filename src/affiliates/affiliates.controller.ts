import {
  Body,
  Controller,
  Get,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { ClientIpThrottlerGuard } from '../common/client-ip-throttler.guard';
import { Request } from 'express';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { AuthenticatedUser } from '../auth/types/jwt-payload';
import { UserRole } from '../users/entities/user.entity';
import { AffiliatesService } from './affiliates.service';
import { CheckEmailDto } from './dto/check-email.dto';
import { CheckReferralCodeDto } from './dto/check-referral-code.dto';
import { ListHistoryDto, toHistoryFilter } from './dto/list-history.dto';
import { RegisterAffiliateDto } from './dto/register-affiliate.dto';
import { UpdateBankDetailsDto } from './dto/update-bank-details.dto';
import { WithdrawDto } from './dto/withdraw.dto';
import { WithdrawalMethod } from './entities/commission-withdrawal.entity';

@ApiTags('affiliate')
@Controller('affiliate')
export class AffiliatesController {
  constructor(private readonly affiliatesService: AffiliatesService) {}

  @Post('register')
  @ApiOperation({
    summary: 'Sign up as an affiliate (starts pending approval)',
  })
  async register(@Body() dto: RegisterAffiliateDto) {
    const data = await this.affiliatesService.register(dto);
    return { success: true, data };
  }

  @Get('check-email')
  @UseGuards(ClientIpThrottlerGuard)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @ApiOperation({
    summary:
      'Check whether an email is already registered, before filling out the full registration form',
  })
  async checkEmail(@Query() query: CheckEmailDto) {
    const registered = await this.affiliatesService.isEmailRegistered(
      query.email,
    );
    return { success: true, data: { registered } };
  }

  @Get('check-referral-code')
  @UseGuards(ClientIpThrottlerGuard)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @ApiOperation({
    summary:
      'Check the optional registration referral code (admin or super affiliate) before submitting POST /affiliate/register',
  })
  async checkReferralCode(@Query() query: CheckReferralCodeDto) {
    const data = await this.affiliatesService.checkRegistrationReferralCode(
      query.code,
    );
    return { success: true, data };
  }

  @Get('dashboard')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.AFFILIATOR)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Referral stats, commission balance, and commission history',
  })
  async dashboard(@Req() request: Request & { user: AuthenticatedUser }) {
    const data = await this.affiliatesService.getDashboard(request.user.id);
    return { success: true, data };
  }

  @Get('transactions')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.AFFILIATOR)
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      'One page of own referred transactions (gateway + manual orders + manual sends), same items as dashboard referred_transactions. Filters: search, status, source, date_from/date_to, weekday, amount_min/amount_max.',
  })
  async transactions(
    @Req() request: Request & { user: AuthenticatedUser },
    @Query() query: ListHistoryDto,
  ) {
    const profile = await this.affiliatesService.findActiveProfileForUser(
      request.user.id,
    );
    const data = await this.affiliatesService.listReferredTransactions(
      profile,
      { ...toHistoryFilter(query), type: undefined },
    );
    return { success: true, data };
  }

  @Get('commissions')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.AFFILIATOR)
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      'One page of own commission history, same items as dashboard commission_history. Filters: search, type, date_from/date_to, weekday, amount_min/amount_max.',
  })
  async commissions(
    @Req() request: Request & { user: AuthenticatedUser },
    @Query() query: ListHistoryDto,
  ) {
    const profile = await this.affiliatesService.findActiveProfileForUser(
      request.user.id,
    );
    const data = await this.affiliatesService.listCommissionHistory(profile, {
      ...toHistoryFilter(query),
      status: undefined,
      source: undefined,
    });
    return { success: true, data };
  }

  @Patch('bank-details')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.AFFILIATOR)
  @ApiBearerAuth()
  @ApiOperation({
    summary: 'Add or update your own payout bank details',
  })
  async updateBankDetails(
    @Body() dto: UpdateBankDetailsDto,
    @Req() request: Request & { user: AuthenticatedUser },
  ) {
    const profile = await this.affiliatesService.updateBankDetails(
      request.user.id,
      {
        bankName: dto.bank_name,
        accountNumber: dto.account_number,
        accountHolder: dto.account_holder,
        phoneNumber: dto.phone_number,
      },
    );
    return {
      success: true,
      data: {
        bank_name: profile.bankName,
        account_number: profile.accountNumber,
        account_holder: profile.accountHolder,
        phone_number: profile.phoneNumber,
      },
    };
  }

  @Post('withdraw')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.AFFILIATOR)
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      'Request a commission payout - method bank (default, manual transfer) or momo_coin (coins sent to momo_user_id on approval, 1 coin = Rp1 of net_amount)',
  })
  async withdraw(
    @Body() dto: WithdrawDto,
    @Req() request: Request & { user: AuthenticatedUser },
  ) {
    const withdrawal = await this.affiliatesService.requestWithdrawal(
      request.user.id,
      dto.amount,
      {
        method: dto.method ?? WithdrawalMethod.BANK,
        momoUserId: dto.momo_user_id,
      },
    );
    return {
      success: true,
      data: {
        withdrawal_id: withdrawal.id,
        method: withdrawal.method,
        momo_user_id: withdrawal.momoUserId,
        amount: withdrawal.amount,
        admin_fee: withdrawal.adminFee,
        net_amount: withdrawal.netAmount,
        status: withdrawal.status,
        message:
          'Pengajuan penarikan berhasil dibuat. Menunggu konfirmasi Superadmin.',
      },
    };
  }
}
