# Codex adapter

> # ✅ MULTI-TENANT REWORK COMPLETE (2026-07-24)
>
> The per-user Telegram bot, RBAC, managed-group, and Telegram sign-in work has
> landed. Historical approved plan:
> `C:\Users\kirub\.claude\plans\authentication-using-each-sleepy-hollerith.md`
>
> **Current status:** Tasks 1-8 are done (`src/crypto.js`, `bots`/
> `app_users`, Telegram identity allow-list, tenant group scoping/RBAC, UUID bot
> webhook routing/token resolution, admin APIs/page, dashboard group-popup flow,
> migration script, and Telegram bot OTP login). Validate with `npm test` and
> `npm run check`.
>
> Task 4 added `src/tenancy.js` and scoped existing managed routes in
> `src/server.js`: managed groups, weekly schedules, skip dates, and scheduled
> poll list/create/details/actions/deletes. Non-admin users get only rows for
> their `app_users.bot_id`; direct access to another bot's group returns 404.
>
> Task 5 backend added dynamic Telegram token resolution, UUID bot webhooks
> (`/api/telegram/:botId`) with per-bot webhook secrets, `bot_ref` group capture,
> `getMyName`/`setMyName` client methods, DB bot identity sync, and DB-backed
> webhook registration. Legacy WHCL/PSA/PRIMARY routes remain during migration.
>
> Task 6 added `/admin` plus `/api/admin/*` for allow-list users and bot
> management. BotFather tokens are optional during user creation; an unassigned
> user remains valid and an admin can assign a token later from Edit. Tokens are
> encrypted with `BOT_TOKEN_ENC_KEY`. Bot names and handles are Telegram-owned,
> read-only website fields; loading or explicitly refreshing the Admin roster
> mirrors `getMyName`/`getMe`, and website rename APIs fail closed.
>
> Task 7 changed the main dashboard Managed groups section: groups are
> auto-detected when a user's bot is added to Telegram, the **Verify bot** button
> remains beside each group, and clicking a group opens a popup for **Weekly
> default template**, **Skip days**, or **Custom poll**. Those workflow cards
> have no manual group-delete control; a Telegram membership removal disables
> and hides that bot/group row automatically.
> bind to the clicked group without another Telegram-group dropdown. Test-poll
> actions remain inside the weekly template and one-off poll sections. All three
> workflows render as full-width command rows with Lucide icons, supporting
> text, and consistent depth states. Home, Polls, and Admin share
> `public/theme.css` / `public/theme.js`, including restrained perspective,
> layered shadows, inset controls, and reduced-motion fallbacks. Dynamic icon
> hydration targets only non-SVG `[data-lucide]` placeholders because generated
> Lucide SVGs retain that attribute and must not retrigger hydration.
> Viewport dialog backdrops are direct children of `body`, after `main`; placing
> them inside the animated `main` constrains fixed positioning to the content box.
> Admins first search the Admin roster by display name; selecting one user scopes
> group rows and managed schedules to that user's single `bot_id`. Home reloads
> that non-cached roster on bootstrap, browser restore, and window focus so bot
> assignments changed in Admin propagate to an already-open Home page. The
> selected-user summary and empty state name the assigned bot and handle. **Verify bot**
> reports success only after Telegram accepts a test message sent by that bot to
> the exact selected group. Bot removal membership updates disable the matching
> `(Telegram chat, bot)` row, so managed lists contain current memberships only;
> a later add or group message re-enables the same row. Admin user selection also
> refreshes that bot's saved memberships against Telegram to retire stale rows
> whose removal webhook predates this behavior.
>
> Task 8 added `npm run migrate:multi-tenant` /
> `scripts/migrate-to-multi-tenant.js` to create/reuse WHCL/PSA bot rows, assign
> legacy service groups to `bot_ref`, and upsert the seed `app_users` roster.
>
> ⚠️ Two things not to "tidy up":
> 1. `telegram_groups.bot_ref` (uuid) was added **alongside** the legacy `bot_id`
>    text column on purpose — expand/contract, so the live bots keep working. The
>    claim functions return `coalesce(g.bot_ref::text, g.bot_id)`. Don't drop
>    `bot_id` until `scripts/migrate-to-multi-tenant.js` has backfilled.
> 2. A valid Telegram OTP only proves control of that Telegram account. The
>    `app_users` allow-list is the authorization gate and must fail closed — never
>    let "Telegram verified ⇒ allowed" creep into any endpoint.

> Telegram can only refresh a private user's handle after that user opens
> Login_bot. A `chat not found` refresh retains cached data and prompts the user
> to press Start; genuine Telegram API failures remain errors.
> Managed-group membership refresh treats Telegram's 403 "bot was kicked" and
> 400 "chat not found" replies as a stale membership and disables that group.
> Any other per-group Telegram error keeps the group, is logged, and does not
> fail the list. Membership refresh uses one attempt per Telegram call with a
> two-second timeout, retaining saved groups when Telegram stalls. Admin user
> selection and a normal user's own Home load both refresh. A
> `left_chat_member` or outgoing `migrate_to_chat_id` service message never
> re-enables a group. Incoming migration notices still capture the new chat ID.
> The scheduler also refreshes every enabled group for its own bot before
> scheduled sends, so old stale rows retire without a user opening Home.
> It cancels unsent polls for disabled groups; a `sending` claim is cancelled
> only after ten minutes, and an uncertain send is never resent automatically.
> Disabled groups are excluded from template generation, and the poll claim
> function checks group membership before changing status.
> `app_users.login_bot_verified_at`, not a prefilled `telegram_user_id`, proves
> Login_bot enrollment. Poll-bot-observed migration IDs remain unverified until
> a matching private Login_bot `/start`; OTP and sessions must fail closed until
> then. Existing successful Login_bot OTP deliveries may be backfilled.

Codex-facing adapter. `CLAUDE.md` is the canonical source of project knowledge —
read it for the full architecture. **Two agents (Claude Code + Codex) work on
this repo concurrently; update both `CLAUDE.md` and `AGENTS.md` on every durable
change so neither drifts.**

## Project summary

Node.js (CommonJS, Node 24.x) service running GTRSG wheelchair (`WHCL`) / PSA
(`PSA`) shift-slot **Telegram** polls. Express UI/API, **Supabase** for Postgres
(`DATABASE_URL` via the `postgres` lib), Telegram bot OTP auth, **Vercel serverless +
Vercel Cron** for hosting/scheduling.

> Migrated off WhatsApp/Baileys entirely. Also past Vercel-Postgres/Neon and HTTP
> Basic Auth — now Supabase for DB and Telegram for auth. Disregard those obsolete references.

## Multi-tenant confirmed decisions (summary)

- Immutable Telegram user ID = authorization key. Valid OTP grants nothing without an enabled `app_users` row.
- Bot tokens: admin pastes BotFather token → encrypted in DB (never sent to browser). `BOT_TOKEN_ENC_KEY` required.
- Admins see all groups/bots; an admin may have no bot (`bot_id` nullable).
- Bot name/handle are Telegram-owned, read-only on website. `bots.bot_name` / `bots.telegram_username` are caches.
  `POST /api/admin/telegram-identities/refresh` is the only non-cached refresh; normal roster GETs use stored values.
