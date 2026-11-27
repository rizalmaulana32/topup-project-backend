import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Manual orders are approved by superadmins only (owner, 2026-11-28), so
 * only they get the push: drop every other user's FCM token. The admin app
 * can't register new ones (POST /admin/devices is superadmin-only).
 */
export class DropNonSuperadminDeviceTokens1794800000000 implements MigrationInterface {
  name = 'DropNonSuperadminDeviceTokens1794800000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DELETE FROM "device_tokens" dt USING "users" u WHERE u.id = dt.user_id AND u.role <> 'superadmin'`,
    );
  }

  /** The tokens are gone; a phone registers again on its next login. */
  public async down(): Promise<void> {}
}
