import { MigrationInterface, QueryRunner } from 'typeorm';
import { DEFAULT_WHATSAPP_NUMBER } from '../settings/whatsapp-number';

/** The "Bergabung jadi mitra" WhatsApp number; the existing row starts at its CS number. */
export class AddPartnerWhatsappNumber1795500000000 implements MigrationInterface {
  name = 'AddPartnerWhatsappNumber1795500000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "platform_settings" ADD "partner_whatsapp_number" character varying(20)`,
    );
    await queryRunner.query(
      `UPDATE "platform_settings" SET "partner_whatsapp_number" = "cs_whatsapp_number"`,
    );
    await queryRunner.query(
      `ALTER TABLE "platform_settings"
         ALTER COLUMN "partner_whatsapp_number" SET DEFAULT '${DEFAULT_WHATSAPP_NUMBER}',
         ALTER COLUMN "partner_whatsapp_number" SET NOT NULL`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "platform_settings" DROP COLUMN "partner_whatsapp_number"`,
    );
  }
}
