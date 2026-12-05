import { HttpException } from '@nestjs/common';
import { proofImageType } from './payment-proof.service';

describe('proofImageType', () => {
  it.each([
    ['JPEG', 'ffd8ffe000104a464946', 'image/jpeg', 'jpg'],
    ['PNG', '89504e470d0a1a0a0000', 'image/png', 'png'],
    [
      'WebP',
      Buffer.from('RIFF\0\0\0\0WEBPVP8 ').toString('hex'),
      'image/webp',
      'webp',
    ],
  ])('accepts %s by its bytes', (_name, hex, mime, ext) => {
    expect(proofImageType(Buffer.from(hex, 'hex'))).toEqual({ mime, ext });
  });

  // The client's file name (e.g. struk.jpg) is never looked at.
  it.each([
    ['a PDF', Buffer.from('%PDF-1.7\n%âãÏÓ')],
    ['plain text', Buffer.from('bukan gambar, cuma teks')],
    ['an empty file', Buffer.alloc(0)],
  ])('rejects %s with 400 INVALID_PROOF_IMAGE', (_name, bytes) => {
    try {
      proofImageType(bytes);
      throw new Error('accepted');
    } catch (error) {
      expect(error).toBeInstanceOf(HttpException);
      expect((error as HttpException).getStatus()).toBe(400);
      expect((error as HttpException).getResponse()).toMatchObject({
        code: 'INVALID_PROOF_IMAGE',
      });
    }
  });
});