- `app_users.telegram_username` = person's login handle; `bots.telegram_username` = assigned bot handle — kept separate.
- User handles refreshed by Login_bot on `/start`, OTP requests, and explicit Admin refresh. Casing preserved; lookups case-insensitive.
- Pending users bind only when Login_bot private `/start` handle matches admin-entered handle exactly. Mismatch → unbound + **Awaiting Login_bot handle verification**.
- `app_users.login_bot_verified_at` (not `telegram_user_id`) is the authoritative Login_bot enrollment state.
  Legacy migration IDs remain unverified until a matching private Login_bot `/start`.
- Bot replacement: admin pastes new BotFather token in Edit → token validated + webhook registered → `app_users.bot_id` atomically switched → old bot + its groups disabled, old webhook removed. Failed registration rolls back so retries are not blocked.
- Duplicate Telegram bot IDs rejected by `bots_telegram_bot_id_key` partial unique index (Postgres + memory mirror). HTTP 409 on duplicate.
- Seed roster: `@sonia_mala` (user, @Pax_services_bot), `@Y6yyyyyyyyyyuu` (user, no bot),
  `@ht1193`/Howell (user, @Flexi_wheelchair_bot), `@kishorek888` (admin, no bot).
- Telegram privacy mode stays ON. Group auto-detect relies on `my_chat_member` updates.

## Two workflows

- **Managed (production)**: dashboard-scheduled polls with precise timezone
  release/close/confirmation times, cron-driven sending with claim-token
  concurrency, edit-in-place confirmations, waiting lists, poll closures.
  `src/productionScheduler.js` (including `generateScheduledPollsFromTemplates`
  and `sendScheduledPollImmediately`), `src/scheduleResolver.js`,
  `buildManagedConfirmationMessage`, repo `claim*/complete*/fail*/getAllocation`.
- **Legacy (original slot UI)**: gated by `enableLegacyWorkflow` (on for
  `DB_DRIVER=memory`, `ENABLE_LEGACY_WORKFLOW=true`, or unconfigured Vercel
  preview). Its `/api/slots|polls|...` return 410 when disabled.

## Architecture

- **Bots**: `PRIMARY` bot (`TELEGRAM_BOT_TOKEN`) + optional per-service
  `TELEGRAM_TOKEN_WHCL` / `TELEGRAM_TOKEN_PSA` (fall back to PRIMARY).
  WHCL = @Flexi_wheelchair_bot (id 8632673727), PSA = @Pax_services_bot (id 8764384354).
  Tokens live only in `.env` / Vercel env — never commit.
- **Login bot**: `LOGIN` = @user_login_otp_bot (`TELEGRAM_LOGIN_BOT_TOKEN`).
  Sends authentication OTPs only; never captures groups or handles poll updates.
- **Webhook, not polling**: Telegram → `POST /api/telegram/:service`
  (`src/server.js` → `src/processUpdate.js`). Authenticated by
  `X-Telegram-Bot-Api-Secret-Token` header (`TELEGRAM_WEBHOOK_SECRET`).
  Updates de-duplicated (`beginWebhookEvent`/`finishWebhookEvent`). Any webhook
  bot route auto-captures managed groups by `(telegram_chat_id, bot_id)` upsert.
  WHCL/PSA also update the legacy target table; PRIMARY stored as general managed
  group (`service=null`, `bot_id='PRIMARY'`). One bot → multiple groups.
  Managed-group rows display exactly the stored Telegram group name and chat ID;
  they do not show bot/service pills or append bot/service text.
- **Data layer**: `src/db/postgres.js` (Supabase via `postgres` lib) and
  `src/db/memory.js` (tests + local). Keep both in lockstep — memory is what tests run against.
- **Auth**: `src/telegramAuth.js`. `requireAdmin` gates `/api/admin/*`;
  `requireUser` gates the rest of `/api/*` except `/api/auth/*`, `/api/telegram/*`, `/api/cron/*`.
- **Vercel**: explicit `builds` in `vercel.json` (do NOT switch to zero-config — Vercel
  auto-discovers `src/server.js` as a function and causes 500s on `/`). Only
  `api/index.js` is the serverless entry. Cron hits `/api/cron/*` (Bearer `CRON_SECRET`).

## Working agreements

- Never commit `.env`/`.env.local`, bot tokens, `DATABASE_URL`, or Supabase keys.
- Keep `WHCL`/`PSA` routing separate (separate tokens + targets).
- **Supervisor scheduling requirements implemented (2026-07-13):** default poll
  release is Wednesday 17:00 SGT. Every legacy or managed release batch is
  limited to one Monday-Sunday event week (at most 7 polls). Managed weekly
  templates persist `gap_weeks` per Telegram group: 0 targets the next event
  week, 1 leaves one full week between the release and event weeks, and so on.
  This lead-time setting is not service-hardcoded. Managed poll creation uses
  service-specific timing from `src/scheduleRules.js`: PSA cuts off Friday 08:00
  SGT in the week immediately before the event week and WHCL cuts off 1 day
  before each event at 08:00 SGT. Weekly confirmation weekday/time also always
  resolves inside the week immediately before the event week and must remain
  strictly after release. When absent, legacy defaults remain PSA Friday 12:00
  and WHCL at its day-before 08:00 cutoff. One-off polls persist
  an explicit confirmation date/time. Every confirmation must resolve strictly
  after its poll release. Vercel Hobby only allows daily cron, so `vercel.json` currently runs
  `/api/cron/scheduler` once daily; exact Wednesday 17:00 / Friday 12:00 delivery
  needs either Vercel Pro hourly cron, an external scheduler, or manual trigger.
  The managed scheduler auto-generates missing default polls from each saved group
  template only on its configured local release weekday after the release time;
  it does not backfill a missed/deleted batch on later days. It skips dates that
  already have active polls; admins should not manually create release batches. Each
  Telegram group has persistent event-date exclusions in
  `poll_release_exclusions`. The template UI's **Skip event dates** control adds
  these before release, and the generator never creates polls for excluded dates.
  Adding an exclusion also removes an existing unsent default poll for that date;
  already-open polls remain because an exclusion cannot retract a sent Telegram
  poll. Removing an exclusion allows generation again while that batch is current.
  Generated default polls preserve the batch release date for every event date in
  the batch, so WHCL day-before cutoffs cannot fall before the release time.
  Due default polls are claimed and sent by event date first, then release time,
  so a same-release batch is delivered earliest-date to latest-date. The
  Postgres repository waits for startup SQL patches before claim operations, and
  `runScheduledPolls` also sorts claimed rows in application code before sending
  so production send order does not depend only on the database function return
  order.
  Managed confirmation messages include a known service title (`Wheelchair`,
  `PSA`, or `General`) and event date in the header. Dedicated bot UUID routes
  omit the service-title line so internal identifiers never appear in Telegram.
  Only confirmed participants are included; waiting-list and unfilled slot rows
  are intentionally omitted.
  Confirmed participants are mentioned by `@telegram_username` when available,
  with an HTML `tg://user?id=<immutable-id>` fallback for accounts without a
  handle. Confirmation messages place `@CD_gtrsg @CD2_gtrsg` after the saved
  footer/note as the final line.
  A vote change after a `weekly_summary` has been sent re-arms every confirmation
  row in the same group, weekly template, Monday-Sunday event week, and testing
  context. Original confirmation due times are retained on refresh and retry;
  they are not batch identifiers. `weekly_confirmation_batch_v2` resolves every
  posted, non-cancelled poll day in that batch, independently of claim limits or
  differing retry timestamps. Due claims expand to the full due batch under a
  group lock. Keep that lock on the `telegram_groups` row: locking the seed
  confirmation row instead deadlocks concurrent workers expanding the same week,
  and dropping the claim step's status/expiry re-check lets an overlapping
  worker claim a week twice. The scheduler renders all those dates from current allocations,
  including **No confirmed slots** for empty days, and edits the shared Telegram
  message while completing only its owned claims. Custom polls stay separate.
  Daily and weekly confirmations retain their existing Telegram message ID when
  Telegram reports an unchanged edit. Complete that claim without sending a replacement.
  Each edit delivery makes up to three attempts on that ID. Timeouts use backoff.
  Telegram 429 delays up to 15 seconds are honored inline; longer waits or a
  final 429 with a delay defer the claim until at least that interval has elapsed.
  Weekly siblings sharing a message respect the same cooldown. Failed edits
  retain their stored ID. Send a replacement only on Telegram's explicit
  missing-message or uneditable-message response.
  Never refresh a weekly summary from only the poll that received the vote.
  Telegram user upserts retain the last known non-null handle/name fields when a
  later update omits them.
  Telegram Bot API does not expose ordinary group-message deletion updates. The
  Polls-page **Reset test batch** action is the synchronization boundary: it
  deletes known poll/confirmation messages, clears test data, hides the records
  while pending, and preserves their future production timestamps. Weekly rows
  reset by `(group, weekly template, event week)`; custom rows reset singly.
