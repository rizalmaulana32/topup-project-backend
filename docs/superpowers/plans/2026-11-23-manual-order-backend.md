# Manual Order (QRIS statis / Transfer Bank) — Backend Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Customers create manual-payment orders with a unique total, confirm "Saya sudah bayar" once, admins get an FCM push and Approve (coin sent, commission credited, `coin_limit` charged) or Reject — per PRD §5–§7.

**Architecture:** Manual orders are rows in `transactions` with new columns (`payment_method` ≠ `linkqu`). A new `src/manual-orders/` module holds the public side (`/topup/checkout-manual`, confirm, cancel, expiry cron) and the admin side (`/admin/manual-orders`). Pure rules (expiry, status, pricing, unique code, token) live in `src/transactions/manual-order.util.ts` next to their SQL twins. Commission reuses an extracted `TopupService.creditReferralCommission`; the coin budget reuses `ManualTopupService.reserveBudget`. FCM (`NotificationsService`, `ActiveAdminGuard`, `device_tokens`) already exists on this branch.

**Tech Stack:** NestJS 11, TypeORM 1.x (manual migrations), PostgreSQL 16, class-validator, Jest + supertest.

**Spec:** `/Users/ricky/Documents/Me/yaytopup_admin_mobile/docs/superpowers/specs/2026-11-23-order-manual-design.md` (§5, §6, §7, §13, §15)

**Branch:** `feat/manual-order` (from `main`, already holds the FCM commits `eed3fb6..a76baa9`).

## Global Constraints

- §7 contract is fixed: paths, field names, error `code`s, shapes. A needed change → stop and ask the user.
- Success: `{ success: true, data }`. New-endpoint errors: `{ statusCode, code, message, data? }` (build with `codedError`, Task 3).
- Money/coin as decimal strings (`"50137.00"`), `unique_code` integer, times ISO 8601.
- `MANUAL_ORDER_EXPIRY_MINUTES = 10` (constant), handling window 24 h, unique code 1–500, max 5 bank accounts, `reject_reason` ≤ 200 chars.
- Pricing: `calculateCustomAmountPricing(amount, tiers, marginRate, false)`; `gross_amount = amount + unique_code`; `coin_amount = pricing.coinAmount + unique_code`; `bonus_coin = pricing.bonusCoin`.
- Unique code (§5.1, updated 2026-11-30): 1–100 in one global sequence, only for `amount` ≤ Rp 300.000. Above Rp 300.000 there is no unique code: `unique_code` null, `gross_amount = amount`, `coin_amount = pricing.coinAmount`, and `UNIQUE_CODE_EXHAUSTED` cannot happen.
- Manual orders never call LinkQu and never credit platform revenue/balance.
- LinkQu paths (checkout-custom, webhook, `TransactionReconciliationService`, platform balance) keep their behaviour; existing tests pass unchanged.
- Time windows on `transactions.created_at` (a `timestamp` without time zone) are compared in SQL against `now()`; never pass JS `Date`s into those WHERE clauses.
- Throttles via `ClientIpThrottlerGuard` + `@Throttle`: checkout-manual `{ limit: 5, ttl: 600000 }`, confirm/cancel `{ limit: 10, ttl: 60000 }`.
- Admin endpoints: `@UseGuards(JwtAuthGuard, RolesGuard, ActiveAdminGuard)` + `@Roles(UserRole.SUPERADMIN, UserRole.ADMIN)`.
- Coin sends from Approve use `productProviderCode: 'MANUAL_ORDER'`, which is added to `MANUAL_COIN_SEND_SOURCES` (user decision 2026-11-23).
- Error messages in English (repo convention), except `COIN_SEND_UNKNOWN`: `"Cek Riwayat Kirim Koin sebelum mengirim ulang."` (PRD text).
- E2E only against a throwaway DB (`DB_NAME=topup_e2e_<x>`, fresh per run, `--forceExit`). Baseline on this branch: 14 failing tests in admin (LinkQu balance), manual-topup (2), platform-withdrawal (7), super-affiliate (4). Done = same 14 failures, nothing new, new suite green (user decision).
- Lint: `npm run lint` uses `--fix`; check with `npx eslint "{src,apps,libs,test}/**/*.ts"` (no fix). Task 0 makes it clean.
- User decisions: detail of a `cancelled` order → 404; `counts` follow `mine`.

## Review Focus

