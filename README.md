# Topup & Affiliate Platform — Backend

A REST API for a game coin top-up service with a built-in affiliate program. Customers buy coin packages and pay through Duitku, affiliates earn commission on purchases made through their referral link, and superadmins run approvals, commission rules, and payouts.

Built with NestJS, PostgreSQL (via TypeORM), and Duitku for payments and payouts. No frontend here — this is the API only.

## Stack

- NestJS 11 + TypeScript
- PostgreSQL + TypeORM
- Duitku (Pop/createInvoice for payments, Disbursement/Transfer Online for affiliate withdrawals)
- JWT auth (access + refresh tokens) with bcrypt password hashing
- Jest for unit + e2e tests

## Getting started

```bash
npm install

# start a local Postgres (docker-compose.yml is already set up)
docker compose up -d

# copy the example env and fill in real values
cp .env.example .env

npm run start:dev
```

The app boots on `http://localhost:3000` with everything under the `/api/v1` prefix.

Once it's running, there's also a live interactive API explorer at **`http://localhost:3000/api/docs`** — same endpoints as the reference below, but you can actually try requests from the browser (there's an "Authorize" button for pasting a JWT once you've logged in).

### Environment variables

| Variable | What it's for |
|---|---|
| `DB_HOST`, `DB_PORT`, `DB_USERNAME`, `DB_PASSWORD`, `DB_NAME` | Postgres connection |
| `DUITKU_MERCHANT_CODE`, `DUITKU_API_KEY` | Your Duitku merchant credentials |
| `DUITKU_ENV` | `sandbox` (default) or `production` — picks which Duitku base URL to call |
| `DUITKU_CALLBACK_URL`, `DUITKU_RETURN_URL` | Sent with every invoice creation request — where Duitku posts the payment callback, and where the customer is redirected after paying |
| `PROVIDER_TOP_UP_VENDOR` | `mock` (default) or `momo` — picks which `ProviderTopUpPort` implementation actually delivers coins |
| `MOMO_MERCHANT_ID`, `MOMO_API_SECRET` | Your MomoLive Coin Merchant credentials — only read when `PROVIDER_TOP_UP_VENDOR=momo` |
| `MOMO_BASE_URL` | MomoLive API base URL — defaults to the sandbox (`https://proxytest.momoindo.com`) |
| `JWT_SECRET` | Signs access/refresh tokens |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_FROM` | Optional — sends a notification email on every contact form submission. If left unset, submissions are still stored, just no email goes out (logged instead). |
| `SUPPORT_NOTIFICATION_EMAIL` | Optional — where contact form notifications are sent. No address, no email (submissions are still stored either way). |
| `FIREBASE_SERVICE_ACCOUNT_JSON` | Optional — Firebase service account for push notifications to the admin mobile app (see below). If unset or invalid, the app logs one warning at startup and skips every push. |
| `PAYMENT_PROOF_DIR` | Folder for manual-order payment proof images (default `./storage/payment-proofs`, relative to the working directory; created on start). Must be outside `dist/` (the build wipes it) and kept across deploys; on the server prefer an absolute path. Not in the DB, so `pg_dump` backups do not include the images |
| `TX_BOT_TOKEN`, `TX_BOT_CHAT_IDS` | Optional — Telegram bot token and comma-separated chat IDs for transaction alerts (created + successful) (see below). Either one empty = alerts off. |
| `PORT`, `NODE_ENV` | Standard stuff |

`.env` is gitignored — never commit real keys.

### Bot Telegram transaksi

The backend sends one Telegram message to each chat in `TX_BOT_CHAT_IDS` twice per transaction: **🆕 Transaksi Dibuat** when a checkout finishes (LinkQu: after the invoice reference is saved in `attachLinkQuReference`; manual: after `checkout-manual` saves the order) and **✅ Transaksi Berhasil** when coins are delivered (`markProviderResult` with success, for both LinkQu payments and approved manual orders). Each message has the transaction ID, time (WIB), Momo ID, amount, coins and bonus, and payment method (manual orders include the payment snapshot; the success message also names the handler). An abandoned checkout only ever gets the first message. It's fire-and-forget — a Telegram failure is logged (never the token) and never affects the transaction. Leave `TX_BOT_TOKEN` or `TX_BOT_CHAT_IDS` empty to turn it off.

### Push notifications (FCM)

1. Firebase Console → Project settings → Service accounts → **Generate new private key** (downloads a JSON file).
2. Put it in `.env` as one line, either base64 (`base64 < key.json | tr -d '\n'`) or the raw JSON: `FIREBASE_SERVICE_ACCOUNT_JSON=<value>`. Keep the key on one line only, a second empty `FIREBASE_SERVICE_ACCOUNT_JSON=` line further down overrides it. Then delete the downloaded file.
3. Check it, without printing the key:

```bash
npm run check:fcm                          # → OK, project: <project_id>
npm run check:fcm -- --token <fcm token>   # also sends one test notification to that phone
```

### Database

Schema is managed with real TypeORM migrations (`src/migrations/`, `src/data-source.ts`) — `synchronize` is off everywhere. After `docker compose up -d`, run:

```bash
npm run build
npm run migration:run
```

To make a schema change: edit an entity, then `npm run migration:generate -- src/migrations/YourMigrationName` (needs a running DB to diff against), review the generated file, and run `migration:run` again.

## Testing

```bash
npm test          # unit tests
npm run test:e2e  # e2e tests against a real local Postgres — always runs serially (--runInBand)
```

The e2e suite spins up the real app against Docker Postgres and hits actual HTTP endpoints, so make sure `docker compose up -d` is running first.

## API Reference

Everything below is prefixed with `/api/v1`. Auth-protected routes need `Authorization: Bearer <access_token>`. Prefer clicking through it instead? Run the app and open `/api/docs`.

Referral codes (`affiliate_code`, `referral_code`, `code`) are accepted in any letter case with spaces around them, everywhere: `aff-7k2qx9` is `AFF-7K2QX9`. They are uppercased before they are validated, looked up and stored. The `referral_code` filter of `GET /admin/transactions` and `/admin/transactions/export` also finds old rows stored in lower case. Transactions from before this change keep their code and commission as they are.

### Customer / top-up (public, no login needed)

| Method | Path | What it does |
|---|---|---|
| `GET` | `/topup/products` | List active coin packages a customer can buy |
| `GET` | `/topup/products/:id/payment-methods` | List Duitku payment methods and their fees for that product's selling price, before checkout — amount is looked up server-side, never trusted from the client |
| `GET` | `/topup/affiliate-code/:code` | Check whether an affiliate code earns commission right now. Returns `{ valid, affiliate_name }` |
| `POST` | `/topup/check-id` | Validate a game/user ID before checkout. Body: `{ game_code, user_id, zone_id? }`. Returns `{ username, avatar_url }` — `avatar_url` is `null` on the mock provider |
| `POST` | `/topup/checkout` | Start a purchase. Body: `{ product_id, target_user_id, target_zone_id?, affiliate_code? }`. Returns a Duitku invoice URL to pay. |
| `GET` | `/topup/transactions/:id` | Check a transaction's status (useful after redirecting back from Duitku). Includes `admin_fee` — Duitku's own transaction fee, fetched live once a `duitku_reference` exists; `null` if not yet available or the lookup fails |

### Manual orders — customer (public, no login needed)

Manual payment (QRIS, bank transfer or e-wallet, see manual payment methods below) is a real order, offered when `payment_mode` is `manual`: a unique code (Rp 1–50, next in one global sequence after the newest manual order's, wrapping to 1, skipping codes whose total is still in use, including orders expired or rejected < 24 h ago and codes other customers hold via `manual-code`; older orders can still be approved but no longer hold their total) makes the total traceable on the bank statement, the customer presses "Saya sudah bayar", the phones of whoever approves get a push, and a superadmin approves. While the superadmin is Off, one chosen admin approves too, within their `coin_limit` (see approval delegation below); other admins only send coin, via `/admin-panel`. Rules: PRD `2026-11-23-order-manual-design.md` (yaytopup_admin_mobile repo). Errors carry a `code`: `{ statusCode, code, message, data? }`.

| Method | Path | What it does |
|---|---|---|
| `GET` | `/topup/config` | Also returns `payment_mode` (`linkqu`\|`manual`), `payment_proof_required` (boolean, `PATCH /admin/settings`, off by default: every new manual order needs a payment proof before `confirm-payment`; orders already made keep their rule), `manual_payment_methods` (active ones `{ id, type: qris\|bank\|ewallet, name, provider, logo_url, account_number, account_holder, image_url }` in display order; always `[]` in `linkqu` mode), `manual_order_expiry_minutes` (10) |
| `GET` | `/topup/manual-payment-methods/:id/image` | A method's QRIS image (the `image_url` above). Still served for inactive and deleted methods so old orders keep it; `404` if none |
| `GET` | `/topup/payment-providers/:code/logo` | A bank/e-wallet logo (the `logo_url` above): 128 px PNG from `assets/payment-logos/` (sources in its `SOURCES.md`), cached a week. `404` for a code not in the catalog or without a file |
| `POST` | `/topup/manual-code` | Shows the code before checkout. Body `{ amount, target_user_id, reservation_token? }` (same validation as checkout-custom). 20 per 10 min per IP. Returns `{ unique_code, gross_amount, reservation_token, expires_at }`; the code is held for that Momo ID for 15 minutes from the last call (a constant). Send `reservation_token` back on every call: a live token keeps the same code, also for a new amount unless that total is taken (then a new code, same token). Without a live token: a new code and token, and an older held code of the same ID is let go (one reservation per ID). From Rp 300.000: `unique_code`, `reservation_token`, `expires_at` null and nothing is held. A held code does not move the sequence (only an order does), so customers with different amounts may see the same code; same lock as checkout, so two customers never hold the same total. Expired reservations stop holding at once; the minute cron deletes those expired > 1 day. `503 UNIQUE_CODE_EXHAUSTED` |
| `POST` | `/topup/checkout-manual` | Body `{ amount, target_user_id, target_zone_id?, affiliate_code?, manual_payment_method_id, reservation_token?, without_unique_code? }`. `without_unique_code: true` (below Rp 300.000; ignored from Rp 300.000) orders without a code: `unique_code` null, `gross_amount` = `amount`, no code coin, `unique_code_waived: true` (in every checkout response), the held code of `reservation_token` is let go and the sequence does not move; the payment proof is then required before confirming. `409 TOTAL_IN_USE` ("Nominal ini sedang dipakai order lain, ubah sedikit nominal atau pakai kode unik") when `amount` itself is the total of a live order (with or without a code) or of another customer's held code. An order without a code keeps its total taken for coded orders too. With a live `reservation_token` for the same ID and amount the order gets the code shown by `manual-code`; otherwise a code is picked as without a token and the response has `unique_code_changed: true` when it differs from the reserved one (only present when `reservation_token` was sent). 5 per 10 min per IP. `payment_method` follows the method type (`qris`→`manual_qris`, `bank`→`manual_transfer`, `ewallet`→`manual_ewallet`). Pricing = checkout-custom without the 0.7% extra coin; `gross_amount` and `coin_amount` both include `unique_code`. From Rp 300.000 there is no unique code (`unique_code` null, `gross_amount` = `amount`). Returns `payment_token` once (only its SHA-256 is stored) and `manual_payment` (the method as of checkout, kept on the order; for a `qris` method with `qris_auto_amount` on it has `qris_payload`, the text of a QRIS with `gross_amount` filled in, to render as a QR code, `qris_merchant`, and `qris_frame` `{ image_url, x, y, size }`: the QRIS image and where its QR is, as fractions (`x` and `size` of the width, `y` of the height), to draw that QR in its place; null when the QR is tilted or small, and its `image_url` is `404` once the image is replaced, so show the QR without a frame then; otherwise all three are null and `image_url` is the QR to show). `409 ACTIVE_MANUAL_ORDER` (one running order per Momo ID), `400 MANUAL_METHOD_DISABLED` (`linkqu` mode, or the method is missing/inactive/deleted), `503 UNIQUE_CODE_EXHAUSTED` |
| `POST` | `/topup/transactions/:id/confirm-payment` | Body `{ payment_token }`, 10/min per IP, `200`. Once; within 10 minutes, or late on an order expired less than 24 h ago. Sends the FCM push. `403 INVALID_PAYMENT_TOKEN`, `409 PAYMENT_PROOF_REQUIRED` (`payment_proof_required` and no proof uploaded yet; optional for other orders), `409 ORDER_NOT_CONFIRMABLE` |
| `POST` | `/topup/transactions/:id/payment-proof` | multipart: `file` + `payment_token`. 5 per 10 min per IP, `200`, returns the status object. JPEG/PNG/WebP checked by the bytes (not the name or header), max 1 MB (`413` above; the web compresses first). While pending or expired, confirmed or not, and < 24 h old; a new upload replaces the old file. Stored on disk as `PAYMENT_PROOF_DIR/<transaction id>.<ext>`, deleted the next Sunday 23:59 WIB. `403 INVALID_PAYMENT_TOKEN`, `400 INVALID_PROOF_IMAGE`, `409 ORDER_NOT_ACCEPTING_PROOF` |
| `POST` | `/topup/transactions/:id/cancel` | Body `{ payment_token }`, 10/min per IP, `200`. Only unconfirmed, within 10 minutes. `409 ORDER_NOT_CANCELLABLE` |
| `GET` | `/topup/transactions/:id` | Also returns `payment_method`, `customer_confirmed_at`, `unique_code`, `unique_code_waived`, `payment_proof_required` (boolean: the customer waived the unique code, or the setting of that name was on at checkout), `payment_proof_uploaded` (boolean; the image is never public), `reject_reason`, `manual_payment` (null for LinkQu and for old orders it couldn't be filled in for; `qris_payload`/`qris_merchant`/`qris_frame` are absent on orders from before that feature); for manual orders `expired_at` = created + 10 min and an unconfirmed order past it already reads `expired` |

Unconfirmed manual orders flip to `expired` after 10 minutes (cron every minute); confirmed ones never expire. Payment proofs are deleted every Sunday at 23:59 WIB (cron, in batches): each proof goes at the first Sunday 23:59 WIB after its upload (`payment_proof.delete_at` for admins), pending orders included; the file is unlinked and the order keeps `payment_proof_uploaded_at` and gets `payment_proof_deleted_at`. If the backend is down at that minute, those proofs wait until the next Sunday. `payment_mode` allows one way to pay at a time: `linkqu` refuses `checkout-manual` (`400 MANUAL_METHOD_DISABLED`), `manual` refuses `checkout-custom` (`400 LINKQU_DISABLED`). `/topup/estimate` and the LinkQu webhook behave the same in both modes, and orders already running finish after a switch.

### Contact (public, no login needed)

| Method | Path | What it does |
|---|---|---|
| `POST` | `/contact` | Submit a support/partnership message. Body: `{ name, email, message }`. Always stored; also emails `SUPPORT_NOTIFICATION_EMAIL` if SMTP is configured. |

### Auth

| Method | Path | What it does |
|---|---|---|
| `POST` | `/auth/login` | Body: `{ email, password }`. Returns access + refresh tokens. |
| `POST` | `/auth/refresh` | Body: `{ refresh_token }`. Returns a fresh access token. |

### Affiliate

| Method | Path | Auth | What it does |
|---|---|---|---|
| `GET` | `/affiliate/check-referral-code?code=` | none | Check an upline code (admin or super affiliate) before the superadmin creates an affiliate under it. Public sign-up was closed on 2026-11-30: there is no `/affiliate/register` and no `/affiliate/check-email`; affiliates are created by the superadmin with `POST /admin/affiliates`, or registered by a super affiliate with `POST /super-affiliate/affiliates` and then approved by the superadmin. |
| `GET` | `/affiliate/dashboard` | affiliate | Referral stats, commission balance, commission history, and current bank details |
| `GET` | `/affiliate/transactions` | affiliate | Own referred transactions, newest first. `?search=&status=paid\|pending\|expired&source=gateway\|manual_order\|manual&date_from=&date_to=&weekday=&amount_min=&amount_max=&limit&offset` (dates inclusive YYYY-MM-DD, WIB; none = all time) → `{ items, total, limit, offset, summary }`. `summary` = `{ transaction_count, gross_amount, manual_coin, commission }` over every matching paid transaction, not just the page: `status`, `limit` and `offset` do not change it, all other filters do. `gross_amount` is Rupiah (`gateway` + `manual_order`), `manual_coin` is coins (`manual`), `commission` is the Rupiah really credited for those transactions (balance adjustments and withdrawal refunds excluded); amounts are strings with 2 decimals. Dates use the transaction's `created_at`, as in the list, while `GET /admin/commission-summary` uses the day the commission was credited, so the figures can differ around midnight |
| `GET` | `/affiliate/commissions` | affiliate | Own commission history (referral commissions, withdrawals, refunds, adjustments), newest first. `?search=&type=credit\|debit&date_from=&date_to=&weekday=&amount_min=&amount_max=&limit&offset` (dates inclusive YYYY-MM-DD, WIB; none = all time) → `{ items, total, limit, offset, summary }`. `summary` has the same fields as in `GET /affiliate/transactions`, over every referral commission credited in the range: `transaction_count` = transactions that earned one, `gross_amount` = their Rupiah, `manual_coin` = coins of manual sends, `commission` = Rupiah credited. `type`, `limit` and `offset` do not change it, all other filters do (`amount_min`/`amount_max` are on the commission, as in the list). Withdrawals, refunds and balance adjustments never count; transactions under an older referral code do. Dates use the day the commission was credited, not the day the transaction was made, so it can differ from the `summary` of `/affiliate/transactions` |
| `PATCH` | `/affiliate/bank-details` | affiliate | Add or update your own payout bank details. Body: `{ bank_name?, account_number?, account_holder? }` — partial update, own profile only |
| `POST` | `/affiliate/withdraw` | affiliate | Request a payout. Body: `{ amount, method?, momo_user_id? }`. `method` is `bank` (default, manual transfer to the bank account on file) or `momo_coin` (coins sent to `momo_user_id` on approval, 1 coin = Rp1 of `net_amount`; the Momo ID is checked with MomoLive at request time). Only works once balance ≥ the minimum withdrawal amount. |

### Super affiliate (affiliate registration)

| Method | Path | Auth | What it does |
|---|---|---|---|
| `POST` | `/super-affiliate/affiliates` | super affiliate | Register an affiliate under yourself (10/min per client IP). Body: `{ name, email, password (min 8), bank_name, account_number, account_holder, phone_number, commission_rate }`; `commission_rate` is required, 0–5 with at most 2 decimals, and only the superadmin can change it afterwards. The upline is always the logged-in super affiliate: `referral_code` or any other extra field → `400`. The account is `pending_approval`, without an affiliate code, until `POST /admin/affiliates/:id/approve`. Returns `{ affiliator_id, name, email, status, commission_rate, joined_at }`. 409 if the email is registered, 403 if your account is inactive; nothing is created on either. |
| `GET` | `/super-affiliate/affiliates` | super affiliate | Own downline; each item includes `status`, `commission_rate` and `approved_at` (`inactive` with `approved_at` null = registration rejected). `downline_count` in `GET /super-affiliate/dashboard` and `GET /admin/super-affiliates` counts only affiliates with `approved_at` set, not pending or rejected registrations |

### Superadmin

Everything here needs a superadmin JWT. There's no self-registration for admins — those accounts get created directly in the database.

| Method | Path | What it does |
|---|---|---|
| `GET` | `/admin/affiliates` | List affiliate registrations. Filter with `?status=pending_approval\|active\|inactive`, `?admin_profile_id=`, paginate with `?limit=&offset=`. Each item has `period_stats` (`transaction_count`, `gross_amount`, `commission`) — paid referred transactions within `?date_from=&date_to=` (YYYY-MM-DD, both inclusive; periode 1 = 1–15, periode 2 = 16–end of month), counted by when the commission was credited and including sales under an older referral code. Without dates it covers all time. When `date_from` and/or `date_to` is given, `commission_balance` is the commission earned in that range instead of the live balance; the live balance is always in `current_commission_balance`. |
| `POST` | `/admin/affiliates` | Create an affiliate, active at once. Body: `{ name, email, password (min 8), bank_name, account_number, account_holder, phone_number, referral_code? }`, where `referral_code` is the optional upline (admin or super affiliate). Commission rate = the global rate; an affiliate code is generated and `approved_by`/`approved_at` are the superadmin. Returns the same object as `GET /admin/affiliates/:id`. 409 if the email is registered, 400 for an unknown upline; nothing is created on either. |
| `GET` | `/admin/affiliates/:id/transactions` | One affiliate's referred transactions: same filters, `items` and `summary` as `GET /affiliate/transactions` |
| `GET` | `/admin/affiliates/:id/commissions` | One affiliate's commission history: same filters, `items` and `summary` as `GET /affiliate/commissions` |
| `POST` | `/admin/affiliates/:id/approve` | (for affiliates registered by a super affiliate, and applications still `pending_approval` from before sign-up closed) Approve an affiliate — activates them and generates their referral code; `commission_rate` stays as registered |
| `POST` | `/admin/affiliates/:id/reject` | Reject an affiliate |
| `PATCH` | `/admin/affiliates/:id/commission-rate` | Override one affiliate's commission rate. Body: `{ commission_rate }` |
| `PATCH` | `/admin/affiliates/:id/email` | Change an affiliate's login email (`:id` = affiliate profile id), whatever their status. Body: `{ email }`, trimmed and lowercased. Status, approval, password and running sessions stay. Returns `{ profile_id, email }`. `409` if another account uses it, `404` for an unknown or deleted affiliate |
| `PATCH` | `/admin/super-affiliates/:id` | Edit a super affiliate (`:id` = profile id); only the fields sent change. Body: `{ name?, email?, referral_code?, commission_rate?, threshold_mode?, threshold_amount?, status? }`. `email` as above. `409` if another account uses the email or the code, and then nothing is changed |
| `PATCH` | `/admin/manual-admins/:id` | Edit an admin (`:id` = profile id); only the fields sent change. Body: `{ name?, email?, password?, referral_code? }`. `email` and `409` as for super affiliates |
| `POST` | `/admin/manual-admins/:id/reset-coin-limit` | Reset one admin's coin limit (`:id` = admin profile id). Body: `{ coin_limit }`, required whole number 0–999999999999, else `400`; unknown or deleted admin → `404`. It replaces what is left of `coin_limit` and restarts `coin_sent_since_reset` at 0; `total_coin_sent` (lifetime) and the send history do not change. Returns `{ profile_id, coin_limit, total_coin_sent, coin_sent_since_reset, coin_limit_reset_at }`. To add to or deduct from the limit use `PATCH /admin/manual-admins/:id/coin-limit` `{ amount }`. Active schedules go on with the new limit, paused ones stay paused until resumed |
| `GET` | `/admin/settings` | View global commission rate + minimum withdrawal amount + admin's own payout bank details |
| `PATCH` | `/admin/settings` | Update them. Body: `{ global_commission_rate?, minimum_withdrawal_amount?, admin_bank_name?, admin_account_number?, admin_account_holder? }` |
| `GET` | `/admin/products` | List the full product catalog |
| `POST` | `/admin/products` | Add a product. Body: `{ name, provider_code, base_price, selling_price, coin_amount, bonus_coin?, flag? }` |
| `PATCH` | `/admin/products/:id` | Edit a product (price, coin amount, bonus, flag, status, etc.) |
| `DELETE` | `/admin/products/:id` | Soft-delete a product — hidden from every listing, row stays in the database so past transactions still resolve |
| `GET` | `/admin/withdrawals` | List withdrawal requests. Filter with `?status=pending\|approved\|rejected\|paid\|failed` (`success` is accepted as an alias for `paid`) and `?method=bank\|momo_coin`. Each item has `method`, `momo_user_id` and `coin_amount` (coin withdrawals only; bank fields are null for those) |
| `POST` | `/admin/withdrawals/:id/approve` | Approve a withdrawal. `bank`: sign-off only, transfer manually then call `/process`. `momo_coin`: sends the coins right away and marks it `paid`; if the send fails it stays `pending` (502) so you can retry or reject |
| `POST` | `/admin/withdrawals/:id/reject` | Decline a withdrawal before it's sent to Duitku (bad bank details, fraud, etc.) — refunds the locked balance |
| `GET` | `/admin/transactions` | Monitor all transactions, paginated |
| `GET` | `/admin/transactions/user-summary` | One Momo ID's summary for the monitor. `?target_user_id=` (required, trimmed 1–64) `&period=today\|week\|month\|custom\|all` (`today` = 00:00 WIB to now, `week` = Monday 00:00 WIB to now, `month` = the 1st 00:00 WIB to now, `custom` needs `date_from` + `date_to`, YYYY-MM-DD inclusive WIB, max 366 days; `all` = everything up to now, `date_from` null; dates with `today`/`week`/`month`/`all` → `400`). Returns `target_username`, `customer_name` (latest manual top-up), the `date_from`/`date_to` used, `coin_total`/`send_count` (successful coin sends only) split `by_source` `order` (LinkQu + manual order) / `manual_topup` / `admin_transfer` as `{ count, coin }`, `paid_amount`/`paid_count` (paid transactions by `paid_at`, rupiah), `pending_count` (pending transactions + active/paused manual top-ups created in the range). No data → zeros, not `404`. Unknown parameters → `400`. Demo data: `npm run seed:user-summary-demo` (local only) |
| `GET` | `/admin/transactions/top-users` | Pengguna Teratas: Wowo IDs ranked by coins received. `?period=all\|today\|month\|custom` (default `all`; `month` = the 1st 00:00 WIB to now; `custom` needs `date_from` + `date_to` as in user-summary, dates with any other period → `400`) `&limit=1–100` (default 20) `&offset`. Basis: successful coin sends in the range per `target_user_id` (IDs with none are not listed), ordered `coin_total` desc, `send_count` desc, `target_user_id` asc (stable pages). Returns `{ period, date_from, date_to, total, limit, offset, items }`, each item `rank`, `target_user_id`, `target_username`, `customer_name`, `coin_total`, `send_count`, `by_source`, `paid_amount`/`paid_count` (paid transactions by `paid_at` in the range), `last_sent_at`. Unknown parameters → `400`. Demo data: `npm run seed:top-users-demo` (local only) |
| `GET` | `/admin/provider/balance` | Check the merchant's remaining coin balance with the Provider Top-Up vendor (MomoLive) |
| `GET` | `/admin/provider/coin-sends` | Every coin send to MomoLive, newest first. `?channel=linkqu\|manual&status=pending\|success\|rejected\|unknown&date_from=&date_to=&q=&limit&offset`: dates inclusive YYYY-MM-DD (Asia/Jakarta, one = that day, max 366 days, none = all time); `q` (1–64 chars, trimmed) = `target_user_id` starting with `q` or `ref_id` exactly `q`. Unknown parameters → `400` |
| `GET` | `/admin/manual-transfers` | Manual transaction history across all admins (one row per send), newest first. `?status=success\|failed\|unknown&date_from=&date_to=&q=&admin_id=&limit&offset`: dates on `sent_at` as above; `q` (1–64 chars) = `momo_user_id` starting with `q` or `customer_name` containing it (`%`, `_` match literally); `admin_id` = the top-up creator's user id |
| `POST` | `/admin/provider/coin-transfer` | Manually transfer coins to a player via the Provider Top-Up vendor. Body: `{ target_user_id, target_zone_id?, coin, reason }`. Support/compensation use only — bypasses payment entirely |
| `GET` | `/admin/duitku/balance` | Check the merchant's Duitku disbursement balance. Currently always returns a rejection — disbursement isn't provisioned on this account yet |
| `GET` | `/admin/platform/balance` | Check the platform's own accumulated revenue balance (sellingPrice − basePrice − commission, credited per paid transaction) |
| `POST` | `/admin/platform/withdraw` | Request a withdrawal from the platform's own revenue to the admin payout account on file (set via `PATCH /admin/settings`). Body: `{ amount }` |
| `POST` | `/admin/platform/withdrawals/:id/approve` | Approve a platform withdrawal — triggers a real Duitku disbursement to the admin's own account |
| `POST` | `/admin/platform/withdrawals/:id/reject` | Decline a platform withdrawal before it's sent to Duitku — refunds the locked balance |
| `GET` | `/admin/platform/withdrawals` | List platform withdrawal requests. Filter with `?status=pending\|rejected\|paid\|failed` (`success` is accepted as an alias for `paid`) |
| `GET` | `/admin/contact-messages` | List contact form submissions. Filter with `?status=open\|resolved` |
| `POST` | `/admin/contact-messages/:id/resolve` | Mark a submission resolved |
| `DELETE` | `/admin/contact-messages/:id` | Soft-delete a submission — hidden from listings, row stays in the database |

### Admin panel (role `admin` only)

For manual coin-sender accounts created by a superadmin via `POST /admin/manual-admins`. Everything is scoped to the logged-in admin from the access token — no admin id in any URL. A superadmin token gets `403` here; the superadmin equivalents are under `/admin`.

An admin can create a Partial Berjangka schedule (send `amount_per_send` every `interval_seconds` until `total_amount` is sent) with the same fields as `POST /admin/manual-topups`; each send is deducted from `coin_limit` when it goes out (nothing is reserved up front), and a schedule pauses automatically when the limit runs out, continuing via `resume` after a superadmin tops the limit up.

| Method | Path | What it does |
|---|---|---|
| `GET` | `/admin-panel/me` | Own profile, `referral_code`, `coin_limit` (remaining coin that can be sent), `total_coin_sent` (lifetime), `coin_sent_since_reset` (used since the last limit reset; equals `total_coin_sent` if never reset), `coin_limit_reset_at` (null if never reset; these are also in `GET /admin/manual-admins` and `/:id`), `committed_coin` (still to be sent by unfinished schedules — informational, not reserved) and a transfer summary |
| `POST` | `/admin-panel/manual-topups` | Send coin to a MomoLive ID. Body: `{ momo_user_id, total_amount, customer_name?, amount_per_send?, interval_seconds? }` (min 5; legacy `interval_minutes` still accepted) — `amount_per_send` + interval together make it a schedule. Rejected with `400` if `total_amount` exceeds the remaining `coin_limit`; a schedule that later finds the limit used up auto-pauses until the limit is topped up |
| `GET` | `/admin-panel/manual-topups` | Own manual top-ups. `?status=active\|completed\|cancelled\|paused&limit&offset` |
| `GET` | `/admin-panel/manual-topups/:id/sends` | Per-send history of one own top-up (someone else's → `404`) |
| `POST` | `/admin-panel/manual-topups/:id/pause` / `resume` / `cancel` | Manage one own schedule |
| `GET` | `/admin-panel/transfers` | Every individual coin send across all own top-ups, newest first. `?status=success\|failed&date_from=&date_to=&q=&limit&offset`, filters as in `GET /admin/manual-transfers`; `admin_id` → `400`. Same filters (no `admin_id`) on `GET /affiliate/manual-transactions` and `GET /super-affiliate/manual-transactions` |

### Admin app devices (roles `superadmin` and `admin`)

FCM tokens of the admin mobile app (superadmin and admin). Other roles get `403`; an inactive account or deleted admin gets `403 { statusCode, code: "ADMIN_INACTIVE", message }`. Any admin may register; recipients are chosen when sending:

- `manual_order_confirmed` (notification + `data: { type, transaction_id }`) after "Saya sudah bayar", only while the order still awaits confirmation. On: active superadmins. Off: only the approval admin, on all their phones and whatever their `coin_limit`; if they have no token, nobody (logged as a warning).
- `manual_order_handled` (data-only, same `data` keys), so every phone clears that order from its tray: to all active superadmins and admins, after a reject and after an approve that ended in success or unknown. Not when the provider refused (the order is back in "Perlu dicek"). Sent again if the order was handled while `manual_order_confirmed` was still being sent.

Both are `android.priority: high` with a 1 hour TTL.

| Method | Path | What it does |
|---|---|---|
| `POST` | `/admin/devices` | Body `{ token, platform? }` (`platform` is `android`). Registers the caller's phone; a token registered to another account moves to the caller. → `{ registered: true }` |
| `POST` | `/admin/devices/unregister` | Body `{ token }`. Removes the caller's token (on logout). Idempotent. → `{ unregistered: true }` |

### Order Manual (role `superadmin`, or the approval admin while Off)

Same rules on web and the admin app. A superadmin may always use these. An `admin` only while holding approval, checked in the DB on every request (and again inside the approve/reject transaction): else `403 APPROVAL_NOT_DELEGATED`. The approval admin sees every order. Other roles get `403`; an inactive account gets `403 ADMIN_INACTIVE`. Orders an admin handled before this change keep their `handled_by`.

| Method | Path | What it does |
|---|---|---|
| `GET` | `/admin/manual-orders` | `?tab=awaiting_confirmation\|awaiting_payment\|expired\|paid\|rejected&mine=false&limit=20&offset=0` → `{ items, total, limit, offset, counts }`. `awaiting_confirmation` oldest confirmation first, other tabs newest first; `mine=true` = handled by the caller (counts too) |
| `GET` | `/admin/manual-orders/:id` | One order (items here and in the list carry `manual_payment` and `can_approve_rejected`: rejected, so approve with `override_rejection` works; `can_approve` stays `false` there; `unique_code_waived`; `payment_proof`: null or `{ uploaded_at, delete_at, deleted_at, available }`); `404` for LinkQu transactions and cancelled orders |
| `GET` | `/admin/manual-orders/:id/payment-proof` | The proof image (`X-Content-Type-Options: nosniff`, `Cache-Control: private, no-store`); same access as the detail. `404` when none was uploaded or it was deleted |
| `GET` | `/admin/manual-orders/:id/approve-preview` | `?received_amount=20000` (whole Rupiah) → `{ order_amount, received_amount, difference, coin_amount, bonus_coin, unique_code_dropped }` (money as decimal strings), with the current bonus tiers and margin; changes nothing. Same access and errors as approve, but rejected orders may be previewed. `400 INVALID_RECEIVED_AMOUNT` |
| `POST` | `/admin/manual-orders/:id/approve` | Optional body `{ override_rejection?: boolean, received_amount?: integer, expected_coin_amount?: string }` (non-boolean → `400`). `received_amount` with the preview's `coin_amount` as `expected_coin_amount` (both or neither) approves for what was really transferred: `gross_amount`, coin, bonus, limit and commission follow it, `unique_code` becomes null and the order's `amount_adjustment` (`{ original_gross_amount, original_unique_code, original_coin_amount, adjusted_by: { id, name }, adjusted_at }`, else null) keeps the old values; equal to `gross_amount` = a normal approve. `400 INVALID_RECEIVED_AMOUNT` (not whole, < 1, > 2x `gross_amount`, no coin, only one of the two), `409 AMOUNT_CHANGED` (coin differs from `expected_coin_amount`, nothing changed). Pending or expired, with no age limit (`can_reject` keeps its 24 h); with `override_rejection: true` also a rejected order, whose `reject_reason` is kept but no longer public. Sends `coin_amount` (coin_sends source `MANUAL_ORDER`), credits referral commission like a LinkQu payment, no platform revenue. One atomic claim, so two approves send once. The approval admin also pays `coin_amount` from `coin_limit` in the same transaction (given back when the provider refuses, kept when the outcome is unknown; `total_coin_sent` grows on success), else `400 INSUFFICIENT_COIN_LIMIT` with `data: { coin_limit, needed }`; superadmins have no limit. `409 ORDER_ALREADY_HANDLED` (paid, or rejected without the flag) `/ ORDER_NOT_APPROVABLE` (it changed meanwhile) `/ DUPLICATE_COIN_SEND`, `502 COIN_SEND_REJECTED` (order restored, with its old amounts; a rejected one with its old handler, time and reason) / `COIN_SEND_UNKNOWN` (stays paid + provider failed; check Riwayat Kirim Koin) |
| `POST` | `/admin/manual-orders/:id/reject` | Body `{ reason? }` (≤ 200 chars, shown to the customer). No `coin_limit` needed. `409 ORDER_ALREADY_HANDLED / ORDER_NOT_REJECTABLE` |

Approval delegation (superadmin): exactly one admin, or none, holds approval for the whole platform, whatever the superadmin does. `GET /admin/approval-delegation` → `{ admin: { profile_id, name, coin_limit } }`, or `{ admin: null }` = On (also when the chosen admin was deleted or deactivated). `PUT /admin/approval-delegation` `{ admin_profile_id }` (required, digits or `null`): an id from `GET /admin/manual-admins` turns the superadmin Off and hands approval to that admin (replacing any other, limit 0 allowed), `null` turns it On; same response as GET. Unknown, deleted or inactive admin → `400 APPROVAL_ADMIN_INVALID`. Switching does not re-send the push of orders already waiting. `PATCH /admin/settings` never touches it.

Superadmin extras: `GET /admin/me` and `PATCH /admin/me` `{ name }` (trimmed, 1–100; only the caller's own name, other fields → `400`) return `{ id, name, email, role }` like login's `user`; `handled_by` is joined, so manual orders show the new name at once, and tokens stay valid (no name in the JWT). `GET/PATCH /admin/settings` carry `cs_whatsapp_number` (footer, Kontak, Refund, forgot password) `approval_whatsapp_number` (pending-affiliate card) and `partner_whatsapp_number` ("Bergabung jadi mitra" invite on the web), also public in `/topup/config`: PATCH strips spaces, `-` and `+`, turns a leading `0` into `62` and needs `62` + 8–13 digits (no `0` right after `62`), else `400 INVALID_WHATSAPP_NUMBER`; they can't be cleared and start at `6281246273403` (the partner number started at the CS number when its migration ran). They also carry `payment_mode` (`linkqu` default; `manual` needs an active method, else `400 NO_ACTIVE_MANUAL_METHOD`); `GET /admin/transactions` and its export filter on `payment_method` (`linkqu`, `manual_qris`, `manual_transfer`, `manual_ewallet`), items carry `paymentMethod`, the export has a `Metode` column.

Manual payment methods (superadmin): `GET /admin/manual-payment-methods` (not deleted, active and inactive, by `sort_order` then `created_at`), `POST` `{ type: qris|bank|ewallet, name? (qris and provider `other`, ≤ 50), provider? (bank/ewallet only), account_number?, account_holder?, is_active?, sort_order? }`, `PATCH /:id` (any field; a new `type` drops the old type's provider, name and, for `qris`, account, so the new type's fields come in the same request as on create; leaving `qris` keeps the image bytes for old orders' snapshots, but the method itself no longer has an image: coming back to `qris` needs a new upload before it can be active), `PUT /order` `{ ids }` (every not-deleted id exactly once in the new order → `sort_order` 0..n-1, returns the list; else `400 METHOD_ORDER_MISMATCH`), `DELETE /:id` (soft delete), `POST /:id/image` (multipart `file`, PNG/JPEG/WebP, ≤ 2 MB, `qris` only) and `GET /:id/image` (preview). `PATCH` also takes `qris_auto_amount` (boolean, `qris` only, else `400`; off by default, not accepted by `POST`): new orders then carry a QRIS with their `gross_amount` filled in, made from the static QRIS on the uploaded image. It only saves the customer typing; there is no payment notification, so payments are still checked and approved by hand. Upload reads the image: `qris_merchant` is its merchant name, or null when no static Rupiah QRIS can be read, in which case the upload still succeeds and `qris_auto_amount` goes off. Turning it on reads an image uploaded earlier; `400 QRIS_NOT_READABLE` when that fails, and nothing is saved. `bank`/`ewallet` pick `provider` from the catalog `GET /admin/manual-payment-methods/providers` (`[{ code, type, name, logo_url }]`, constant in `src/settings/payment-providers.ts`; a code of another type or unknown → `400 UNKNOWN_PAYMENT_PROVIDER`) and never send `name`: it becomes the catalog name, so pushes and history keep using `name`. The exception is the last bank, `other` (Bank Lainnya, no logo): its `name` is typed (required when switching to it, editable after). Old bank rows the provider migration could not match become `other` with their name; old e-wallet rows keep `provider: null` until their next edit, which must set one. Methods and new orders' `manual_payment` snapshot carry `provider` and `logo_url` (null for qris, unmatched rows, missing logo files and older snapshots). They also need `account_number` (5–30 digits) and `account_holder` (≤ 100); `qris` has neither and can only be active with an image (`400 QRIS_IMAGE_REQUIRED`). At most 10 (`400 MANUAL_METHOD_LIMIT`). Deactivating or deleting the last active one in `manual` mode → `400 NO_ACTIVE_MANUAL_METHOD`. `POST /auth/refresh` answers `401` for an inactive user.

### Webhooks (Duitku calls these — you don't)

| Method | Path | What it does |
|---|---|---|
| `POST` | `/webhooks/duitku/invoice` | Duitku tells us how a payment went. `resultCode: "00"` triggers coin injection + commission credit; anything else marks it failed. |
| `POST` | `/webhooks/duitku/disbursement` | Duitku tells us a payout succeeded or failed here. Updates the withdrawal and refunds the balance on failure. |

Both are form-urlencoded (not JSON) and carry their own `signature` field — an HMAC/SHA-256 hash computed from the merchant code, amount, and order/reference ID using `DUITKU_API_KEY`. Anything with a missing or wrong signature gets rejected.

## What's still not real

Worth knowing before you assume everything's production-ready:

- **Provider Top-Up (the actual game coin delivery) is now live via MomoLive on staging.** `PROVIDER_TOP_UP_VENDOR=momo` is set on the server, using MomoLive's sandbox test credentials (Duitku is also still sandbox there, so nothing real money-wise changes). `check-id` against real test user `1000007` returns their real MomoLive username through the live API. One real bug only surfaced after actually switching it on: env vars are always strings, so `merchant_id` was being sent as a quoted JSON string, and MomoLive's server 500s on that (their backend fails to deserialize it before ever checking the signature) — fixed by converting it to a number in the constructor.
- **`GET /topup/products/:id/payment-methods`'s fees always show `0` on this sandbox account.** The endpoint itself is real and working (`DuitkuService.getPaymentMethods`, Duitku's real "Get Payment Method" API) — every payment channel comes back correctly, but Duitku's sandbox doesn't simulate real fee variation per channel/amount. `checkTransactionStatus` (below) proves fees are real on this account (a genuine `"5000.00"` came back for an actually-paid transaction) — real, varying pre-checkout fees should appear once production credentials are used.
- **A second real bug surfaced in production use (2026-08-31)**: a completely normal MomoLive rejection (e.g. a customer typing a game/user ID MomoLive doesn't recognize) was coming back as a `502` instead of a `400` — `MomoProviderTopUpService` was throwing `BadGatewayException` for MomoLive's own `"code": 400` business rejections, the same exception class used for genuine transport failures. Worse, Cloudflare hides the real message behind its own generic error page for any 5xx from the origin, so this looked like a full outage instead of a normal "user not found." Fixed: `BadGatewayException` is now reserved for actual `!response.ok` transport failures; MomoLive's own `code: 400` rejections and invalid (non-numeric) target IDs now correctly surface as `BadRequestException` (400).
- **Duitku payment collection (`createInvoice`) is real and verified** — tested directly against the real sandbox API with the client's actual credentials, first try, exact match on every field.
- **Duitku disbursement (affiliate payouts) is not usable yet.** The account's disbursement feature isn't provisioned — real test calls to `/inquiry`, `/transfer`, `/checkbalance`, and the undocumented `/listBank` endpoint (found via an open-source Go SDK, not Duitku's own docs — their official PHP SDK doesn't implement disbursement at all) all return a generic account-level rejection regardless of input, even with a deliberately wrong signature or a garbage email. `/listBank` in particular needs the real email tied to the account's disbursement setup (currently unknown) before it'll return the live bank-code list — once that's available, this is the way to get real bank codes instead of guessing. `DuitkuService.createPayout` implements the two-call inquiry+transfer flow but none of it can be confirmed correct until disbursement is actually activated. `GET /admin/duitku/balance` exposes `checkBalance()` for monitoring — it'll start returning a real number once disbursement activates, with no code changes needed.
- **The platform's own withdrawal (`/admin/platform/withdraw` → approve) reuses the same `DuitkuService.createPayout` as affiliate withdrawals**, so it's blocked by the identical disbursement-provisioning issue — it can lock/refund balance correctly, but the actual Duitku call will fail until disbursement is activated. `platform_balance` itself now correctly subtracts Duitku's own transaction fee on every credit (client-reported 2026-09-08 that it didn't match Duitku's real numbers — it was overstating revenue by Duitku's cut on every transaction; fixed via a live `checkTransactionStatus` lookup at credit time). Credits made before that fix were not retroactively corrected.
- **The frontend must never call MomoLive's or Duitku's APIs directly.** Both need a merchant secret that would otherwise have to live in frontend-reachable code. `GET /admin/provider/balance` and `POST /admin/provider/coin-transfer` exist specifically so the frontend/admin panel can check balance and manually credit coins through the backend instead — found this was already happening (an FE dev was hitting MomoLive's raw endpoints directly) and closed it 2026-08-26.
- **Duitku's invoice callback has no explicit "expired" signal** the way Xendit's did — it only fires for a definitive success/failure result. A transaction that's never paid within its window just stays `pending` unless something else (e.g. a scheduled job polling Duitku's transaction-status endpoint) is added later; `TopupService.handleInvoiceExpired` still exists and is tested for that future use, it's just not wired to anything yet.
- **Duitku's Transfer Online disbursement product has no callback at all** — unlike Xendit's Payout, the transfer call's response *is* the final result, so `AffiliatesService.approveWithdrawal` resolves synchronously. The old callback path (`handleDisbursementCallback`, `/webhooks/duitku/disbursement`) is kept for Duitku's separate "Clearing" product, which does have one, in case this app ever needs it.
- **Duitku disbursement needs a real bank-code mapping before it can work at all.** Unlike Xendit's derivable `ID_<BANK_NAME>` convention, Duitku uses its own bank code list; `DuitkuService` deliberately throws a clear error instead of guessing at one — this needs to be sourced from Duitku's real bank list once an account exists. This missing mapping used to crash withdrawal approval with a raw `500` (client-reported 2026-09-08, the first time a real withdrawal was actually approved) — `createPayout` now catches it and returns a structured failure like every other Duitku rejection, so approval correctly resolves to `FAILED` with a refund instead of crashing. It still can't actually pay out until the real mapping exists (on top of disbursement itself being unprovisioned).
- **No frontend.** This is API-only by design for now.
