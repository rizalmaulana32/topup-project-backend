import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Own migration on purpose: a value added with ALTER TYPE ... ADD VALUE
 * cannot be used in the same transaction, and migration:run wraps all
 * pending migrations in one - so no migration may use these values in the
 * same run.
 */
export class AddManualPaymentStatuses1794600100000 implements MigrationInterface {
  name = 'AddManualPaymentStatuses1794600100000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TYPE "public"."transactions_payment_status_enum" ADD VALUE IF NOT EXISTS 'rejected'`,
    );
    await queryRunner.query(
      `ALTER TYPE "public"."transactions_payment_status_enum" ADD VALUE IF NOT EXISTS 'cancelled'`,
    );
  }

  /** Postgres can't drop enum values: rebuild the type. Fails (on purpose) while rows still use them. */
  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TYPE "public"."transactions_payment_status_enum" RENAME TO "transactions_payment_status_enum_old"`,
    );
    await queryRunner.query(
      `CREATE TYPE "public"."transactions_payment_status_enum" AS ENUM('pending', 'paid', 'failed', 'expired')`,
    );
    await queryRunner.query(
      `ALTER TABLE "transactions" ALTER COLUMN "payment_status" DROP DEFAULT`,
    );
    await queryRunner.query(
      `ALTER TABLE "transactions" ALTER COLUMN "payment_status" TYPE "public"."transactions_payment_status_enum" USING "payment_status"::text::"public"."transactions_payment_status_enum"`,
    );
    await queryRunner.query(
      `ALTER TABLE "transactions" ALTER COLUMN "payment_status" SET DEFAULT 'pending'`,
    );
    await queryRunner.query(
      `DROP TYPE "public"."transactions_payment_status_enum_old"`,
    );
  }
}
