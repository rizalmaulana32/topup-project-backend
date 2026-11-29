import { Repository } from 'typeorm';
import {
  PaymentMethod,
  PaymentStatus,
  Transaction,
} from './entities/transaction.entity';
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
