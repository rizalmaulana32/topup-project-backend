import { MigrationInterface, QueryRunner } from 'typeorm';

/** Superadmin reset of one admin's coin limit. Existing admins: never reset, so everything sent counts as used. */
export class AddCoinLimitReset1795700000000 implements MigrationInterface {
  name = 'AddCoinLimitReset1795700000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "admin_profiles"
         ADD "coin_sent_at_reset" numeric(14,2) NOT NULL DEFAULT 0,
         ADD "coin_limit_reset_at" TIMESTAMP WITH TIME ZONE`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "admin_profiles"
         DROP COLUMN "coin_limit_reset_at",
         DROP COLUMN "coin_sent_at_reset"`,
    );
  }
}
