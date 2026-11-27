import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddDeviceTokens1794500000000 implements MigrationInterface {
  name = 'AddDeviceTokens1794500000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `CREATE TABLE "device_tokens" ("id" BIGSERIAL NOT NULL, "user_id" bigint NOT NULL, "token" character varying NOT NULL, "platform" character varying NOT NULL DEFAULT 'android', "created_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "UQ_device_tokens_token" UNIQUE ("token"), CONSTRAINT "PK_device_tokens_id" PRIMARY KEY ("id"))`,
    );
    await queryRunner.query(
      `ALTER TABLE "device_tokens" ADD CONSTRAINT "FK_device_tokens_user_id" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE NO ACTION`,
    );
    await queryRunner.query(
      `CREATE INDEX "IDX_device_tokens_user_id" ON "device_tokens" ("user_id")`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "device_tokens"`);
  }
}
