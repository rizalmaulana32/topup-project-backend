import { MigrationInterface, QueryRunner } from 'typeorm';
import {
  matchProviderByName,
  ProviderType,
} from '../settings/payment-providers';

/**
 * bank/ewallet methods pick a provider from the catalog instead of a typed
 * name. Existing rows whose name matches an alias get it (and the catalog
 * name); the rest stay null and keep working until the superadmin edits them.
 */
export class AddManualPaymentMethodProvider1794900000000 implements MigrationInterface {
  name = 'AddManualPaymentMethodProvider1794900000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "manual_payment_methods" ADD "provider" character varying(30)`,
    );
    const rows = (await queryRunner.query(
      `SELECT id, type, name FROM "manual_payment_methods" WHERE type IN ('bank', 'ewallet')`,
    )) as { id: string; type: ProviderType; name: string }[];
    for (const row of rows) {
      const provider = matchProviderByName(row.type, row.name);
      if (!provider) continue;
      await queryRunner.query(
        `UPDATE "manual_payment_methods" SET "provider" = $1, "name" = $2 WHERE id = $3`,
        [provider.code, provider.name, row.id],
      );
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "manual_payment_methods" DROP COLUMN "provider"`,
    );
  }
}