- The data layer is a repository with two implementations sharing one async
  interface (`src/db/memory.js`, `src/db/postgres.js`); keep them in lockstep —
  the memory one is what the tests run against.
- Auth: Telegram bot OTP sessions (`src/telegramAuth.js`). `REQUIRE_ADMIN_AUTH`
  (default true in prod)
  protects `/api/*` except `/api/auth/*`, `/api/telegram/*`, `/api/cron/*`
  (those use the webhook secret / cron bearer instead).
  Admins provision an approved Telegram handle without entering a numeric ID.
  A private `/start` to the login bot binds an unbound approved handle to the
  immutable ID supplied by Telegram; the handle must match exactly and an
  already-bound row is never reassigned. `/api/auth/telegram/otp/request` accepts
  the approved handle and sends a six-digit code to `app_users.telegram_user_id`
  through
  the dedicated `LOGIN` bot configured by `TELEGRAM_LOGIN_BOT_TOKEN`. Polling-bot
  assignments are never used for authentication delivery.
  A stored Telegram ID alone does not prove Login_bot enrollment:
  `app_users.login_bot_verified_at` must be set by a matching private `/start`
  (or a backfilled successful Login_bot OTP delivery) before OTP delivery or
  session issuance is allowed.
  Admin roster rows expose **View as user** only for enabled, Login_bot-verified
  accounts. `POST /api/admin/impersonation` issues a signed effective-user token
  whose actor remains the authenticated admin and whose expiry cannot exceed the
  base admin session. The browser stores that token in per-tab `sessionStorage`,
  opens the test view in a separate tab, displays a persistent **Testing as**
  banner, and clears only that tab's effective-user token on **Exit user view**.
  There is no database impersonation lock or separate short test timeout.
  `/api/auth/telegram/otp/verify` consumes the five-minute browser-bound challenge
  and issues a signed 12-hour session. Codes allow five attempts and successful
  sends have a one-minute cooldown plus a five-per-hour cap. Unknown or
  not-yet-bound identities get a generic response but no OTP/session. The login
  bot webhook ignores group/poll activity. `app_users` stores no email; the
  Telegram ID plus explicit Login_bot verification state form the authorization
  identity, while handle and display name are metadata. Home, Polls,
  and Admin show the admin-managed `telegram_display_name` in the navbar after
  authentication, falling back to the Telegram handle when needed. Clicking the
  identity opens a shared account menu with profile-picture upload, a per-user
  **Deployment sheets** navbar toggle, and Sign out. The deployment toggle is
  stored as `app_users.deployment_sheets_enabled` and defaults false for normal
  users. Admins always see Deployment sheets and their switch is locked on. The
  shared account menu is an opaque white surface on every page.
  Uploads are resized to 256x256 WebP client-side, capped at 200 KB server-side,
  and saved to the caller's own `app_users.profile_photo_data`. Admin user rows
  have an Edit dialog with a read-only Telegram handle plus editable display
  name, role, enabled status, and dedicated bot assignment. The assigned bot's
  Telegram display name and handle are also read-only and derived from its
  encrypted BotFather token. `app_users.telegram_username` is the person's
  login handle and `bots.telegram_username` is the assigned bot handle;
  repository and API results keep them separate. Login_bot refreshes a bound
  user's handle by immutable Telegram ID on `/start`, OTP requests, and Admin
  roster refreshes while preserving Telegram-provided handle casing. The
  **Refresh from Telegram** button uses the non-cacheable
  `POST /api/admin/telegram-identities/refresh`; normal roster GETs use cached
  database values. Lookups remain case-insensitive. Pending users/admins bind only when the handle in
  Login_bot's private `/start` update matches the admin-entered handle. Mismatches
  remain unbound, receive generic correction guidance, and show **Awaiting
  Login_bot handle verification**; matches show **Verified by Login_bot**. An
  admin may replace the assigned bot with a different
  BotFather token. Add user and Save changes automatically read the exact
  Telegram-owned bot name, handle, and immutable ID before assignment; there is
  no separate verification action. Replacement validates the bot and registers
  its webhook with that same token first, then atomically switches the single
  `app_users.bot_id` mapping while disabling the previous bot and its groups.
  Failed webhook registration or user assignment rolls back the new webhook and
  database row so retries are not blocked by a stale mapping. The
  old webhook is removed and historical records remain intact. Duplicate
  Telegram bot IDs are rejected. Postgres
  enforces one database bot row per immutable Telegram bot ID with
  `bots_telegram_bot_id_key`; duplicate token assignment returns HTTP 409.
  Clicking an existing avatar opens a full-screen viewer over a translucent black backdrop
  with an X close control and a self-only delete action. The shared
  login UI exposes an editable six-digit field immediately after **Send code**
  and enables verification when the challenge response arrives. The code step
  also has a **Resend code** button (re-requests an OTP for the same handle,
  staying on the code step; cooldown/`retry_after` shows inline) and the
  **Open @<login bot>** link toggles a QR of the bot's `t.me` setup URL (scan on
  phone to open/Start) instead of navigating, with an "open on this device"
  fallback. QR uses the vendored offline `public/vendor/qrcode.js`
  (qrcode-generator UMD → `window.qrcode`), loaded before `telegram-auth.js` on
  all three pages.
