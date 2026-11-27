import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { cert, initializeApp, ServiceAccount } from 'firebase-admin/app';
import {
  getMessaging,
  Messaging,
  MulticastMessage,
} from 'firebase-admin/messaging';
import { In, Repository } from 'typeorm';
import {
  ManualPaymentMethod,
  PaymentMethod,
} from '../transactions/entities/transaction.entity';
import { UserRole, UserStatus } from '../users/entities/user.entity';
import { DeviceToken } from './entities/device-token.entity';

/** The fields of a manual-order transaction the notification needs. */
export interface ManualOrderNotice {
  id: string;
  grossAmount: string;
  targetUserId: string;
  paymentMethod: ManualPaymentMethod;
  /** manual_payment.name; null only for orders from before payment methods had names. */
  methodName?: string | null;
}

/** Fallback when the order has no manual_payment snapshot. */
const METHOD_LABEL: Record<ManualPaymentMethod, string> = {
  [PaymentMethod.MANUAL_QRIS]: 'QRIS',
  [PaymentMethod.MANUAL_TRANSFER]: 'Transfer',
  [PaymentMethod.MANUAL_EWALLET]: 'E-Wallet',
};

/** FCM says the app was uninstalled / the token is garbage - drop it. */
const DEAD_TOKEN_CODES = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
]);

const FCM_BATCH_SIZE = 500;

/** Never includes the value: JSON.parse errors quote the input. */
const INVALID_ACCOUNT = 'FIREBASE_SERVICE_ACCOUNT_JSON is invalid';

/** Service account JSON, raw or base64. null when unset; throws INVALID_ACCOUNT when malformed. */
export function parseServiceAccount(
  raw: string | undefined,
): ServiceAccount | null {
  const value = raw?.trim();
  if (!value) return null;
  let json: Record<string, unknown> | null;
  try {
    json = JSON.parse(
      value.startsWith('{')
        ? value
        : Buffer.from(value, 'base64').toString('utf8'),
    ) as Record<string, unknown> | null;
  } catch {
    throw new Error(INVALID_ACCOUNT);
  }
  const { project_id, client_email, private_key } = json ?? {};
  if (
    typeof project_id !== 'string' ||
    typeof client_email !== 'string' ||
    typeof private_key !== 'string'
  ) {
    throw new Error(INVALID_ACCOUNT);
  }
  return {
    projectId: project_id,
    clientEmail: client_email,
    privateKey: private_key,
  };
}

/** PRD §6.3 payload, without the target tokens. */
export function buildManualOrderMessage(
  order: ManualOrderNotice,
): Omit<MulticastMessage, 'tokens'> {
  const total = Number(order.grossAmount).toLocaleString('id-ID');
  return {
    notification: {
      title: 'Pembayaran manual perlu dicek',
      body: `Rp ${total} · ID ${order.targetUserId} · ${order.methodName ?? METHOD_LABEL[order.paymentMethod]}`,
    },
    data: { type: 'manual_order_confirmed', transaction_id: order.id },
    android: {
      priority: 'high',
      // The app clears the tray entry by this tag once the order is handled;
      // a second push for the same order replaces it instead of stacking.
      notification: {
        channelId: 'manual_orders',
        sound: 'default',
        tag: order.id,
      },
    },
  };
}

/**
 * Best-effort FCM push to admin phones: without valid credentials it warns
 * once at startup and every send is a no-op; FCM errors are logged, never
 * thrown, so they can't fail the request that triggered them.
 */
@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);
  private readonly messaging: Messaging | null;

  constructor(
    @InjectRepository(DeviceToken)
    private readonly deviceTokens: Repository<DeviceToken>,
    configService: ConfigService,
  ) {
    this.messaging = this.initMessaging(
      configService.get<string>('FIREBASE_SERVICE_ACCOUNT_JSON'),
    );
  }

  private initMessaging(raw: string | undefined): Messaging | null {
    try {
      const account = parseServiceAccount(raw);
      if (!account) {
        this.logger.warn(
          'FIREBASE_SERVICE_ACCOUNT_JSON is not set - FCM push notifications are disabled.',
        );
        return null;
      }
      return getMessaging(initializeApp({ credential: cert(account) }));
    } catch {
      // Fixed message: cert()/JSON errors may quote the credential.
      this.logger.warn(
        `${INVALID_ACCOUNT} - FCM push notifications are disabled.`,
      );
      return null;
    }
  }

  /** A token already registered to another account moves to this one (one phone, new login). */
  async registerDevice(
    userId: string,
    token: string,
    platform = 'android',
  ): Promise<void> {
    await this.deviceTokens.upsert({ userId, token, platform }, ['token']);
  }

  /** Idempotent; only removes the caller's own token. */
  async unregisterDevice(userId: string, token: string): Promise<void> {
    await this.deviceTokens.delete({ userId, token });
  }

  async notifyManualOrderConfirmed(order: ManualOrderNotice): Promise<void> {
    if (!this.messaging) return;
    try {
      const tokens = await this.findRecipientTokens();
      const message = buildManualOrderMessage(order);
      for (let i = 0; i < tokens.length; i += FCM_BATCH_SIZE) {
        const batch = tokens.slice(i, i + FCM_BATCH_SIZE);
        const { responses } = await this.messaging.sendEachForMulticast({
          ...message,
          tokens: batch,
        });
        const dead = batch.filter((_, j) =>
          DEAD_TOKEN_CODES.has(responses[j]?.error?.code ?? ''),
        );
        if (dead.length > 0) {
          await this.deviceTokens.delete({ token: In(dead) });
        }
        const failed = responses.filter((r) => !r.success).length - dead.length;
        if (failed > 0) {
          this.logger.warn(
            `FCM: ${failed} of ${batch.length} notifications for ${order.id} failed`,
          );
        }
      }
    } catch (error) {
      this.logger.error(
        `FCM notification for ${order.id} failed: ${(error as Error).message}`,
      );
    }
  }

  /** Only active superadmins approve manual orders, so only they get the push. */
  private async findRecipientTokens(): Promise<string[]> {
    const rows = await this.deviceTokens.query<
      { token: string; role: UserRole; status: UserStatus }[]
    >(
      `SELECT dt.token, u.role, u.status FROM device_tokens dt JOIN users u ON u.id = dt.user_id`,
    );
    return rows
      .filter(
        (row) =>
          row.role === UserRole.SUPERADMIN && row.status === UserStatus.ACTIVE,
      )
      .map((row) => row.token);
  }
}
