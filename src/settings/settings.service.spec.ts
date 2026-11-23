import { Repository } from 'typeorm';
import { PlatformSettings } from './entities/platform-settings.entity';
import { detectImageMimeType, SettingsService } from './settings.service';

describe('SettingsService', () => {
  let findOneMock: jest.Mock;
  let createMock: jest.Mock;
  let saveMock: jest.Mock;
  let service: SettingsService;

  beforeEach(() => {
    findOneMock = jest.fn();
    createMock = jest.fn();
    saveMock = jest.fn();

    const repository = {
      findOne: findOneMock,
      create: createMock,
      save: saveMock,
    } as unknown as Repository<PlatformSettings>;

    service = new SettingsService(repository);
  });

  describe('get', () => {
    it('returns the existing settings row if present', async () => {
      const existing = {
        id: 1,
        globalCommissionRate: '15.00',
        minimumWithdrawalAmount: '50000.00',
      };
      findOneMock.mockResolvedValue(existing);

      const result = await service.get();

      expect(result).toBe(existing);
      expect(createMock).not.toHaveBeenCalled();
    });

    it('creates and persists a default row when none exists', async () => {
      findOneMock.mockResolvedValue(null);
      const defaults = { id: 1 };
      createMock.mockReturnValue(defaults);
      saveMock.mockResolvedValue(defaults);

      const result = await service.get();

      expect(createMock).toHaveBeenCalledWith({ id: 1 });
      expect(saveMock).toHaveBeenCalledWith(defaults);
      expect(result).toBe(defaults);
    });
  });

  describe('update', () => {
    it('replaces the whole manual bank account list', async () => {
      const current = {
        id: 1,
        manualBankAccounts: [
          { bank_name: 'BRI', account_number: '1', account_holder: 'Old' },
        ],
      };
      findOneMock.mockResolvedValue(current);
      saveMock.mockImplementation((value: PlatformSettings) =>
        Promise.resolve(value),
      );
      const accounts = [
        { bank_name: 'BCA', account_number: '123', account_holder: 'PT A' },
        { bank_name: 'BNI', account_number: '456', account_holder: 'PT B' },
      ];

      const result = await service.update({ manualBankAccounts: accounts });
      expect(result.manualBankAccounts).toEqual(accounts);

      const cleared = await service.update({ manualBankAccounts: [] });
      expect(cleared.manualBankAccounts).toEqual([]);
    });

    it('leaves the bank account list alone when not given', async () => {
      const accounts = [
        { bank_name: 'BRI', account_number: '1', account_holder: 'Old' },
      ];
      findOneMock.mockResolvedValue({ id: 1, manualBankAccounts: accounts });
      saveMock.mockImplementation((value: PlatformSettings) =>
        Promise.resolve(value),
      );

      const result = await service.update({ globalCommissionRate: 5 });
      expect(result.manualBankAccounts).toEqual(accounts);
    });

    it('updates only the provided fields', async () => {
      const current = {
        id: 1,
        globalCommissionRate: '10.00',
        minimumWithdrawalAmount: '100000.00',
      };
      findOneMock.mockResolvedValue(current);
      saveMock.mockImplementation((value: PlatformSettings) =>
        Promise.resolve(value),
      );

      const result = await service.update({ globalCommissionRate: 12.5 });

      expect(result.globalCommissionRate).toBe('12.50');
      expect(result.minimumWithdrawalAmount).toBe('100000.00');
    });

    it('sets admin payout bank details', async () => {
      const current = {
        id: 1,
        globalCommissionRate: '10.00',
        minimumWithdrawalAmount: '100000.00',
        adminBankName: null,
        adminAccountNumber: null,
        adminAccountHolder: null,
      };
      findOneMock.mockResolvedValue(current);
      saveMock.mockImplementation((value: PlatformSettings) =>
        Promise.resolve(value),
      );

      const result = await service.update({
        adminBankName: 'BCA',
        adminAccountNumber: '9999999999',
        adminAccountHolder: 'Platform Admin',
      });

      expect(result.adminBankName).toBe('BCA');
      expect(result.adminAccountNumber).toBe('9999999999');
      expect(result.adminAccountHolder).toBe('Platform Admin');
    });
  });
});

describe('detectImageMimeType', () => {
  it('detects png/jpeg/webp by magic bytes and rejects anything else', () => {
    expect(
      detectImageMimeType(Buffer.from('89504e470d0a1a0a0000', 'hex')),
    ).toBe('image/png');
    expect(detectImageMimeType(Buffer.from('ffd8ffe000', 'hex'))).toBe(
      'image/jpeg',
    );
    expect(detectImageMimeType(Buffer.from('RIFF\0\0\0\0WEBPVP8 '))).toBe(
      'image/webp',
    );
    expect(
      detectImageMimeType(Buffer.from('<svg onload=alert(1)>')),
    ).toBeNull();
    expect(detectImageMimeType(Buffer.alloc(0))).toBeNull();
  });
});