- Webhook updates are de-duplicated (`beginWebhookEvent`/`finishWebhookEvent`);
  preserve that. Any configured webhook bot route (`PRIMARY`, `WHCL`, `PSA`)
  auto-captures a managed Telegram group from bot membership updates or received
  group messages/commands, upserting the row by `(telegram_chat_id, bot_id)`.
  WHCL/PSA also update the legacy target table; PRIMARY is stored as a general
  managed group (`service=null`, `bot_id='PRIMARY'`). One bot can be mapped to
  multiple managed groups because each distinct `(telegram_chat_id, bot_id)` gets
  its own row and templates/polls are scoped by `telegram_group_id`.
  Managed-group names are displayed exactly as stored by Telegram; the UI does
  not append bot/service text such as `(PSA bot)` to the group name.
- Use CommonJS + the Node built-in test runner. Run `npm test` and
  `npm run check` after behavior changes.
- **Local read-only production-data view:** `npm run setup:local-readonly` creates
  gitignored `.env.readonly`; `npm start` (or `npm run start:readonly`) serves the current UI on
  port 3001 against live Supabase rows as a synthetic local admin. It skips
  Postgres startup schema patches, sets its sole DB session to
  `default_transaction_read_only=on`, and `src/server.js` rejects every unsafe
  API method and every cron route (including GET/HEAD) before repository/Telegram
  code runs. Group list requests skip live membership refresh and return saved
  rows in this mode. Use it for viewing/filtering
  and Excel/CSV export verification only; mutation buttons must remain blocked.
  `npm run verify:local-readonly` confirms visible production rows and the
  read-only transaction. The configured Supabase login can still have write
  privileges, so the HTTP guard and transaction setting are required safeguards;
  it is not a production replica and must never be used for bot actions, OTP,
  cron, or save/delete tests.
  `npm run start:memory` retains the isolated in-memory server for disposable UI
  work. Never use `npm run dev-telegram` as a safe viewer: it clears live bot
  webhooks to start Telegram long-polling.
- After every code change, review both `CLAUDE.md` and `AGENTS.md` and keep them
  aligned. No artificial changelog entries.
### Git and CI/CD

Feature branches enter `dev` through a pull request. The required checks are
**Static checks**, **Unit tests and coverage**, **Integration tests**,
**Dependency audit**, **Dependency review**, **Secret scan**, **CodeQL analysis**,
and the Vercel preview check **Vercel**. `dev` requires an up-to-date PR with
zero approving reviews and linear history. A repository ruleset targeting only
`refs/heads/dev` allows squash as the sole PR merge method. When opening a PR from `Kishore`,
`Natalie` or another feature branch, select **Enable auto-merge** and **Squash
and merge**, or run `gh pr merge <number> --auto --squash`. GitHub merges
as soon as the required checks pass and other branch rules are satisfied.
A PR that is already green can merge immediately. Dependabot targets `dev`.

Every push to `dev` runs the **Dev release candidate** workflow. It runs
Playwright E2E against the seeded memory database with fake Telegram, packages
the tested commit as a ZIP, smoke-tests the extracted application on loopback,
and uploads the ZIP. With `ACTIONS_OPEN_RELEASE_PR=true` and GitHub Actions
PR creation enabled, the workflow opens or reuses the repository's `dev` to
`main` PR. A draft release PR keeps the release on hold.

An approval from Kishore423 or natalielim2911 must cover the exact tested
commit. An Actions-authored PR lets either maintainer review their own
contributed code. After approving the PR, either maintainer can authorize its
`main-promotion` job. Configure that environment for the `dev` branch only,
with these reviewers, self-review allowed, and administrator bypass disabled.
Its only environment secret is a repository write deploy key named
`RELEASE_DEPLOY_KEY`. Enable the repository variable `MAIN_PROMOTION_ENABLED`
after verifying those protections and the key. Before pushing, the job checks
the PR approval, latest `dev` SHA, and linear fast-forward from `main`.
The deploy-key push starts the separate workflow on `main`.

A push to `main` starts **Main production release**. It packages the exact
`main` SHA, starts the app from that ZIP for a local smoke test, and uploads
the tested archive. The Production environment must allow only the `main`
branch. It requires either listed maintainer's approval, allows self-review,
and disables administrator bypass. After approval, the deployment job checks
the current `main` tip, downloads the artifact by ID, and verifies its SHA-256
and embedded commit. It builds the extracted source with Vercel, stages the
deployment, smoke-tests the staged URL, and rechecks the `main` tip before
promoting. Staged and live smoke use a release-specific credential to check
PostgreSQL access and execution rights for the four versioned functions used by
webhook votes and weekly confirmations. Missing functions, grants, or database
access fail smoke. This catalog check does not apply migrations or read poll data.
A successful live smoke precedes the annotated `release-YYYY-MM-DD-N`
tag. Promotion and recovery match Vercel's alias request type, target deployment
ID, and request timestamp against the pre-promotion baseline. Before live smoke,
the promotion must have succeeded and the live alias must point to the staged ID.
After a promotion error, a single read of the previous live ID cannot close
recovery. Wait for the matching request to settle, then roll back if the staged
ID is live. Confirm rollback against both the operation and the restored alias.
If reconciliation is unresolved, withhold further Production approvals until the
owner verifies the Vercel operation and the live deployment. Production database
migrations require separate owner approval. A confirmed application rollback
after the Git push leaves `main` ahead of production and requires a separate
repair. `vercel.json` disables Vercel's automatic deployment from `main`;
feature and `dev` previews remain enabled.

**Weekly confirmation rollout and rollback.** Before approving a release that
uses the v2 functions, obtain separate owner approval for the production database
migration. Drain old scheduler and webhook workers during cutover: both app
versions process the same poll data. Review the pending October 2 and December 1
migrations, which replace legacy definitions, as well as
`202612020001_version_weekly_confirmation_functions.sql`, which adds independent
`public.weekly_confirmation_batch_v2(uuid)`, `public.apply_poll_response_v2`,
and `public.claim_due_confirmations_v2(integer)`. Apply the outstanding migrations
in order and verify the ledger, definitions, and app role's execute access before
switching traffic. The release workflow does not apply migrations.

**Bot-scoped webhook receipts.** Apply
`202612020002_scope_webhook_update_ids.sql` after the three migrations above.
Telegram may deliver the same numeric update ID to different bots. Use the
authenticated bot route and the original update number as the receipt key.
In `webhook_events`, `bot_update_id` is always the Telegram number. The
nullable `telegram_update_id` preserves the older app's global conflict target
for one bot per number. Vote history keeps the actual `telegram_update_id`
and records the bot. The migration attributes existing vote history using its
original webhook receipt. Votes restored by hand from screenshots on
2026-09-28 have no receipt; they use negative synthetic update IDs and a
`manual_screenshot_reconciliation` source tag, so the migration attributes them
to the bot that owns the poll's Telegram group. Any other unattributed vote
still stops the migration. Resolve it before cutover.

