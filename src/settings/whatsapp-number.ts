import { HttpStatus } from '@nestjs/common';
import { codedError } from '../common/coded-error.util';

/** What web and mobile hardcoded before these became settings. */
export const DEFAULT_WHATSAPP_NUMBER = '6281246273403';

/** Spaces, '-' and '+' out, a leading 0 becomes 62; null unless it is then 62 + 8-13 digits. */
export function normalizeWhatsappNumber(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const digits = raw.replace(/[\s+-]/g, '').replace(/^0/, '62');
  // No 0 right after 62 (e.g. "+62 0812..."): that number cannot be dialled.
  return /^62[1-9]\d{7,12}$/.test(digits) ? digits : null;
}

/** normalizeWhatsappNumber, or 400 INVALID_WHATSAPP_NUMBER naming the field. */
export function parseWhatsappNumber(field: string, raw: unknown): string {
  const number = normalizeWhatsappNumber(raw);
  if (number === null) {
    throw codedError(
      HttpStatus.BAD_REQUEST,
      'INVALID_WHATSAPP_NUMBER',
      `${field} must be an Indonesian WhatsApp number: 62 or 0, then 8-13 digits`,
      { field },
    );
  }
  return number;
}
