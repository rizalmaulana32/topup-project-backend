import { MigrationInterface, QueryRunner } from 'typeorm';

/** Where the QR is on the QRIS image, to put the QR with the amount in its place. Images read before this are read again when qris_auto_amount is turned on. */
export class AddQrisFrame1795900000000 implements MigrationInterface {
  name = 'AddQrisFrame1795900000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "manual_payment_methods" ADD "qris_frame" jsonb`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "manual_payment_methods" DROP COLUMN "qris_frame"`,
    );
  }
}