The new worker calls `apply_poll_response_v3` for managed votes and
`begin_webhook_event_v2(bigint,text,text)` for other updates. Both require the
bot-scoping migration. An older database rejects these calls before it can
acknowledge a delivery. On the upgraded database the v2 vote entry point used
by the previous app forwards to v3. Verify the new function definitions, the
app role's execute privileges, and its ability to read, insert, and update
webhook receipts. Completions are scoped to the same bot. Generic webhook processing commits the receipt, group or legacy vote
writes, and completion in one transaction. A managed vote, its receipt, and
its allocation changes also commit together. An unexpected database error must reach
the webhook as a retryable failure. A successful replay must record one vote.
Group membership and group capture use the same scoped receipt key.

For an application rollback, drain the new workers and switch traffic back to
the earlier app. Leave the migrations and data in place. Old workers use the
unversioned names and can restore their own definitions at startup. The v2
definitions remain available when the new app is deployed again.
For a separately authorized database downgrade after all v2 callers have
stopped, the matching SQL file in `supabase/rollback/` drops only the three
v2 functions. It leaves poll data and the migration ledger intact. Reconcile
the ledger before using the Supabase CLI to reapply a manually reverted migration.

After the bot-scoping migration, keep the expanded tables and receipt functions
in place on an application rollback. Older code can process fresh IDs but
retains its original cross-bot duplicate limitation. Reapplying the older
weekly SQL alone also restores its old vote-error behavior. A database downgrade
requires a separately reviewed plan preserving both bots' records once they
share an update number.

Repository rulesets lock updates/deletions/force pushes to `main` and creation,
updates, or deletion of `release-*` tags. Only deploy keys bypass these locks;
admins cannot update them directly. Break glass: an admin temporarily disables
the ruleset in GitHub Settings, repairs the release, and re-enables the ruleset.

Local verification: `npm run check`, `npm test`, and `npm run test:coverage`
(`WEEKLY_CONFIRMATION_TEST_CONTAINER` unset); run `npm run test:integration`
against a disposable network-isolated PostgreSQL container, `npm run test:e2e`
against the seeded local preview, and `npm run test:smoke` with `E2E_BASE_URL`
pointing to an approved deployment. A manual `npm run test:smoke` also needs
`RELEASE_READINESS_TOKEN` set to the same release-specific value injected into
that deployment; otherwise its database readiness check fails. Smoke requests
are GET-only and never log in. The repository owner must add `VERCEL_TOKEN` to
the `production`
environment, create a Vercel Protection Bypass for Automation secret and add
`VERCEL_AUTOMATION_BYPASS_SECRET` if staged URLs require it, and watch the
first production run after the release PR and environment have been approved.
  The production deploy key is used only for protected release tags.

## 2026-08-05 fixes (multi-tenant bugs + deployment sheet)

- **Per-user polls now show (tenancy fix).** `scheduled_polls` has no `bot_id`
  column, so `postgres.listScheduledPolls()` now selects
  `coalesce(g.bot_ref::text, g.bot_id) as bot_id`; without it `filterRowsByUserBot`
  compared against `undefined` and hid every poll from non-admin users. The
  managed scheduling methods live only in `postgres.js` (memory.js has none), so
  this has no memory mirror; managed tests use inline fake DBs.
- **Bot reassignment (orphan reuse + Remove bot).** Replacing a user's bot only
  disables the old bot row, leaving an orphan that still holds the unique
  `telegram_bot_id`, which blocked reassigning that token elsewhere (409).
  `createBotFromToken` now 409s only when another user still **owns** the matching
  bot; an unowned/orphan row is reused via the new `db.reactivateBot(id, {token_encrypted, webhook_secret})`
  (memory + postgres), which re-enables the row, refreshes token/secret, and
  re-registers the webhook. `PATCH /api/admin/users/:id` accepts `remove_bot:true`
  to unassign + disable a bot (kept, not hard-deleted, to preserve poll history
  and avoid the `telegram_groups.bot_ref ON DELETE CASCADE`) and remove its
  webhook, freeing the bot for reassignment. Admin Edit dialog has a **Remove bot**
  button (`#remove-user-bot`, shown only when the user has a bot). `inspect-token`
  reports `already_assigned` from actual ownership, not mere row existence.
- **Service pill no longer mislabels (fix).** `public/app.js` `servicePill()` now
  returns the neutral **General** pill for anything other than `WHCL`/`PSA`
  (including per-user UUID bot ids); it previously defaulted every non-`PSA` value
  to green **Wheelchair**, so a PSA-bot group showed "Wheelchair".
- **Deployment sheet (who is deployed where).** The dedicated **Deployment
  sheets** navbar page downloads
  `GET /api/confirmed-slots.xlsx?telegram_group_id=<id>` as a formatted Excel
  roster with `Telegram handle`, `Name`, then chronological
  event-date columns formatted `3-Aug`. Confirmed shifts are comma-separated as
  `<label>` values in bordered, wrapped cells; the header is frozen and
  print-ready in landscape. `GET /api/confirmed-slots.csv` remains for
  integrations. Confirmed only; waiting-list excluded. People are keyed by
  immutable Telegram id (fallback handle/name). OFF/RD and staff-number fields
  are not in the current data model. Excel derives light-purple OFF for empty date cells and dark-purple RD for the last empty date in each row; rows with every date worked have no OFF/RD. The Name column follows Telegram handle in Excel; both identity columns are frozen. CSV remains unchanged. Both export endpoints assert access to the
  requested group. The Home group command dialog and Polls page expose no
  deployment download. The navbar page uses auth-wrapped `fetch` and downloads
  `deployment-sheet-<group>-<start>-to-<end>.xlsx`.
  Normal users enable the account-level panel from their navbar account menu;
  admins receive it by default and see groups across every user/bot. The panel
  lists one download per Telegram group and
  Monday-Sunday event batch only after every existing poll in that batch has a
  `sent` or `updated` confirmation. It retains the latest four distinct confirmed
  event weeks dynamically; older sheets disappear without deleting poll history.
  Normal users remain scoped to all groups belonging to their one assigned bot.

## Bots (live)

- `PRIMARY` = `TELEGRAM_BOT_TOKEN`; per-service `TELEGRAM_TOKEN_WHCL` /
  `TELEGRAM_TOKEN_PSA` fall back to PRIMARY.
- WHCL bot: @Flexi_wheelchair_bot (id 8632673727).
- PSA bot: @Pax_services_bot (id 8764384354).
- Login bot: @user_login_otp_bot (`LOGIN`; authentication only).
- Current dedicated ownership: Howell (`@ht1193`) has the WHCL bot; Sonia
  (`@sonia_mala`) has the PSA bot; Yi Dan (`@Y6yyyyyyyyyyuu`) is unassigned.

## Deployment (Vercel + Supabase)

### Deno Deploy migration (in progress)

