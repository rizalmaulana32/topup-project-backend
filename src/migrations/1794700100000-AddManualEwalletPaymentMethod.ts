import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Own migration, like AddManualPaymentStatuses: a value added with ALTER
 * TYPE ... ADD VALUE can't be used in the same transaction, and
 * migration:run wraps every pending migration in one.
 */
export class AddManualEwalletPaymentMethod1794700100000 implements MigrationInterface {
  name = 'AddManualEwalletPaymentMethod1794700100000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TYPE "public"."transactions_payment_method_enum" ADD VALUE IF NOT EXISTS 'manual_ewallet'`,
    );
  }

  /** Postgres can't drop an enum value: rebuild the type. Fails (on purpose) while rows still use it. */
  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TYPE "public"."transactions_payment_method_enum" RENAME TO "transactions_payment_method_enum_old"`,
    );
    await queryRunner.query(
      `CREATE TYPE "public"."transactions_payment_method_enum" AS ENUM('linkqu', 'manual_qris', 'manual_transfer')`,
    );
    await queryRunner.query(
      `ALTER TABLE "transactions" ALTER COLUMN "payment_method" DROP DEFAULT`,
    );
    await queryRunner.query(
      `ALTER TABLE "transactions" ALTER COLUMN "payment_method" TYPE "public"."transactions_payment_method_enum" USING "payment_method"::text::"public"."transactions_payment_method_enum"`,
    );
    await queryRunner.query(
      `ALTER TABLE "transactions" ALTER COLUMN "payment_method" SET DEFAULT 'linkqu'`,
    );
    await queryRunner.query(
      `DROP TYPE "public"."transactions_payment_method_enum_old"`,
    );
  }
}
