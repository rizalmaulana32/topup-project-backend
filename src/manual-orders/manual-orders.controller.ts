import {
  Body,
  Controller,
  Get,
  Header,
  Param,
  Post,
  Query,
  Req,
  StreamableFile,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiBody,
  ApiForbiddenResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { Request } from 'express';
import { ActiveAdminGuard } from '../auth/active-admin.guard';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { AuthenticatedUser } from '../auth/types/jwt-payload';
import { UserRole } from '../users/entities/user.entity';
import { ApprovalHolderGuard } from './approval-holder.guard';
import { ApproveManualOrderDto } from './dto/approve-manual-order.dto';
import { ApprovePreviewDto } from './dto/approve-preview.dto';
import { ListManualOrdersDto } from './dto/list-manual-orders.dto';
import { RejectManualOrderDto } from './dto/reject-manual-order.dto';
import { ManualOrdersService } from './manual-orders.service';

type AdminRequest = Request & { user: AuthenticatedUser };

/** Order Manual for web and the admin app: superadmins, and the admin they delegated approval to while Off. */
@ApiTags('admin-manual-orders')
@ApiBearerAuth()
@ApiForbiddenResponse({
  description:
    '`{ statusCode: 403, code, message }`: `APPROVAL_NOT_DELEGATED` for an admin who does not hold approval right now, `ADMIN_INACTIVE` when the account is inactive or the admin profile was deleted. Other roles: 403.',
})
@Controller('admin/manual-orders')
@UseGuards(JwtAuthGuard, RolesGuard, ActiveAdminGuard, ApprovalHolderGuard)
@Roles(UserRole.SUPERADMIN, UserRole.ADMIN)
export class ManualOrdersController {
  constructor(private readonly manualOrdersService: ManualOrdersService) {}

  @Get()
  @ApiOperation({
    summary:
      'Manual orders of one tab (awaiting_confirmation oldest confirmation first, others newest first) plus counts for all five tabs. mine=true: only orders the caller handled, counts too. Items are as in GET :id (unique_code_waived, payment_proof included).',
  })
  async list(
    @Query() query: ListManualOrdersDto,
    @Req() request: AdminRequest,
  ) {
    const data = await this.manualOrdersService.list({
      ...query,
      userId: request.user.id,
    });
    return { success: true, data };
  }

  @Get(':id')
  @ApiOperation({
    summary:
      'One manual order. 404 for a LinkQu transaction or a cancelled order. unique_code_waived: ordered without a unique code. payment_proof: null (never uploaded) or { uploaded_at, delete_at (next Sunday 23:59 WIB after uploaded_at, when the weekly purge removes it), deleted_at (set once purged), available (image can be fetched from GET :id/payment-proof) }.',
  })
  async findOne(@Param('id') id: string) {
    const data = await this.manualOrdersService.findOne(id);
    return { success: true, data };
  }

  @Get(':id/payment-proof')
  @Header('X-Content-Type-Options', 'nosniff')
  @Header('Cache-Control', 'private, no-store')
  @ApiOperation({
    summary:
      "The customer's payment proof image (JPEG/PNG/WebP, as uploaded). 404 when none was uploaded, it was purged (every Sunday 23:59 WIB, see payment_proof.delete_at), or the order is LinkQu/cancelled.",
  })
  async paymentProof(@Param('id') id: string): Promise<StreamableFile> {
    const { image, mime } = await this.manualOrdersService.paymentProof(id);
    return new StreamableFile(image, { type: mime });
  }

  @Get(':id/approve-preview')
  @ApiOperation({
    summary:
      'What approving for received_amount (whole Rupiah, 1 to 2x gross_amount) would send, with the current bonus tiers and margin: `{ order_amount, received_amount, difference, coin_amount, bonus_coin, unique_code_dropped }`, money as decimal strings. Changes nothing. received_amount = gross_amount returns the order as it is. Also for rejected orders. 400 INVALID_RECEIVED_AMOUNT, 409 ORDER_ALREADY_HANDLED, 404 as in approve.',
  })
  async previewApprove(
    @Param('id') id: string,
    @Query() query: ApprovePreviewDto,
  ) {
    const data = await this.manualOrdersService.previewApprove(
      id,
      query.received_amount,
    );
    return { success: true, data };
  }

  @Post(':id/approve')
  @ApiOperation({
    summary:
      'Approve: sends coin_amount to the Momo ID and credits referral commission like a LinkQu payment. The delegated admin also pays coin_amount from coin_limit (given back when the provider refuses, kept when the outcome is unknown); a superadmin has no limit. No age limit: pending (confirmed or not) or expired; with `override_rejection: true` also a rejected order (can_approve_rejected), which goes back to rejected when the provider refuses. The body is optional. `received_amount` + `expected_coin_amount` (coin_amount of approve-preview; both or neither) approve for what was really transferred: gross_amount, coin, bonus and commission follow it, the unique code is dropped, and amount_adjustment keeps the old values (all restored when the provider refuses). 400 for a non-boolean override_rejection, 400 INVALID_RECEIVED_AMOUNT (not whole, < 1, > 2x gross_amount, no coin, or only one of the two), 409 AMOUNT_CHANGED (the coin is no longer expected_coin_amount; nothing changed), 400 INSUFFICIENT_COIN_LIMIT with `data: { coin_limit, needed }`, 409 ORDER_ALREADY_HANDLED (paid, or rejected without override_rejection) / ORDER_NOT_APPROVABLE (it changed meanwhile) / DUPLICATE_COIN_SEND, 502 COIN_SEND_REJECTED (order restored, retry allowed) / COIN_SEND_UNKNOWN (stays paid; check Riwayat Kirim Koin).',
  })
  @ApiBody({ type: ApproveManualOrderDto, required: false })
  async approve(
    @Param('id') id: string,
    // Not `| undefined`: a union type makes ValidationPipe skip the DTO.
    @Body() dto: ApproveManualOrderDto,
    @Req() request: AdminRequest,
  ) {
    const data = await this.manualOrdersService.approve(id, request.user, {
      overrideRejection: dto.override_rejection,
      receivedAmount: dto.received_amount,
      expectedCoinAmount: dto.expected_coin_amount,
    });
    return { success: true, data };
  }

  @Post(':id/reject')
  @ApiOperation({
    summary:
      'Reject (no coin_limit needed), with an optional reason (max 200 chars, shown to the customer). 409 ORDER_ALREADY_HANDLED / ORDER_NOT_REJECTABLE.',
  })
  async reject(
    @Param('id') id: string,
    @Body() dto: RejectManualOrderDto,
    @Req() request: AdminRequest,
  ) {
    const data = await this.manualOrdersService.reject(
      id,
      request.user,
      dto.reason,
    );
    return { success: true, data };
  }
}
