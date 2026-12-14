import {
  filterHistory,
  summarizeCommissions,
  summarizeTransactions,
} from './history-filter.util';

describe('filterHistory', () => {
  const items = [
    // 2026-11-16 23:30 WIB, a Monday in Jakarta (still Monday in UTC too).
    {
      id: 'TRX-1',
      username: 'Budi',
      payment_status: 'paid',
      source: 'gateway',
      gross_amount: '100000.00',
      created_at: new Date('2026-11-16T16:30:00Z'),
    },
    // 2026-11-17 00:30 WIB = Tuesday in Jakarta but still Monday in UTC.
    {
      id: 'M-1#5',
      username: null,
      payment_status: 'paid',
      source: 'manual',
      gross_amount: '50000.00',
      created_at: new Date('2026-11-16T17:30:00Z'),
    },
    {
      id: 'TRX-2',
      username: 'Sari',
      payment_status: 'failed',
      source: 'gateway',
      gross_amount: '20000.00',
      created_at: new Date('2026-11-09T03:00:00Z'),
    },
  ];
  const run = (filter: Record<string, unknown>) =>
    filterHistory(
      items,
      { limit: 20, offset: 0, ...filter },
      (t) => t.gross_amount,
      (t) => [t.id, t.username],
    );
  const ids = (filter: Record<string, unknown>) =>
    run(filter).items.map((t) => t.id);

  it('groups status: anything not paid/pending counts as expired', () => {
    expect(ids({ status: 'paid' })).toEqual(['TRX-1', 'M-1#5']);
    expect(ids({ status: 'expired' })).toEqual(['TRX-2']);
  });

  it('uses Jakarta calendar days for dates and weekday', () => {
    expect(ids({ dateFrom: '2026-11-17' })).toEqual(['M-1#5']);
    expect(ids({ dateTo: '2026-11-16' })).toEqual(['TRX-1', 'TRX-2']);
    expect(ids({ weekday: 2 })).toEqual(['M-1#5']);
  });

  it('searches case-insensitively, filters source and amount, pages after filtering', () => {
    expect(ids({ search: 'bUd' })).toEqual(['TRX-1']);
    expect(ids({ source: 'manual' })).toEqual(['M-1#5']);
    expect(ids({ amountMin: 50000, amountMax: 99999 })).toEqual(['M-1#5']);
    const page = run({ status: 'paid', limit: 1, offset: 1 });
    expect(page.items.map((t) => t.id)).toEqual(['M-1#5']);
    expect(page.total).toBe(2);
  });
});

describe('summarizeTransactions', () => {
  const tx = (
    transaction_id: string,
    source: string,
    payment_status: string,
    gross_amount: string,
    created_at: string,
  ) => ({
    transaction_id,
    source,
    payment_status,
    gross_amount,
    created_at: new Date(created_at),
  });
  const items = [
    tx('TRX-1', 'gateway', 'paid', '0.10', '2026-11-16T23:30:00+07:00'),
    tx('TRX-2', 'manual_order', 'paid', '0.20', '2026-11-17T00:30:00+07:00'),
    tx('M-1#5', 'manual', 'paid', '50.00', '2026-11-17T12:00:00+07:00'),
    tx('TRX-3', 'gateway', 'pending', '999.00', '2026-11-17T12:00:00+07:00'),
    tx('TRX-4', 'gateway', 'expired', '999.00', '2026-11-17T12:00:00+07:00'),
  ];
  const log = (
    type: string,
    amount: string,
    transaction_id: string | null,
  ) => ({ type, amount, transaction_id });
  const logs = [
    log('credit', '0.01', 'TRX-1'),
    log('credit', '0.02', 'TRX-2'),
    log('credit', '5.00', 'M-1#5'),
    log('credit', '700.00', 'TRX-OLD-CODE'),
    log('credit', '700.00', null),
    log('debit', '700.00', 'TRX-1'),
  ];
  const run = (filter: Record<string, unknown> = {}, list = items) =>
    summarizeTransactions(
      list,
      logs,
      { limit: 20, offset: 0, ...filter },
      (t) => [t.transaction_id],
    );
  const all = {
    transaction_count: 3,
    gross_amount: '0.30',
    manual_coin: '50.00',
    commission: '5.03',
  };

  it('counts paid transactions only, whatever the status filter or page', () => {
    expect(run()).toEqual(all);
    for (const status of ['paid', 'pending', 'expired']) {
      expect(run({ status })).toEqual(all);
    }
    expect(run({ limit: 1, offset: 2 })).toEqual(all);
  });

  it('splits days at midnight WIB', () => {
    expect(run({ dateTo: '2026-11-16' })).toEqual({
      transaction_count: 1,
      gross_amount: '0.10',
      manual_coin: '0.00',
      commission: '0.01',
    });
    expect(run({ dateFrom: '2026-11-17' })).toEqual({
      transaction_count: 2,
      gross_amount: '0.20',
      manual_coin: '50.00',
      commission: '5.02',
    });
  });

  it('follows the other filters', () => {
    expect(run({ source: 'manual' })).toMatchObject({
      transaction_count: 1,
      gross_amount: '0.00',
      commission: '5.00',
    });
    expect(run({ search: 'trx-2' }).commission).toBe('0.02');
    expect(run({ weekday: 1 }).commission).toBe('0.01');
    expect(run({ amountMin: 0.2, amountMax: 1 }).gross_amount).toBe('0.20');
  });

  it('is 0.00 when nothing matches', () => {
    const none = {
      transaction_count: 0,
      gross_amount: '0.00',
      manual_coin: '0.00',
      commission: '0.00',
    };
    expect(run({}, [])).toEqual(none);
    expect(run({ search: 'nope' })).toEqual(none);
  });
});

