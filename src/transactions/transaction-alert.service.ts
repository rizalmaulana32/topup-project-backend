import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Transaction } from './entities/transaction.entity';
import { formatSuccessAlert } from './transaction-alert.format';

/**
 * Best-effort Telegram alert for a successful transaction. Never throws and
 * never blocks the caller. The bot token is part of the request URL, so the
 * URL and raw errors are never logged - only a status code or error name.
 */
@Injectable()
export class TransactionAlertService {
  private readonly logger = new Logger(TransactionAlertService.name);
  private readonly token: string;
  private readonly chatIds: string[];

  constructor(
    @InjectRepository(Transaction)
    private readonly repo: Repository<Transaction>,
    config: ConfigService,
  ) {
    this.token = config.get<string>('TX_BOT_TOKEN')?.trim() ?? '';
    this.chatIds = (config.get<string>('TX_BOT_CHAT_IDS') ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (!this.token || this.chatIds.length === 0) {
      this.logger.warn(
        'TX_BOT_TOKEN/TX_BOT_CHAT_IDS not set - Telegram transaction alerts are disabled.',
      );
    }
  }

  /** Fire-and-forget: returns immediately, never throws. */
  transactionSucceeded(id: string): void {
    try {
      void this.send(id).catch((err: unknown) =>
        this.logger.warn(`Telegram alert for ${id} failed: ${errName(err)}`),
      );
    } catch (err) {
      this.logger.warn(`Telegram alert for ${id} failed: ${errName(err)}`);
    }
  }

  /** Internal: used by transactionSucceeded and tests. */
  async send(id: string): Promise<void> {
    if (!this.token || this.chatIds.length === 0) return;
    const t = await this.repo.findOne({
      where: { id },
      relations: { handler: true },
    });
    if (!t) return;
    const text = formatSuccessAlert(t);
    const url = `https://api.telegram.org/bot${this.token}/sendMessage`;
    const results = await Promise.allSettled(
      this.chatIds.map(async (chat_id) => {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id,
            parse_mode: 'HTML',
            disable_web_page_preview: true,
            text,
          }),
          signal: AbortSignal.timeout(10000),
        });
        if (!res.ok) throw new TelegramStatusError(res.status);
      }),
    );
    for (const r of results) {
      if (r.status === 'rejected') {
        const why =
          r.reason instanceof TelegramStatusError
            ? r.reason.status
            : errName(r.reason);
        this.logger.warn(`Telegram alert for ${id} failed: ${why}`);
      }
    }
  }
}

class TelegramStatusError extends Error {
  constructor(readonly status: number) {
    super(`status ${status}`);
  }
}

const errName = (e: unknown): string => (e instanceof Error ? e.name : 'Error');
