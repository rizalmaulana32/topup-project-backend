import { Body, Controller, Get, Put, UseGuards } from '@nestjs/common';
import {
  ApiBadRequestResponse,
  ApiBearerAuth,
  ApiForbiddenResponse,
  ApiOperation,
  ApiTags,
} from '@nestjs/swagger';
import { ActiveAdminGuard } from '../auth/active-admin.guard';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { UserRole } from '../users/entities/user.entity';
import { ApprovalDelegationService } from './approval-delegation.service';
import { ApprovalDelegationDto } from './dto/approval-delegation.dto';

@ApiTags('admin-approval-delegation')
@ApiBearerAuth()
@ApiForbiddenResponse({
  description:
    'Role other than superadmin; or `{ statusCode: 403, code: "ADMIN_INACTIVE", message }`',
})
@Controller('admin/approval-delegation')
@UseGuards(JwtAuthGuard, RolesGuard, ActiveAdminGuard)
@Roles(UserRole.SUPERADMIN)
export class ApprovalDelegationController {
  constructor(private readonly delegation: ApprovalDelegationService) {}

  @Get()
  @ApiOperation({
    summary:
      'Superadmin only. The admin approving manual orders while the superadmin is Off: `{ admin: { profile_id, name, coin_limit } }`; `admin: null` = On (also when the chosen admin was deleted or deactivated).',
  })
  async get() {
    return { success: true, data: await this.delegation.get() };
  }

  @Put()
  @ApiOperation({
    summary:
      'Superadmin only. `admin_profile_id` (required): a profile id from GET /admin/manual-admins turns the superadmin Off and gives approval to that one admin (replacing any other); null turns it On.',
  })
  @ApiBadRequestResponse({
    description:
      '`APPROVAL_ADMIN_INVALID`: unknown, deleted or inactive admin. Or a missing/malformed admin_profile_id.',
  })
  async set(@Body() dto: ApprovalDelegationDto) {
    return {
      success: true,
      data: await this.delegation.set(dto.admin_profile_id),
    };
  }
}
