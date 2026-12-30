import { Logger } from '@nestjs/common';
import { fakeQris } from '../../test/qris-fixture';
import { ManualMethodType } from './entities/manual-payment-method.entity';
import type { ManualPaymentMethod } from './entities/manual-payment-method.entity';
import {
  applyIdentity,
  applyTypeChange,
  ManualMethodChanges,
  manualPaymentSnapshot,
  toManualMethodResponse,
} from './manual-payment-methods.service';

const bank = (provider: string | null, name: string) =>
  ({ type: ManualMethodType.BANK, provider, name }) as ManualPaymentMethod;

describe('applyIdentity: Bank Lainnya (provider other)', () => {
  it('keeps the typed, trimmed name', () => {
    const m = bank(null, '  Bank Sumut  ');
    applyIdentity(m, { provider: 'other', name: '  Bank Sumut  ' });
    expect(m).toMatchObject({ provider: 'other', name: 'Bank Sumut' });
  });

  it('needs a name', () => {
    expect(() => applyIdentity(bank(null, ''), { provider: 'other' })).toThrow(
      /needs name/,
    );
    expect(() =>
      applyIdentity(bank(null, ''), { provider: 'other', name: '   ' }),
    ).toThrow(/needs name/);
  });

  it('drops the catalog name when switching to it, so one must be typed', () => {
    expect(() =>
      applyIdentity(bank('bca', 'Bank Central Asia (BCA)'), {
        provider: 'other',
      }),
    ).toThrow(/needs name/);
  });

  it('lets the name change later, and keeps it on unrelated edits', () => {
    const m = bank('other', 'Bank Sumut');
    applyIdentity(m, {});
    expect(m.name).toBe('Bank Sumut');
    applyIdentity(m, { name: 'Bank Nagari' });
    expect(m.name).toBe('Bank Nagari');
  });

  it('switching back to a catalog bank takes the catalog name and rejects a typed one', () => {
    const m = bank('other', 'Bank Sumut');
    applyIdentity(m, { provider: 'bri' });
    expect(m).toMatchObject({
      provider: 'bri',
      name: 'Bank Rakyat Indonesia (BRI)',
    });
    expect(() => applyIdentity(m, { name: 'BRI' })).toThrow(/do not send name/);
  });

  it('is a bank only', () => {
    const wallet = {
      type: ManualMethodType.EWALLET,
      provider: null,
      name: '',
    } as ManualPaymentMethod;
    expect(() =>
      applyIdentity(wallet, { provider: 'other', name: 'X' }),
    ).toThrow(/not a ewallet provider/);
  });
});