describe('summarizeCommissions', () => {
  const log = (
    transaction_id: string | null,
    amount: string,
    created_at: string,
    type = 'credit',
  ) => ({ transaction_id, amount, type, created_at: new Date(created_at) });
  const NOON = '2026-11-17T12:00:00+07:00';
  const logs = [
    log('TRX-1', '0.10', '2026-11-16T23:30:00+07:00'),
    log('TRX-2', '0.20', '2026-11-17T00:30:00+07:00'),
    log('M-1#5', '5.00', NOON),
    log('TRX-GONE', '1.00', NOON),
    log(null, '700.00', NOON), // refund or adjustment
    log(null, '700.00', NOON, 'debit'), // withdrawal
  ];
  const gross = new Map([
    ['TRX-1', '100.10'],
    ['TRX-2', '200.20'],
    ['M-1#5', '50.00'],
  ]);
  const run = (filter: Record<string, unknown> = {}, list = logs) =>
    summarizeCommissions(
      list,
      gross,
      { limit: 20, offset: 0, ...filter },
      (c) => [c.transaction_id],
    );
  const all = {
    transaction_count: 4,
    gross_amount: '300.30', // TRX-GONE adds 0
    manual_coin: '50.00',
    commission: '6.30',
  };

  it('ignores type, limit and offset', () => {
    expect(run()).toEqual(all);
    expect(run({ type: 'credit' })).toEqual(all);
    expect(run({ type: 'debit' })).toEqual(all);
    expect(run({ limit: 1, offset: 3 })).toEqual(all);
  });

  it('splits days at midnight WIB', () => {
    expect(run({ dateTo: '2026-11-16' })).toEqual({
      transaction_count: 1,
      gross_amount: '100.10',
      manual_coin: '0.00',
      commission: '0.10',
    });
    expect(run({ dateFrom: '2026-11-17' })).toEqual({
      transaction_count: 3,
      gross_amount: '200.20',
      manual_coin: '50.00',
      commission: '6.20',
    });
  });

  it('follows the other filters; amounts are the commission', () => {
    expect(run({ search: 'trx-1' }).gross_amount).toBe('100.10');
    expect(run({ weekday: 1 }).commission).toBe('0.10');
    expect(run({ amountMin: 1, amountMax: 5 })).toMatchObject({
      transaction_count: 2,
      commission: '6.00',
    });
  });

  it('counts the gross of a transaction once', () => {
    expect(
      run({}, [log('TRX-1', '1.00', NOON), log('TRX-1', '2.00', NOON)]),
    ).toEqual({
      transaction_count: 1,
      gross_amount: '100.10',
      manual_coin: '0.00',
      commission: '3.00',
    });
  });

  it('is 0.00 when nothing matches', () => {
    const none = {
      transaction_count: 0,
      gross_amount: '0.00',
      manual_coin: '0.00',
      commission: '0.00',
    };
    expect(run({}, [])).toEqual(none);
    expect(run({ search: 'nope' })).toEqual(none);
  });
});
