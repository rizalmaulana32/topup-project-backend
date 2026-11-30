import { HttpStatus, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { codedError } from '../common/coded-error.util';
import {
  APPROVAL_ADMIN_SQL,
  findApprovalHolder,
} from '../settings/approval-holder';
import { SettingsService } from '../settings/settings.service';
import { affectedRows } from './manual-checkout.service';

/** Who approves manual orders: only superadmins (On), or also one chosen admin (Off). */
@Injectable()
export class ApprovalDelegationService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly settingsService: SettingsService,
  ) {}

  async get() {
    const holder = await findApprovalHolder(this.dataSource.manager);
    return {
      admin: holder && {
        profile_id: holder.profile_id,
        name: holder.name,
        coin_limit: holder.coin_limit,
      },
    };
  }

  /** One UPDATE, so of two superadmins choosing at once the last wins and there is still one holder. */
  async set(adminProfileId: string | null) {
    await this.settingsService.get(); // creates the row on a fresh database
    if (adminProfileId === null) {
      await this.dataSource.query(
        `UPDATE platform_settings SET approval_admin_profile_id = NULL, updated_at = now() WHERE id = 1`,
      );
      return this.get();
    }
    const updated = await affectedRows(
      this.dataSource.manager,
      `UPDATE platform_settings s SET approval_admin_profile_id = chosen.id, updated_at = now()
       FROM (SELECT ap.id FROM ${APPROVAL_ADMIN_SQL} AND ap.id = $1) chosen
       WHERE s.id = 1`,
      [adminProfileId],
    );
    if (!updated) {
      throw codedError(
        HttpStatus.BAD_REQUEST,
        'APPROVAL_ADMIN_INVALID',
        `Admin ${adminProfileId} does not exist, was deleted or is inactive`,
      );
    }
    return this.get();
  }
}
