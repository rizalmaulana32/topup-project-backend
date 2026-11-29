import { ManualMethodType } from './entities/manual-payment-method.entity';
import type { ManualPaymentMethod } from './entities/manual-payment-method.entity';
import { applyIdentity } from './manual-payment-methods.service';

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
