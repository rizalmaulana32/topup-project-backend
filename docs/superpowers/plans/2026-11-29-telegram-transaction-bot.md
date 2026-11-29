# Bot Telegram Transaksi Berhasil — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Setiap transaksi yang berhasil (koin terkirim), baik LinkQu maupun Order Manual, langsung dikirim sebagai pesan ke bot Telegram baru milik akun Telegram lain, lengkap dengan detail transaksinya.

**Architecture:** Backend mengirim langsung ke Telegram Bot API (`sendMessage`), tanpa Worker dan tanpa polling. Satu titik pemicu: `TransactionsService.markProviderResult` dengan `success: true`. Semua jalur sukses lewat fungsi ini:
- LinkQu: `src/topup/topup.service.ts:321`;
- approve Order Manual: `src/manual-orders/manual-orders.service.ts:204`.

Pengiriman berjalan di latar belakang. Error Telegram dicatat di log dan tidak pernah mengganggu webhook LinkQu atau approve.

**Tech Stack:** NestJS 11, TypeORM, `fetch` bawaan Node 20, Jest.

**Spec:** permintaan pemilik 2026-11-29 (tidak ada dokumen terpisah): "memasang bot telegram lagi dengan akun telegram yang lain, isinya untuk memantau aktivitas transaksi berhasil dengan detail transaksi di linkqu atau manual". Keputusan builder ada di bawah.

## Keputusan (cek ke pemilik saat review)
1. **"Berhasil"** = koin terkirim (`provider_status = success`). Yang tidak dikirim: dibayar tapi kirim koin gagal, order ditolak, dan order kedaluwarsa.
2. **"Manual"** = Order Manual (pelanggan bayar QRIS/transfer/e-wallet, superadmin approve). Kirim koin oleh admin (`admin-panel/manual-topups`, Partial Berjangka) **tidak** ikut, karena bukan transaksi pelanggan.
3. Bot hanya **mengirim** pesan: tanpa perintah, tanpa webhook. Bot uptime yang lama (Cloudflare Worker) tidak diubah.
4. Penerima bisa lebih dari satu chat (pemilik + grup) lewat `TX_BOT_CHAT_IDS` yang dipisah koma.

## Global Constraints
- Satu branch saja: `main`. Commit per task. Push/deploy hanya dengan izin user.
- Tanpa dependensi baru: `fetch` bawaan Node 20, `@nestjs/config` yang ada.
- Env baru: `TX_BOT_TOKEN`, `TX_BOT_CHAT_IDS`. Kalau salah satu kosong, fitur **mati** dengan satu `logger.warn` saat start, seperti `EmailService`.
- Token tidak pernah ditulis ke log, commit, atau pesan error. URL `https://api.telegram.org/bot<token>/sendMessage` tidak boleh masuk log.
- Pesan berbahasa Indonesia, `parse_mode: 'HTML'`, semua nilai di-escape (`&`, `<`, `>`).
- Waktu ditampilkan dalam WIB (`Asia/Jakarta`). Server, Postgres, dan Node berjalan di UTC.
- Timeout setiap request Telegram 10 detik (`AbortSignal.timeout(10000)`).

## Review Focus
1. **Telegram down, timeout, atau 401:** `markProviderResult` tetap selesai dan transaksi tidak terpengaruh. Dites di Task 2 dan Task 3.
2. **Nama berisi HTML** (nama metode "Bank <A&B>", nama superadmin, Momo ID): pesan tidak rusak dan tidak menyisipkan tag. Dites di Task 1.
3. **Env tidak diisi** (lokal, e2e, CI): tidak ada `fetch` sama sekali. Dites di Task 2.
4. **Kirim koin gagal** (`success: false`): tidak ada pesan. Dites di Task 3.
5. **Data lama atau kosong** (snapshot manual null, `linkqu_reference` null, tanpa referral, tanpa zone, produk lama tanpa `coin_amount`): tampil `-` atau dihitung dari produk, tanpa crash. Dites di Task 1.

---

### Task 1: Format pesan (fungsi murni)

