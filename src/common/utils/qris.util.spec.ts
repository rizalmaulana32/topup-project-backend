import sharp from 'sharp';
import { fakeQris, qrImage } from '../../../test/qris-fixture';
import {
  crc16,
  parseTlv,
  qrisMerchant,
  qrisWithAmount,
  readStaticQris,
} from './qris.util';

describe('crc16', () => {
  it('is CRC16-CCITT-FALSE as 4 uppercase hex digits', () => {
    expect(crc16('123456789')).toBe('29B1');
    expect(crc16('')).toBe('FFFF');
  });
});

describe('qrisWithAmount', () => {
  const qris = fakeQris();

  it('puts the amount right after tag 53, makes tag 01 dynamic and leaves every other tag as it was', () => {
    const { payload, merchant } = qrisWithAmount(qris, 300123);
    expect(merchant).toBe('TOKO CONTOH');
    expect(payload.slice(-4)).toBe(crc16(payload.slice(0, -4)));

    const tags = parseTlv(payload);
    const at53 = tags.findIndex(([tag]) => tag === '53');
    expect(tags[at53 + 1]).toEqual(['54', '300123']);
    const same = ([tag]: [string, string]) => !['01', '54', '63'].includes(tag);
    expect(tags.find(([tag]) => tag === '01')).toEqual(['01', '12']);
    expect(tags.filter(same)).toEqual(parseTlv(qris).filter(same));
  });

  it('takes gross_amount as stored', () => {
    expect(qrisWithAmount(qris, '300000.00')).toEqual(
      qrisWithAmount(qris, 300000),
    );
  });

  it('replaces an amount already in the static QRIS', () => {
    const tags = parseTlv(
      qrisWithAmount(fakeQris('X', { '54': '1' }), 5000).payload,
    );
    expect(tags.filter(([tag]) => tag === '54')).toEqual([['54', '5000']]);
  });

  it.each([0, -1, 1.5, '10000.50', NaN, Infinity, null, undefined, '', 'abc'])(
    'refuses amount %p',
    (amount) => {
      expect(() => qrisWithAmount(qris, amount)).toThrow(/Nominal/);
    },
  );

  it.each([
    ['one changed letter', qris.replace('TOKO', 'TOKA')],
    ['a cut-off payload', qris.slice(0, -10)],
    ['a URL', 'https://example.com/pay'],
    ['nothing', null],
    ['an already dynamic QRIS', fakeQris('X', { '01': '12' })],
    ['another currency', fakeQris('X', { '53': '840' })],
    ['another country', fakeQris('X', { '58': 'SG' })],
  ])('refuses %s', (_name, bad) => {
    expect(() => qrisWithAmount(bad, 10000)).toThrow(/QRIS/);
  });

  it('refuses a broken tag length even when the checksum is right', () => {
    const unsigned = '000201010211' + '5399360' + '6304';
    expect(() => qrisWithAmount(unsigned + crc16(unsigned), 10000)).toThrow(
      /QRIS/,
    );
  });
});

describe('qrisMerchant', () => {
  it('is the name in tag 59, null without a payload or a name', () => {
    expect(qrisMerchant(fakeQris('WARUNG A'))).toBe('WARUNG A');
    expect(qrisMerchant(null)).toBeNull();
    expect(qrisMerchant(fakeQris('X', { '59': null }))).toBeNull();
  });
});

describe('readStaticQris', () => {
  it.each(['png', 'jpeg', 'webp'] as const)('reads a %s', async (format) => {
    const qris = fakeQris();
    expect(await readStaticQris(await qrImage(qris, format))).toBe(qris);
  });

  it('reads a QR on a larger, rotated or transparent picture', async () => {
    const qris = fakeQris();
    const code = await qrImage(qris);
    const big = await sharp(code).resize(1600).toBuffer();
    const { width, height } = await sharp(big).metadata();
    const poster = await sharp({
      create: { width: 2400, height: 3200, channels: 3, background: '#c00' },
    })
      .composite([{ input: big }])
      .jpeg()
      .toBuffer();
    expect(await readStaticQris(poster)).toBe(qris);

    const rotated = await sharp(code)
      .withMetadata({ orientation: 6 })
      .jpeg()
      .toBuffer();
    expect(await readStaticQris(rotated)).toBe(qris);

    // Black modules on nothing: the inverted code is the alpha channel.
    const alpha = await sharp(big).negate().extractChannel(0).raw().toBuffer();
    const transparent = await sharp({
      create: { width, height, channels: 3, background: 'black' },
    })
      .joinChannel(alpha, { raw: { width, height, channels: 1 } })
      .png()
      .toBuffer();
    expect(await readStaticQris(transparent)).toBe(qris);
  });

  it('is null, without throwing, for anything else', async () => {
    const blank = await sharp({
      create: { width: 300, height: 300, channels: 3, background: 'white' },
    })
      .png()
      .toBuffer();
    const image = await qrImage(fakeQris());
    for (const bad of [
      blank,
      await qrImage('https://example.com/pay'),
      await qrImage(fakeQris('X', { '01': '12' })),
      image.subarray(0, 200),
      Buffer.from('not an image'),
      Buffer.alloc(0),
    ]) {
      expect(await readStaticQris(bad)).toBeNull();
    }
  });

  it('does not decode a picture with a huge pixel count', async () => {
    const huge = await sharp(await qrImage(fakeQris()))
      .resize(9000, 9000, { kernel: 'nearest' })
      .png()
      .toBuffer();
    expect(huge.length).toBeLessThan(2 * 1024 * 1024);
    expect(await readStaticQris(huge)).toBeNull();
  });
});
