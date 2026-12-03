import { Repository } from 'typeorm';
import {
  PaymentMethod,
  PaymentStatus,
  Transaction,
} from './entities/transaction.entity';
import { ManualTopupStatus } from '../manual-topup/entities/manual-topup.entity';
import { TransactionAlertService } from './transaction-alert.service';
import { TransactionsService } from './transactions.service';

describe('TransactionsService.markPaid', () => {
  it('accepts a pending or already-expired transaction (last-second payment), nothing else', async () => {
    const update = jest.fn().mockResolvedValue({ affected: 1 });
    const service = new TransactionsService(
      { update } as unknown as Repository<Transaction>,
      { transactionSucceeded: jest.fn() } as unknown as TransactionAlertService,
    );

    await expect(service.markPaid('TRX-1')).resolves.toBe(true);

    const [[where]] = update.mock.calls as [
      [{ paymentStatus: { value: PaymentStatus[] } }],
    ];
    expect(where.paymentStatus.value).toEqual([
      PaymentStatus.PENDING,
      PaymentStatus.EXPIRED,
    ]);
  });

  it('only touches LinkQu transactions, so simulate-paid cannot complete a manual order', async () => {
    const update = jest.fn().mockResolvedValue({ affected: 0 });
    const service = new TransactionsService(
      { update } as unknown as Repository<Transaction>,
      { transactionSucceeded: jest.fn() } as unknown as TransactionAlertService,
    );

    await expect(service.markPaid('TRX-MANUAL')).resolves.toBe(false);

    const [[where]] = update.mock.calls as [[{ paymentMethod: unknown }]];
    expect(where.paymentMethod).toBe(PaymentMethod.LINKQU);
  });
});

describe('TransactionsService.markProviderResult', () => {
  const build = (update: jest.Mock) => {
    const transactionSucceeded = jest.fn();
    const service = new TransactionsService(
      { update } as unknown as Repository<Transaction>,
      { transactionSucceeded } as unknown as TransactionAlertService,
    );
    return { service, transactionSucceeded };
  };

  it('alerts once on success, after the row is updated', async () => {
    const update = jest.fn().mockResolvedValue({ affected: 1 });
    const { service, transactionSucceeded } = build(update);

    await service.markProviderResult('TRX-1', {
      success: true,
      response: '{}',
    });

    expect(transactionSucceeded).toHaveBeenCalledTimes(1);
    expect(transactionSucceeded).toHaveBeenCalledWith('TRX-1');
    expect(update.mock.invocationCallOrder[0]).toBeLessThan(
      transactionSucceeded.mock.invocationCallOrder[0],
    );
  });

  it('no alert when the coin send failed', async () => {
    const { service, transactionSucceeded } = build(
      jest.fn().mockResolvedValue({ affected: 1 }),
    );
    await service.markProviderResult('TRX-1', { success: false, response: '' });
    expect(transactionSucceeded).not.toHaveBeenCalled();
  });

  it('no alert when the update throws', async () => {
    const { service, transactionSucceeded } = build(
      jest.fn().mockRejectedValue(new Error('db down')),
    );
    await expect(
      service.markProviderResult('TRX-1', { success: true, response: '' }),
    ).rejects.toThrow('db down');
    expect(transactionSucceeded).not.toHaveBeenCalled();
  });
});

describe('TransactionsService.attachLinkQuReference', () => {
  it('sends the "created" alert after saving the invoice reference', async () => {
    const update = jest.fn().mockResolvedValue({ affected: 1 });
    const transactionCreated = jest.fn();
    const service = new TransactionsService(
      { update } as unknown as Repository<Transaction>,
      { transactionCreated } as unknown as TransactionAlertService,
    );

    await service.attachLinkQuReference('TRX-1', '800');

    expect(update).toHaveBeenCalledWith('TRX-1', { linkQuReference: '800' });
    expect(transactionCreated).toHaveBeenCalledTimes(1);
    expect(transactionCreated).toHaveBeenCalledWith('TRX-1');
    expect(update.mock.invocationCallOrder[0]).toBeLessThan(
      transactionCreated.mock.invocationCallOrder[0],
    );
  });

  it('no alert when saving the reference fails', async () => {
    const update = jest.fn().mockRejectedValue(new Error('db down'));
    const transactionCreated = jest.fn();
    const service = new TransactionsService(
      { update } as unknown as Repository<Transaction>,
      { transactionCreated } as unknown as TransactionAlertService,
    );

    await expect(service.attachLinkQuReference('TRX-1', '800')).rejects.toThrow(
      'db down',
    );
    expect(transactionCreated).not.toHaveBeenCalled();
  });
});