**Files:**
- Create: `src/transactions/transaction-alert.format.ts`
- Test: `src/transactions/transaction-alert.format.spec.ts`

**Interfaces:**
- Produces: `formatSuccessAlert(t: Transaction): string`.
  - `t` dimuat dengan relasi `handler` (User) dan `product` (eager).
  - Tidak ada I/O, dan tidak membaca jam (waktu dari `t.completedAt ?? t.paidAt ?? t.createdAt`).

**Isi pesan (persis):**
```
✅ <b>Transaksi Berhasil</b> · {LinkQu|Manual}
<pre>
ID        {t.id}
Waktu     {dd/MM/yyyy HH.mm} WIB
Momo ID   {targetUserId}{ (targetZoneId)}
Nominal   Rp {grossAmount, format id-ID tanpa desimal}{ (kode unik N)}
Koin      {koin, id-ID} (bonus {bonusCoin, id-ID})
Metode    {metode}
Diproses  {handler.name}        ← baris ini hanya untuk Manual
Referral  {referralCode ?? '-'}
</pre>
```
Catatan:
- Label kolom dirata kiri dengan lebar 10 (`padEnd(10)`).
- Koin = `coinAmount`; kalau null, `product.coinAmount + product.bonusCoin`.
- Metode LinkQu = `LinkQu · ref {linkQuReference ?? '-'}`.
- Metode Manual dari `manualPaymentSnapshot`:
  - `qris` → `QRIS Manual · {name}`;
  - `bank` → `Transfer Bank · {name} · {account_number}`;
  - `ewallet` → `E-Wallet · {name} · {account_number}`.
  - Snapshot null → label dari `paymentMethod` (`manual_qris` QRIS Manual, `manual_transfer` Transfer Bank, `manual_ewallet` E-Wallet).
- Manual = `isManualPaymentMethod(t.paymentMethod)` dari `src/transactions/manual-order.util.ts`.

- [ ] **Step 1: Tulis tes yang gagal**, dengan fixture `Transaction` sebagai objek literal `as Transaction`:
  - `'LinkQu: all rows, WIB time, Rupiah and coin in id-ID'`:
    - `completedAt: new Date('2026-11-29T07:05:00Z')`, `grossAmount: '25000.00'`, `coinAmount: '25175.00'`, `bonusCoin: '0.00'`, `linkQuReference: '800'`, `targetZoneId: '5566'`, `referralCode: 'ABC123'`;
    - expect: hasil mengandung `'· LinkQu'`, `'Waktu     29/11/2026 14.05 WIB'`, `'Momo ID   12345678 (5566)'`, `'Nominal   Rp 25.000'`, `'Koin      25.175 (bonus 0)'`, `'Metode    LinkQu · ref 800'`, `'Referral  ABC123'`;
    - tidak mengandung `'Diproses'`.
  - `'Manual bank: method from the snapshot, unique code, handler'`:
    - `paymentMethod: 'manual_transfer'`, `uniqueCode: 37`, `grossAmount: '25037.00'`, snapshot `{ type: 'bank', name: 'Bank Central Asia (BCA)', account_number: '1234567890' }`, `handler: { name: 'Ricky' }`;
    - expect: mengandung `'· Manual'`, `'Rp 25.037 (kode unik 37)'`, `'Metode    Transfer Bank · Bank Central Asia (BCA) · 1234567890'`, `'Diproses  Ricky'`.
  - `'Manual qris without snapshot falls back to the payment_method label'`:
    - `paymentMethod: 'manual_qris'`, snapshot null;
    - expect: mengandung `'Metode    QRIS Manual'`.
  - `'escapes HTML in every value'`:
    - snapshot name `'Bank <A&B>'`, handler name `'<b>x</b>'`;
    - expect: mengandung `'Bank &lt;A&amp;B&gt;'` dan `'&lt;b&gt;x&lt;/b&gt;'`, dan tidak mengandung `'<A&B>'`.
  - `'missing optionals show "-" and old products give the coin'`:
    - `referralCode: null`, `targetZoneId: null`, `linkQuReference: null`, `coinAmount: null`, `bonusCoin: null`, `product: { coinAmount: '100.00', bonusCoin: '10.00' }`;
    - expect: `'Momo ID   12345678\n'`, `'Koin      110 (bonus 10)'`, `'LinkQu · ref -'`, `'Referral  -'`.