1. `payment_token_hash` never leaves the server — not in `GET /admin/transactions` items (entity spread), `GET /topup/transactions/:id`, or `ManualOrder`. Test in Task 9 and Task 5.
2. `injectCoin` **throws** during Approve (network error) → handled as "unknown" (`paid`/`failed`, `502 COIN_SEND_UNKNOWN`), never a 500 leaving a claimed order without `provider_status`. Test in Task 8.
3. A definite rejection on an order that was `expired` before Approve puts it back to `expired`, not `pending`. Test in Task 8.
4. Commission crediting throws after coins went out → Approve still answers with the paid order (error logged). Test in Task 8.
5. Confirm on a LinkQu transaction → `403 INVALID_PAYMENT_TOKEN`; confirm after admin rejection → `409 ORDER_NOT_CONFIRMABLE`; neither changes the row. Tests in Task 5 and Task 8.

---

### Task 0: Clean pre-existing lint errors

**Files:**
- Modify (prettier only): `src/migrations/1790700000000-…`, `1790700100000-…`, `1791000000000-…`, `1792200000000-…`, `1792300000000-…`, `1792500000000-…`, `1793000000000-…`, `1793100000000-…`, `src/users/users.service.spec.ts`
- Modify (types only): `src/manual-topup/manual-topup.service.spec.ts`, `src/affiliates/affiliates.service.spec.ts`, `src/transactions/transactions.service.spec.ts`, `test/admin.e2e-spec.ts`

- [ ] **Step 1:** `npx prettier --write` the nine prettier files; confirm `git diff` is whitespace/wrapping only.
- [ ] **Step 2:** Fix each `no-unsafe-*` error by typing the mock access (`const [[arg]] = mock.calls as [[Foo]]`) — no assertion removed or weakened, no `eslint-disable`.
- [ ] **Step 3:** Run `npx eslint "{src,apps,libs,test}/**/*.ts"` → exit 0 (warnings allowed); `npm test` → all pass.
- [ ] **Step 4:** Commit `chore: fix pre-existing lint errors (formatting, typed mock access)`.

### Task 1: Schema — transactions columns, statuses, bank accounts

**Files:**
- Create: `src/migrations/1794600000000-AddManualOrderColumns.ts`, `src/migrations/1794600100000-AddManualPaymentStatuses.ts`
- Modify: `src/transactions/entities/transaction.entity.ts`, `src/settings/entities/platform-settings.entity.ts`, `src/notifications/notifications.service.ts` (+ its spec)

**Interfaces — Produces:**
- `enum PaymentMethod { LINKQU = 'linkqu', MANUAL_QRIS = 'manual_qris', MANUAL_TRANSFER = 'manual_transfer' }`, `type ManualPaymentMethod = PaymentMethod.MANUAL_QRIS | PaymentMethod.MANUAL_TRANSFER`
- `PaymentStatus.REJECTED = 'rejected'`, `PaymentStatus.CANCELLED = 'cancelled'`
- `Transaction`: `paymentMethod: PaymentMethod` (default LINKQU), `uniqueCode: number | null`, `paymentTokenHash: string | null` (**`select: false`**), `customerConfirmedAt: Date | null` (timestamptz), `handledBy: string | null` (bigint), `handler: User | null` (`@ManyToOne(() => User, { nullable: true })`, `@JoinColumn({ name: 'handled_by' })`, not eager), `handledAt: Date | null` (timestamptz), `rejectReason: string | null` (varchar 200)
- `interface ManualBankAccount { bank_name: string; account_number: string; account_holder: string }`; `PlatformSettings.manualBankAccounts: ManualBankAccount[]` (`jsonb`, default `[]`)
- `NotificationsService.ManualOrderNotice.paymentMethod: ManualPaymentMethod` (drop the local string-literal type)

