import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { UserRole, UserStatus } from '../users/entities/user.entity';
import { ActiveAdminGuard } from './active-admin.guard';

describe('ActiveAdminGuard', () => {
  const run = async (rows: unknown[]) => {
    const query = jest.fn().mockResolvedValue(rows);
    const guard = new ActiveAdminGuard({ query } as unknown as DataSource);
    const context = {
      switchToHttp: () => ({
        getRequest: () => ({ user: { id: '12', role: UserRole.ADMIN } }),
      }),
    } as ExecutionContext;
    const result = await guard.canActivate(context).catch((e: unknown) => e);
    return { result, query };
  };

  it.each([
    ['active admin with profile', UserRole.ADMIN, UserStatus.ACTIVE, true],
    ['active superadmin', UserRole.SUPERADMIN, UserStatus.ACTIVE, false],
  ])('lets %s through', async (_, role, status, has_profile) => {
    const { result, query } = await run([{ role, status, has_profile }]);
    expect(result).toBe(true);
    const [[, params]] = query.mock.calls as [[string, string[]]];
    expect(params).toEqual(['12']);
  });

  it.each([
    [
      'deleted admin',
      [
        {
          role: UserRole.ADMIN,
          status: UserStatus.INACTIVE,
          has_profile: false,
        },
      ],
    ],
    [
      'admin whose profile is gone',
      [{ role: UserRole.ADMIN, status: UserStatus.ACTIVE, has_profile: false }],
    ],
    [
      'inactive superadmin',
      [
        {
          role: UserRole.SUPERADMIN,
          status: UserStatus.INACTIVE,
          has_profile: false,
        },
      ],
    ],
    ['missing user', []],
  ])('rejects %s with 403 ADMIN_INACTIVE', async (_, rows) => {
    const { result } = await run(rows);
    expect(result).toBeInstanceOf(ForbiddenException);
    const error = result as ForbiddenException;
    expect(error.getStatus()).toBe(403);
    const body = error.getResponse() as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(['code', 'message', 'statusCode']);
    expect(body).toMatchObject({ statusCode: 403, code: 'ADMIN_INACTIVE' });
    expect(typeof body.message).toBe('string');
  });
});
