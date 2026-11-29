import { Logger } from '@nestjs/common';
import { TransactionAlertService } from './transaction-alert.service';
import { formatTransactionAlert } from './transaction-alert.format';
import { PaymentMethod } from './entities/transaction.entity';

const TOKEN = 'SECRET:token123';
const trx = {
  id: 'trx-1',
  targetUserId: '1',
  paymentMethod: PaymentMethod.LINKQU,
  grossAmount: '1000',
  coinAmount: '1000',
  bonusCoin: '0',
  createdAt: new Date('2026-11-29T07:00:00Z'),
  completedAt: new Date('2026-11-29T07:05:00Z'),
};

const build = (env: Record<string, string>, row: unknown = trx) => {
  const repo = { findOne: jest.fn().mockResolvedValue(row) };
  const config = { get: (k: string) => env[k] };
  const svc = new TransactionAlertService(repo as never, config as never);
  return { svc, repo };
};

describe('TransactionAlertService', () => {
  let fetchSpy: jest.SpyInstance;
  let warnSpy: jest.SpyInstance;

  beforeEach(() => {
    fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue({ ok: true, status: 200 } as Response);
    warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
  });
  afterEach(() => jest.restoreAllMocks());

  it('posts to every chat id with HTML parse mode', async () => {
    const { svc, repo } = build({
      TX_BOT_TOKEN: TOKEN,
      TX_BOT_CHAT_IDS: '111, -222',
    });
    await svc.send('trx-1', 'succeeded');
    expect(repo.findOne).toHaveBeenCalledWith({
      where: { id: 'trx-1' },
      relations: { handler: true },
    });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    const text = formatTransactionAlert(trx as never, 'succeeded');
    const bodies = (fetchSpy.mock.calls as [string, { body: string }][]).map(
      ([url, init]) => {
        expect(String(url)).toMatch(/\/sendMessage$/);
        return JSON.parse(init.body) as unknown;
      },
    );
    expect(bodies).toEqual([
      {
        chat_id: '111',
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        text,
      },
      {
        chat_id: '-222',
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        text,
      },
    ]);
  });

  it.each([
    [{ TX_BOT_TOKEN: '', TX_BOT_CHAT_IDS: '111' }],
    [{ TX_BOT_TOKEN: TOKEN, TX_BOT_CHAT_IDS: '' }],
  ])(
    'is off without token or chat ids: no fetch, no repo read',
    async (env) => {
      const { svc, repo } = build(env);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('Telegram transaction alerts are disabled'),
      );
      await svc.send('trx-1', 'succeeded');
      svc.transactionSucceeded('trx-1');
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(repo.findOne).not.toHaveBeenCalled();
    },
  );

  it('never throws when Telegram fails, and never logs the token', async () => {
    const { svc } = build({ TX_BOT_TOKEN: TOKEN, TX_BOT_CHAT_IDS: '111' });
    fetchSpy.mockRejectedValueOnce(new Error(`boom ${TOKEN}`));
    await expect(svc.send('trx-1', 'succeeded')).resolves.toBeUndefined();
    fetchSpy.mockResolvedValueOnce({ ok: false, status: 401 });
    await expect(svc.send('trx-1', 'succeeded')).resolves.toBeUndefined();
    expect(warnSpy).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain(TOKEN);
    expect(JSON.stringify(warnSpy.mock.calls)).toContain('401');
  });

  it('transactionCreated sends the "Transaksi Dibuat" message in the background', async () => {
    const { svc } = build({ TX_BOT_TOKEN: TOKEN, TX_BOT_CHAT_IDS: '111' });
    svc.transactionCreated('trx-1');
    await new Promise((r) => setImmediate(r));
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [, init] = fetchSpy.mock.calls[0] as [string, { body: string }];
    expect((JSON.parse(init.body) as { text: string }).text).toBe(
      formatTransactionAlert(trx as never, 'created'),
    );
  });

  it('skips an id that no longer exists', async () => {
    const { svc } = build(
      { TX_BOT_TOKEN: TOKEN, TX_BOT_CHAT_IDS: '111' },
      null,
    );
    await svc.send('gone', 'succeeded');
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
