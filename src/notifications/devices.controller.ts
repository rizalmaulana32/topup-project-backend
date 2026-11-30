import { Body, Controller, Post, Req, UseGuards } from '@nestjs/common';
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
import { RegisterDeviceDto, UnregisterDeviceDto } from './dto/device-token.dto';
import { NotificationsService } from './notifications.service';

type AdminRequest = Request & { user: AuthenticatedUser };

/** FCM tokens of the admin mobile app, superadmin and admin; the owner is always the caller. Who gets a push is decided when sending (NotificationsService). */
@ApiTags('admin-devices')
@ApiBearerAuth()
@ApiForbiddenResponse({
  description:
    'Role other than superadmin/admin; or `{ statusCode: 403, code: "ADMIN_INACTIVE", message }` when the account is inactive or the admin profile was deleted',
})
@Controller('admin/devices')
@UseGuards(JwtAuthGuard, RolesGuard, ActiveAdminGuard)
@Roles(UserRole.SUPERADMIN, UserRole.ADMIN)
export class DevicesController {
  constructor(private readonly notificationsService: NotificationsService) {}

  @Post()
  @ApiOperation({
    summary:
      'Register this phone for manual-order push notifications. A token registered to another account moves to the caller.',
  })
  async register(@Body() dto: RegisterDeviceDto, @Req() request: AdminRequest) {
    await this.notificationsService.registerDevice(
      request.user.id,
      dto.token,
      dto.platform,
    );
    return { success: true, data: { registered: true } };
  }

  @Post('unregister')
  @ApiOperation({
    summary:
      'Stop push notifications to this phone (on logout). Idempotent: an unknown token still returns unregistered: true.',
  })
  async unregister(
    @Body() dto: UnregisterDeviceDto,
    @Req() request: AdminRequest,
  ) {
    await this.notificationsService.unregisterDevice(
      request.user.id,
      dto.token,
    );
    return { success: true, data: { unregistered: true } };
  }
}
