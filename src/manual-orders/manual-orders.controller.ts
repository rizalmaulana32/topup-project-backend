import { Controller, Get, Param, Query, Req, UseGuards } from '@nestjs/common';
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
}
