# magpie-routerplus-pass

**[中文 → README.md](README.md)**

[Magpie](https://github.com/yetone/magpie) provider plugin for **RouterPlus Pass** (Provider ID: `routerplus`).

> Unofficial community plugin, not affiliated with RouterPlus. Inference requests carry only the user's virtual key and essential protocol/session-affinity headers — no spoofed client fingerprints or fake User-Agent headers.

## Features

- **Hardcoded Pass model catalog**: includes the official RouterPlus Pass model `deepseek/deepseek-v4.1-flash-1214` (1,040,000 context, 943,718 max output, text + image input, tool calling, and `none` / `low` / `medium` / `high` / `xhigh` / `max` reasoning effort levels).
- **Three sign-in methods (with Clerk Client Trust email OTP support)**:
  - `Email & Password (auto Pass key)`: signs in via RouterPlus's Clerk endpoint; when new-device **Client Trust** verification triggers, Magpie prompts directly for the 6-digit email code (**without opening a browser window**).
  - `Browser session cookie (tm_s / Cookie)`: paste the `Cookie` header (or bare `tm_s` value) from `app.routerplus.com` — ideal for Google OAuth accounts or when a proxy triggers Cloudflare verification or Clerk 429 rate limits.
  - `RouterPlus API key (no Pass quota)`: paste a `tm_vk_...` key directly (inference works across all wire formats; displays prepaid credit only because there is no console session).
- **Auto-detect, re-read, or create the `RouterPlus Pass` key**: checks `GET /console/keys` after sign-in, prefers active copyable keys named `RouterPlus Pass` configured as `Pass first`, reads the full secret via `POST /console/keys/copy`, and creates a new key via `POST /console/keys` if missing, disabled, or non-copyable.
- **Pass quota tracking & silent session renewal**: reads `GET /console/pass` + `GET /api/me` to surface plan tier, used/total allowance (handling `Under $0.01`, decimals, and comma-separated limits), 24-hour burst ramp-up `marker`, renewal/end date, and prepaid credit (`aside: true`). Silently refreshes the 7-day `tm_s` cookie using `__Host-rp_clerk_client`.
- **All three wire formats supported**: one `tm_vk_...` key works on `/v1/chat/completions`, `/v1/responses`, and `/v1/messages`, billing the Pass allowance.
- **Usage card actions**: provides **Sync Pass key** (`sync-key`) and **Open Pass console** (`open-pass`) buttons on Magpie's usage card.
- **Zero runtime dependencies**: pure ES Modules (`.mjs`), no build step, compatible with Node `>=20` and Magpie's bundled Bun runtime.

## Requirements

- [Magpie](https://github.com/yetone/magpie) (OpenCode v1 provider plugin format with `auth.usage`, `auth.refresh`, and `auth.action` hooks)
- An account with an active **RouterPlus Pass** subscription (`Pass`, `Pass Plus`, or `Pass Max`)

## Installation

```sh
# 1) Install from GitHub (recommended)
magpie plugin add github:dao-awa/magpie-routerplus-pass

# 2) Install from npm (once published)
magpie plugin add magpie-routerplus-pass

# 3) Install from a local directory (development)
magpie plugin add /path/to/magpie-routerplus-pass
```

Common CLI commands:

```sh
# Sign in / re-authenticate
magpie plugin login routerplus

# Inspect quota
magpie quota

# Test connectivity
magpie provider test routerplus

# Update / sign out / remove
magpie plugin update
magpie plugin logout routerplus
magpie plugin rm magpie-routerplus-pass
```

## Sign-in Methods

### 1. `Email & Password (auto Pass key)` (recommended)

1. Enter your RouterPlus email address and password.
2. The plugin calls `https://app.routerplus.com/__clerk/v1/client/sign_ins`.
   - If no second factor is required, it exchanges the Clerk session JWT for `tm_s` and syncs/creates the Pass key immediately.
   - If Clerk Client Trust triggers (`needs_second_factor`), Magpie prompts directly for the 6-digit email verification code without opening a browser window.
3. Passwords and one-time codes are never persisted to disk.

> Note: shared proxy exit IPs may trigger Clerk's sign-in rate limit (`429 Too many requests`). If that happens, wait a minute, switch proxy nodes, or use the Cookie method below.

### 2. `Browser session cookie (tm_s / Cookie)`

Best for **Google OAuth** accounts, Cloudflare challenges, or Clerk `429` rate limits:

1. Sign in to `https://app.routerplus.com/console/pass` in your browser.
2. Open DevTools → Network, select any same-origin request to `app.routerplus.com` (such as `/api/me` or `/console/pass`), and copy its full `Cookie` request header.
   - Pasting only the `tm_s` value reads quota for ~7 days;
   - Including `__Host-rp_clerk_client` (and the full Clerk cookie set) enables automatic silent renewal before `tm_s` expires.
3. Choose `Browser session cookie (tm_s / Cookie)` in Magpie and paste the value.

### 3. `RouterPlus API key (no Pass quota)`

Paste an existing `tm_vk_...` key:

- Inference works identically to the other methods;
- Because public `GET /v1/usage` does not return Pass quota, the usage card shows prepaid credit balance only and keeps the account active (`signIn: "kept"`).

## How Pass Key Sync Works

During sign-in — or when clicking **Sync Pass key** on the usage card — the plugin:

1. Fetches `GET /console/keys` (DOM-free HTML parser) and best-effort fetches `GET /console/pass` to inspect each key's payer setting (`Pass first` vs `Credit only`).
2. Filters keys matching `keyName` (default `RouterPlus Pass`, case-insensitive) that are `active` and copyable.
3. Ranks candidates: `Pass first` > unknown > `Credit only`, preferring the newest matching row on ties.
4. Calls `POST /console/keys/copy` to retrieve the full `tm_vk_...` secret without creating duplicates.
5. If no active copyable key exists (or copying fails), calls `POST /console/keys` with `{ name: "RouterPlus Pass" }` to create one and stores it in Magpie's auth store.

## Quota Tracking & Session Renewal

- **Why not the public API**: `GET /v1/usage` returns prepaid wallet credits only (`balance_usd`, `credited_usd`, `spent_usd`).
- **Source endpoints**: concurrently reads `GET /console/pass` and `GET /api/me` (with 1 automatic 400ms retry on transient `502`/`503`/`504`):
  - **Tier**: `Pass` ($5/mo, $125), `Pass Plus` ($10/mo, $260), or `Pass Max` ($50/mo, $1,500).
  - **Usage display**: handles `$0 of $125 used`, `Under $0.01 of $125 used`, decimals (`$12.34`), and commas (`$1,500`). For `Under $0.01`, the plugin omits `amount`/`limit` so Magpie displays `Under $0.01 / $125.00` verbatim instead of rounding sub-cent spend to `0 / 125 USD`. Standard numeric counts resume at `≥ $0.01`.
  - **24-hour burst ramp-up**: parses `$25 is open now...`, renders a `marker` tick on the meter, and appends the note to `display`.
  - **Renewal / end date**: parses `Renews <Month Day>` / `Ends <Month Day>` with year rollover handling.
  - **Prepaid credits**: attached with `aside: true` so a `$0.00` credit wallet never blocks routing.
- **Silent renewal**: `auth.refresh` runs 12 hours before `tm_s` expires, calling `/__clerk/v1/client` → `/sessions/{id}/tokens` → `POST /auth/clerk/session`. `auth.usage` also attempts one locked refresh if `/console/pass` redirects to `/login`.
- **Safe failure mode**: if the console session expires and cannot refresh, `auth.usage` reports the error with `signIn: "kept"` so working inference keys stay active.

## Hardcoded Model & Concurrency

| Model ID | Display Name | Context | Max Output | Input Modalities | Reasoning (`variants`) | Reference Rate (peak / 1M tokens) |
| --- | --- | --- | --- | --- | --- | --- |
| `deepseek/deepseek-v4.1-flash-1214` | DeepSeek V4.1 Flash 1214 | 1,040,000 | 943,718 | `text`, `image` | `none`, `low`, `medium`, `high`, `xhigh`, `max` | `$0.30` in / `$0.006` cached / `$1.20` out |

> The model is not marked `free: true` because calls draw from the paid Pass allowance. Default `maxConcurrency: 5` matches the base **Pass** plan (5 concurrent, 60 RPM, 6M TPM). Users on **Pass Plus** (10 concurrent / 120 RPM) or **Pass Max** (20 concurrent / 300 RPM) can raise concurrency in Magpie's provider settings.

## Options

Configure via `magpie plugin options routerplus '<json>'`:

| Option | Default | Description |
| --- | --- | --- |
| `providerId` | `routerplus` | Provider ID registered in Magpie |
| `providerName` | `RouterPlus Pass` | Display name in Magpie UI |
| `keyName` | `RouterPlus Pass` | Virtual key name to find/create |
| `apiBase` (or `baseUrl`) | `https://api.routerplus.com/v1` | Inference API base URL |
| `consoleBase` | `https://app.routerplus.com` | Web console & Clerk base URL |
| `userAgent` | empty (none) | Optional custom `User-Agent` |

## Privacy & Security

- Session cookies (`tm_s` and Clerk client cookies) and virtual API keys are stored solely in Magpie's local `plugin-auth.json` (mode `600`).
- Passwords and OTP codes are sent only to `app.routerplus.com/__clerk` during sign-in and are never stored or logged.
- Inference requests to `api.routerplus.com` strip ambient `user-agent`, `cookie`, `origin`, and `x-magpie-*` headers, forwarding only protocol headers, session-affinity headers, and `Authorization: Bearer <key>`.
- Clerk requests set `connection: close`, `keepalive: false`, and `accept-language`, and surface `retry-after` / `cf-ray` diagnostics on `429` responses.

## Troubleshooting

- **`Clerk sign-in failed (429): Too many requests`**: shared proxy exit IPs often hit Clerk's IP rate limit (`5 req / 10s`). Wait a minute, switch proxy nodes, or use `Browser session cookie`.
- **Cloudflare verification challenge**: import cookies from a signed-in browser session using `Browser session cookie`.
- **Shows `Under $0.01` without exact micro-dollars**: RouterPlus's `/console/pass` page renders only `Under $0.01` until cumulative usage reaches `$0.01`; exact counts appear automatically afterward.
- **Disabled rows remain in `/console/keys`**: RouterPlus soft-disables keys instead of hard-deleting them. The plugin only reuses `active`, copyable rows.

## Development & Tests

```sh
# Unit tests (Node)
npm test

# Unit tests under Bun (Magpie's plugin host runtime)
bun test

# Inspect npm tarball contents
npm pack --dry-run
```

Opt-in live integration probe (credentials via environment variables only, never hardcoded):

```powershell
$env:RP_COOKIE = "tm_s=...; __Host-rp_clerk_client=..."
$env:RP_TEST_CHAT = "1"
# $env:RP_TEST_KEY_CYCLE = "1" # Caution: creates & soft-disables a temporary key that remains visible in /console/keys
npm run probe
```

## Project Layout

```text
index.mjs                 # Magpie / OpenCode v1 plugin entry (config, auth, provider.models, chat.headers)
src/constants.mjs         # Constants & defaults
src/models.mjs            # Hardcoded Pass model catalog
src/cookies.mjs           # Zero-dependency cookie jar (Node 20+ & Bun)
src/auth-state.mjs        # Serialization for console session stored in auth.refresh
src/http.mjs              # Header hygiene, streaming detection & console HTTP helper
src/clerk.mjs             # Clerk sign-in, Client Trust OTP, session exchange & silent renewal
src/console.mjs           # DOM-free HTML parsers, auto Pass key sync & quota mapping
assets/icon.svg           # Plugin icon
test/                     # Unit & integration tests (clerk, console, plugin)
scripts/live-probe.mjs    # Opt-in live verification probe
```

## License

[MIT](LICENSE) © 2026 dao-awa
