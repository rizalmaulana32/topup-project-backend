import { DataSource, EntityManager } from 'typeorm';
import { NotificationsService } from '../notifications/notifications.service';
import { PaymentMethod } from '../transactions/entities/transaction.entity';
import { newPaymentToken } from '../transactions/manual-order.util';
import {
  codeState,
  ManualCheckoutService,
  pickCode,
} from './manual-checkout.service';

// Rule: the only push that shows on admin phones comes from "Saya sudah bayar".
describe('ManualCheckoutService admin push', () => {
  const { token, hash } = newPaymentToken();
  const order = {
    id: 'TRX-20261130-0001',
    grossAmount: '50137.00',
    targetUserId: '1000007',
    paymentMethod: PaymentMethod.MANUAL_QRIS,
    manualPaymentSnapshot: { name: 'QRIS' },
    paymentTokenHash: hash,
  };
  let notifyManualOrderConfirmed: jest.Mock;
  let service: ManualCheckoutService;

  beforeEach(() => {
    notifyManualOrderConfirmed = jest.fn();
    const qb = {
      addSelect: () => qb,
      where: () => qb,
      getOne: () => Promise.resolve(order),
    };
    const dataSource = {
      getRepository: () => ({ createQueryBuilder: () => qb }),
      // Raw UPDATE result: [rows, affected count].
      manager: { query: jest.fn().mockResolvedValue([[], 1]) },
    } as unknown as DataSource;
    service = new ManualCheckoutService(
      {} as never,
      dataSource,
      {} as never,
      {} as never,
      { getTransactionStatus: jest.fn().mockResolvedValue({}) } as never,
      { notifyManualOrderConfirmed } as unknown as NotificationsService,
      {} as never,
      {} as never,
      {} as never,
    );
  });

  it('confirmPayment notifies exactly once', async () => {
    await service.confirmPayment(order.id, token);
    expect(notifyManualOrderConfirmed).toHaveBeenCalledTimes(1);
  });

  it('cancel does not notify', async () => {
    await service.cancel(order.id, token);
    expect(notifyManualOrderConfirmed).not.toHaveBeenCalled();
  });

  it('expireStaleOrders does not notify', async () => {
    await service.expireStaleOrders();
    expect(notifyManualOrderConfirmed).not.toHaveBeenCalled();
  });
});

// The SQL itself is checked against Postgres in test/manual-code.e2e-spec.ts.
describe('codeState / pickCode', () => {
  const managerReturning = (taken: number[], last: number | null) => {
    const query = jest.fn<Promise<unknown[]>, [string, unknown[]?]>((sql) =>
      Promise.resolve(
        sql.includes('AS code')
          ? taken.map((code) => ({ code }))
          : last === null
            ? []
            : [{ unique_code: last }],
      ),
    );
    return { manager: { query } as unknown as EntityManager, query };
  };

  it('counts live reservations as taken except the caller own, but not for last', async () => {
    const { manager, query } = managerReturning([5, 6], 4);
    const state = await codeState(manager, 100000, 'own-id');
    expect(state).toEqual({ taken: [5, 6], last: 4 });

    const [takenSql, takenParams] = query.mock.calls[0];
    expect(takenSql).toContain('FROM manual_code_reservations r');
    expect(takenSql).toContain('r.id IS DISTINCT FROM $2');
    expect(takenParams).toEqual([100000, 'own-id']);
    const [lastSql] = query.mock.calls[1];
    // Only an order moves the sequence (2026-12-04).
    expect(lastSql).toContain('FROM transactions t');
    expect(lastSql).not.toContain('manual_code_reservations');

    await codeState(manager, 100000, undefined);
    expect(query.mock.calls[2][1]).toEqual([100000, null]);
  });

  it('picks last + 1 skipping taken, 503 when all are taken', () => {
    expect(pickCode({ taken: [5, 6], last: 4 }, 100000)).toBe(7);
    expect(pickCode({ taken: [], last: null }, 100000)).toBe(1);
    expect(() =>
      pickCode(
        { taken: Array.from({ length: 100 }, (_, i) => i + 1), last: 1 },
        100000,
      ),
    ).toThrow('No unique code left for amount 100000');
  });
});
