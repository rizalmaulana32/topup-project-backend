/** Shared guard and demo login for the local demo seeds (seed-*-demo.ts). */
import * as bcrypt from 'bcrypt';
import * as dotenv from 'dotenv';
import { DataSource } from 'typeorm';

export const DEMO_ADMIN_EMAIL = 'demo.admin@seed.yaytopup.test';
export const DEMO_ADMIN_PASSWORD = 'password123';

/** Throws unless DB_HOST is localhost/127.0.0.1, NODE_ENV != production and the provider is mock. */
export function assertLocalDev() {
  dotenv.config();
  const host = process.env.DB_HOST ?? 'localhost';
  const nodeEnv = process.env.NODE_ENV ?? '';
  const vendor = process.env.PROVIDER_TOP_UP_VENDOR ?? 'mock';
  if (
    !['localhost', '127.0.0.1'].includes(host) ||
    nodeEnv === 'production' ||
    vendor !== 'mock'
  ) {
    throw new Error(
      `Refusing to seed: DB_HOST=${host}, NODE_ENV=${nodeEnv || '(unset)'}, PROVIDER_TOP_UP_VENDOR=${vendor}. ` +
        'Local development only (DB_HOST localhost/127.0.0.1, NODE_ENV != production, mock provider).',
    );
  }
}

/** The local superadmin demo login: created if missing, never changed or deleted. Returns its user id. */
export async function ensureDemoAdmin(db: DataSource): Promise<string> {
  let [admin] = await db.query<{ id: string }[]>(
    `SELECT id FROM users WHERE email = $1`,
    [DEMO_ADMIN_EMAIL],
  );
  if (!admin) {
    [admin] = await db.query<{ id: string }[]>(
      `INSERT INTO users (name, email, password_hash, role, status)
       VALUES ('Demo Admin', $1, $2, 'superadmin', 'active') RETURNING id`,
      [DEMO_ADMIN_EMAIL, await bcrypt.hash(DEMO_ADMIN_PASSWORD, 10)],
    );
  }
  return String(admin.id);
}
