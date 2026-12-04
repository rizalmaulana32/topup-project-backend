import { MigrationInterface, QueryRunner } from 'typeorm';

/** Unique codes shown to a customer before checkout (POST /topup/manual-code), held until used or expired. */
export class AddManualCodeReservations1795400000000 implements MigrationInterface {
  name = 'AddManualCodeReservations1795400000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // created_at is clock_timestamp(), as for manual orders: it orders codes
    // in the global sequence, and now() is the transaction's start.
    await queryRunner.query(
      `CREATE TABLE "manual_code_reservations" (
        "id" uuid NOT NULL DEFAULT gen_random_uuid(),
        "target_user_id" character varying NOT NULL,
        "amount" numeric(14,2) NOT NULL,
        "unique_code" integer NOT NULL,
        "token_hash" character varying(64) NOT NULL,
        "expires_at" TIMESTAMP WITH TIME ZONE NOT NULL,
        "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT clock_timestamp(),
        "used_at" TIMESTAMP WITH TIME ZONE,
        "transaction_id" character varying,
        CONSTRAINT "PK_manual_code_reservations_id" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_manual_code_reservations_token_hash" UNIQUE ("token_hash"),
        CONSTRAINT "FK_manual_code_reservations_transaction_id" FOREIGN KEY ("transaction_id") REFERENCES "transactions"("id") ON DELETE SET NULL
      )`,
    );
    // Live ones (expires_at > now()) and the purge of old ones.
    await queryRunner.query(
      `CREATE INDEX "IDX_manual_code_reservations_expires_at" ON "manual_code_reservations" ("expires_at")`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_manual_code_reservations_transaction_id" ON "manual_code_reservations" ("transaction_id")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "manual_code_reservations"`);
  }
}
