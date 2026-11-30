import {
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
} from '@nestjs/common';
import { Request } from 'express';
import { DataSource, EntityManager } from 'typeorm';
import { AuthenticatedUser } from '../auth/types/jwt-payload';
import { codedError } from '../common/coded-error.util';
import { findApprovalHolder } from '../settings/approval-holder';
import { UserRole } from '../users/entities/user.entity';

const notDelegated = (): HttpException =>
  codedError(
    HttpStatus.FORBIDDEN,
    'APPROVAL_NOT_DELEGATED',
    'Manual order approval is not delegated to this admin',
  );

/** Superadmins always pass; an admin only while holding approval. */
export async function assertMayApprove(
  manager: EntityManager,
  user: AuthenticatedUser,
): Promise<void> {
  if (user.role === UserRole.SUPERADMIN) return;
  const holder = await findApprovalHolder(manager);
  if (holder?.user_id !== user.id) throw notDelegated();
}

/**
 * assertMayApprove inside the transaction that claims the order. FOR SHARE
 * makes a concurrent PUT /admin/approval-delegation wait for it, so an admin
 * who has just been replaced can't still claim. A separate statement: the
 * holder is read after the lock, from a snapshot that includes that PUT.
 */
export async function lockMayApprove(
  manager: EntityManager,
  user: AuthenticatedUser,
): Promise<void> {
  if (user.role === UserRole.SUPERADMIN) return;
  await manager.query(`SELECT 1 FROM platform_settings WHERE id = 1 FOR SHARE`);
  await assertMayApprove(manager, user);
}

/** Who holds approval is read from the DB on every request. Use after ActiveAdminGuard. */
@Injectable()
export class ApprovalHolderGuard implements CanActivate {
  constructor(private readonly dataSource: DataSource) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const { user } = context
      .switchToHttp()
      .getRequest<Request & { user: AuthenticatedUser }>();
    await assertMayApprove(this.dataSource.manager, user);
    return true;
  }
}