- [ ] **Step 1: Migration A** (`AddManualOrderColumns1794600000000`): `CREATE TYPE "public"."transactions_payment_method_enum" AS ENUM('linkqu','manual_qris','manual_transfer')`; add `payment_method … NOT NULL DEFAULT 'linkqu'`, `unique_code integer`, `payment_token_hash character varying`, `customer_confirmed_at TIMESTAMP WITH TIME ZONE`, `handled_by bigint` + `FK_transactions_handled_by` → `users(id)` ON DELETE NO ACTION, `handled_at TIMESTAMP WITH TIME ZONE`, `reject_reason character varying(200)`; `platform_settings.manual_bank_accounts jsonb NOT NULL DEFAULT '[]'`. `down` reverses all.
- [ ] **Step 2: Migration B** (`AddManualPaymentStatuses1794600100000`): `ALTER TYPE "public"."transactions_payment_status_enum" ADD VALUE IF NOT EXISTS 'rejected'` and `… 'cancelled'`. Nothing else in this file. `down`: rename type to `_old`, create it without the two values, `ALTER COLUMN … DROP DEFAULT`, `TYPE … USING payment_status::text::…enum` (fails loudly if rows use the new values — intended, no silent data change), restore default, drop `_old`.
- [ ] **Step 3:** Update entities and `NotificationsService` types as in Interfaces; spec uses `PaymentMethod.MANUAL_QRIS` instead of `'manual_qris' as const`.
- [ ] **Step 4:** `npm run build && npm run migration:run` → both executed; `npm run migration:revert` twice then `migration:run` → succeed; `psql … -c '\d transactions'` shows the columns. `npm test` → all pass.
- [ ] **Step 5:** Commit `feat: schema for manual orders (payment_method, handler, statuses, bank accounts)`.

### Task 2: Manual-order rules (pure)

**Files:**
- Create: `src/transactions/manual-order.util.ts`, `src/transactions/manual-order.util.spec.ts`

**Interfaces — Produces** (all exported from `manual-order.util.ts`):
- `MANUAL_ORDER_EXPIRY_MINUTES = 10`, `MANUAL_ORDER_HANDLING_HOURS = 24`, `MAX_UNIQUE_CODE = 500`
- `type ManualStatus = 'awaiting_confirmation' | 'awaiting_payment' | 'expired' | 'paid' | 'rejected'`; `MANUAL_STATUSES: ManualStatus[]` (that order)
- `isManualPaymentMethod(m: PaymentMethod): m is ManualPaymentMethod`
- `manualExpiresAt(createdAt: Date): Date` (+10 min)
- `effectivePaymentStatus(t: ManualFields, now = new Date()): PaymentStatus` — manual + `pending` + unconfirmed + past `manualExpiresAt` → `expired`; else stored status. `type ManualFields = Pick<Transaction, 'paymentMethod' | 'paymentStatus' | 'customerConfirmedAt' | 'createdAt'>`
- `manualStatusOf(t: ManualFields, now?): ManualStatus | null` — §7.2 table on the effective status; `null` for `cancelled`/`failed`/LinkQu
- `isHandleable(t: ManualFields, now?): boolean` — `pending` + confirmed (any age), or (`pending` unconfirmed or `expired`) and age < 24 h
- `manualOrderPricing(amount: number, tiers: BonusTierRange[], marginRate: number, uniqueCode: number): { grossAmount: string; coinAmount: string; bonusCoin: string; costBasis: string }` — `costBasis` = pricing's own (not used for revenue)
- `pickUniqueCode(takenCodes: Iterable<number>, random = Math.random): number | null` — uniform among free codes in 1..500, `null` when none
- `newPaymentToken(): { token: string; hash: string }` — `randomBytes(32).toString('base64url')`, hash = sha256 hex
- `paymentTokenMatches(token: string, hash: string | null): boolean` — `timingSafeEqual` on the 32-byte digests; `false` for null hash
- SQL twins (alias `t`, string constants): `MANUAL_SQL` (`t.payment_method <> 'linkqu'`), `RUNNING_SQL` (§5.3), `LIVE_FOR_CODE_SQL` (§5.2), `HANDLEABLE_SQL` (same rule as `isHandleable`), `TAB_SQL: Record<ManualStatus, string>`:
  - `awaiting_confirmation`: `t.payment_status = 'pending' AND t.customer_confirmed_at IS NOT NULL`
  - `awaiting_payment`: `… 'pending' AND t.customer_confirmed_at IS NULL AND t.created_at > now() - interval '10 minutes'`
  - `expired`: `(t.payment_status = 'expired' OR (t.payment_status = 'pending' AND t.customer_confirmed_at IS NULL AND t.created_at <= now() - interval '10 minutes')) AND t.created_at > now() - interval '24 hours'`
  - `paid` / `rejected`: status equality

