import {
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { mkdir, readFile, rename, unlink, writeFile } from 'fs/promises';
import { join, resolve } from 'path';
import { DataSource } from 'typeorm';
import { codedError } from '../common/coded-error.util';
import { detectImageMimeType } from '../settings/settings.service';
import {
  MANUAL_SQL,
  PROOF_UPLOADABLE_SQL,
  proofDeleteAt,
} from '../transactions/manual-order.util';

/** Web compresses before sending; multer refuses anything larger with 413. */
export const PAYMENT_PROOF_MAX_BYTES = 1024 * 1024;

const EXTENSION_OF: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};

/** The type from the magic bytes (never the client's name or header); 400 INVALID_PROOF_IMAGE unless JPEG/PNG/WebP. */
export function proofImageType(image: Buffer): { mime: string; ext: string } {
  const mime = detectImageMimeType(image);
  if (!mime) {
    throw codedError(
      HttpStatus.BAD_REQUEST,
      'INVALID_PROOF_IMAGE',
      'Payment proof must be a JPEG, PNG or WebP image',
    );
  }
  return { mime, ext: EXTENSION_OF[mime] };
}

const PURGE_BATCH = 500;

/** Payment proof images of manual orders, on disk (not in the DB, so pg_dump stays small). */
@Injectable()
export class PaymentProofService implements OnModuleInit {
  private readonly logger = new Logger(PaymentProofService.name);
  readonly dir: string;

  constructor(
    private readonly dataSource: DataSource,
    config: ConfigService,
  ) {
    this.dir = resolve(
      config.get<string>('PAYMENT_PROOF_DIR') || './storage/payment-proofs',
    );
  }

  async onModuleInit() {
    await mkdir(this.dir, { recursive: true });
  }

  private path(id: string, mime: string) {
    return join(this.dir, `${id}.${EXTENSION_OF[mime]}`);
  }

  /** Saves or replaces the proof of an order that still accepts one (PROOF_UPLOADABLE_SQL), else 409 ORDER_NOT_ACCEPTING_PROOF. */
  async save(id: string, image: Buffer): Promise<void> {
    const { mime } = proofImageType(image);
    const target = this.path(id, mime);
    const previous = await this.dataSource.transaction(async (manager) => {
      // The row lock keeps approve/reject/cancel and the purge out until the DB says what is on disk.
      const [row] = await manager.query<
        { payment_proof_mime: string | null }[]
      >(
        `SELECT t.payment_proof_mime FROM transactions t
         WHERE t.id = $1 AND ${MANUAL_SQL} AND ${PROOF_UPLOADABLE_SQL}
         FOR UPDATE`,
        [id],
      );
      if (!row) {
        throw codedError(
          HttpStatus.CONFLICT,
          'ORDER_NOT_ACCEPTING_PROOF',
          `Transaction ${id} no longer accepts a payment proof`,
        );
      }
      const tmp = `${target}.${process.pid}.tmp`;
      await writeFile(tmp, image);
      await rename(tmp, target);
      await manager.query(
        `UPDATE transactions SET payment_proof_mime = $2, payment_proof_uploaded_at = now(), payment_proof_deleted_at = NULL WHERE id = $1`,
        [id, mime],
      );
      return row.payment_proof_mime;
    });
    // A replaced proof of another type would otherwise stay on disk forever.
    if (previous && previous !== mime) {
      await unlink(this.path(id, previous)).catch(() => undefined);
    }
  }

  /** The image bytes; 404 when there is none or it was purged. */
  async read(order: {
    id: string;
    paymentProofMime: string | null;
  }): Promise<{ image: Buffer; mime: string }> {
    const mime = order.paymentProofMime;
    const image = mime
      ? await readFile(this.path(order.id, mime)).catch(() => null)
      : null;
    if (!mime || !image) {
      throw new NotFoundException(`No payment proof for ${order.id}`);
    }
    return { image, mime };
  }

  /**
   * Weekly, also for orders still pending (owner's rule: proofs go once a
   * week; admins see delete_at). Deletes every proof whose
   * proofDeleteAt(uploaded_at) <= now, i.e. uploaded before the latest
   * Sunday 23:59 WIB <= now, which is proofDeleteAt(now - 7 days).
   * ponytail: if the BE is down exactly at 23:59 Sunday, those proofs wait a
   * week more; add a catch-up call on start if that ever happens.
   */
  @Cron('59 23 * * 0', { timeZone: 'Asia/Jakarta' })
  async purgeExpiredProofs(now = new Date()): Promise<number> {
    const cutoff = proofDeleteAt(new Date(now.getTime() - 7 * 86_400_000));
    let deleted = 0;
    for (;;) {
      const batch = await this.dataSource.transaction(async (manager) => {
        const rows = await manager.query<
          { id: string; payment_proof_mime: string }[]
        >(
          `SELECT id, payment_proof_mime FROM transactions
           WHERE payment_proof_mime IS NOT NULL AND payment_proof_uploaded_at < $1
           ORDER BY id LIMIT ${PURGE_BATCH} FOR UPDATE SKIP LOCKED`,
          [cutoff],
        );
        for (const row of rows) {
          await unlink(this.path(row.id, row.payment_proof_mime)).catch(
            (error: NodeJS.ErrnoException) => {
              // Already gone is fine; anything else rolls the batch back.
              if (error.code !== 'ENOENT') throw error;
            },
          );
        }
        await manager.query(
          `UPDATE transactions SET payment_proof_mime = NULL, payment_proof_deleted_at = now() WHERE id = ANY($1)`,
          [rows.map((row) => row.id)],
        );
        return rows.length;
      });
      deleted += batch;
      if (batch < PURGE_BATCH) break;
    }
    this.logger.log(`Deleted ${deleted} payment proof(s)`);
    return deleted;
  }
}