- [ ] **Step 2: Jalankan dan pastikan gagal:** `npx jest src/transactions/transaction-alert.format.spec.ts` → FAIL (`Cannot find module`).
- [ ] **Step 3: Implementasi `formatSuccessAlert`.**
  - Angka: `Math.round(Number(x)).toLocaleString('id-ID')`.
  - Waktu: `toLocaleString('id-ID', { timeZone: 'Asia/Jakarta', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' })`, lalu ganti `', '` dengan `' '`. Pastikan hasilnya persis `29/11/2026 14.05`.
  - Escape seluruh isi `<pre>` sekali di akhir; judul `<b>` ditulis sebagai literal.
- [ ] **Step 4: Jalankan lagi:** perintah yang sama → PASS (5 tes).
- [ ] **Step 5: Commit:** `git add src/transactions/transaction-alert.format.* && git commit -m "feat(alerts): Telegram message for a successful transaction"`

### Task 2: Pengirim Telegram

**Files:**
- Create: `src/transactions/transaction-alert.service.ts`
- Test: `src/transactions/transaction-alert.service.spec.ts`
- Modify: `src/transactions/transactions.module.ts` (provider baru), `.env.example` (`TX_BOT_TOKEN=`, `TX_BOT_CHAT_IDS=` dengan komentar "bot Telegram transaksi berhasil; kosong = mati")

**Interfaces:**
- Consumes: `formatSuccessAlert` (Task 1).
- Produces: `@Injectable() class TransactionAlertService`
  - constructor `(@InjectRepository(Transaction) repo: Repository<Transaction>, config: ConfigService)`;
  - `transactionSucceeded(id: string): void`: kembali seketika, tidak pernah throw. Di latar belakang ia memuat `repo.findOne({ where: { id }, relations: { handler: true } })`, memformat pesan, lalu POST ke setiap chat.

- [ ] **Step 1: Tulis tes yang gagal** (`jest.spyOn(global, 'fetch')`, seperti di `src/linkqu/linkqu.service.spec.ts:150`; repo dan config sebagai stub). Tunggu kerja latar belakang dengan method internal `send(id): Promise<void>` yang dipanggil `transactionSucceeded`; tes memanggil `send` langsung.
  - `'posts to every chat id with HTML parse mode'`:
    - `TX_BOT_CHAT_IDS='111, -222'`;
    - expect: `fetch` dipanggil 2× ke URL berakhiran `/sendMessage`, dengan body `{ chat_id: '111', parse_mode: 'HTML', disable_web_page_preview: true, text: <hasil formatSuccessAlert> }` dan `'-222'`.
  - `'is off without token or chat ids: no fetch, no repo read'`: untuk masing-masing env kosong.
  - `'never throws when Telegram fails, and never logs the token'`:
    - `fetch` reject, lalu skenario kedua dengan respons `{ ok: false, status: 401 }`;
    - `send` resolve, `Logger.prototype.warn` dipanggil, dan argumen log tidak mengandung token.
  - `'skips an id that no longer exists'`: `findOne` → null, tanpa `fetch`.
- [ ] **Step 2: Jalankan dan pastikan gagal:** `npx jest src/transactions/transaction-alert.service.spec.ts` → FAIL.
- [ ] **Step 3: Implementasi.**
  - Baca env sekali di constructor.
  - `transactionSucceeded(id)` = `void this.send(id).catch(...)`.
  - Setiap chat dikirim dengan `AbortSignal.timeout(10000)`, dan satu chat gagal tidak menghentikan chat lain (`Promise.allSettled`).
  - Log gagal: `Telegram alert for ${id} failed: ${status|err.name}`.
  - Daftarkan provider di `TransactionsModule`.
