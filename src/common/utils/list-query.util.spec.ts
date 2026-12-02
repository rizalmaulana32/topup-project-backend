import { BadRequestException } from '@nestjs/common';
import { escapeLike, jakartaMidnight, toDateRange } from './list-query.util';

describe('toDateRange', () => {
  it('is undefined without dates (all time)', () => {
    expect(toDateRange({})).toBeUndefined();
  });

  it('turns one side into that single day', () => {
    expect(toDateRange({ date_from: '2026-12-01' })).toEqual({
      dateFrom: '2026-12-01',
      dateTo: '2026-12-01',
    });
    expect(toDateRange({ date_to: '2026-12-01' })).toEqual({
      dateFrom: '2026-12-01',
      dateTo: '2026-12-01',
    });
  });

  it('keeps a range, up to 366 days inclusive', () => {
    expect(
      toDateRange({ date_from: '2026-11-01', date_to: '2026-11-30' }),
    ).toEqual({ dateFrom: '2026-11-01', dateTo: '2026-11-30' });
    expect(
      toDateRange({ date_from: '2024-01-01', date_to: '2024-12-31' }),
    ).toEqual({ dateFrom: '2024-01-01', dateTo: '2024-12-31' });
  });

  it('rejects a reversed range', () => {
    expect(() =>
      toDateRange({ date_from: '2026-12-02', date_to: '2026-12-01' }),
    ).toThrow(BadRequestException);
  });

  it('rejects more than 366 days', () => {
    expect(() =>
      toDateRange({ date_from: '2024-01-01', date_to: '2025-01-01' }),
    ).toThrow(BadRequestException);
  });
});

describe('jakartaMidnight', () => {
  it('starts the Jakarta day at 17:00 UTC the day before', () => {
    expect(jakartaMidnight('2026-12-01').toISOString()).toBe(
      '2026-11-30T17:00:00.000Z',
    );
    expect(jakartaMidnight('2026-12-01', 1).toISOString()).toBe(
      '2026-12-01T17:00:00.000Z',
    );
  });

  it('puts 23:59 +07:00 inside the day and 00:00 +07:00 of the next outside', () => {
    const from = jakartaMidnight('2026-12-01');
    const to = jakartaMidnight('2026-12-01', 1);
    const inRange = (iso: string) => {
      const t = new Date(iso);
      return t >= from && t < to;
    };
    expect(inRange('2026-12-01T00:00:00+07:00')).toBe(true);
    expect(inRange('2026-12-01T23:59:59+07:00')).toBe(true);
    expect(inRange('2026-12-02T00:00:00+07:00')).toBe(false);
    expect(inRange('2026-11-30T23:59:59+07:00')).toBe(false);
  });
});

describe('escapeLike', () => {
  it('escapes %, _ and backslash, leaves quotes alone', () => {
    expect(escapeLike(`50%_a\\b'`)).toBe(`50\\%\\_a\\\\b'`);
  });
});
