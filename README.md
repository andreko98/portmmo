# PortMMO

A small 2D idle MMORPG that runs in the browser and is built to be hosted for free on Cloudflare
Workers. Your character hunts on its own, even with the tab closed; you come back, claim the
progress, change gear, buy from the shop and send emotes to the other players in your channel.
Portuguese (default) and English.

**Status:** runs locally and is ready to deploy, but is **not deployed**. Nothing has been created
on a Cloudflare account yet.

## How it works

- **Static page** (`src/client`, built by Vite into `dist/client`): served by Workers static
  assets, which are free and do not invoke the Worker.
- **Worker** (`src/worker`): the JSON API under `/api/*`. Every rule runs on the server; the client
  only sends choices.
- **D1** (`migrations`): one row per character. Progress is a formula over the time since the last
  claim (capped at 12 h), so nothing runs while players are away.
- **Durable Objects** (`ZoneChannel`): one object per channel of a zone (up to 40 players) for
  presence and emotes, using WebSocket Hibernation, with no timers or alarms.
- **Guests only:** the server creates a random guest id and keeps it in a signed `__Host-` cookie
  for 30 days. There are no accounts or passwords.

## Run it locally

Requires Node.js 22 and npm.

```sh
npm ci
npm run verify     # format, lint, types, unit + Worker/D1/DO tests, build, deploy dry run
npm run launch     # local server on http://127.0.0.1:8790 (creates .dev.vars with a local key)
npm run doctor     # GET /api/health
npm run stop       # stops only the server that launch started
```

Open `http://127.0.0.1:8790/?dev=1` to play with a test clock that can jump forward 2 h (local
only; the production entry has no clock override). `VERIFY.md` lists how to check every feature,
including the browser flow (`npm run e2e`) and the budget bot (`npm run budget`).

## What you must create before deploying

Everything below changes your Cloudflare account, so none of it has been done.

1. **A Cloudflare account** on the Workers Free plan, and sign in from this folder:
   `npx wrangler login`.
2. **The D1 database:**
   ```sh
   npx wrangler d1 create portmmo
   ```
   Copy the printed `database_id` into `wrangler.jsonc`, replacing
   `00000000-0000-0000-0000-000000000000`. (`wrangler.dev.jsonc` keeps the placeholder; it only
   uses the local database.) Then create the tables:
   ```sh
   npx wrangler d1 migrations apply portmmo --remote
   ```
3. **The session secret** `SESSION_KEYS`: a key id, a colon and at least 32 random characters.
   Generate one and store it as a Worker secret (it is never in the repository):
   ```sh
   node -e "console.log('k1:' + require('node:crypto').randomBytes(32).toString('base64url'))"
   npx wrangler secret put SESSION_KEYS
   ```
   Without it the API answers `503 not_configured` to everything except the health check.
4. **Deploy and check:**
   ```sh
   npm run build
   npx wrangler deploy
   curl https://portmmo.<your-subdomain>.workers.dev/api/health
   ```
   Expected: `{"status":"ok","migration":"0003_change_budget.sql"}`. The first deploy also creates the
   `ZoneChannel` Durable Object class (migration `v1`, SQLite-backed, as Workers Free requires).

After the first day online, compare the dashboard's Workers, D1 and Durable Objects metrics with
`docs/budget.md`, especially Durable Object duration, which can only be measured in production.

## Settings

| Setting                   | Where                      | Default | Meaning                                    |
| ------------------------- | -------------------------- | ------- | ------------------------------------------ |
| `SESSION_KEYS`            | secret                     | none    | Session signing keys, newest first         |
| `GUEST_LIMIT_PER_DAY`     | `vars` in `wrangler.jsonc` | 1000    | New characters per day (0 closes creation) |
| `GUEST_LIMIT_PER_IP_HOUR` | `vars` in `wrangler.jsonc` | 5       | New characters per IP address per hour     |
| `CHANNEL_CAP`             | `vars` in `wrangler.jsonc` | 40      | Players per channel before channel 2 opens |

**Rotating the session key:** set `SESSION_KEYS` to `"k2:<new> k1:<old>"` (space-separated, newest
first). New cookies are signed with `k2`; cookies signed with `k1` keep working and are re-signed
on the next visit. Remove `k1` after 30 days; cookies still signed with it then stop working.

## Security notes

- A copied valid session cookie can be replayed by whoever has it until it expires (30 days after
  it was issued or last renewed). The cookie is `HttpOnly`, `Secure` and `SameSite=Lax`, so page
  scripts cannot read it, but malware or someone with access to the browser can copy it.
- A guest's character is reachable only through that cookie. Clearing the browser's cookies, or
  removing the key that signed it from `SESSION_KEYS`, loses access to the character.
- State-changing requests and WebSocket upgrades must come from the game's own origin.
- Claims, purchases and gear changes are checked on the server; the client cannot send results,
  prices or timestamps.
- The free plan has no per-IP request limit in front of the Worker; see the risks in
  `docs/budget.md`.

## Continuous integration

`.github/workflows/ci.yml` runs `npm ci` and `npm run verify` on every push and pull request. It
needs no secrets and never deploys.

## More

- `VERIFY.md`: how to prove each feature works, with a feature map to code and tests.
- `docs/budget.md`: requests, rows and messages per player-day and the projected daily players on
  Workers Free.
- `LICENSES.md`: what ships to the browser (only this project's code) and the development tools.