- [ ] **Step 1: Write the failing tests** — `describe('manualOrderPricing')`: 50000 with a 1% tier ≥ 50000, margin 0, code 137 → `{ grossAmount: '50137.00', coinAmount: '50637.00', bonusCoin: '500.00' }`; never includes extra coin: equals `calculateCustomAmountPricing(…, false)` + code. `pickUniqueCode`: `random = () => 0`, taken `{1, 2}` → `3`; taken = 1..500 → `null`; 200 random draws with taken `{5}` never return 5 and stay in 1..500. `effectivePaymentStatus`: manual pending unconfirmed at 9 min → `pending`, 11 min → `expired`; confirmed at 2 h → `pending`; LinkQu pending at 11 min → `pending`. `manualStatusOf`: each of the five + `cancelled` → `null`. `isHandleable`: expired 23 h → true, 25 h → false, confirmed pending 30 h → true, paid → false. Tokens: token ≥ 43 chars, `paymentTokenMatches(token, hash)` true, other token false, `null` hash false.
- [ ] **Step 2:** `npx jest src/transactions/manual-order.util` → FAIL (module missing).
- [ ] **Step 3:** Implement `manual-order.util.ts`.
- [ ] **Step 4:** Same command → PASS.
- [ ] **Step 5:** Commit `feat: manual order rules (expiry, status, pricing, unique code, token)`.

### Task 3: Bank accounts setting + `/topup/config` + e2e harness

**Files:**
- Create: `src/common/coded-error.util.ts`, `test/manual-order.e2e-spec.ts`
- Modify: `src/admin/dto/update-settings.dto.ts`, `src/settings/settings.service.ts`, `src/admin/admin.controller.ts` (GET + PATCH settings responses), `src/topup/topup.service.ts` (`getPublicConfig`), `src/topup/topup.controller.ts` (summary), specs `settings.service.spec.ts`, `topup.service.spec.ts`

**Interfaces — Produces:**
- `codedError(status: HttpStatus, code: string, message: string, data?: Record<string, unknown>): HttpException` → body `{ statusCode, code, message, data? }`
- `ManualBankAccountDto { bank_name: string (IsNotEmpty, MaxLength 50); account_number: string (Matches /^\d+$/, MaxLength 30); account_holder: string (IsNotEmpty, MaxLength 100) }`; `UpdateSettingsDto.manual_bank_accounts?: ManualBankAccountDto[]` (`IsArray`, `ArrayMaxSize(5)`, `ValidateNested({ each: true })`, `Type`)
- `SettingsService.update({ …, manualBankAccounts?: ManualBankAccount[] })` replaces the whole array
- Settings responses gain `manual_bank_accounts`; `/topup/config` gains `manual_transfer_enabled` (= accounts non-empty), `manual_bank_accounts`, `manual_order_expiry_minutes: 10`
- e2e harness: `bootstrap()` with `.overrideProvider(PROVIDER_TOP_UP_PORT)` (spy port: `checkId` resolves a username, `injectCoin` jest.fn, default success after 100 ms) and `.overrideProvider(NotificationsService)` (`notifyManualOrderConfirmed` jest.fn); TRUNCATE list of `manual-topup.e2e-spec.ts` + `coin_sends, device_tokens`; seeds superadmin + one admin (`coin_limit` 100000); helpers `login`, `ip()` (unique `CF-Connecting-IP` per call), `ageOrder(id, interval)` (`UPDATE transactions SET created_at = now() - $2::interval`)

- [ ] **Step 1: Failing tests** — unit: `SettingsService.update` replaces `manualBankAccounts`; `getPublicConfig` → `manual_transfer_enabled` false with `[]`, true with one account, `manual_order_expiry_minutes` 10. e2e `describe('settings')`: PATCH 6 accounts → 400; `account_number: '12a'` → 400; 2 valid accounts → GET `/admin/settings` returns them exactly; `/topup/config` has `manual_transfer_enabled: true`.
- [ ] **Step 2:** Run unit (`npx jest src/settings src/topup/topup.service`) and e2e on a fresh throwaway DB (`npx jest --config ./test/jest-e2e.json test/manual-order --runInBand --forceExit`) → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Same commands → PASS.
- [ ] **Step 5:** Commit `feat: manual bank accounts setting and manual fields in /topup/config`.

### Task 4: `POST /topup/checkout-manual`

**Files:**
- Create: `src/manual-orders/manual-orders.module.ts`, `src/manual-orders/manual-checkout.service.ts`, `src/manual-orders/manual-checkout.controller.ts` (`@Controller('topup')`), `src/manual-orders/dto/checkout-manual.dto.ts`
- Modify: `src/app.module.ts`, `test/manual-order.e2e-spec.ts`