describe('TransactionsService.findAllWithManualTopups', () => {
  /** Query builder fake: rows are already newest-first; records where/params and honours take/skip. */
  const fakeBuilder = (rows: object[]) => {
    const calls = {
      where: [] as string[],
      params: {} as Record<string, unknown>,
    };
    let take = Infinity;
    let skip = 0;
    const qb = {
      leftJoinAndSelect: () => qb,
      orderBy: () => qb,
      take: (n: number) => ((take = n), qb),
      skip: (n: number) => ((skip = n), qb),
      andWhere: (sql: string, p: Record<string, unknown> = {}) => {
        calls.where.push(sql);
        Object.assign(calls.params, p);
        return qb;
      },
      getManyAndCount: () =>
        Promise.resolve([rows.slice(skip, skip + take), rows.length]),
    };
    return { qb, calls };
  };

  const at = (minute: number) => new Date(Date.UTC(2026, 11, 3, 0, minute));
  // Interleaved: TRX at even minutes, MTU at odd minutes, newest first.
  const trxRows = [8, 6, 4, 2, 0].map((m) =>
    Object.assign(new Transaction(), {
      id: `TRX-${m}`,
      targetUserId: '1',
      grossAmount: '10000.00',
      paymentStatus: PaymentStatus.PAID,
      createdAt: at(m),
    }),
  );
  const mtuRows = [
    { id: 'MTU-9', status: ManualTopupStatus.COMPLETED },
    { id: 'MTU-7', status: ManualTopupStatus.ACTIVE },
    { id: 'MTU-5', status: ManualTopupStatus.PAUSED },
    { id: 'MTU-3', status: ManualTopupStatus.CANCELLED },
  ].map((r, i) => ({
    ...r,
    momoUserId: '5454839',
    customerName: 'Budi',
    totalAmount: '5000.00',
    amountSent: '1000.00',
    referralCode: 'REF',
    createdBy: '7',
    createdAt: at(9 - 2 * i),
  }));

  const build = () => {
    const trx = fakeBuilder(trxRows);
    const mtu = fakeBuilder(mtuRows);
    const getRepository = jest.fn(() => ({ createQueryBuilder: () => mtu.qb }));
    const service = new TransactionsService(
      {
        createQueryBuilder: () => trx.qb,
        manager: { getRepository },
      } as unknown as Repository<Transaction>,
      {} as TransactionAlertService,
    );
    return { service, trx, mtu, getRepository };
  };
  const ids = (r: { items: { id: string }[] }) => r.items.map((i) => i.id);

  it('merges both sources newest first, total = sum of both counts', async () => {
    const { service } = build();
    const r = await service.findAllWithManualTopups({ limit: 20, offset: 0 });
    expect(ids(r)).toEqual([
      'MTU-9',
      'TRX-8',
      'MTU-7',
      'TRX-6',
      'MTU-5',
      'TRX-4',
      'MTU-3',
      'TRX-2',
      'TRX-0',
    ]);
    expect(r.total).toBe(9);
    expect(r.items.map((i) => i.source)).toEqual([
      'manual_topup',
      'transaction',
      'manual_topup',
      'transaction',
      'manual_topup',
      'transaction',
      'manual_topup',
      'transaction',
      'transaction',
    ]);
  });

  it('pages across both sources with an offset inside the boundary', async () => {
    const { service } = build();
    const p1 = await service.findAllWithManualTopups({ limit: 3, offset: 0 });
    const p2 = await service.findAllWithManualTopups({ limit: 3, offset: 3 });
    const p3 = await service.findAllWithManualTopups({ limit: 3, offset: 6 });
    expect([...ids(p1), ...ids(p2), ...ids(p3)]).toEqual([
      'MTU-9',
      'TRX-8',
      'MTU-7',
      'TRX-6',
      'MTU-5',
      'TRX-4',
      'MTU-3',
      'TRX-2',
      'TRX-0',
    ]);
    expect(p2.total).toBe(9);
    expect(
      ids(await service.findAllWithManualTopups({ limit: 2, offset: 5 })),
    ).toEqual(['TRX-4', 'MTU-3']);
  });

  it('maps a manual top-up into the monitor shape, no rupiah amount', async () => {
    const { service } = build();
    const r = await service.findAllWithManualTopups({
      limit: 20,
      offset: 0,
      source: 'manual_topup',
    });
    expect(r.items[0]).toEqual({
      id: 'MTU-9',
      source: 'manual_topup',
      targetUserId: '5454839',
      customerName: 'Budi',
      coinAmount: '5000.00',
      amountSent: '1000.00',
      paymentStatus: PaymentStatus.PAID,
      manualTopupStatus: ManualTopupStatus.COMPLETED,
      grossAmount: null,
      paymentMethod: null,
      product: null,
      linkQuReference: null,
      referralCode: 'REF',
      createdBy: '7',
      createdAt: at(9),
    });
    expect(r.items.map((i) => i.paymentStatus)).toEqual([
      PaymentStatus.PAID,
      PaymentStatus.PENDING,
      PaymentStatus.PENDING,
      PaymentStatus.CANCELLED,
    ]);
  });

  it.each([
    [PaymentStatus.PAID, [ManualTopupStatus.COMPLETED]],
    [
      PaymentStatus.PENDING,
      [ManualTopupStatus.ACTIVE, ManualTopupStatus.PAUSED],
    ],
    [PaymentStatus.CANCELLED, [ManualTopupStatus.CANCELLED]],
  ])('status=%s queries manual top-ups with %j', async (status, expected) => {
    const { service, mtu } = build();
    await service.findAllWithManualTopups({ limit: 20, offset: 0, status });
    expect(mtu.calls.params.statuses).toEqual(expected);
  });

  it.each([
    [{ status: PaymentStatus.FAILED }],
    [{ status: PaymentStatus.EXPIRED }],
    [{ status: PaymentStatus.REJECTED }],
    [{ paymentMethod: PaymentMethod.LINKQU }],
    [{ amountMin: 0 }],
    [{ amountMax: 100000 }],
    [{ source: 'transaction' as const }],
  ])('%j leaves manual top-ups out', async (filter) => {
    const { service, getRepository } = build();
    const r = await service.findAllWithManualTopups({
      limit: 20,
      offset: 0,
      ...filter,
    });
    expect(getRepository).not.toHaveBeenCalled();
    expect(r.items.every((i) => i.source === 'transaction')).toBe(true);
    expect(r.total).toBe(5);
  });

  it('source=manual_topup leaves transactions out', async () => {
    const { service, trx } = build();
    const r = await service.findAllWithManualTopups({
      limit: 20,
      offset: 0,
      source: 'manual_topup',
    });
    expect(trx.calls.where).toEqual([]);
    expect(ids(r)).toEqual(['MTU-9', 'MTU-7', 'MTU-5', 'MTU-3']);
    expect(r.total).toBe(4);
  });

  it('applies id, user, referral and date filters to manual top-ups', async () => {
    const { service, mtu } = build();
    await service.findAllWithManualTopups({
      limit: 20,
      offset: 0,
      transactionId: 'MTU-9',
      targetUserId: '5454839',
      referralCode: 'REF',
      dateFrom: '2026-12-01',
      dateTo: '2026-12-03',
    });
    expect(mtu.calls.params).toEqual({
      transactionId: 'MTU-9',
      targetUserId: '5454839',
      referralCode: 'REF',
      jakartaDateFrom: '2026-12-01',
      jakartaDateTo: '2026-12-03',
    });
    expect(mtu.calls.where.join(' ')).toContain('m.momo_user_id');
    expect(mtu.calls.where.join(' ')).toContain('m.created_at');
  });
});
