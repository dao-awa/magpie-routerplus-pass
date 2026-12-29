# magpie-routerplus-pass

**[中文 → README.md](README.md)**

[Magpie](https://github.com/yetone/magpie) provider plugin for **RouterPlus Pass** (Provider ID: `routerplus`).

## Features

- **Hardcoded Pass model catalog**: `deepseek/deepseek-v4.1-flash-1214` (1M context, text + image input, tool calling, reasoning levels `none` / `low` / `medium` / `high` / `xhigh` / `max`).
- **Multiple sign-in methods (including Clerk Client Trust email OTP)**:
  1. **Email & Password (auto Pass key)**: signs in through RouterPlus's Clerk endpoint and automatically prompts for the 6-digit email verification code when Client Trust triggers.
  2. **Email code (passwordless)**: passwordless sign-in via emailed verification code.
  3. **Browser session cookie**: paste the `Cookie` header (or `tm_s` value) from `app.routerplus.com` — useful for Google OAuth accounts or Cloudflare challenges.
  4. **API key only**: paste a `tm_vk_...` key directly (inference works across OpenAI Chat Completions, Responses, and Anthropic Messages; shows prepaid credit only).
- **Auto-detect, re-read, or create the `RouterPlus Pass` key**:
  - Checks `GET /console/keys` after sign-in.
  - Re-reads an existing active `RouterPlus Pass` key via `POST /console/keys/copy`, preferring keys set to `Pass first`.
  - Creates a new `RouterPlus Pass` key via `POST /console/keys` if none exists, all are disabled, or the existing key is non-copyable.
  - Exposes a **Sync Pass key** card action on Magpie's usage card.
- **Pass quota tracking & silent session renewal**:
  - Since `GET /v1/usage` only returns prepaid credit balance, Pass quota is parsed from `GET /console/pass` + `GET /api/me` (handling `Under $0.01`, decimals, commas, 24h ramp-up `marker`, renewal/end date, and prepaid credit as `aside: true`).
  - Renews the 7-day `tm_s` console cookie via the Clerk client cookie before expiry. If the console session expires without a renewable Clerk cookie, the plugin reports the quota error with `signIn: "kept"` so working inference keys stay active.

## Install

```sh
magpie plugin add magpie-routerplus-pass
magpie plugin login routerplus
magpie quota
```

## Development & Tests

```sh
npm test
```

## License

MIT