The repository is intentionally **dual-deployable** while the production move is
validated: Vercel remains the live deployment until the Deno cutover succeeds.
`deno.json` defines a Deno Deploy dynamic runtime using `src/denoServer.js`;
that launcher starts the same Express app factory as Vercel and local Node, so
all `/api/*`, Telegram webhook, cron, and static-dashboard routes remain
unchanged. `npm run start:deno` is a local Node smoke-test convenience; use
`deno run --allow-all src/denoServer.js --port 8000` to exercise the actual
Deno runtime. Do not move the production domain, Telegram webhooks, or Supabase
Cron `APP_URL` until the Deno production revision is healthy with the existing
secrets and Supabase session-pooler URL. Keep `vercel.json` during the staged
migration for rollback.

Local Deno verification: `deno test` runs the repository's `node:test` suites.
Pass `--cached-only --no-remote --no-lock --node-modules-dir=manual` so a
verification run never downloads or rewrites `node_modules` or `deno.lock`.
Anything that loads Express needs a full `--allow-env`, because Express 4's
`debug@2.6.9` enumerates `process.env` at load (and `depd` reads
`NO_DEPRECATION`/`TRACE_DEPRECATION`); keep the environment itself
credential-free instead of relying on name-scoped env grants. The launcher
binds `0.0.0.0` as Deno Deploy requires, so a loopback-only
`--allow-net=127.0.0.1:<port>` grant refuses the bind; a loopback-only local
smoke test needs a test-side bind rewrite.

UAT: `https://gtrsg-poll-bhqx4qvy5-kishores-projects-ecc05d96.vercel.app`
Prod: `https://gtrsg-poll-bot.vercel.app`
Supabase ref `flbcgncbwoavqtrlpnfq`. No secrets in this file (Vercel env + local `.env`).

- **Two-bot config (decided)**: set `TELEGRAM_TOKEN_WHCL` + `TELEGRAM_TOKEN_PSA`, and
  **omit `TELEGRAM_BOT_TOKEN`**. `set-webhook.js` registers every explicitly
  configured bot and rejects duplicate token values so one bot cannot get multiple
  webhook URLs. `TELEGRAM_BOT_USERNAME` is unused in code (omit).
- Prod-required env (app.js throws): `APP_SESSION_SECRET` (32+ characters),
  `TELEGRAM_WEBHOOK_SECRET`, `CRON_SECRET`, `DATABASE_URL`, `BOT_TOKEN_ENC_KEY`,
  and `TELEGRAM_LOGIN_BOT_TOKEN`.
- **DATABASE_URL = Supabase SESSION pooler (5432).** `postgres.js` uses prepared
  statements (no `prepare:false`); do NOT switch to the transaction pooler (6543)
  without adding `prepare:false`.
- **Schema**: `npm run migrate` is disabled; use `npx supabase db push`
  (`supabase/migrations/202607120001_production_schema.sql`).
- **Scheduler**: production uses Supabase Cron every minute to call the protected
  `/api/cron/scheduler` endpoint. Run `npm run scheduler:setup` with
  `DATABASE_URL`, `CRON_SECRET`, and `APP_URL` after deployment. The script stores
  URL/secret values in Supabase Vault and is idempotent. Vercel Hobby's daily
  cron remains only as a fallback.
- **Admin bootstrap** (else locked out): `REQUIRE_ADMIN_AUTH=true` + an enabled
  admin row in `app_users` with `telegram_user_id`. The production migration maps
  the existing Kishore admin row to the Telegram identity already observed by
  the poll bot.
- `telegram_groups.bot_id` defaults to `service || 'PRIMARY'`. The table unique constraint
  is on `(telegram_chat_id, bot_id)`, allowing a single group chat ID to be added multiple
  times for different bots.
  Deleting a Telegram group from the app reassigns that group's managed weekly
  template plus related events, scheduled polls, and confirmations to the newest
  enabled replacement group on the same service route before deleting the old row.
  If there is no replacement, deletion returns a 409 because poll data must be
  moved rather than removed.
- The dashboard **Verify bot** endpoint resolves a group as `service` first when
  it is `WHCL`/`PSA`, then `bot_id`, then `PRIMARY`, so older rows with
  `service='WHCL'` and stale `bot_id='PRIMARY'` still verify with the wheelchair
  token. Actual scheduled sends still use `telegram_groups.bot_id` in the DB
  claim functions, so production rows should still have the correct `bot_id`.
- **Order**: db push → create admin user + row → Vercel redeploy → verify login →
  `set-webhook` (only after redeploy is live) → assign bot_ids → add bots to groups.
- **Live-DB findings (2026-07-12)**: "Gtr poll" (`-1004496348175`) registered twice
  (bot_id WHCL + PSA, both enabled) — routing correct. **"Send immediately" bug root
  cause**: `sendPollNow` (public/app.js) requires the selected group to have an
  enabled `weekly_poll_schedules` row and errors before POSTing; only the PSA group had
  one, so `events`/`scheduled_polls` were empty (no `last_error`). **Fixed at the
  time:** WHCL was given the same Friday 17:00 default as PSA; this predates the
  2026-07-13 supervisor requirement and should be changed in production data to
  Wednesday 17:00 if the row still exists. Current code derives WHCL cutoff as
  day-before 8:00 AM and PSA cutoff as Friday 8:00 AM; confirmation weekday/time
  comes from each saved template. The weekly schedule
  defaults also act as templates for shifts, storing them in a `shifts` JSONB column and auto-populating
  them on the dashboard's "Create a poll" card. `webhook_events` had traffic, so both
  bots' webhooks are live. Production auth is enabled with
  `REQUIRE_ADMIN_AUTH=true`; management APIs require a valid Telegram session.
- The poll editor has one form-level **Send immediately** action beside **Review and
  schedule**; it sends every shift row currently in the form.
- The 2026-08-03 production release at `https://gtrsg-poll-bot.vercel.app`
  includes admin user-scoped managed groups and current Telegram membership
  refresh.