describe('applyTypeChange then applyIdentity (PATCH with a new type)', () => {
  const method = (over: Partial<ManualPaymentMethod>) =>
    ({
      id: 'm1',
      type: ManualMethodType.BANK,
      provider: 'bca',
      name: 'Bank Central Asia (BCA)',
      accountNumber: '1234567890',
      accountHolder: 'PT Contoh',
      imageMimeType: null,
      updatedAt: new Date(1700000000000),
      ...over,
    }) as ManualPaymentMethod;
  const patch = (m: ManualPaymentMethod, changes: ManualMethodChanges) => {
    if (changes.type !== undefined) applyTypeChange(m, changes.type);
    applyIdentity(m, changes);
    return m;
  };

  it('bank -> qris: drops the account and provider; name is required', () => {
    expect(() => patch(method({}), { type: ManualMethodType.QRIS })).toThrow(
      /name is required/,
    );
    const m = patch(method({}), { type: ManualMethodType.QRIS, name: 'QRIS' });
    expect(m).toMatchObject({
      type: 'qris',
      provider: null,
      name: 'QRIS',
      accountNumber: null,
      accountHolder: null,
    });
  });

  it('qris -> bank: provider is required, the account stays empty until sent', () => {
    const qris = () =>
      method({
        type: ManualMethodType.QRIS,
        provider: null,
        name: 'QRIS',
        accountNumber: null,
        accountHolder: null,
        imageMimeType: 'image/png',
        qrisPayload: fakeQris(),
        qrisFrame: { sha: 'a1', x: 0.1, y: 0.2, size: 0.5 },
        qrisAutoAmount: true,
      });
    expect(() => patch(qris(), { type: ManualMethodType.BANK })).toThrow(
      /needs provider/,
    );
    const m = patch(qris(), { type: ManualMethodType.BANK, provider: 'bri' });
    expect(m).toMatchObject({
      type: 'bank',
      provider: 'bri',
      name: 'Bank Rakyat Indonesia (BRI)',
      accountNumber: null,
      accountHolder: null,
    });
    // The image bytes stay for old orders, but are no longer this method's image.
    expect(m.imageMimeType).toBeNull();
    expect(m).toMatchObject({
      qrisPayload: null,
      qrisFrame: null,
      qrisAutoAmount: false,
    });
    expect(toManualMethodResponse(m)).toMatchObject({
      has_image: false,
      image_url: null,
    });
  });

  it('qris -> bank with provider other: the typed name is used', () => {
    const m = patch(
      method({ type: ManualMethodType.QRIS, provider: null, name: 'QRIS' }),
      { type: ManualMethodType.BANK, provider: 'other', name: ' Bank Sumut ' },
    );
    expect(m).toMatchObject({ provider: 'other', name: 'Bank Sumut' });
  });

  it('bank -> ewallet: a bank provider is rejected, dana is taken and the account kept', () => {
    expect(() =>
      patch(method({}), { type: ManualMethodType.EWALLET, provider: 'bca' }),
    ).toThrow(/not a ewallet provider/);
    const m = patch(method({}), {
      type: ManualMethodType.EWALLET,
      provider: 'dana',
    });
    expect(m).toMatchObject({
      type: 'ewallet',
      provider: 'dana',
      name: 'DANA',
      accountNumber: '1234567890',
      accountHolder: 'PT Contoh',
    });
  });

  it('the same type changes nothing', () => {
    const m = method({});
    applyTypeChange(m, ManualMethodType.BANK);
    expect(m).toEqual(method({}));
    expect(patch(method({}), { type: ManualMethodType.BANK })).toEqual(
      method({}),
    );
  });

  it('a qris method still shows its image', () => {
    expect(
      toManualMethodResponse(
        method({
          type: ManualMethodType.QRIS,
          provider: null,
          imageMimeType: 'image/png',
        }),
      ),
    ).toMatchObject({
      has_image: true,
      image_url:
        '/api/v1/topup/manual-payment-methods/m1/image?v=1700000000000',
    });
  });
});

describe('manualPaymentSnapshot', () => {
  const qris = (over: Partial<ManualPaymentMethod> = {}) =>
    ({
      id: 'm1',
      type: ManualMethodType.QRIS,
      name: 'QRIS',
      provider: null,
      accountNumber: null,
      accountHolder: null,
      imageMimeType: 'image/png',
      updatedAt: new Date(1700000000000),
      qrisPayload: fakeQris(),
      qrisFrame: { sha: 'a1', x: 0.1, y: 0.2, size: 0.5 },
      qrisAutoAmount: true,
      ...over,
    }) as ManualPaymentMethod;
  const none = { qris_payload: null, qris_merchant: null, qris_frame: null };

  it('fills in the amount only while the switch is on', () => {
    const on = manualPaymentSnapshot(qris(), '50012.00');
    expect(on.qris_merchant).toBe('TOKO CONTOH');
    expect(on.qris_payload).toContain('5303360540550012');
    expect(on.qris_frame).toEqual({
      image_url: '/api/v1/topup/manual-payment-methods/m1/image?sha=a1',
      x: 0.1,
      y: 0.2,
      size: 0.5,
    });
    expect(
      manualPaymentSnapshot(qris({ qrisFrame: null }), '50012.00'),
    ).toMatchObject({ qris_payload: on.qris_payload, qris_frame: null });
    expect(
      manualPaymentSnapshot(qris({ qrisAutoAmount: false }), '50012.00'),
    ).toMatchObject(none);
  });

  it('a broken payload is a warning and null, never an error', () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    expect(
      manualPaymentSnapshot(qris({ qrisPayload: 'broken' }), '50012.00'),
    ).toMatchObject({ name: 'QRIS', ...none });
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});