**Interfaces — Consumes:** Task 2 rules + SQL, `codedError`, `insertWithOrderId`, `PROVIDER_TOP_UP_PORT`, `SettingsService`, `BonusTiersService`.
**Produces:** `CheckoutManualDto extends CheckoutCustomAmountDto { payment_method: ManualPaymentMethod }` (`IsIn`); `ManualCheckoutService.checkout(dto): Promise<{ transaction_id, payment_token, payment_method, amount, unique_code, gross_amount, coin_amount, bonus_coin, expires_at }>`; `ManualOrdersModule` (imports TransactionsModule, SettingsModule, BonusTiersModule, ProviderModule, TopupModule, NotificationsModule, ManualTopupModule, AffiliatesModule, `TypeOrmModule.forFeature([Transaction])`).

- [ ] **Step 1: Failing e2e tests** (`describe('checkout-manual')`, manual QRIS enabled with an uploaded PNG, extra coin **on**, no tiers): `'creates an order whose unique code is in gross and coin, without extra coin'` → 201, `1 ≤ unique_code ≤ 500`, `gross_amount === (50000 + code).toFixed(2)`, `coin_amount === (50000 + code).toFixed(2)`, `bonus_coin '0.00'`, `expires_at` = created + 10 min, DB `payment_token_hash === sha256(payment_token)`; `'rejects a disabled method with 400 MANUAL_METHOD_DISABLED'` (transfer, no accounts); `'gives concurrent checkouts of one amount different totals'` (`jest.spyOn(Math, 'random').mockReturnValue(0)`, 5 parallel, distinct Momo IDs → 5 distinct `gross_amount`); `'counts expired orders younger than 24h as taken'`; `'rejects a second running order for the same Momo ID with 409 ACTIVE_MANUAL_ORDER'` → `data` keys `transaction_id, gross_amount, payment_method, expires_at, customer_confirmed`; `'throttles the 6th checkout from one IP within 10 minutes'` → 429.
- [ ] **Step 2:** Run the e2e file on a fresh DB → FAIL.
- [ ] **Step 3: Implement `checkout`** — order matters:
  1. Method enabled? (`manual_qris` ⇔ existing `isManualQrisShown` rule; `manual_transfer` ⇔ accounts non-empty) else `400 MANUAL_METHOD_DISABLED`.
  2. `await provider.checkId('', target_user_id, target_zone_id)` — errors propagate as `/topup/check-id` does.
  3. Pricing with code 0 → `coinAmount <= 0` → same 400 as checkout-custom.
  4. `dataSource.transaction`: `SELECT pg_advisory_xact_lock(hashtext('manual-checkout'))` → running order for the Momo ID (`MANUAL_SQL AND RUNNING_SQL`) → 409 → taken codes `SELECT (gross_amount - $1)::int FROM transactions t WHERE MANUAL_SQL AND LIVE_FOR_CODE_SQL AND gross_amount BETWEEN $1 + 1 AND $1 + 500` → `pickUniqueCode` (`null` → `503 UNIQUE_CODE_EXHAUSTED`) → `newPaymentToken` → `insertWithOrderId(manager, Transaction, 'TRX', …)` with `paymentMethod`, `uniqueCode`, `paymentTokenHash`, pricing, raw `referralCode`.
  Controller: `@UseGuards(ClientIpThrottlerGuard) @Throttle({ default: { limit: 5, ttl: 600000 } })`, `@ApiOperation`, `{ success: true, data }`.
- [ ] **Step 4:** e2e file → PASS; `npm test` → PASS.
- [ ] **Step 5:** Commit `feat: POST /topup/checkout-manual with unique total and one running order per ID`.

### Task 5: Confirm, cancel, public status, expiry cron, FCM trigger

**Files:**
- Create: `src/manual-orders/dto/payment-token.dto.ts`
- Modify: `manual-checkout.service.ts`, `manual-checkout.controller.ts`, `src/topup/topup.service.ts` (`getTransactionStatus`), `topup.service.spec.ts`, `test/manual-order.e2e-spec.ts`

**Interfaces — Produces:** `PaymentTokenDto { payment_token: string }` (IsString, IsNotEmpty, MaxLength 100); `ManualCheckoutService.confirmPayment(id, token)`, `.cancel(id, token)` → the `getTransactionStatus` object; `@Cron(CronExpression.EVERY_MINUTE) expireStaleOrders(): Promise<number>`; `getTransactionStatus` adds `payment_method`, `payment_status` (= `effectivePaymentStatus`), `customer_confirmed_at`, `unique_code`, `reject_reason`, and `expired_at` = `manualExpiresAt` for manual (LinkQu unchanged).

