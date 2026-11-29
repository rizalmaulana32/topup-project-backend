import { existsSync } from 'fs';
import { join } from 'path';

export type ProviderType = 'bank' | 'ewallet';

export interface PaymentProvider {
  code: string;
  type: ProviderType;
  name: string;
  /** Extra spellings an old free-text name may use (matched after normalizeName). */
  aliases: string[];
}

const p = (
  code: string,
  type: ProviderType,
  name: string,
  aliases: string[] = [],
): PaymentProvider => ({ code, type, name, aliases });

/** The catalog's "Bank Lainnya": the one provider whose name is typed, not taken from here. No logo. */
export const OTHER_BANK = 'other';

/** Dropdown order: popular first. */
export const PAYMENT_PROVIDERS: readonly PaymentProvider[] = [
  p('bca', 'bank', 'Bank Central Asia (BCA)', ['bca', 'central asia']),
  p('bri', 'bank', 'Bank Rakyat Indonesia (BRI)', ['bri', 'rakyat indonesia']),
  p('bni', 'bank', 'Bank Negara Indonesia (BNI)', [
    'bni',
    'negara indonesia',
    'bni 46',
  ]),
  p('mandiri', 'bank', 'Bank Mandiri', ['mandiri']),
  p('bsi', 'bank', 'Bank Syariah Indonesia (BSI)', [
    'bsi',
    'syariah indonesia',
  ]),
  p('cimb', 'bank', 'Bank CIMB Niaga', ['cimb', 'cimb niaga', 'niaga']),
  p('permata', 'bank', 'Bank Permata', ['permata', 'permatabank']),
  p('danamon', 'bank', 'Bank Danamon', ['danamon']),
  p('btn', 'bank', 'Bank Tabungan Negara (BTN)', ['btn', 'tabungan negara']),
  p('ocbc', 'bank', 'Bank OCBC Indonesia', ['ocbc', 'ocbc nisp', 'nisp']),
  p('maybank', 'bank', 'Bank Maybank Indonesia', ['maybank', 'bii']),
  p('panin', 'bank', 'Panin Bank', ['panin', 'paninbank']),
  p('mega', 'bank', 'Bank Mega', ['mega']),
  p('bca_syariah', 'bank', 'BCA Syariah', ['bca syariah', 'bcas']),
  p('jago', 'bank', 'Bank Jago', ['jago']),
  p('seabank', 'bank', 'SeaBank Indonesia', ['seabank', 'sea bank']),
  p('jenius', 'bank', 'Jenius (SMBC Indonesia)', [
    'jenius',
    'smbc',
    'smbc indonesia',
    'btpn',
  ]),
  p('blu', 'bank', 'blu by BCA Digital', ['blu', 'bca digital']),
  p('allo', 'bank', 'Allo Bank', ['allo', 'allobank']),
  p('bnc', 'bank', 'Bank Neo Commerce', ['bnc', 'neo commerce', 'neo']),
  p('dki', 'bank', 'Bank Jakarta (Bank DKI)', ['dki', 'jakarta']),
  p('bjb', 'bank', 'bank bjb', [
    'bjb',
    'jabar banten',
    'jawa barat dan banten',
  ]),
  p('jatim', 'bank', 'Bank Jatim', ['jatim', 'jawa timur']),
  p('jateng', 'bank', 'Bank Jateng', ['jateng', 'jawa tengah']),
  // Last bank: any bank not listed above, its name typed by the superadmin.
  p(OTHER_BANK, 'bank', 'Bank Lainnya'),
  p('dana', 'ewallet', 'DANA', ['dana']),
  p('ovo', 'ewallet', 'OVO', ['ovo']),
  p('gopay', 'ewallet', 'GoPay', ['gopay', 'go pay', 'gojek']),
  p('shopeepay', 'ewallet', 'ShopeePay', ['shopeepay', 'shopee pay', 'shopee']),
  p('linkaja', 'ewallet', 'LinkAja', ['linkaja', 'link aja']),
];

const BY_CODE = new Map(PAYMENT_PROVIDERS.map((x) => [x.code, x]));

/** Only catalog codes ever reach the filesystem; input is never used as a path. */
export const findProvider = (code: string | null | undefined) =>
  (code && BY_CODE.get(code)) || null;

/** Repo-root assets/, from src/settings or dist/settings alike (not cwd). */
const LOGO_DIR = join(__dirname, '..', '..', 'assets', 'payment-logos');

export const providerLogoPath = (code: string): string | null => {
  const provider = findProvider(code);
  return provider ? join(LOGO_DIR, `${provider.code}.png`) : null;
};

/** Checked once: the files ship with the code and never change at runtime. */
const HAS_LOGO = new Set(
  PAYMENT_PROVIDERS.filter((x) => existsSync(providerLogoPath(x.code)!)).map(
    (x) => x.code,
  ),
);

/** null for an unknown code or a missing file (the client shows initials). */
export const providerLogoUrl = (code: string | null | undefined) =>
  code && HAS_LOGO.has(code)
    ? `/api/v1/topup/payment-providers/${code}/logo`
    : null;

export const toProviderResponse = (x: PaymentProvider) => ({
  code: x.code,
  type: x.type,
  name: x.name,
  logo_url: providerLogoUrl(x.code),
});

/** Lowercase, punctuation out, and the filler words a bank name carries dropped. */
export const normalizeName = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .split(' ')
    .filter((w) => w && !['pt', 'tbk', 'persero', 'bank', 'by'].includes(w))
    .join('');

/** The catalog provider an old free-text method name means, or null. */
export const matchProviderByName = (
  type: ProviderType,
  name: string,
): PaymentProvider | null => {
  const key = normalizeName(name);
  if (!key) return null;
  return (
    PAYMENT_PROVIDERS.find(
      (x) =>
        x.type === type &&
        [x.code, x.name, ...x.aliases].some((a) => normalizeName(a) === key),
    ) ?? null
  );
};
