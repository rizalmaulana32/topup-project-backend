import { existsSync, readFileSync } from 'fs';
import {
  findProvider,
  matchProviderByName,
  normalizeName,
  PAYMENT_PROVIDERS,
  providerLogoPath,
  providerLogoUrl,
} from './payment-providers';

describe('payment providers catalog', () => {
  it('has unique lowercase codes and names that fit the name column', () => {
    const codes = PAYMENT_PROVIDERS.map((x) => x.code);
    expect(new Set(codes).size).toBe(codes.length);
    for (const x of PAYMENT_PROVIDERS) {
      expect(x.code).toMatch(/^[a-z0-9_]{1,30}$/);
      expect(x.name.length).toBeLessThanOrEqual(50);
    }
  });

  it('never lets one spelling mean two providers of a type', () => {
    const seen = new Map<string, string>();
    for (const x of PAYMENT_PROVIDERS) {
      for (const alias of [x.code, x.name, ...x.aliases]) {
        const key = `${x.type}:${normalizeName(alias)}`;
        expect([undefined, x.code]).toContain(seen.get(key));
        seen.set(key, x.code);
      }
    }
  });

  it.each([
    ['bank', 'bca', 'bca'],
    ['bank', 'Bank BCA', 'bca'],
    ['bank', 'BANK CENTRAL ASIA', 'bca'],
    ['bank', 'PT Bank Central Asia Tbk', 'bca'],
    ['bank', 'Bank Central Asia (BCA)', 'bca'],
    ['bank', 'BCA Syariah', 'bca_syariah'],
    ['bank', 'Bank Mandiri', 'mandiri'],
    ['bank', 'BRI', 'bri'],
    ['bank', 'bank bjb', 'bjb'],
    ['bank', 'Bank DKI', 'dki'],
    ['bank', 'CIMB', 'cimb'],
    ['bank', 'PermataBank', 'permata'],
    ['bank', 'blu', 'blu'],
    ['bank', 'Jenius', 'jenius'],
    ['ewallet', 'DANA', 'dana'],
    ['ewallet', 'Go-Pay', 'gopay'],
    ['ewallet', 'Shopee Pay', 'shopeepay'],
    ['ewallet', 'Link Aja', 'linkaja'],
  ] as const)('maps %s "%s" to %s', (type, name, code) => {
    expect(matchProviderByName(type, name)?.code).toBe(code);
  });

  it.each([
    ['bank', 'DANA'], // right name, wrong type
    ['ewallet', 'BCA'],
    ['bank', 'BRI (off)'],
    ['bank', 'Bank'],
    ['bank', ''],
  ] as const)('leaves %s "%s" unmatched', (type, name) => {
    expect(matchProviderByName(type, name)).toBeNull();
  });

  it('resolves logo paths only for catalog codes', () => {
    expect(findProvider('../bca')).toBeNull();
    expect(providerLogoPath('../../package.json')).toBeNull();
    expect(providerLogoPath('BCA')).toBeNull();
    expect(providerLogoPath('bca')).toMatch(/assets\/payment-logos\/bca\.png$/);
  });

  it('ships a PNG for every provider with a logo_url', () => {
    const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    for (const x of PAYMENT_PROVIDERS) {
      const path = providerLogoPath(x.code)!;
      if (providerLogoUrl(x.code) === null) {
        expect(existsSync(path)).toBe(false);
        continue;
      }
      expect(readFileSync(path).subarray(0, 4)).toEqual(PNG);
    }
    expect(providerLogoUrl('bca')).toBe(
      '/api/v1/topup/payment-providers/bca/logo',
    );
    expect(providerLogoUrl(null)).toBeNull();
  });
});
