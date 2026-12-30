import qrcode from 'qrcode-generator';
import sharp from 'sharp';
import { crc16 } from '../src/common/utils/qris.util';

const tlv = (tag: string, value: string) =>
  tag + String(value.length).padStart(2, '0') + value;

/** A QRIS payload with a valid checksum for a made-up merchant; `over` replaces or drops (null) tags. */
export function fakeQris(
  merchant = 'TOKO CONTOH',
  over: Record<string, string | null> = {},
): string {
  const tags: Record<string, string | null> = {
    '00': '01',
    '01': '11',
    '26': tlv('00', 'ID.CO.CONTOH.WWW') + tlv('01', '936000000000000000'),
    '51': tlv('00', 'ID.CO.QRIS.WWW') + tlv('02', 'ID0000000000000'),
    '52': '4829',
    '53': '360',
    '58': 'ID',
    '59': merchant,
    '60': 'JAKARTA',
    '61': '10110',
    '62': tlv('07', 'A01'),
    ...over,
  };
  const unsigned =
    Object.keys(tags)
      .sort()
      .filter((tag) => tags[tag] !== null)
      .map((tag) => tlv(tag, tags[tag] as string))
      .join('') + '6304';
  return unsigned + crc16(unsigned);
}

/** `text` as a QR code image, 8 px per module with a 4-module margin. */
export function qrImage(
  text: string,
  format: 'png' | 'jpeg' | 'webp' = 'png',
): Promise<Buffer> {
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  const modules = qr.getModuleCount();
  const size = (modules + 8) * 8;
  const pixels = Buffer.alloc(size * size, 255);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const row = Math.floor(y / 8) - 4;
      const col = Math.floor(x / 8) - 4;
      const inside = row >= 0 && col >= 0 && row < modules && col < modules;
      if (inside && qr.isDark(row, col)) pixels[y * size + x] = 0;
    }
  }
  return sharp(pixels, { raw: { width: size, height: size, channels: 1 } })
    .toFormat(format)
    .toBuffer();
}
