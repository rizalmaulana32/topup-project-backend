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
  ADMIN_ACCOUNT_SQL,
  AdminAccountRow,
  isActiveAdmin,
} from '../auth/active-admin.guard';
import { APPROVAL_HOLDER_SQL } from '../settings/approval-holder';
import {
  ManualPaymentMethod,
  PaymentMethod,
} from '../transactions/entities/transaction.entity';
import { TAB_SQL } from '../transactions/manual-order.util';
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

/**
 * Both pushes (FCM's default is 4 weeks: a phone coming back online would
 * show an order handled long ago). `handled` is always sent after
 * `confirmed`, so with one TTL it never expires first.
 */
const PUSH_TTL_MS = 3_600_000;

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
      ttl: PUSH_TTL_MS,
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

/** Data-only (nothing to show): the app removes the order's notification from the tray. */
export function buildManualOrderHandledMessage(
  id: string,
): Omit<MulticastMessage, 'tokens'> {
  return {
    data: { type: 'manual_order_handled', transaction_id: id },
    android: { priority: 'high', ttl: PUSH_TTL_MS },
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

  /** "Perlu dicek": to whoever approves right now. Never throws. */
  async notifyManualOrderConfirmed(order: ManualOrderNotice): Promise<void> {
    if (!this.messaging) return;
    try {
      const tokens = await this.findConfirmedRecipients(order.id);
      if (tokens.length === 0) return;
      await this.send(order.id, buildManualOrderMessage(order), tokens);
      // Handled while this was on its way: its "handled" push may have
      // arrived first, so send it again now that this one is out.
      const waiting = await this.deviceTokens.query<unknown[]>(
        `SELECT 1 FROM transactions t WHERE t.id = $1 AND ${TAB_SQL.awaiting_confirmation}`,
        [order.id],
      );
      if (waiting.length === 0) await this.notifyManualOrderHandled(order.id);
    } catch (error) {
      this.logFailure(order.id, error);
    }
  }

  /**
   * Clears the order's notification from every admin phone. To all of them,
   * On or Off: whoever was just replaced still has it. Never throws.
   */
  async notifyManualOrderHandled(id: string): Promise<void> {
    if (!this.messaging) return;
    try {
      const rows = await this.deviceTokens.query<
        (AdminAccountRow & { token: string })[]
      >(
        `SELECT dt.token, ${ADMIN_ACCOUNT_SQL} JOIN device_tokens dt ON dt.user_id = u.id`,
      );
      await this.send(
        id,
        buildManualOrderHandledMessage(id),
        rows.filter(isActiveAdmin).map((row) => row.token),
      );
    } catch (error) {
      this.logFailure(id, error);
    }
  }

  /** In batches, dropping dead tokens. Logs instead of throwing. */
  private async send(
    id: string,
    message: Omit<MulticastMessage, 'tokens'>,
    tokens: string[],
  ): Promise<void> {
    try {
      for (let i = 0; i < tokens.length; i += FCM_BATCH_SIZE) {
        const batch = tokens.slice(i, i + FCM_BATCH_SIZE);
        const { responses } = await this.messaging!.sendEachForMulticast({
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
            `FCM: ${failed} of ${batch.length} notifications for ${id} failed`,
          );
        }
      }
    } catch (error) {
      this.logFailure(id, error);
    }
  }

  private logFailure(id: string, error: unknown): void {
    this.logger.error(
      `FCM notification for ${id} failed: ${(error as Error).message}`,
    );
  }

  /**
   * On: active superadmins. Off: only the approval holder, on all their
   * phones and whatever their coin_limit (they can still reject, or ask for
   * more); without a token nobody is told. Order status, holder and tokens
   * come from one query: a switch meanwhile can't produce a mixed answer.
   * No rows when the order is no longer awaiting confirmation.
   */
  private async findConfirmedRecipients(id: string): Promise<string[]> {
    const rows = await this.deviceTokens.query<
      {
        token: string;
        user_id: string;
        role: UserRole;
        status: UserStatus;
        /** Same on every row; null = On. */
        holder_id: string | null;
      }[]
    >(
      `SELECT dt.token, u.id AS user_id, u.role, u.status, h.user_id AS holder_id
       FROM transactions t
       CROSS JOIN device_tokens dt
       JOIN users u ON u.id = dt.user_id
       LEFT JOIN (${APPROVAL_HOLDER_SQL}) h ON true
       WHERE t.id = $1 AND ${TAB_SQL.awaiting_confirmation}`,
      [id],
    );
    const holderId = rows[0]?.holder_id ?? null;
    const recipients = rows.filter((row) =>
      holderId === null
        ? row.role === UserRole.SUPERADMIN && row.status === UserStatus.ACTIVE
        : row.user_id === holderId,
    );
    if (holderId !== null && recipients.length === 0) {
      this.logger.warn(
        `Manual order ${id}: approval holder user ${holderId} has no device token, nobody was notified`,
      );
    }
    return recipients.map((row) => row.token);
  }
}
