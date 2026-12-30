import { MigrationInterface, QueryRunner } from 'typeorm';

/** QRIS with the amount filled in. Off for every method; images uploaded before this are read when it is turned on. */
export class AddQrisAutoAmount1795800000000 implements MigrationInterface {
  name = 'AddQrisAutoAmount1795800000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "manual_payment_methods"
         ADD "qris_payload" text,
         ADD "qris_auto_amount" boolean NOT NULL DEFAULT false`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "manual_payment_methods"
         DROP COLUMN "qris_auto_amount",
         DROP COLUMN "qris_payload"`,
    );
  }
}
