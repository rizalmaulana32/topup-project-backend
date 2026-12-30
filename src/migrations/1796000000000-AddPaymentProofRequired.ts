import { MigrationInterface, QueryRunner } from 'typeorm';

/** Setting: every new manual order needs a payment proof. Kept on the order too, so switching it leaves running orders alone. */
export class AddPaymentProofRequired1796000000000 implements MigrationInterface {
  name = 'AddPaymentProofRequired1796000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "platform_settings" ADD "payment_proof_required" boolean NOT NULL DEFAULT false`,
    );
    await queryRunner.query(
      `ALTER TABLE "transactions" ADD "payment_proof_required" boolean NOT NULL DEFAULT false`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "transactions" DROP COLUMN "payment_proof_required"`,
    );
    await queryRunner.query(
      `ALTER TABLE "platform_settings" DROP COLUMN "payment_proof_required"`,
    );
  }
}
