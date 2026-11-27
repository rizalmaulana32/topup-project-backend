import { MigrationInterface, QueryRunner } from 'typeorm';

/** Manual (QRIS statis / transfer bank) orders live in transactions. New payment_status values are in the next migration. */
export class AddManualOrderColumns1794600000000 implements MigrationInterface {
  name = 'AddManualOrderColumns1794600000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TYPE "public"."transactions_payment_method_enum" AS ENUM('linkqu', 'manual_qris', 'manual_transfer')`,
    );
    await queryRunner.query(
      `ALTER TABLE "transactions" ADD "payment_method" "public"."transactions_payment_method_enum" NOT NULL DEFAULT 'linkqu', ADD "unique_code" integer, ADD "payment_token_hash" character varying, ADD "customer_confirmed_at" TIMESTAMP WITH TIME ZONE, ADD "handled_by" bigint, ADD "handled_at" TIMESTAMP WITH TIME ZONE, ADD "reject_reason" character varying(200)`,
    );
    await queryRunner.query(
      `ALTER TABLE "transactions" ADD CONSTRAINT "FK_transactions_handled_by" FOREIGN KEY ("handled_by") REFERENCES "users"("id") ON DELETE NO ACTION ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `ALTER TABLE "platform_settings" ADD "manual_bank_accounts" jsonb NOT NULL DEFAULT '[]'`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "platform_settings" DROP COLUMN "manual_bank_accounts"`,
    );
    await queryRunner.query(
      `ALTER TABLE "transactions" DROP CONSTRAINT "FK_transactions_handled_by"`,
    );
    await queryRunner.query(
      `ALTER TABLE "transactions" DROP COLUMN "reject_reason", DROP COLUMN "handled_at", DROP COLUMN "handled_by", DROP COLUMN "customer_confirmed_at", DROP COLUMN "payment_token_hash", DROP COLUMN "unique_code", DROP COLUMN "payment_method"`,
    );
    await queryRunner.query(
      `DROP TYPE "public"."transactions_payment_method_enum"`,
    );
  }
}
