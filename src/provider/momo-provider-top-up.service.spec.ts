import { ConfigService } from '@nestjs/config';
import { createHash } from 'crypto';
import {
  MomoProviderTopUpService,
  signMomoParams,
} from './momo-provider-top-up.service';

describe('MomoProviderTopUpService.injectCoin', () => {
  const service = new MomoProviderTopUpService({
    getOrThrow: (key: string) => (key === 'MOMO_MERCHANT_ID' ? '1' : 's'),
    get: (_key: string, fallback: string) => fallback,
  } as unknown as ConfigService);
  const reply = (body: unknown, ok = true) =>
    jest.spyOn(global, 'fetch').mockResolvedValue({
      ok,
      status: ok ? 200 : 500,
      json: () => Promise.resolve(body),
    } as Response);
  const send = () =>
    service.injectCoin({
      productProviderCode: 'X',
      targetUserId: '1000007',
      coin: 10,
    });

  afterEach(() => jest.restoreAllMocks());

  it('code 0 with data is a success', async () => {
    reply({ code: 0, message: 'ok', data: { surplus_coin: 90 } });
    await expect(send()).resolves.toMatchObject({
      success: true,
      balanceAfter: 90,
    });
  });

  it('a non-zero code is a definite rejection (nothing sent, safe to retry)', async () => {
    reply({ code: 400, message: 'user not found', data: null });
    await expect(send()).resolves.toMatchObject({
      success: false,
      rejected: true,
    });
  });

  it.each([
    ['code 0 without data', { code: 0, message: 'ok', data: null }, true],
    ['an HTTP 5xx', {}, false],
  ])('%s is an unknown outcome, never a rejection', async (_, body, ok) => {
    reply(body, ok);
    const result = await send();
    expect(result.success).toBe(false);
    expect(result.rejected).toBe(false);
  });

  it('a timeout is an unknown outcome', async () => {
    jest
      .spyOn(global, 'fetch')
      .mockRejectedValue(new Error('The operation was aborted due to timeout'));
    await expect(send()).resolves.toMatchObject({
      success: false,
      rejected: false,
    });
  });
});

describe('signMomoParams', () => {
  const apiSecret = 'Xz9Pq4RkLm2Tn8sBv6Yw7eHj1Gf3cD5';

  it('sorts keys alphabetically and appends the secret with no separator', () => {
    const params = {
      user_id: 1000007,
      merchant_id: 1000007,
      timestamp: 1700000000,
    };

    const expected = createHash('sha256')
      .update(
        `merchant_id=1000007&timestamp=1700000000&user_id=1000007${apiSecret}`,
      )
      .digest('hex');

    expect(signMomoParams(params, apiSecret)).toBe(expected);
  });

  it('produces a different signature when a value changes', () => {
    const base = {
      merchant_id: 1000007,
      timestamp: 1700000000,
      user_id: 1000007,
    };
    const changed = { ...base, user_id: 999999 };

    expect(signMomoParams(base, apiSecret)).not.toBe(
      signMomoParams(changed, apiSecret),
    );
  });
});
