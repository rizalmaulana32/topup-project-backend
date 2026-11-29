import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Bank rows the provider migration could not match keep their typed name as
 * Bank Lainnya (provider "other") instead of waiting for a provider on edit.
 */
export class UnmatchedBanksToOtherProvider1795100000000 implements MigrationInterface {
  name = 'UnmatchedBanksToOtherProvider1795100000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `UPDATE "manual_payment_methods" SET "provider" = 'other' WHERE "type" = 'bank' AND "provider" IS NULL`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `UPDATE "manual_payment_methods" SET "provider" = NULL WHERE "provider" = 'other'`,
    );
  }
}
