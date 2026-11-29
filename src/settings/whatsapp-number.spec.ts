import { HttpException } from '@nestjs/common';
import {
  normalizeWhatsappNumber,
  parseWhatsappNumber,
} from './whatsapp-number';

describe('normalizeWhatsappNumber', () => {
  it.each([
    ['0812-4627-3403', '6281246273403'],
    ['+62 812 4627 3403', '6281246273403'],
    ['6281246273403', '6281246273403'],
    [' 0812 3456 78 ', '62812345678'], // 62 + 9 digits
    ['6281234567', '6281234567'], // shortest: 62 + 8
    ['628123456789012', '628123456789012'], // longest: 62 + 13
  ])('%p -> %p', (raw, expected) => {
    expect(normalizeWhatsappNumber(raw)).toBe(expected);
  });

  it.each([
    [''],
    ['   '],
    ['0812345'], // 62 + 7
    ['6281234567890123'], // 62 + 14
    ['0812-4627-34O3'], // letter O
    ['abc'],
    ['81246273403'], // no 62 or 0
    ['00812345678'], // 620812...
    ['+62 0812 4627 3403'],
    ['(0812) 4627 3403'],
    [null],
    [6281246273403],
  ])('rejects %p', (raw) => {
    expect(normalizeWhatsappNumber(raw)).toBeNull();
  });

  it('parseWhatsappNumber throws 400 INVALID_WHATSAPP_NUMBER', () => {
    expect.assertions(2);
    try {
      parseWhatsappNumber('cs_whatsapp_number', '123');
    } catch (e) {
      expect((e as HttpException).getStatus()).toBe(400);
      expect((e as HttpException).getResponse()).toMatchObject({
        code: 'INVALID_WHATSAPP_NUMBER',
        data: { field: 'cs_whatsapp_number' },
      });
    }
  });
});
