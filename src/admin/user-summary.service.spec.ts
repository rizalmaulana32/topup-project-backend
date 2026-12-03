import { BadRequestException } from '@nestjs/common';
import { userSummaryRange } from './user-summary.service';

describe('userSummaryRange', () => {
  // 2026-11-30 is a Monday; WIB = UTC+7, so a WIB day starts at 17:00 UTC.
  const at = (iso: string) => new Date(iso);

  it('today = 00:00 WIB today to now', () => {
    const now = at('2026-12-03T05:00:00Z'); // Thu 12:00 WIB
    expect(userSummaryRange('today', now)).toEqual({
      dateFrom: '2026-12-03',
      dateTo: '2026-12-03',
      from: at('2026-12-02T17:00:00Z'),
      to: now,
    });
  });

  it('the WIB day turns over at 17:00 UTC', () => {
    expect(
      userSummaryRange('today', at('2026-12-03T16:59:59.999Z')),
    ).toMatchObject({
      dateFrom: '2026-12-03',
      from: at('2026-12-02T17:00:00Z'),
    });
    expect(userSummaryRange('today', at('2026-12-03T17:00:00Z'))).toMatchObject(
      {
        dateFrom: '2026-12-04',
        dateTo: '2026-12-04',
        from: at('2026-12-03T17:00:00Z'),
      },
    );
  });

  it('week = Monday 00:00 WIB to now, midweek', () => {
    const now = at('2026-12-03T05:00:00Z');
    expect(userSummaryRange('week', now)).toEqual({
      dateFrom: '2026-11-30',
      dateTo: '2026-12-03',
      from: at('2026-11-29T17:00:00Z'),
      to: now,
    });
  });

  it('week at exactly Monday 00:00 WIB starts that Monday (empty window)', () => {
    const now = at('2026-11-29T17:00:00Z');
    expect(userSummaryRange('week', now)).toEqual({
      dateFrom: '2026-11-30',
      dateTo: '2026-11-30',
      from: now,
      to: now,
    });
  });

  it('week on Sunday 23:59 WIB still belongs to the Monday before', () => {
    expect(userSummaryRange('week', at('2026-12-06T16:59:00Z'))).toMatchObject({
      dateFrom: '2026-11-30',
      dateTo: '2026-12-06',
      from: at('2026-11-29T17:00:00Z'),
    });
  });

  it('one millisecond before Monday 00:00 WIB is the previous week', () => {
    expect(
      userSummaryRange('week', at('2026-11-29T16:59:59.999Z')),
    ).toMatchObject({
      dateFrom: '2026-11-23',
      dateTo: '2026-11-29',
      from: at('2026-11-22T17:00:00Z'),
    });
  });

  it('custom = whole WIB days, end exclusive at the next midnight', () => {
    expect(
      userSummaryRange('custom', new Date(), '2026-11-23', '2026-12-03'),
    ).toEqual({
      dateFrom: '2026-11-23',
      dateTo: '2026-12-03',
      from: at('2026-11-22T17:00:00Z'),
      to: at('2026-12-03T17:00:00Z'),
    });
    expect(
      userSummaryRange('custom', new Date(), '2026-12-03', '2026-12-03'),
    ).toMatchObject({ to: at('2026-12-03T17:00:00Z') });
  });

  it.each([
    ['custom without dates', 'custom', undefined, undefined],
    ['custom without date_to', 'custom', '2026-12-01', undefined],
    ['custom without date_from', 'custom', undefined, '2026-12-01'],
    ['custom reversed', 'custom', '2026-12-03', '2026-12-01'],
    ['custom longer than 366 days', 'custom', '2025-01-01', '2026-01-03'],
    ['today with dates', 'today', '2026-12-01', '2026-12-01'],
    ['week with date_from', 'week', '2026-12-01', undefined],
    ['all with dates', 'all', '2026-12-01', '2026-12-01'],
  ] as const)('400 for %s', (_, period, from, to) => {
    expect(() => userSummaryRange(period, new Date(), from, to)).toThrow(
      BadRequestException,
    );
  });

  it('all = from the epoch to now, no date_from', () => {
    const now = new Date('2026-12-03T09:30:00Z');
    expect(userSummaryRange('all', now)).toEqual({
      dateFrom: null,
      dateTo: '2026-12-03',
      from: new Date(0),
      to: now,
    });
  });

  it('custom of exactly 366 days is allowed', () => {
    expect(
      userSummaryRange('custom', new Date(), '2025-12-03', '2026-12-03')
        .dateFrom,
    ).toBe('2025-12-03');
  });

  describe('month', () => {
    it('on the 1st: starts at 00:00 WIB that day', () => {
      const now = at('2026-12-01T05:00:00Z'); // 1 Dec 12:00 WIB
      expect(userSummaryRange('month', now)).toEqual({
        dateFrom: '2026-12-01',
        dateTo: '2026-12-01',
        from: at('2026-11-30T17:00:00Z'),
        to: now,
      });
    });

    it('at the end of the month: still the 1st of that month', () => {
      expect(
        userSummaryRange('month', at('2026-12-31T16:59:59.999Z')),
      ).toMatchObject({
        dateFrom: '2026-12-01',
        dateTo: '2026-12-31',
        from: at('2026-11-30T17:00:00Z'),
      });
    });

    it('the month turns over at 17:00 UTC on the last day', () => {
      expect(
        userSummaryRange('month', at('2026-11-30T16:59:59.999Z')),
      ).toMatchObject({ dateFrom: '2026-11-01', dateTo: '2026-11-30' });
      expect(userSummaryRange('month', at('2026-11-30T17:00:00Z'))).toEqual({
        dateFrom: '2026-12-01',
        dateTo: '2026-12-01',
        from: at('2026-11-30T17:00:00Z'),
        to: at('2026-11-30T17:00:00Z'),
      });
    });

    it('December -> January rolls the year', () => {
      expect(userSummaryRange('month', at('2026-12-31T17:00:00Z'))).toEqual({
        dateFrom: '2027-01-01',
        dateTo: '2027-01-01',
        from: at('2026-12-31T17:00:00Z'),
        to: at('2026-12-31T17:00:00Z'),
      });
      expect(
        userSummaryRange('month', at('2027-01-15T05:00:00Z')),
      ).toMatchObject({
        dateFrom: '2027-01-01',
        from: at('2026-12-31T17:00:00Z'),
      });
    });

    it('400 when dates are sent with month', () => {
      expect(() =>
        userSummaryRange('month', new Date(), '2026-12-01', '2026-12-03'),
      ).toThrow(BadRequestException);
    });
  });
});
