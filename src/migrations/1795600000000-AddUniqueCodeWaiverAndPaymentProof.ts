import { MigrationInterface, QueryRunner } from 'typeorm';

/** Manual orders without a unique code, and the customer's payment proof (the image itself is on disk). */
export class AddUniqueCodeWaiverAndPaymentProof1795600000000 implements MigrationInterface {
  name = 'AddUniqueCodeWaiverAndPaymentProof1795600000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "transactions"
         ADD "unique_code_waived" boolean NOT NULL DEFAULT false,
         ADD "payment_proof_mime" character varying,
         ADD "payment_proof_uploaded_at" TIMESTAMP WITH TIME ZONE,
         ADD "payment_proof_deleted_at" TIMESTAMP WITH TIME ZONE`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "transactions"
         DROP COLUMN "payment_proof_deleted_at",
         DROP COLUMN "payment_proof_uploaded_at",
         DROP COLUMN "payment_proof_mime",
         DROP COLUMN "unique_code_waived"`,
    );
  }
}
