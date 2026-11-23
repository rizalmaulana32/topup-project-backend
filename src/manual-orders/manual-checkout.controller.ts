import { Body, Controller, Post, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { ClientIpThrottlerGuard } from '../common/client-ip-throttler.guard';
import { CheckoutManualDto } from './dto/checkout-manual.dto';
import { ManualCheckoutService } from './manual-checkout.service';

/** Public (no login) manual-order endpoints; they sit under /topup next to the LinkQu checkout. */
@ApiTags('topup')
@Controller('topup')
@UseGuards(ClientIpThrottlerGuard)
export class ManualCheckoutController {
  constructor(private readonly manualCheckoutService: ManualCheckoutService) {}

  @Post('checkout-manual')
  @Throttle({ default: { limit: 5, ttl: 600000 } })
  @ApiOperation({
    summary:
      'Create a manual payment order (QRIS statis or bank transfer, 5 per 10 min per client IP). Pricing is checkout-custom without the 0.7% extra coin; a unique code 1-500 is added to the total to pay (gross_amount) and to the coin sent (coin_amount). Returns payment_token once - keep it in the browser, it is needed to confirm or cancel. 409 ACTIVE_MANUAL_ORDER when the Momo ID already has a running order, 400 MANUAL_METHOD_DISABLED, 503 UNIQUE_CODE_EXHAUSTED.',
  })
  async checkout(@Body() dto: CheckoutManualDto) {
    const data = await this.manualCheckoutService.checkout(dto);
    return { success: true, data };
  }
}
