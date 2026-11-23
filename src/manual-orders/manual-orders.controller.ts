import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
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
import { ListManualOrdersDto } from './dto/list-manual-orders.dto';
import { RejectManualOrderDto } from './dto/reject-manual-order.dto';
import { ManualOrdersService } from './manual-orders.service';

type AdminRequest = Request & { user: AuthenticatedUser };

/** Order Manual for web and the admin app; the same rules for admin and superadmin. */
@ApiTags('admin-manual-orders')
@ApiBearerAuth()
@ApiForbiddenResponse({
  description:
    '`{ statusCode: 403, code: "ADMIN_INACTIVE", message }` when the user is inactive or the admin profile was deleted',
})
@Controller('admin/manual-orders')
@UseGuards(JwtAuthGuard, RolesGuard, ActiveAdminGuard)
@Roles(UserRole.SUPERADMIN, UserRole.ADMIN)
export class ManualOrdersController {
  constructor(private readonly manualOrdersService: ManualOrdersService) {}

  @Get()
  @ApiOperation({
    summary:
      'Manual orders of one tab (awaiting_confirmation oldest confirmation first, others newest first) plus counts for all five tabs. mine=true: only orders the caller handled, counts too.',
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
      'One manual order. 404 for a LinkQu transaction or a cancelled order.',
  })
  async findOne(@Param('id') id: string) {
    const data = await this.manualOrdersService.findOne(id);
    return { success: true, data };
  }

  @Post(':id/approve')
  @ApiOperation({
    summary:
      'Approve: sends coin_amount to the Momo ID, credits referral commission like a LinkQu payment, and (role admin) takes coin_amount off coin_limit. Pending (confirmed or not) or expired < 24 h. 409 ORDER_ALREADY_HANDLED / ORDER_NOT_APPROVABLE / DUPLICATE_COIN_SEND, 400 INSUFFICIENT_COIN_LIMIT, 502 COIN_SEND_REJECTED (order restored, retry allowed) / COIN_SEND_UNKNOWN (stays paid; check Riwayat Kirim Koin).',
  })
  async approve(@Param('id') id: string, @Req() request: AdminRequest) {
    const data = await this.manualOrdersService.approve(id, request.user);
    return { success: true, data };
  }

  @Post(':id/reject')
  @ApiOperation({
    summary:
      'Reject, with an optional reason (max 200 chars, shown to the customer). 409 ORDER_ALREADY_HANDLED / ORDER_NOT_REJECTABLE.',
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
