import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { UpdateReferralCodeDto } from '../../admin/dto/update-referral-code.dto';
import { MoveUplineDto } from '../../admin/dto/move-upline.dto';
import { ListTransactionsDto } from '../../admin/dto/list-transactions.dto';
import { ApproveAffiliateDto } from '../../admin/dto/approve-affiliate.dto';
import { CheckReferralCodeDto } from '../../affiliates/dto/check-referral-code.dto';
import { CreateAffiliateDto } from '../../affiliates/dto/create-affiliate.dto';
import { CheckoutManualDto } from '../../manual-orders/dto/checkout-manual.dto';
import { CreateAdminDto } from '../../manual-topup/dto/create-admin.dto';
import { CreateManualTopupDto } from '../../manual-topup/dto/create-manual-topup.dto';
import { UpdateAdminDto } from '../../manual-topup/dto/update-admin.dto';
import { CreateSuperAffiliateDto } from '../../super-affiliates/dto/create-super-affiliate.dto';
import { UpdateSuperAffiliateDto } from '../../super-affiliates/dto/update-super-affiliate.dto';
import { CheckoutCustomAmountDto } from '../../topup/dto/checkout-custom-amount.dto';
import { normalizeReferralCode } from './referral-code.util';

describe('normalizeReferralCode', () => {
  it.each([
    ['aff-7k2qx9', 'AFF-7K2QX9'],
    ['Aff-7K2qx9', 'AFF-7K2QX9'],
    ['  AFF-7K2QX9\n', 'AFF-7K2QX9'],
    ['', ''],
    ['   ', ''],
    [null, null],
    [undefined, undefined],
    [123, 123],
  ])('%p -> %p', (input, expected) => {
    expect(normalizeReferralCode(input)).toBe(expected);
  });
});

describe('DTOs that take a referral code', () => {
  type Dto = new () => object;
  const codeOf = (dto: Dto, field: string, value: unknown) => {
    const instance = plainToInstance(dto, { [field]: value });
    return {
      value: (instance as Record<string, unknown>)[field],
      valid: !validateSync(instance).some((e) => e.property === field),
    };
  };

  it.each<[Dto, string]>([
    [CheckoutCustomAmountDto, 'affiliate_code'],
    [CheckoutManualDto, 'affiliate_code'],
    [CreateManualTopupDto, 'referral_code'],
    [ApproveAffiliateDto, 'referral_code'],
    [UpdateReferralCodeDto, 'referral_code'],
    [MoveUplineDto, 'referral_code'],
    [CreateAdminDto, 'referral_code'],
    [UpdateAdminDto, 'referral_code'],
    [CreateSuperAffiliateDto, 'referral_code'],
    [UpdateSuperAffiliateDto, 'referral_code'],
    [ListTransactionsDto, 'referral_code'],
    [CreateAffiliateDto, 'referral_code'],
    [CheckReferralCodeDto, 'code'],
  ])('%p uppercases and trims before validating', (dto, field) => {
    expect(codeOf(dto, field, ' aff-7k2qx9 ')).toEqual({
      value: 'AFF-7K2QX9',
      valid: true,
    });
    expect(codeOf(dto, field, 123).valid).toBe(false);
  });

  it('null still detaches an upline', () => {
    expect(codeOf(MoveUplineDto, 'referral_code', null)).toEqual({
      value: null,
      valid: true,
    });
  });

  it('a blank code is no code at checkout and at affiliate creation', () => {
    expect(codeOf(CheckoutCustomAmountDto, 'affiliate_code', '  ')).toEqual({
      value: '',
      valid: true,
    });
    expect(codeOf(CreateAffiliateDto, 'referral_code', '  ')).toEqual({
      value: undefined,
      valid: true,
    });
  });
});
