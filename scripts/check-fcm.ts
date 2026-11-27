/**
 * Checks FIREBASE_SERVICE_ACCOUNT_JSON from .env by fetching a Google access
 * token with it. Never prints the credential or the token.
 *
 *   npm run check:fcm                        # credentials only
 *   npm run check:fcm -- --token <fcm token> # also send one test notification
 *
 * The test notification uses the real manual-order message builder with a
 * made-up order (TRX-TEST-FCM), so tapping it opens a 404 detail in the app.
 */
import * as dotenv from 'dotenv';
import { cert, Credential, initializeApp } from 'firebase-admin/app';
import { getMessaging } from 'firebase-admin/messaging';
import {
  buildManualOrderMessage,
  parseServiceAccount,
} from '../src/notifications/notifications.service';
import { PaymentMethod } from '../src/transactions/entities/transaction.entity';

dotenv.config({ quiet: true });

async function main() {
  const account = parseServiceAccount(
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON,
  );
  if (!account) throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON is not set');

  let credential: Credential;
  try {
    credential = cert(account);
  } catch {
    // cert() errors can quote the key.
    throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON is invalid');
  }
  await credential.getAccessToken();
  console.log(`OK, project: ${account.projectId}`);

  const flag = process.argv.indexOf('--token');
  if (flag === -1) return;
  const token = process.argv[flag + 1];
  if (!token) throw new Error('--token needs an FCM registration token');

  const messageId = await getMessaging(initializeApp({ credential })).send({
    ...buildManualOrderMessage({
      id: 'TRX-TEST-FCM',
      grossAmount: '50137.00',
      targetUserId: '1000007',
      paymentMethod: PaymentMethod.MANUAL_QRIS,
    }),
    token,
  });
  console.log(`Test notification sent: ${messageId}`);
}

main().catch((error: Error) => {
  console.error(`FAILED: ${error.message}`);
  process.exit(1);
});
