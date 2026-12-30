import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { PlatformSettings } from './entities/platform-settings.entity';

const SETTINGS_ROW_ID = 1;

/** Image type from magic bytes; null if not png/jpeg/webp. */
export function detectImageMimeType(buf: Buffer): string | null {
  if (buf.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) {
    return 'image/png';
  }
  if (buf.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) {
    return 'image/jpeg';
  }
  if (
    buf.subarray(0, 4).toString('latin1') === 'RIFF' &&
    buf.subarray(8, 12).toString('latin1') === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
}

@Injectable()
export class SettingsService {
  constructor(
    @InjectRepository(PlatformSettings)
    private readonly settingsRepository: Repository<PlatformSettings>,
  ) {}

  async get(): Promise<PlatformSettings> {
    const existing = await this.settingsRepository.findOne({
      where: { id: SETTINGS_ROW_ID },
    });
    if (existing) {
      return existing;
    }

    const defaults = this.settingsRepository.create({ id: SETTINGS_ROW_ID });
    return this.settingsRepository.save(defaults);
  }

  async update(params: {
    globalCommissionRate?: number;
    minimumWithdrawalAmount?: number;
    customAmountMarginRate?: number;
    customAmountExtraCoinEnabled?: boolean;
    customerDiscountRate?: number;
    customerDiscountMinAmount?: number;
    withdrawalAdminFee?: number;
    paymentProofRequired?: boolean;
    adminBankName?: string;
    adminAccountNumber?: string;
    adminAccountHolder?: string;
    /** Already normalized (parseWhatsappNumber). */
    csWhatsappNumber?: string;
    approvalWhatsappNumber?: string;
    partnerWhatsappNumber?: string;
  }): Promise<PlatformSettings> {
    const current = await this.get();

    if (params.globalCommissionRate !== undefined) {
      current.globalCommissionRate = params.globalCommissionRate.toFixed(2);
    }
    if (params.minimumWithdrawalAmount !== undefined) {
      current.minimumWithdrawalAmount =
        params.minimumWithdrawalAmount.toFixed(2);
    }
    if (params.customAmountMarginRate !== undefined) {
      current.customAmountMarginRate = params.customAmountMarginRate.toFixed(2);
    }
    if (params.customAmountExtraCoinEnabled !== undefined) {
      current.customAmountExtraCoinEnabled =
        params.customAmountExtraCoinEnabled;
    }
    if (params.customerDiscountRate !== undefined) {
      current.customerDiscountRate = params.customerDiscountRate.toFixed(2);
    }
    if (params.customerDiscountMinAmount !== undefined) {
      current.customerDiscountMinAmount =
        params.customerDiscountMinAmount.toFixed(2);
    }
    if (params.withdrawalAdminFee !== undefined) {
      current.withdrawalAdminFee = params.withdrawalAdminFee.toFixed(2);
    }
    if (params.paymentProofRequired !== undefined) {
      current.paymentProofRequired = params.paymentProofRequired;
    }
    if (params.adminBankName !== undefined) {
      current.adminBankName = params.adminBankName;
    }
    if (params.adminAccountNumber !== undefined) {
      current.adminAccountNumber = params.adminAccountNumber;
    }
    if (params.adminAccountHolder !== undefined) {
      current.adminAccountHolder = params.adminAccountHolder;
    }
    if (params.csWhatsappNumber !== undefined) {
      current.csWhatsappNumber = params.csWhatsappNumber;
    }
    if (params.approvalWhatsappNumber !== undefined) {
      current.approvalWhatsappNumber = params.approvalWhatsappNumber;
    }
    if (params.partnerWhatsappNumber !== undefined) {
      current.partnerWhatsappNumber = params.partnerWhatsappNumber;
    }
    return this.settingsRepository.save(current);
  }
}
