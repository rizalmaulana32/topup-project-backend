import {
  BadRequestException,
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBody, ApiConsumes, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { ClientIpThrottlerGuard } from '../common/client-ip-throttler.guard';
import { CheckoutManualDto } from './dto/checkout-manual.dto';
import { ManualCodeDto } from './dto/manual-code.dto';
import { PaymentTokenDto } from './dto/payment-token.dto';
import { ManualCheckoutService } from './manual-checkout.service';
import { PAYMENT_PROOF_MAX_BYTES } from './payment-proof.service';

/** Public (no login) manual-order endpoints; they sit under /topup next to the LinkQu checkout. */
@ApiTags('topup')
@Controller('topup')
@UseGuards(ClientIpThrottlerGuard)
export class ManualCheckoutController {
  constructor(private readonly manualCheckoutService: ManualCheckoutService) {}

  @Post('manual-code')
  @HttpCode(HttpStatus.OK)
  // ponytail: one IP can hold codes for many Momo IDs up to this limit, so the 50 codes of one amount can run out; add a per-amount cap if that happens.
  @Throttle({ default: { limit: 20, ttl: 600000 } })
  @ApiOperation({
    summary:
      "The unique code and total to pay for amount, before checkout (20 per 10 min per client IP). Codes follow the one global sequence (newest manual order's code + 1, skipping codes whose total is in use by an order or another customer's held code); a held code does not move the sequence, only an order does, so customers with different amounts may see the same code. The code is held for target_user_id for 15 minutes from the last call: send reservation_token back on every call (e.g. when the amount changes) and to POST /topup/checkout-manual. With a live token the code stays the same, also for a new amount unless that total is taken (then a new code). Without a live token a new code and token are returned, and an older held code of the same ID is let go. From Rp 300.000 there is no code: unique_code, reservation_token and expires_at are null and nothing is held. 503 UNIQUE_CODE_EXHAUSTED.",
  })
  async manualCode(@Body() dto: ManualCodeDto) {
    const data = await this.manualCheckoutService.reserveCode(dto);
    return { success: true, data };
  }

  @Post('checkout-manual')
  @Throttle({ default: { limit: 5, ttl: 600000 } })
  @ApiOperation({
    summary:
      'Create a manual payment order with manual_payment_method_id from /topup/config (5 per 10 min per client IP). Pricing is checkout-custom without the 0.7% extra coin; a unique code (1-50, next in one global sequence, skipping codes whose total is in use) is added to the total to pay (gross_amount) and to the coin sent (coin_amount); from Rp 300.000 there is no unique code (unique_code null, gross_amount = amount). manual_payment is the chosen method as of now and stays on the order; for a qris method with qris_auto_amount on, its qris_payload is the text of a QRIS with gross_amount filled in (render it as a QR code) and qris_merchant the merchant name, else both are null: show image_url. Send reservation_token from POST /topup/manual-code to get the code shown there; the response then has unique_code_changed: true when that code could not be used (token expired or unknown, other ID, other amount) and the code picked differs from it. Without reservation_token there is no unique_code_changed. without_unique_code: true (below Rp 300.000 only, ignored from Rp 300.000) orders without a code: unique_code null, gross_amount = amount, no code coin, unique_code_waived: true, a held code of reservation_token is let go, and confirm-payment then needs a payment proof first; 409 TOTAL_IN_USE when amount itself is the total of a live order or a held code ("Nominal ini sedang dipakai order lain, ubah sedikit nominal atau pakai kode unik"). unique_code_waived is in every response. Returns payment_token once - keep it in the browser, it is needed to confirm or cancel. 409 ACTIVE_MANUAL_ORDER when the Momo ID already has a running order, 400 MANUAL_METHOD_DISABLED (payment_mode is linkqu, or the method is missing/inactive/deleted), 503 UNIQUE_CODE_EXHAUSTED (only below Rp 300.000).',
  })
  async checkout(@Body() dto: CheckoutManualDto) {
    const data = await this.manualCheckoutService.checkout(dto);
    return { success: true, data };
  }

  @Post('transactions/:id/confirm-payment')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @ApiOperation({
    summary:
      '"Saya sudah bayar" for a manual order (10/min per client IP): once, within 10 minutes, or late on an order expired less than 24 h ago. Notifies the phones of whoever approves: active superadmins, or only the approval admin while Off. Returns the GET /topup/transactions/:id object. 403 INVALID_PAYMENT_TOKEN, 409 PAYMENT_PROOF_REQUIRED (no proof uploaded yet for an order with payment_proof_required: ordered without a unique code, or while the payment_proof_required setting was on; other orders: proof optional), 409 ORDER_NOT_CONFIRMABLE (data: payment_status, customer_confirmed_at).',
  })
  async confirmPayment(@Param('id') id: string, @Body() dto: PaymentTokenDto) {
    const data = await this.manualCheckoutService.confirmPayment(
      id,
      dto.payment_token,
    );
    return { success: true, data };
  }

  @Post('transactions/:id/payment-proof')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 5, ttl: 600000 } })
  @ApiOperation({
    summary:
      'Upload or replace the payment proof of a manual order (5 per 10 min per client IP). multipart: `file` (JPEG/PNG/WebP by its bytes, max 1 MB: compress first) and `payment_token`. Accepted while the order is pending or expired (confirmed or not) and less than 24 h old; a new upload replaces the old one. Required before confirm-payment for an order with payment_proof_required. Kept until the next Sunday 23:59 WIB, then deleted. Returns the GET /topup/transactions/:id object. 403 INVALID_PAYMENT_TOKEN, 400 INVALID_PROOF_IMAGE, 413 over 1 MB, 409 ORDER_NOT_ACCEPTING_PROOF (approved, rejected, cancelled or older than 24 h).',
  })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      required: ['file', 'payment_token'],
      properties: {
        file: { type: 'string', format: 'binary' },
        payment_token: { type: 'string' },
      },
    },
  })
  @UseInterceptors(
    FileInterceptor('file', { limits: { fileSize: PAYMENT_PROOF_MAX_BYTES } }),
  )
  async uploadPaymentProof(
    @Param('id') id: string,
    @Body() dto: PaymentTokenDto,
    @UploadedFile() file?: { buffer: Buffer },
  ) {
    if (!file) {
      throw new BadRequestException('file is required');
    }
    const data = await this.manualCheckoutService.uploadPaymentProof(
      id,
      dto.payment_token,
      file.buffer,
    );
    return { success: true, data };
  }

  @Post('transactions/:id/cancel')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 10, ttl: 60000 } })
  @ApiOperation({
    summary:
      'Cancel a manual order that has not been confirmed yet, within its 10 minutes (10/min per client IP). Returns the status object. 403 INVALID_PAYMENT_TOKEN, 409 ORDER_NOT_CANCELLABLE.',
  })
  async cancel(@Param('id') id: string, @Body() dto: PaymentTokenDto) {
    const data = await this.manualCheckoutService.cancel(id, dto.payment_token);
    return { success: true, data };
  }
}