- [ ] **Step 4: Jalankan lagi** → PASS.
- [ ] **Step 5: Commit:** `git commit -m "feat(alerts): send successful transactions to a Telegram bot (TX_BOT_TOKEN, TX_BOT_CHAT_IDS)"`

### Task 3: Pemicu di `markProviderResult`

**Files:**
- Modify: `src/transactions/transactions.service.ts:25-28` (constructor), `:202-213` (`markProviderResult`)
- Test: `src/transactions/transactions.service.spec.ts` (dua tes lama menambah argumen kedua `{ transactionSucceeded: jest.fn() }`)

**Interfaces:**
- Consumes: `TransactionAlertService.transactionSucceeded(id: string): void` (Task 2).
- Produces: perilaku baru `markProviderResult`. Setelah `update` berhasil dan `result.success === true`, ia memanggil `transactionSucceeded(transactionId)` tepat sekali. Signature tidak berubah.

- [ ] **Step 1: Tulis tes yang gagal** di `transactions.service.spec.ts`, `describe('TransactionsService.markProviderResult')`:
  - `'alerts once on success, after the row is updated'`: `update` resolve → `transactionSucceeded` dipanggil 1× dengan `'TRX-1'`, setelah `update` (cek `invocationCallOrder`).
  - `'no alert when the coin send failed'`: `success: false` → tidak dipanggil.
  - `'no alert when the update throws'`: `update` reject → error diteruskan, `transactionSucceeded` tidak dipanggil.
- [ ] **Step 2: Jalankan dan pastikan gagal:** `npx jest src/transactions/transactions.service.spec.ts` → FAIL.
- [ ] **Step 3: Implementasi.**
  - Inject `TransactionAlertService` sebagai argumen kedua constructor.
  - Di `markProviderResult`: `if (result.success) this.alerts.transactionSucceeded(transactionId);` setelah `await update`.
- [ ] **Step 4: Verifikasi penuh:** `npm test` (semua lulus), `npx eslint src/transactions` (0 error), `npm run build` (OK).
- [ ] **Step 5: e2e** (Docker menyala, DB terpisah, karena tes e2e meng-TRUNCATE tabel):
  ```
  DB_NAME=topup_e2e npm run test:e2e
  ```
  → semua suite yang lulus sebelumnya tetap lulus. Env bot kosong di lokal, jadi tidak ada pesan terkirim.
- [ ] **Step 6: README:** bagian env + satu paragraf "Bot Telegram transaksi" (pemicu, isi pesan, cara mematikan).
- [ ] **Step 7: Commit:** `git commit -m "feat(alerts): alert on every successful coin send (LinkQu and manual orders)"`

### Task 4: Pasang bot & deploy (dijalankan bersama user)

Tidak ada kode. Ikuti memory `production-deploy` (backup → `git pull --ff-only origin main` → build → restart; tidak ada migration).

- [ ] **Step 1 (user, dari akun Telegram yang baru):**
  - buka `@BotFather` → `/newbot` → salin token;
  - kirim pesan apa saja ke bot itu (dan tambahkan bot ke grup kalau perlu).
- [ ] **Step 2: Ambil chat id:**
  - jalankan `curl -s "https://api.telegram.org/bot<TOKEN>/getUpdates"` di terminal user, lalu baca `message.chat.id`;
  - token diketik user sendiri; jangan ditempel ke chat atau commit.
- [ ] **Step 3 (server):** tambah `TX_BOT_TOKEN=` dan `TX_BOT_CHAT_IDS=` ke `/root/apps/topup-backend/.env`. User yang mengetik nilainya, atau dengan izin eksplisit user. Backup `.env` dulu ke `/root/backups/`.
- [ ] **Step 4:** push `main`, deploy (pull, build, `pm2 restart topup-backend --update-env`), lalu cek log start: tidak ada warn "Telegram transaction alerts are disabled".
- [ ] **Step 5: Cek nyata:** transaksi berikutnya yang berhasil (atau approve satu Order Manual) muncul di bot baru dalam beberapa detik, dengan detail sesuai Task 1.
