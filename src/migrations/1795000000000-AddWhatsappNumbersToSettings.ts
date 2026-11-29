import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * The CS and approval WhatsApp numbers move from web/mobile code into
 * settings, both starting at the number those apps hardcoded.
 */
export class AddWhatsappNumbersToSettings1795000000000 implements MigrationInterface {
  name = 'AddWhatsappNumbersToSettings1795000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "platform_settings"
         ADD "cs_whatsapp_number" character varying(20) NOT NULL DEFAULT '6281246273403',
         ADD "approval_whatsapp_number" character varying(20) NOT NULL DEFAULT '6281246273403'`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "platform_settings" DROP COLUMN "cs_whatsapp_number", DROP COLUMN "approval_whatsapp_number"`,
    );
  }
}
