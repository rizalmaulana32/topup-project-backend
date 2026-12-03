import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { ListTransactionsDto } from './list-transactions.dto';

const parse = (query: Record<string, string>) => {
  const dto = plainToInstance(ListTransactionsDto, query);
  return {
    dto,
    errors: validateSync(dto, { forbidNonWhitelisted: true, whitelist: true }),
  };
};

describe('ListTransactionsDto', () => {
  it('treats empty payment_method / amount_min / amount_max as not given', () => {
    const { dto, errors } = parse({
      payment_method: '',
      amount_min: '',
      amount_max: '',
    });
    expect(errors).toEqual([]);
    expect(dto.payment_method).toBeUndefined();
    expect(dto.amount_min).toBeUndefined();
    expect(dto.amount_max).toBeUndefined();
  });

  it('still parses filled values and rejects bad ones', () => {
    const { dto, errors } = parse({
      payment_method: 'linkqu',
      amount_min: '0',
      amount_max: '20000',
    });
    expect(errors).toEqual([]);
    expect(dto).toMatchObject({
      payment_method: 'linkqu',
      amount_min: 0,
      amount_max: 20000,
    });
    for (const bad of [
      { payment_method: 'bitcoin' },
      { amount_min: 'abc' },
      { amount_max: '-1' },
    ]) {
      expect(parse(bad).errors).not.toEqual([]);
    }
  });
});
