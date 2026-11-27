import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { Request } from 'express';
import { DataSource } from 'typeorm';
import { UserRole, UserStatus } from '../users/entities/user.entity';
import { AuthenticatedUser } from './types/jwt-payload';

/** users row joined with its live (not soft-deleted) admin_profiles row. */
export interface AdminAccountRow {
  role: UserRole;
  status: UserStatus;
  has_profile: boolean;
}

/** Active superadmin, or active admin whose admin profile has not been deleted. */
export const isActiveAdmin = (row: AdminAccountRow): boolean =>
  row.status === UserStatus.ACTIVE &&
  (row.role === UserRole.SUPERADMIN ||
    (row.role === UserRole.ADMIN && row.has_profile));

/** `users u` + live admin profile `ap`; append a WHERE / JOIN as needed. */
export const ADMIN_ACCOUNT_SQL = `u.role, u.status, ap.id IS NOT NULL AS has_profile
  FROM users u
  LEFT JOIN admin_profiles ap ON ap.user_id = u.id AND ap.deleted_at IS NULL`;

/**
 * Access tokens stay valid for 15 minutes after an admin is deleted or
 * deactivated, so admin-app endpoints re-check the account on every call.
 * Use after JwtAuthGuard + RolesGuard.
 */
@Injectable()
export class ActiveAdminGuard implements CanActivate {
  constructor(private readonly dataSource: DataSource) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const { user } = context
      .switchToHttp()
      .getRequest<Request & { user: AuthenticatedUser }>();
    const [row] = await this.dataSource.query<AdminAccountRow[]>(
      `SELECT ${ADMIN_ACCOUNT_SQL} WHERE u.id = $1`,
      [user.id],
    );
    if (!row || !isActiveAdmin(row)) {
      throw new ForbiddenException({
        statusCode: 403,
        code: 'ADMIN_INACTIVE',
        message: 'This admin account is inactive or has been removed',
      });
    }
    return true;
  }
}