- The managed dashboard includes a unified **Group template & automatic releases**
  section (template settings and actual-batch rehearsals), and a
  **Create one-off poll** section with inline timing preview and integrated test button.
  Default release batches are generated by the backend scheduler from saved
  templates, not manually from the UI.
  The Home page status area lives outside the legacy workflow so Verify bot and
  rehearsal and poll actions show visible feedback in production.
  The Polls page **Details** action uses an in-page modal instead of a browser alert,
  shows only current selections while retaining withdrawn history for auditing,
  and generated poll action buttons are explicit `type="button"` to prevent accidental reloads.
  The Polls page defaults to event date ascending (earliest first), while a
  shared **Date order** control lets both users and admins switch the visible
  rows to descending (latest first). The frontend reapplies the selected order
  after filtering and refreshing; tenant access remains server-scoped.
  Home and Polls both keep a role-gated **Admin** navbar item: `/api/me` reveals
  it for admins on every page load, while normal users never see it. Normal-user
  managed groups, weekly templates, and custom replacement polls remain scoped
  server-side to the bot assigned to that user.
  Successful **Save default** and **Review and schedule** actions show an in-page
  completion dialog naming the selected Telegram group. Weekly-template save
  validates the selected release/cutoff/confirmation chronology before sending,
  shows **Saving...** while busy, and opens an **Unable to save** dialog with the
  exact validation or network error instead of leaving the failure only in the
  shared status area.
  Weekly-template save is single-flight: its submit control is disabled and the
  form is marked busy until the save plus refresh completes, preventing repeated
  completion dialogs from concurrent submissions.
  Home, Polls, and Admin retain their existing layouts while sharing a restrained
  Telegram scheduling illustration in the page header plus dimensional surfaces,
  table states, modal blur, and reduced-motion-aware transitions from
  `public/theme.css`. The header artwork lives at
  `public/assets/poll-operations-header.png`.
  The filter bar filters by event date, Telegram group, and poll type (`custom`,
  `batch_default`) and sorts by date order. Admins additionally get a
  bot filter populated
  from the Admin roster; selecting a bot narrows both poll rows and the Telegram
  group choices. Normal users do not see that control and remain scoped
  server-side to their assigned bot.
  Group filter options are keyed and deduplicated by immutable Telegram chat ID,
  not by bot-specific `telegram_groups.id`. When multiple managed bots share one
  chat, admins see one group option and selecting it includes matching poll rows
  from every bot still allowed by the bot filter.
  The Polls page exposes **Clear filtered polls** only to admins. It snapshots
  the visible poll IDs, sends a fresh Login_bot OTP to the signed-in admin
  without requesting their handle, and issues a five-minute action token bound
  to that exact sorted ID set. A token cannot clear a changed filter result.
  Clearing removes those website poll records and dependent responses and
  confirmations, but not Telegram messages or weekly templates. Default polls
  can still be omitted before release through persistent **Skip event dates**.
  Protected maintenance deletion endpoints continue to accept
  `CLEAR_POLLS_PASSWORD`; `CRON_SECRET` must not be accepted as a fallback.
  The weekly template form uses a dedicated vertical layout for release controls,
  shift rows, and Add/Save actions; do not put those controls back into the global
  `form` grid because it causes overlap with the custom time wheel pickers. Its
  release and confirmation fields are top-aligned so taller time wheels do not
  push adjacent day and gap-week controls downward, and the card renders only one
  visible **Weekly default template** heading. A
  Telegram poll preview sits below the horizontal divider and above the
  **Rehearse actual batch** heading/input controls at the bottom of section 1;
  `ensureTemplatePreviewPlacement()` also enforces that DOM order at runtime. It shows the generated
  question and option labels from current shift edits, or from the saved weekly
  default after **Save default**. The save
  handler intentionally keeps the edited release controls and shift rows visible
  after a successful save; do not reset the form back to a blank template row.
  The template timing description is driven by the currently selected release
  day/time controls, even when a saved schedule already exists for the group.
  After weekly schedules load or save, the weekly shift editor, release day, and
  release time are rebuilt from the selected Telegram group's saved template so
  each bot/group can keep different default slots and release timing. The Telegram
  poll preview reflects the latest persisted defaults. The save flow patches the
  local schedule cache from the PUT response plus the exact submitted release
  timing and shift rows before refreshing the schedule list, so the preview must
  not snap back to an older GET result after saving. Generated shift labels in the preview/save
  path are recomputed from the live start/end time controls (`HHMM-HHMM`) and
  written back into the label input on picker input/change events; only
  non-time-range label text is treated as a true custom label.
  One-off/custom poll creation, including **Send test poll**, falls back to the
  default Wednesday 17:00 release timing when a group has no saved weekly template.
  The one-off editor starts from the selected group's saved default template
  shifts and refreshes after template saves, group changes, and one-off form
  resets so admins only edit exceptions. The `send-now` action returns
  success directly after `sendScheduledPollImmediately`; do not run a second
  scheduled-state transition after the poll is already open. Backend immediate
  sends also synthesize `specific_release_at=now` when no weekly/specific release
  schedule is present.
  Weekly template testing uses a one-shot **Testing mode** toggle beside **Save
  default**. A complete production weekly template must already exist. Saving
  with Testing mode on stores the edited release, confirmation, gap-week, shift,
  and capacity fields as `testing_override`; it does not overwrite the production
  columns. Cron creates a separate internal Monday-Sunday batch tagged
  `template-testing:<uuid>` at the temporary release day/time and suppresses the
  production rows for that schedule while the test is armed or running. Telegram
  text is production-identical. PSA keeps its configured weekly confirmation;
  Wheelchair anchors its first confirmation to the configured time immediately
  after the test release (or the following day if that time has passed), then
  sends later event confirmations five minutes apart. A test is rejected if confirmations would
  overlap the next production release. After every confirmation is sent, cleanup
  deletes the internal test events and their dependent website data, clears
  Testing mode, and exposes the untouched production template again. Telegram
  messages are deleted manually. Polls has no testing cleanup/reset button and
  refreshes every 15 seconds. Legacy rehearsal/reset endpoints remain only for
  compatibility and are not part of the primary UI.
  The scheduled-poll runner drains partial claims up to its batch cap, so all
  due polls in a weekly test release together even if a database claim returns
  only part of that batch. Confirmation claims require a successfully stored
  Telegram poll ID; an unsent poll can never produce an empty confirmation.
  The shared due-poll claim prioritizes fresh `scheduled` rows over stale
  `failed` retries, so a past failure in one workflow cannot starve a new batch.
  Supabase migrations own the weekly vote and confirmation functions. The app
  calls the v2 names directly, and a missing migration fails the call.
  Before arming Testing, the browser confirmation lists the resolved release
  date/time and each non-skipped poll date. Weekly-summary mode also lists its
  confirmation date/time; per-event mode lists only its confirmation time.
  While a test remains `armed`, the selected template editor and its visible
  Managed Telegram group row expose **Disarm Testing** for each authorized user.
  It clears only the temporary override and restores the saved production
  template. Running tests cannot be disarmed and still complete through the
  automatic cleanup lifecycle.
  Confirmation delivery is service-specific: PSA due confirmations are
  grouped into one Telegram message per group/resolved confirmation time, with
  each event date and its confirmed timeslots listed in date order. Wheelchair
  confirmations intentionally remain one Telegram confirmation message per
  poll/event date. `runScheduledConfirmations` sorts single (Wheelchair)
  confirmations by event date and PSA batches by earliest event date before
  sending, so per-date messages are not jumbled (notably during test smoke).
  Start and end time inputs
  use compact custom 24-hour scroll-wheel pickers (drum selectors) in separate
  responsive grid fields for space efficiency and consistent formatting across
  all client browsers and operating systems. Wheel selection measures row height
  when each scroll event occurs; do not cache dimensions while a managed section
  is hidden, because reopening it can otherwise change persisted times.
- Allocation is capacity-bound, strictly first-come-first-served by vote arrival
  (`voted_at_ms`); a voter's original arrival survives edits; a retraction (empty
  `option_ids`) removes them.
- Confirmations auto-send 08:00 SGT the day before the slot/event date
  (`CONFIRMATION_HOUR`, default 8). Managed confirmations include a known service
  title (`Wheelchair`, `PSA`, or `General`) and event date in the header.
  Dedicated bot UUID routes omit the service-title line so internal identifiers
  never appear in Telegram. Only confirmed participants are included;
  waiting-list and unfilled slot rows are intentionally omitted.
