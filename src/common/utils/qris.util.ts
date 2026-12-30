import jsQR from 'jsqr';
import sharp from 'sharp';

/** An upload is at most 2 MB, but a small file can still unpack to a huge picture. */
const MAX_PIXELS = 50_000_000;

/** CRC16-CCITT (poly 0x1021, start 0xFFFF) as 4 uppercase hex digits: tag 63 of a QRIS. */
export function crc16(s: string): string {
  let crc = 0xffff;
  for (let i = 0; i < s.length; i += 1) {
    crc ^= s.charCodeAt(i) << 8;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1) & 0xffff;
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

/** The [tag, value] pairs of a QRIS payload, in order. Throws when a length does not fit. */
export function parseTlv(s: string): [string, string][] {
  const out: [string, string][] = [];
  for (let i = 0; i < s.length;) {
    const head = s.slice(i, i + 4);
    const length = Number(head.slice(2));
    const value = s.slice(i + 4, i + 4 + length);
    if (!/^\d{4}$/.test(head) || value.length !== length) {
      throw new Error('QRIS tidak terbaca');
    }
    out.push([head.slice(0, 2), value]);
    i += 4 + length;
  }
  return out;
}

/**
 * A static Rupiah QRIS with the amount filled in (tag 54) and marked dynamic
 * (tag 01 = 12); the merchant data stays as it was. It only saves the customer
 * typing: nothing tells us that the payment arrived. Throws on a bad payload
 * or an amount that is not a positive whole Rupiah.
 */
export function qrisWithAmount(
  qris: unknown,
  amount: unknown,
): { payload: string; merchant: string } {
  const s = typeof qris === 'string' ? qris.trim() : '';
  const n = Number(amount);
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new Error('Nominal tidak valid');
  }
  if (
    !s.startsWith('000201') ||
    s.slice(-8, -4) !== '6304' ||
    crc16(s.slice(0, -4)) !== s.slice(-4).toUpperCase()
  ) {
    throw new Error('Bukan QRIS yang valid');
  }
  const tags = parseTlv(s);
  const valueOf = (tag: string) => tags.find(([t]) => t === tag)?.[1];
  if (
    valueOf('01') !== '11' ||
    valueOf('53') !== '360' ||
    valueOf('58') !== 'ID'
  ) {
    throw new Error('Bukan QRIS statis Rupiah');
  }
  const body = tags
    .filter(([t]) => t !== '54' && t !== '63')
    .map(([t, v]) => [t, t === '01' ? '12' : v]);
  body.splice(body.findIndex(([t]) => t === '53') + 1, 0, ['54', String(n)]);
  const unsigned =
    body.map(([t, v]) => t + String(v.length).padStart(2, '0') + v).join('') +
    '6304';
  return { payload: unsigned + crc16(unsigned), merchant: valueOf('59') ?? '' };
}

/** Merchant name (tag 59) of a payload from readStaticQris; null when there is none. */
export const qrisMerchant = (payload: string | null): string | null =>
  (payload && parseTlv(payload).find(([tag]) => tag === '59')?.[1]) || null;

/** The payload of the static Rupiah QRIS on a picture, or null when there is none to read. Never throws. */
export async function readStaticQris(image: Buffer): Promise<string | null> {
  try {
    const { data, info } = await sharp(image, { limitInputPixels: MAX_PIXELS })
      .rotate()
      .resize(1200, 1200, { fit: 'inside', withoutEnlargement: true })
      // jsqr ignores alpha: a transparent background would read as black.
      .flatten({ background: 'white' })
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const qris = jsQR(
      new Uint8ClampedArray(data),
      info.width,
      info.height,
    )?.data.trim();
    if (!qris) return null;
    qrisWithAmount(qris, 1); // throws unless it is a valid static Rupiah QRIS
    return qris;
  } catch {
    return null;
  }
}
