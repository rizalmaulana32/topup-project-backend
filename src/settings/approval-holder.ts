import { EntityManager } from 'typeorm';

/** The admin approving manual orders while the superadmin is Off. */
export interface ApprovalHolder {
  profile_id: string;
  user_id: string;
  name: string;
  coin_limit: string;
}

/** Admins who may hold approval: active role admin, profile not deleted. `ap` + `u`; append AND / ON as needed. */
export const APPROVAL_ADMIN_SQL = `admin_profiles ap JOIN users u ON u.id = ap.user_id
  WHERE ap.deleted_at IS NULL AND u.role = 'admin' AND u.status = 'active'`;

/**
 * 0 or 1 row. The only definition of who holds approval: no row means On,
 * including when the chosen admin was deleted or deactivated since.
 */
export const APPROVAL_HOLDER_SQL = `SELECT ap.id AS profile_id, u.id AS user_id, u.name, ap.coin_limit
  FROM ${APPROVAL_ADMIN_SQL}
  AND ap.id = (SELECT approval_admin_profile_id FROM platform_settings WHERE id = 1)`;

/** null = On: only superadmins approve. */
export async function findApprovalHolder(
  manager: EntityManager,
): Promise<ApprovalHolder | null> {
  const [holder] = await manager.query<ApprovalHolder[]>(APPROVAL_HOLDER_SQL);
  return holder ?? null;
}
