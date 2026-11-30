import { DataSource } from 'typeorm';
import { NotificationsService } from '../notifications/notifications.service';
import { PaymentMethod } from '../transactions/entities/transaction.entity';
import { newPaymentToken } from '../transactions/manual-order.util';
import { ManualCheckoutService } from './manual-checkout.service';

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
