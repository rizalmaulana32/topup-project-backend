import { MigrationInterface, QueryRunner } from 'typeorm';

/** Manual orders approved for another amount than ordered: the values before it. NULL = not adjusted. */
export class AddAmountAdjustment1795300000000 implements MigrationInterface {
  name = 'AddAmountAdjustment1795300000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "transactions" ADD "amount_adjustment" jsonb`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "transactions" DROP COLUMN "amount_adjustment"`,
    );
  }
}
