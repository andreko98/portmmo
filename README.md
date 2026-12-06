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
- **Changing zone or gear** first pays the progress since the last claim, but only when a claim is
  allowed (60 s after the previous one). Within 60 s of a claim, a zone or gear change forfeits the
  time since that claim (under a minute of progress).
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
   Expected: `{"status":"ok","migration":"0004_flood_block.sql"}`. The first deploy also creates the
   `ZoneChannel` Durable Object class (migration `v1`, SQLite-backed, as Workers Free requires).
5. **Check that clients cannot choose their own address.** The per-IP creation limit reads
   `CF-Connecting-IP`. Locally a client-sent value passes through; Cloudflare's docs do not say
   whether the edge replaces it on requests to a Worker. Send six creations with a different made-up
   address each (this creates up to six characters):
   ```sh
   SITE=https://portmmo.<your-subdomain>.workers.dev
   for i in 1 2 3 4 5 6; do
     curl -s -o /dev/null -w "%{http_code} " -X POST -H "Origin: $SITE" \
       -H "Content-Type: application/json" -H "CF-Connecting-IP: 203.0.113.$i" -d '{}' "$SITE/api/guest"
   done
   ```
   Expected: `201 201 201 201 201 429`, because all six count as your real address. Six `201`s mean
   the header is not replaced: then one client can create up to 1,000 characters a day (the daily
   cap), so set a lower `GUEST_LIMIT_PER_DAY` and see "Limits against abuse" below.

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

## Limits against abuse

One scripted client should not be able to use up the free daily limits for everyone. In code, per
character:

- Zone, gear and shop changes: 10 at once, then 1 per minute (`429 too_many_actions`).
- Claims: 1 per 60 s. Refused requests write nothing to D1.
- Channel messages: 6 at once, then 1 per 3 s per socket. One more closes the socket (code 4003),
  blocks the character from every channel for 5 minutes and resets that channel object, so the
  other players there reconnect once. A socket the server already closed (another tab joined, or a
  zone change) gets the same cut-off after 6 more messages.

That keeps one character under about 4,634 D1 rows written a day (4.6 % of the free limit) and
makes WebSocket messages cost about what a normal player sends. What code cannot limit is the
**Worker request count**: every request counts, even a refused one, so one client sending refused
requests as fast as it can (69 per second, measured locally) could use the 100,000 daily requests in
about 24 minutes. Then Cloudflare answers "Error 1027" until 00:00 UTC. The options (a custom domain
with a free WAF rate-limiting rule and `workers_dev: false`, the Rate Limiting binding, or accepting
the risk), with numbers, are in `docs/budget.md`, "One client trying to use up the free limits".

## Security notes

- A copied valid session cookie can be replayed by whoever has it until it expires (30 days after
  it was issued or last renewed). The cookie is `HttpOnly`, `Secure` and `SameSite=Lax`, so page
  scripts cannot read it, but malware or someone with access to the browser can copy it.
- A guest's character is reachable only through that cookie. Clearing the browser's cookies, or
  removing the key that signed it from `SESSION_KEYS`, loses access to the character.
- State-changing requests and WebSocket upgrades must come from the game's own origin.
- Claims, purchases and gear changes are checked on the server; the client cannot send results,
  prices or timestamps.
- The free plan has no per-IP request limit in front of the Worker; see "Limits against abuse".

## Continuous integration

`.github/workflows/ci.yml` runs `npm ci` and `npm run verify` on every push and pull request. It
needs no secrets and never deploys.

## More

- `VERIFY.md`: how to prove each feature works, with a feature map to code and tests.
- `docs/budget.md`: requests, rows and messages per player-day and the projected daily players on
  Workers Free.
- `LICENSES.md`: what ships to the browser (only this project's code) and the development tools.
