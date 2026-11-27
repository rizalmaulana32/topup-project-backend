import { MigrationInterface, QueryRunner } from 'typeorm';

const imageUrl = (alias: string) =>
  `'/api/v1/topup/manual-payment-methods/' || ${alias}.id || '/image?v=' || floor(extract(epoch from ${alias}.updated_at) * 1000)::bigint`;

/**
 * Manual payment methods become rows (qris / bank / ewallet, CRUD by the
 * superadmin) instead of platform_settings.manual_bank_accounts + one QRIS
 * image; payment_mode picks LinkQu or manual. Existing bank accounts and the
 * QRIS image move into rows, and old manual orders get a snapshot when it is
 * unambiguous. manual_ewallet is added in the next migration.
 */
export class AddManualPaymentMethods1794700000000 implements MigrationInterface {
  name = 'AddManualPaymentMethods1794700000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TYPE "public"."manual_payment_methods_type_enum" AS ENUM('qris', 'bank', 'ewallet')`,
    );
    await queryRunner.query(
      `CREATE TABLE "manual_payment_methods" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "type" "public"."manual_payment_methods_type_enum" NOT NULL,
        "name" character varying(50) NOT NULL,
        "account_number" character varying(30),
        "account_holder" character varying(100),
        "image" bytea,
        "image_mime_type" character varying,
        "is_active" boolean NOT NULL DEFAULT false,
        "sort_order" integer NOT NULL DEFAULT 0,
        "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
        "deleted_at" TIMESTAMP WITH TIME ZONE,
        CONSTRAINT "PK_manual_payment_methods" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(
      `CREATE TYPE "public"."platform_settings_payment_mode_enum" AS ENUM('linkqu', 'manual')`,
    );
    await queryRunner.query(
      `ALTER TABLE "platform_settings" ADD "payment_mode" "public"."platform_settings_payment_mode_enum" NOT NULL DEFAULT 'linkqu'`,
    );
    await queryRunner.query(
      `ALTER TABLE "transactions" ADD "manual_payment_method_id" uuid, ADD "manual_payment_snapshot" jsonb`,
    );
    await queryRunner.query(
      `ALTER TABLE "transactions" ADD CONSTRAINT "FK_transactions_manual_payment_method" FOREIGN KEY ("manual_payment_method_id") REFERENCES "manual_payment_methods"("id") ON DELETE NO ACTION ON UPDATE NO ACTION`,
    );

    // QRIS first (it was the first option on the page), then the banks in their order.
    await queryRunner.query(
      `INSERT INTO "manual_payment_methods" ("type", "name", "image", "image_mime_type", "is_active", "sort_order")
       SELECT 'qris', 'QRIS', s.manual_qris_image, s.manual_qris_mime_type, s.manual_qris_enabled, 0
       FROM "platform_settings" s
       WHERE s.manual_qris_image IS NOT NULL AND s.manual_qris_mime_type IS NOT NULL`,
    );
    await queryRunner.query(
      `INSERT INTO "manual_payment_methods" ("type", "name", "account_number", "account_holder", "is_active", "sort_order")
       SELECT 'bank', left(a.value->>'bank_name', 50), left(a.value->>'account_number', 30), left(a.value->>'account_holder', 100), true, a.ord::int
       FROM "platform_settings" s, jsonb_array_elements(s.manual_bank_accounts) WITH ORDINALITY AS a(value, ord)`,
    );

    // Old orders only know qris vs transfer: QRIS has at most one row; a
    // transfer is only attributable when there was exactly one bank.
    await queryRunner.query(
      `UPDATE "transactions" t SET
         "manual_payment_method_id" = m.id,
         "manual_payment_snapshot" = jsonb_build_object(
           'method_id', m.id, 'type', m.type, 'name', m.name,
           'account_number', m.account_number, 'account_holder', m.account_holder,
           'image_url', CASE WHEN m.image_mime_type IS NULL THEN NULL ELSE ${imageUrl('m')} END)
       FROM "manual_payment_methods" m
       WHERE (t.payment_method = 'manual_qris' AND m.type = 'qris')
          OR (t.payment_method = 'manual_transfer' AND m.type = 'bank'
              AND (SELECT count(*) FROM "manual_payment_methods" WHERE type = 'bank') = 1)`,
    );

    await queryRunner.query(
      `ALTER TABLE "platform_settings" DROP COLUMN "manual_bank_accounts", DROP COLUMN "manual_qris_image", DROP COLUMN "manual_qris_mime_type", DROP COLUMN "manual_qris_enabled"`,
    );
  }

  /** Puts back the old columns from the rows (not deleted; the first QRIS that has an image). */
  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "platform_settings" ADD "manual_qris_image" bytea, ADD "manual_qris_mime_type" character varying, ADD "manual_qris_enabled" boolean NOT NULL DEFAULT false, ADD "manual_bank_accounts" jsonb NOT NULL DEFAULT '[]'`,
    );
    await queryRunner.query(
      `UPDATE "platform_settings" SET "manual_bank_accounts" = COALESCE((
         SELECT jsonb_agg(jsonb_build_object('bank_name', m.name, 'account_number', m.account_number, 'account_holder', m.account_holder) ORDER BY m.sort_order, m.created_at)
         FROM "manual_payment_methods" m
         WHERE m.type = 'bank' AND m.deleted_at IS NULL AND m.is_active), '[]')`,
    );
    await queryRunner.query(
      `UPDATE "platform_settings" s SET
         "manual_qris_image" = q.image,
         "manual_qris_mime_type" = q.image_mime_type,
         "manual_qris_enabled" = q.is_active
       FROM (
         SELECT image, image_mime_type, is_active FROM "manual_payment_methods"
         WHERE type = 'qris' AND deleted_at IS NULL AND image IS NOT NULL
         ORDER BY is_active DESC, sort_order, created_at LIMIT 1) q`,
    );
    await queryRunner.query(
      `ALTER TABLE "transactions" DROP CONSTRAINT "FK_transactions_manual_payment_method"`,
    );
    await queryRunner.query(
      `ALTER TABLE "transactions" DROP COLUMN "manual_payment_snapshot", DROP COLUMN "manual_payment_method_id"`,
    );
    await queryRunner.query(
      `ALTER TABLE "platform_settings" DROP COLUMN "payment_mode"`,
    );
    await queryRunner.query(
      `DROP TYPE "public"."platform_settings_payment_mode_enum"`,
    );
    await queryRunner.query(`DROP TABLE "manual_payment_methods"`);
    await queryRunner.query(
      `DROP TYPE "public"."manual_payment_methods_type_enum"`,
    );
  }
}
