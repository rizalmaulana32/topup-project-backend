import {
  BadRequestException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { codedError } from '../common/coded-error.util';
import {
  imageSha,
  qrisMerchant,
  qrisWithAmount,
  readStaticQris,
} from '../common/utils/qris.util';
import {
  ManualPaymentSnapshot,
  PaymentMethod,
} from '../transactions/entities/transaction.entity';
import type { ManualPaymentMethod as ManualPaymentMethodValue } from '../transactions/entities/transaction.entity';
import {
  ManualMethodType,
  ManualPaymentMethod,
} from './entities/manual-payment-method.entity';
import { PaymentMode } from './entities/platform-settings.entity';
import { findProvider, OTHER_BANK, providerLogoUrl } from './payment-providers';
import { detectImageMimeType, SettingsService } from './settings.service';

export const MAX_MANUAL_METHODS = 10;

/** transactions.payment_method of an order paid with a method of this type. */
export const PAYMENT_METHOD_OF: Record<
  ManualMethodType,
  ManualPaymentMethodValue
> = {
  [ManualMethodType.QRIS]: PaymentMethod.MANUAL_QRIS,
  [ManualMethodType.BANK]: PaymentMethod.MANUAL_TRANSFER,
  [ManualMethodType.EWALLET]: PaymentMethod.MANUAL_EWALLET,
};

/**
 * Public URL (works for inactive and deleted methods too); ?v= busts caches when the image changes.
 * qris only: a method changed away from qris keeps its image bytes for old orders' snapshots, unlisted.
 */
export const manualMethodImageUrl = (m: ManualPaymentMethod) =>
  m.type === ManualMethodType.QRIS && m.imageMimeType
    ? `/api/v1/topup/manual-payment-methods/${m.id}/image?v=${m.updatedAt.getTime()}`
    : null;

export const toPublicManualMethod = (m: ManualPaymentMethod) => ({
  id: m.id,
  type: m.type,
  name: m.name,
  provider: m.provider,
  logo_url: providerLogoUrl(m.provider),
  account_number: m.accountNumber,
  account_holder: m.accountHolder,
  image_url: manualMethodImageUrl(m),
});

export const toManualMethodResponse = (m: ManualPaymentMethod) => ({
  id: m.id,
  type: m.type,
  name: m.name,
  provider: m.provider,
  logo_url: providerLogoUrl(m.provider),
  account_number: m.accountNumber,
  account_holder: m.accountHolder,
  has_image: manualMethodImageUrl(m) !== null,
  image_url: manualMethodImageUrl(m),
  qris_auto_amount: m.qrisAutoAmount,
  qris_merchant: qrisMerchant(m.qrisPayload),
  is_active: m.isActive,
  sort_order: m.sortOrder,
  created_at: m.createdAt,
  updated_at: m.updatedAt,
});

const logger = new Logger('ManualPaymentSnapshot');

/** The QRIS for this order; a payload that cannot be made only costs the customer some typing, so it never fails the checkout. */
function qrisForOrder(m: ManualPaymentMethod, grossAmount: string) {
  if (m.type === ManualMethodType.QRIS && m.qrisAutoAmount) {
    try {
      const { payload, merchant } = qrisWithAmount(m.qrisPayload, grossAmount);
      return {
        qris_payload: payload,
        qris_merchant: merchant || null,
        qris_frame: frameForOrder(m),
      };
    } catch (error) {
      logger.warn(
        `No QRIS with amount ${grossAmount} for method ${m.id}: ${error instanceof Error ? error.message : 'unknown error'}`,
      );
    }
  }
  return { qris_payload: null, qris_merchant: null, qris_frame: null };
}

/** sha: the public URL serves the current image, and this place is only right on this one. */
function frameForOrder({ id, qrisFrame }: ManualPaymentMethod) {
  if (!qrisFrame) return null;
  const { sha, x, y, size } = qrisFrame;
  return {
    image_url: `/api/v1/topup/manual-payment-methods/${id}/image?sha=${sha}`,
    x,
    y,
    size,
  };
}

/** grossAmount: what the customer has to pay, unique code included. */
export const manualPaymentSnapshot = (
  m: ManualPaymentMethod,
  grossAmount: string,
): ManualPaymentSnapshot => ({
  method_id: m.id,
  type: m.type,
  name: m.name,
  account_number: m.accountNumber,
  account_holder: m.accountHolder,
  image_url: manualMethodImageUrl(m),
  provider: m.provider,
  logo_url: providerLogoUrl(m.provider),
  ...qrisForOrder(m, grossAmount),
});

const noActiveMethod = () =>
  codedError(
    HttpStatus.BAD_REQUEST,
    'NO_ACTIVE_MANUAL_METHOD',
    'payment_mode manual needs at least one active manual payment method',
  );

export interface ManualMethodChanges {
  /** Update only: switching type drops the old type's fields; the new type's come in the same request, as on create. */
  type?: ManualMethodType;
  /** qris and Bank Lainnya (provider other); other bank/ewallet take the catalog name of provider. */
  name?: string;
  /** bank/ewallet only: a catalog code of the same type. */
  provider?: string;
  account_number?: string | null;
  account_holder?: string | null;
  is_active?: boolean;
  sort_order?: number;
  /** Update only, qris only. */
  qris_auto_amount?: boolean;
}

/**
 * Manual payment methods (superadmin CRUD) and payment_mode. Every change
 * that can break "manual mode has an active method" runs under a row lock
 * on platform_settings, so two concurrent changes can't both pass the check.
 */
@Injectable()
export class ManualPaymentMethodsService {
  constructor(
    @InjectRepository(ManualPaymentMethod)
    private readonly repository: Repository<ManualPaymentMethod>,
    private readonly dataSource: DataSource,
    private readonly settingsService: SettingsService,
  ) {}

  /** Not deleted, active and inactive, in display order. */
  list(): Promise<ManualPaymentMethod[]> {
    return this.repository.find({
      order: { sortOrder: 'ASC', createdAt: 'ASC' },
    });
  }

  findActive(): Promise<ManualPaymentMethod[]> {
    return this.repository.find({
      where: { isActive: true },
      order: { sortOrder: 'ASC', createdAt: 'ASC' },
    });
  }

  /** null when missing, deleted or inactive. */
  findActiveById(id: string): Promise<ManualPaymentMethod | null> {
    return this.repository.findOneBy({ id, isActive: true });
  }

  async create(
    params: ManualMethodChanges & { type: ManualMethodType },
  ): Promise<ManualPaymentMethod> {
    return this.locked(async (manager) => {
      const repo = manager.getRepository(ManualPaymentMethod);
      if ((await repo.count()) >= MAX_MANUAL_METHODS) {
        throw codedError(
          HttpStatus.BAD_REQUEST,
          'MANUAL_METHOD_LIMIT',
          `At most ${MAX_MANUAL_METHODS} manual payment methods`,
        );
      }
      const method = repo.create({
        type: params.type,
        name: params.name,
        provider: null,
        accountNumber: params.account_number ?? null,
        accountHolder: params.account_holder ?? null,
        isActive: params.is_active ?? false,
        sortOrder: params.sort_order ?? 0,
        imageMimeType: null,
      });
      applyIdentity(method, params);
      assertValid(method);
      return repo.save(method);
    });
  }

  async update(
    id: string,
    changes: ManualMethodChanges,
  ): Promise<ManualPaymentMethod> {
    return this.locked(async (manager) => {
      const repo = manager.getRepository(ManualPaymentMethod);
      const method = await this.findOrFail(id, repo);
      const wasActive = method.isActive;
      if (changes.type !== undefined) applyTypeChange(method, changes.type);
      applyIdentity(method, changes);
      if (changes.account_number !== undefined) {
        method.accountNumber = changes.account_number;
      }
      if (changes.account_holder !== undefined) {
        method.accountHolder = changes.account_holder;
      }
      if (changes.is_active !== undefined) method.isActive = changes.is_active;
      if (changes.sort_order !== undefined)
        method.sortOrder = changes.sort_order;
      assertValid(method);
      if (changes.qris_auto_amount !== undefined) {
        await applyAutoAmount(method, changes.qris_auto_amount, repo);
      }
      if (wasActive && !method.isActive) {
        await this.assertAnotherActive(manager, id);
      }
      return repo.save(method);
    });
  }

  /** ids = every not-deleted method exactly once, in the new display order (sort_order 0..n-1). */
  async reorder(ids: string[]): Promise<ManualPaymentMethod[]> {
    return this.locked(async (manager) => {
      const repo = manager.getRepository(ManualPaymentMethod);
      const known = new Set(
        (await repo.find({ select: { id: true } })).map((m) => m.id),
      );
      if (
        ids.length !== known.size ||
        new Set(ids).size !== ids.length ||
        !ids.every((id) => known.has(id))
      ) {
        throw codedError(
          HttpStatus.BAD_REQUEST,
          'METHOD_ORDER_MISMATCH',
          'ids must list every manual payment method exactly once',
        );
      }
      for (const [i, id] of ids.entries()) {
        await repo.update(id, { sortOrder: i });
      }
      return repo.find({ order: { sortOrder: 'ASC', createdAt: 'ASC' } });
    });
  }

  async remove(id: string): Promise<void> {
    await this.locked(async (manager) => {
      const repo = manager.getRepository(ManualPaymentMethod);
      const method = await this.findOrFail(id, repo);
      if (method.isActive) await this.assertAnotherActive(manager, id);
      await repo.softDelete(id);
    });
  }

  async setImage(id: string, image: Buffer): Promise<ManualPaymentMethod> {
    const assertQris = async (repo: Repository<ManualPaymentMethod>) => {
      const method = await this.findOrFail(id, repo);
      if (method.type !== ManualMethodType.QRIS) {
        throw new BadRequestException('Only a qris method has an image');
      }
    };
    await assertQris(this.repository);
    const mimeType = detectImageMimeType(image);
    if (!mimeType) {
      throw new BadRequestException('QRIS image must be PNG, JPEG or WebP');
    }
    const qris = await readStaticQris(image);
    // Locked: a PATCH in parallel must not save the old image's payload over this one.
    return this.locked(async (manager) => {
      const repo = manager.getRepository(ManualPaymentMethod);
      await assertQris(repo);
      await repo.update(id, {
        image,
        imageMimeType: mimeType,
        qrisPayload: qris?.payload ?? null,
        qrisFrame: qris?.frame ?? null,
        ...(qris === null && { qrisAutoAmount: false }),
      });
      return this.findOrFail(id, repo);
    });
  }

  /**
   * The image, or null when there is none. withDeleted: the public URL keeps
   * serving old orders, also when the method was deleted or changed type since.
   * With sha: only while it is still that image.
   */
  async getImage(
    id: string,
    withDeleted: boolean,
    sha?: string,
  ): Promise<{ image: Buffer; mimeType: string } | null> {
    const query = this.repository
      .createQueryBuilder('m')
      .addSelect('m.image')
      .where('m.id = :id', { id });
    if (withDeleted) query.withDeleted();
    const row = await query.getOne();
    if (!row?.image) return null;
    if (sha !== undefined && sha !== imageSha(row.image)) return null;
    const mimeType =
      row.imageMimeType ??
      (withDeleted ? detectImageMimeType(row.image) : null);
    return mimeType ? { image: row.image, mimeType } : null;
  }

  async setPaymentMode(mode: PaymentMode): Promise<void> {
    await this.locked(async (manager) => {
      if (
        mode === PaymentMode.MANUAL &&
        (await manager.getRepository(ManualPaymentMethod).count({
          where: { isActive: true },
        })) === 0
      ) {
        throw noActiveMethod();
      }
      await manager.query(
        `UPDATE platform_settings SET payment_mode = $1, updated_at = now() WHERE id = 1`,
        [mode],
      );
    });
  }

  private async locked<T>(
    work: (manager: EntityManager) => Promise<T>,
  ): Promise<T> {
    await this.settingsService.get(); // the row to lock must exist
    return this.dataSource.transaction(async (manager) => {
      await manager.query(
        'SELECT 1 FROM platform_settings WHERE id = 1 FOR UPDATE',
      );
      return work(manager);
    });
  }

  /** Taking id's active method away must leave one when payment_mode is manual. */
  private async assertAnotherActive(manager: EntityManager, id: string) {
    const [{ payment_mode }] = await manager.query<
      { payment_mode: PaymentMode }[]
    >('SELECT payment_mode FROM platform_settings WHERE id = 1');
    if (payment_mode !== PaymentMode.MANUAL) return;
    const others = await manager
      .getRepository(ManualPaymentMethod)
      .createQueryBuilder('m')
      .where('m.is_active AND m.id <> :id', { id })
      .getCount();
    if (others === 0) throw noActiveMethod();
  }

  private async findOrFail(
    id: string,
    repo: Repository<ManualPaymentMethod>,
  ): Promise<ManualPaymentMethod> {
    const method = await repo.findOneBy({ id });
    if (!method) {
      throw new NotFoundException(`Manual payment method ${id} not found`);
    }
    return method;
  }
}

/**
 * New type: provider and name are re-chosen (applyIdentity then requires them),
 * qris drops the account. The image bytes stay, since old orders' snapshots
 * link to them, but without imageMimeType they are no longer this method's
 * image: coming back to qris needs a new upload.
 */
export function applyTypeChange(
  m: ManualPaymentMethod,
  type: ManualMethodType,
) {
  if (type === m.type) return;
  m.type = type;
  m.provider = null;
  m.name = '';
  m.imageMimeType = null;
  m.qrisPayload = null;
  m.qrisFrame = null;
  m.qrisAutoAmount = false;
  if (type === ManualMethodType.QRIS) {
    m.accountNumber = null;
    m.accountHolder = null;
  }
}

const unknownProvider = (code: string, type: ManualMethodType) =>
  codedError(
    HttpStatus.BAD_REQUEST,
    'UNKNOWN_PAYMENT_PROVIDER',
    `${code} is not a ${type} provider`,
  );

/**
 * qris: free name, no provider. bank/ewallet: provider from the catalog, name
 * follows it - except Bank Lainnya (OTHER_BANK), whose name is typed.
 */
export function applyIdentity(
  m: ManualPaymentMethod,
  changes: ManualMethodChanges,
) {
  if (m.type === ManualMethodType.QRIS) {
    if (changes.provider !== undefined) {
      throw new BadRequestException('A qris method has no provider');
    }
    if (changes.name !== undefined) m.name = changes.name;
    if (!m.name?.trim()) throw new BadRequestException('name is required');
    return;
  }
  if (changes.provider !== undefined) {
    const provider = findProvider(changes.provider);
    if (provider?.type !== m.type) {
      throw unknownProvider(changes.provider, m.type);
    }
    // Switching to Bank Lainnya drops the catalog name: a typed one is required.
    if (provider.code === OTHER_BANK && m.provider !== OTHER_BANK) m.name = '';
    m.provider = provider.code;
    if (provider.code !== OTHER_BANK) m.name = provider.name;
  }
  // Old rows the migration could not match get one on their first edit.
  if (!m.provider) {
    throw new BadRequestException(`A ${m.type} method needs provider`);
  }
  if (m.provider !== OTHER_BANK) {
    if (changes.name !== undefined) {
      throw new BadRequestException(
        `A ${m.type} method takes its name from provider; do not send name`,
      );
    }
    return;
  }
  if (changes.name !== undefined) m.name = changes.name;
  m.name = (m.name ?? '').trim();
  if (!m.name) {
    throw new BadRequestException('Bank Lainnya (provider other) needs name');
  }
}

/** Turning it on reads the stored image when that was not done yet (uploaded before the payload or the frame was kept). */
async function applyAutoAmount(
  m: ManualPaymentMethod,
  on: boolean,
  repo: Repository<ManualPaymentMethod>,
) {
  if (m.type !== ManualMethodType.QRIS) {
    throw new BadRequestException('Only a qris method has qris_auto_amount');
  }
  // No imageMimeType: the bytes, if any, are from before a type change and not this method's image.
  if (on && !(m.qrisPayload && m.qrisFrame) && m.imageMimeType) {
    const row = await repo.findOne({
      where: { id: m.id },
      select: { id: true, image: true },
    });
    const qris = row?.image ? await readStaticQris(row.image) : null;
    m.qrisPayload = qris?.payload ?? null;
    m.qrisFrame = qris?.frame ?? null;
  }
  if (on && !m.qrisPayload) {
    throw codedError(
      HttpStatus.BAD_REQUEST,
      'QRIS_NOT_READABLE',
      'No static Rupiah QRIS could be read from the image of this method',
    );
  }
  m.qrisAutoAmount = on;
}

function assertValid(m: ManualPaymentMethod) {
  if (m.type === ManualMethodType.QRIS) {
    if (m.accountNumber !== null || m.accountHolder !== null) {
      throw new BadRequestException(
        'A qris method has no account_number or account_holder',
      );
    }
    if (m.isActive && !m.imageMimeType) {
      throw codedError(
        HttpStatus.BAD_REQUEST,
        'QRIS_IMAGE_REQUIRED',
        'Upload the QRIS image before activating this method',
      );
    }
    return;
  }
  if (!m.accountNumber || !/^\d{5,30}$/.test(m.accountNumber)) {
    throw new BadRequestException(
      `A ${m.type} method needs account_number (5-30 digits)`,
    );
  }
  if (!m.accountHolder?.trim() || m.accountHolder.length > 100) {
    throw new BadRequestException(
      `A ${m.type} method needs account_holder (max 100 characters)`,
    );
  }
}