- [ ] **Step 1: Failing tests** — unit (`topup.service.spec`): LinkQu status keeps every old field/value and adds `payment_method: 'linkqu'`, `unique_code: null`; manual pending unconfirmed at 11 min → `payment_status: 'expired'`, `expired_at` = created + 10 min; no `payment_token_hash` key. e2e `describe('confirm / cancel')`: `'confirms once and notifies admins'` → **200** (§7.1), `customer_confirmed_at` set, notifier called once with `{ id, grossAmount, targetUserId, paymentMethod }`; `'rejects a wrong token with 403 INVALID_PAYMENT_TOKEN'`; `'rejects a second confirmation with 409 ORDER_NOT_CONFIRMABLE'` (`data: { payment_status, customer_confirmed_at }`); `'expires an unconfirmed order after 10 minutes'` (age 11 min → GET shows `expired` before the cron; `expireStaleOrders()` → DB `expired`; cancel → 409 `ORDER_NOT_CANCELLABLE`); `'accepts a late confirmation within 24 hours'` (age 3 h, expired → 200, back to `pending` + confirmed, notifier called); `'refuses confirmation after 24 hours'` (age 25 h → 409); `'cancels an unconfirmed order, which then cannot be confirmed'`; `'answers 403 INVALID_PAYMENT_TOKEN for a LinkQu transaction'` (row unchanged); `'throttles confirm at 10 per minute per IP'`.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3: Implement.** Confirm: load with `addSelect('t.paymentTokenHash')` → 404 if missing → `paymentTokenMatches` else 403 → `UPDATE transactions t SET payment_status = 'pending', customer_confirmed_at = now() WHERE t.id = $1 AND MANUAL_SQL AND t.customer_confirmed_at IS NULL AND t.payment_status IN ('pending','expired') AND t.created_at > now() - interval '24 hours' RETURNING t.id` → none → 409 with the effective status → `void notifications.notifyManualOrderConfirmed(…)` (never throws) → status object. Cancel: same token check, then `SET payment_status = 'cancelled' WHERE … 'pending' AND unconfirmed AND created_at > now() - interval '10 minutes'`. Cron: `SET payment_status = 'expired' WHERE MANUAL_SQL AND 'pending' AND unconfirmed AND created_at <= now() - interval '10 minutes'`. Routes `POST transactions/:id/confirm-payment` and `POST transactions/:id/cancel`, each `@HttpCode(HttpStatus.OK)` (contract says 200) and `@Throttle({ default: { limit: 10, ttl: 60000 } })`.
- [ ] **Step 4:** → PASS (unit + e2e).
- [ ] **Step 5:** Commit `feat: confirm-payment, cancel, 10-minute expiry and FCM trigger for manual orders`.

### Task 6: Shared pieces for Approve (refactor, no behaviour change)

**Files:**
- Modify: `src/topup/topup.service.ts`, `src/manual-topup/manual-topup.service.ts`, `src/provider/entities/coin-send.entity.ts`, specs `topup.service.spec.ts`, `manual-topup.service.spec.ts`