- Telegram needs ≥2 poll options; single-option days get a `Not available`
  filler (ignored in results/votes). Confirmation messages prefer each confirmed
  user's current `@handle` and use an HTML `tg://user?id=<immutable-id>` fallback
  when no handle is available. Escape all user-supplied names. The saved footer
  appears before the final `@CD_gtrsg @CD2_gtrsg` coordinator line.
- Poll sending is idempotent (legacy `sent_at`; managed claim tokens).
- Confirmation delivery is service-specific: PSA due confirmations are grouped
  into one Telegram message per group/resolved confirmation time, with each event
  date and its confirmed timeslots listed in date order. Wheelchair confirmations
  intentionally remain one Telegram confirmation message per poll/event date.
  `runScheduledConfirmations` sorts non-PSA (Wheelchair) single confirmations by
  event date before sending and orders PSA batches by their earliest event date.
- Manual release-batch creation is not part of the primary UI; automatic template
  generation skips active existing polls by default.
- **Footgun**: don't run `npm run dev-telegram` after webhooks are live — it deletes
  the production webhooks (long-polls). Re-run `set-webhook` to restore.
- **Webhook recovery:** `POST /api/admin/bots/webhooks/restore` is admin-only and
  re-registers every enabled dedicated bot from inside the deployed runtime. It
  uses encrypted database tokens and per-bot webhook secrets without exposing
  either to the browser or local environment. The Admin roster exposes this as
  **Restore bot webhooks**. Use **Verify bot** afterwards to confirm the bot can
  still post to the intended group. The production minute scheduler also checks
  every enabled dedicated bot's webhook URL before scheduled work; if it has
  been cleared or replaced (for example by local long-polling), it restores the
  production URL before sending polls or confirmations.
- **Same-day template testing:** the **Same-day testing** checkbox below
  Confirmation mode applies only to an armed Testing batch. It keeps the saved
  production confirmation timing unchanged, but sends the first test
  confirmation five minutes after the test poll release; per-event test
  confirmations continue at five-minute intervals.
- **Telegram auth configuration:** the identity migration is applied and
  existing users are mapped by immutable Telegram ID. Vercel Production requires
  `APP_SESSION_SECRET`, `TELEGRAM_LOGIN_BOT_TOKEN`, and
  `REQUIRE_ADMIN_AUTH=true`. `scripts/set-webhook.js` always registers the
  dedicated login bot at `/api/telegram/login`, even when polling bots come from
  the database. OTP requests also idempotently ensure that webhook from inside
  the Vercel runtime, so login-bot registration self-heals after deployments.

## Commands

- Install: `npm install`  ·  Tests: `npm test`  ·  Lint/build: `npm run check`
- Real-PostgreSQL suite (opt-in; skipped otherwise):
  Keep integration-only repository imports inside its opt-in test callback so
  skipping this suite does not load the Postgres adapter into unit coverage.
  Run `npm run test:coverage` with `WEEKLY_CONFIRMATION_TEST_CONTAINER` unset,
  matching CI; verify the PostgreSQL suite separately against its container.
  `WEEKLY_CONFIRMATION_TEST_CONTAINER=<name> node --test test/weeklyConfirmationPostgres.test.js`.
  Point it only at a disposable local container, e.g. `docker run --pull never
  --network none --tmpfs /var/lib/postgresql/data -e POSTGRES_HOST_AUTH_METHOD=trust
  postgres:17-alpine`. It applies every migration to a fresh database through
  `docker exec` and drops it afterwards. It seeds a delivered week before the
  confirmation migrations, restores the old app's function definitions, and
  verifies a seven-day edit after re-upgrade. It also exercises the optional
  v2 downgrade and reapplication on the same data. Besides batch, re-arm and isolation
  checks, it races independent sessions behind an advisory-lock barrier so each
  weekly batch must be claimed whole by one statement. It proves claim
  ownership, not exactly-once delivery across a crash after Telegram accepts a
  message but before `complete_confirmation_send` commits.
- Local (memory DB, legacy on): `DB_DRIVER=memory npm start`
- Real-bot local test: `npm run dev-telegram` (long-polling; resets on restart)
- Schema: `npm run migrate` / `npm run verify:migration`
- Webhooks: `npm run set-webhook` / `npm run delete-webhook`
- Seeded UI preview: `node scripts/dev-ui-preview.js`

## Project map

`src/`: `telegram.js`, `telegramUpdates.js`, `processUpdate.js`,
`db/{memory,postgres}.js`, `auth.js`, `pollBuilder.js`, `confirmation.js`,
`scheduler.js` (legacy), `scheduleResolver.js` + `productionScheduler.js`
(managed), `server.js`, `app.js`, `localServer.js`. `public/` UI,
`api/index.js` Vercel entry, `vercel.json` (uses explicit `builds` config —
do NOT switch back to zero-config rewrites; Vercel auto-discovers `src/server.js`
as a function otherwise, causing 500s on `/`), `scripts/`, `test/` (7 suites).

## Configuration boundaries

Secrets and deployment values live in ignored `.env` / Vercel env vars. Shared
Codex defaults belong in `.codex/config.toml`; developer-specific overrides stay
untracked.

## Movement Roster UI

Home, Polls, and Admin use the **Movement Roster** design system documented in
`DESIGN.md`: deep-ink navigation, technical airport line-art, compact squared
controls, ruled docket bands, and restrained structural depth. Home prioritizes
managed groups before legacy tools and does not show a separate release-rules
summary. Skip days are specific
calendar dates, and each Telegram group opens an editable weekly default template
with its own timing and shifts. Preserve server-enforced tenant scoping and show
cross-user controls only to admins. The shared readability floor is approximately
17px for body and control text, 14-15px for compact labels and table headers, and
larger proportional headings; mobile navigation remains compact without dropping
back to the former small-text scale.

The local UI preview (`node scripts/dev-ui-preview.js`) binds to 127.0.0.1:4322
 and includes synthetic 8B_KR_NX Flexi deployment data for 21–27 Sep 2026.
Open /deployments.html and Download Excel to exercise the production exporter
without a database or real Telegram calls.

Excel matches the roster reference with grey headers, light green for one day shift
(0730-1230 / 730-1230 or 1230-1630), darker green for both day shifts together, and blue for any 2000-0000 shift. Timings have no Shift: prefix.
Actual-roster local preview: `node scripts/dev-ui-preview.js --actual-roster`
requires DATABASE_URL in the ignored local .env. It reads only the exact
PREVIEW_GROUP_NAME (default 8B_KR_NX Flexi) for 21–27 September 2026, using a
read-only transaction without repository startup migrations, then disconnects.
The roster stays in memory; restart to refresh it. Missing data fails explicitly
rather than falling back to samples. Deployment visibility still requires all
polls in the batch to have sent/updated confirmations, as in production.
Excel exports include a Colour legend below the roster after a blank spacer, with matching green/blue shift swatches and purple OFF/RD explanations (RD is labelled "Rest day"); the legend is outside the roster filter.
