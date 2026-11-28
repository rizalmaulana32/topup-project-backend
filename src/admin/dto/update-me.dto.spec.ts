import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { UpdateMeDto } from './update-me.dto';

const check = async (body: object) => {
  const dto = plainToInstance(UpdateMeDto, body);
  return {
    dto,
    errors: await validate(dto, {
      whitelist: true,
      forbidNonWhitelisted: true,
    }),
  };
};

describe('UpdateMeDto', () => {
  it('trims the name', async () => {
    const { dto, errors } = await check({ name: '  Root Baru  ' });
    expect(errors).toEqual([]);
    expect(dto.name).toBe('Root Baru');
  });

  it.each([
    [{}],
    [{ name: '' }],
    [{ name: '   ' }],
    [{ name: 'x'.repeat(101) }],
    [{ name: 7 }],
    [{ name: 'Ok', email: 'a@b.c' }],
  ])('rejects %p', async (body) => {
    expect((await check(body)).errors).not.toEqual([]);
  });

  it('accepts 100 characters', async () => {
    expect((await check({ name: 'y'.repeat(100) })).errors).toEqual([]);
  });
});