**Interfaces — Produces:**
- `TopupService.creditReferralCommission(transaction: Transaction, bonusCoin: number): Promise<string>` — the SA-then-affiliate block moved verbatim out of `handleInvoicePaid`, returns `commissionPaid` (`'0.00'` without a referral code). `handleInvoicePaid` calls it, then keeps its LinkQu fee + platform revenue steps.
- `ManualTopupService.reserveBudget(userId: string, amount: number, manager?: EntityManager): Promise<void>` — now public; with `manager` it runs the same locked check/deduct inside the caller's transaction, without it keeps today's query-runner path. Throws `InsufficientCoinLimitError extends BadRequestException` (same message text as today, so HTTP bodies don't change) with `coinLimit: string`, `needed: number`.
- `MANUAL_COIN_SEND_SOURCES` gains `'MANUAL_ORDER'`.

- [ ] **Step 1: Failing tests** — `reserveBudget` with a passed manager uses it (no `createQueryRunner` call) and throws `InsufficientCoinLimitError` with `coinLimit`/`needed` when short; `creditReferralCommission` returns `'0.00'` and calls nothing without a code.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement the moves.
- [ ] **Step 4:** `npm test` → all pass, including every existing `handleInvoicePaid` and manual-topup test unchanged.
- [ ] **Step 5:** Commit `refactor: share commission crediting and coin budget reservation`.

### Task 7: `GET /admin/manual-orders` and `/:id`

**Files:**
- Create: `src/manual-orders/manual-orders.service.ts`, `src/manual-orders/manual-orders.controller.ts`, `src/manual-orders/dto/list-manual-orders.dto.ts`
- Modify: `manual-orders.module.ts`, `test/manual-order.e2e-spec.ts`

**Interfaces — Produces:**
- `ListManualOrdersDto { tab: ManualStatus = 'awaiting_confirmation'; mine: boolean = false ('true'/'false' via Transform); limit 1..100 = 20; offset ≥ 0 = 0 }`
- `ManualOrdersService.list({ tab, mine, userId, limit, offset }): Promise<{ items: ManualOrder[]; total; limit; offset; counts: Record<ManualStatus, number> }>` — base `MANUAL_SQL` (+ `t.handled_by = :userId` when `mine`, for items **and** counts); `TAB_SQL[tab]`; order `customer_confirmed_at ASC` for `awaiting_confirmation`, else `created_at DESC`; counts in one `COUNT(*) FILTER (WHERE …)` query
- `ManualOrdersService.findOne(id): Promise<ManualOrder>` — 404 when missing, LinkQu, or `manualStatusOf` is null (cancelled)
- `toManualOrder(t: Transaction, username: string | null, now?): ManualOrder` — exactly the §7.2 fields; `handled_by: { id, name } | null` from `t.handler`; `payment_status` = effective; `can_approve = can_reject = isHandleable(t)`; `target_username` from `affiliatesService.lookupMomoUsers`

- [ ] **Step 1: Failing e2e tests** (`describe('admin manual orders')`): orders in all five states (via API + `ageOrder` + direct status updates) → each tab lists only its own, `counts` match, `awaiting_confirmation` oldest confirmation first; `expired` tab drops orders ≥ 24 h; `mine=true` lists only `handled_by` = caller and counts follow; item keys equal the §7.2 key set; detail of a LinkQu transaction and of a cancelled order → 404; an admin whose profile was deleted → 403 `ADMIN_INACTIVE`; affiliator → 403.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement; controller uses the Global Constraints guard set, `@ApiOperation`, `{ success: true, data }`.
- [ ] **Step 4:** → PASS.
- [ ] **Step 5:** Commit `feat: GET /admin/manual-orders list with tabs, counts and detail`.

### Task 8: Approve and Reject

**Files:**
- Create: `src/manual-orders/dto/reject-manual-order.dto.ts`
- Modify: `manual-orders.service.ts`, `manual-orders.controller.ts`, `test/manual-order.e2e-spec.ts`

**Interfaces — Consumes:** `reserveBudget` + `InsufficientCoinLimitError`, `creditReferralCommission` (Task 6), `TransactionsService.markProviderResult`, `HANDLEABLE_SQL`.
**Produces:** `RejectManualOrderDto { reason?: string }` (IsString, MaxLength 200); `approve(id, caller: AuthenticatedUser): Promise<ManualOrder>`; `reject(id, caller, reason?): Promise<ManualOrder>`; routes `POST /admin/manual-orders/:id/approve`, `/reject` (contract gives no status code → Nest default 201, like the other repo POSTs).

- [ ] **Step 1: Failing e2e tests** (`describe('approve / reject')`): `'two concurrent approves send coin exactly once'` (one success, one 409 `ORDER_ALREADY_HANDLED` with `data: { handled_by, manual_status }`; `injectCoin` called once with `{ productProviderCode: 'MANUAL_ORDER', coin: Number(coin_amount), refId: id, adminId }`); `'approve and reject at the same time: one wins'`; `'admin with too little coin_limit gets 400 INSUFFICIENT_COIN_LIMIT and nothing changes'` (`data: { coin_limit, needed }`, order + limit untouched); `'admin approve deducts coin_limit and adds total_coin_sent'`; `'superadmin approve touches no coin_limit'`; `'a definite rejection restores status, handler and coin_limit'` → 502 `COIN_SEND_REJECTED`; `'… restores expired, not pending, for an order that was expired'`; `'a duplicate block answers 409 DUPLICATE_COIN_SEND and restores'`; `'an unknown outcome stays paid/failed and keeps the limit spent'` → 502 `COIN_SEND_UNKNOWN`; `'injectCoin throwing counts as unknown'`; `'success credits commission through creditReferralCommission'` (spy) `'and survives it throwing'`; `'approve credits no platform revenue'` (`platform_revenue_logs` empty, balance unchanged); `'reject stores the reason, shown on the public status, and blocks a later confirm'` (409 `ORDER_NOT_CONFIRMABLE`); `'approve after 24h expiry → 409 ORDER_NOT_APPROVABLE'`; reject of a paid order → 409 `ORDER_ALREADY_HANDLED`, of a too-old expired order → 409 `ORDER_NOT_REJECTABLE`.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3: Implement `approve`** — order matters:
  1. `findManualOrFail` (404). Not `isHandleable` → paid/rejected: `409 ORDER_ALREADY_HANDLED`, else `409 ORDER_NOT_APPROVABLE`. Keep `prev = t.paymentStatus` (stored value).
  2. One `dataSource.transaction(m)`: role ADMIN → `reserveBudget(caller.id, coin, m)`; `UPDATE transactions t SET payment_status = 'paid', paid_at = now(), handled_by = $2, handled_at = now() WHERE t.id = $1 AND t.payment_status = $3 AND t.handled_by IS NULL AND MANUAL_SQL AND HANDLEABLE_SQL`; 0 rows → throw a local sentinel (rolls the budget back). Map `InsufficientCoinLimitError` → `400 INSUFFICIENT_COIN_LIMIT { coin_limit, needed }`; sentinel → reload → step-1 mapping.
  3. `injectCoin({ productProviderCode: 'MANUAL_ORDER', targetUserId, targetZoneId, coin, refId: t.id, adminId: caller.id, reason: 'manual_order' })`; a throw becomes `{ success: false, response: message }`.
  4. Success → `markProviderResult(success)`; ADMIN → `increment(AdminProfile, { userId }, 'totalCoinSent', coin)`; `creditReferralCommission(t, Number(t.bonusCoin ?? 0))` in try/catch → `logger.error`; return `findOne`.
  5. `rejected` → one transaction: `SET payment_status = prev, paid_at = NULL, handled_by = NULL, handled_at = NULL`, ADMIN → `increment(…'coinLimit', coin)`; then `duplicate ? 409 DUPLICATE_COIN_SEND : 502 COIN_SEND_REJECTED`.
  6. Otherwise → `markProviderResult({ success: false, response })`, `logger.error`, `502 COIN_SEND_UNKNOWN`.
  **`reject`:** step 1 with `ORDER_NOT_REJECTABLE`; `UPDATE … SET payment_status = 'rejected', handled_by, handled_at = now(), reject_reason WHERE` the same claim condition; 0 rows → reload → mapping; return `findOne`.
- [ ] **Step 4:** → PASS; `npm test` → PASS.
- [ ] **Step 5:** Commit `feat: approve/reject manual orders with atomic claim and coin budget`.

### Task 9: Refresh rejects inactive users; payment method in admin transactions

**Files:**
- Modify: `src/auth/auth.service.ts`, `auth.service.spec.ts`, `src/transactions/transactions.service.ts`, `src/admin/dto/list-transactions.dto.ts`, `src/admin/admin.controller.ts`, `test/manual-order.e2e-spec.ts`

**Interfaces — Produces:** `refreshAccessToken` throws `UnauthorizedException` when `user.status === UserStatus.INACTIVE` (pending-approval users unchanged); `TransactionsService.findAll({ …, paymentMethod?: PaymentMethod })`; `ListTransactionsDto.payment_method?: PaymentMethod` (`IsEnum`); export column `['payment_method', 'Metode']` after `'Payment Status'`.

- [ ] **Step 1: Failing tests** — unit: refresh for an inactive user → 401, for `pending_approval` still issues a token. e2e: `GET /admin/transactions?payment_method=manual_qris` returns only manual items, each with `paymentMethod` and **without** `paymentTokenHash`; export of a paid manual order has header `Metode` and value `manual_qris` (read with exceljs).
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** → PASS.
- [ ] **Step 5:** Commit `feat: refresh rejects inactive users; payment_method filter and export column`.

### Task 10: Docs and final verification

**Files:** Modify `README.md` (endpoint tables for checkout-manual, confirm, cancel, `/admin/manual-orders*`, settings field; env table unchanged — no new variables beyond `FIREBASE_SERVICE_ACCOUNT_JSON`), `.env.example` (no change expected; confirm).

- [ ] **Step 1:** Write the README sections.
- [ ] **Step 2:** `npm test`, `npx eslint "{src,apps,libs,test}/**/*.ts"`, `npm run build`, `npm run migration:run` → all clean.
- [ ] **Step 3:** Fresh throwaway DB → `migration:run` → full `test:e2e --forceExit`; failures must be exactly the 14 baseline tests, `manual-order.e2e-spec.ts` all green. Drop the DB.
- [ ] **Step 4:** Commit `docs: manual order endpoints`; report to the user (changes, migrations, env, own decisions, PRD deviations).
