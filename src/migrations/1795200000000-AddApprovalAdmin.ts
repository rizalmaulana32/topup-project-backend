import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * NULL = superadmin On (only superadmins approve manual orders). Set =
 * superadmin Off: this one admin approves them within their coin_limit.
 * ON DELETE SET NULL: losing the profile row turns approval back On.
 */
export class AddApprovalAdmin1795200000000 implements MigrationInterface {
  name = 'AddApprovalAdmin1795200000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "platform_settings"
         ADD "approval_admin_profile_id" bigint,
         ADD CONSTRAINT "FK_platform_settings_approval_admin_profile_id"
           FOREIGN KEY ("approval_admin_profile_id") REFERENCES "admin_profiles"("id") ON DELETE SET NULL`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "platform_settings"
         DROP CONSTRAINT "FK_platform_settings_approval_admin_profile_id",
         DROP COLUMN "approval_admin_profile_id"`,
    );
  }
}
