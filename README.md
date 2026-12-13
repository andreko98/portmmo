# PortMMO

A small 2D idle MMORPG that runs in the browser and is built to be hosted for free on Cloudflare
Workers. Your character hunts on its own, even with the tab closed; you come back, claim the
progress, change gear, buy from the shop and send emotes to the other players in your channel.
Portuguese (default) and English.

**Status:** deployed on Cloudflare Workers Free (workers.dev). The steps under "What you must
create before deploying" set up a copy on a new account.

## How it works

- **Static page** (`src/client`, built by Vite into `dist/client`): served by Workers static
  assets, which are free and do not invoke the Worker.
- **Worker** (`src/worker`): the JSON API under `/api/*`. Every rule runs on the server; the client
  only sends choices.
- **D1** (`migrations`): one row per character. Progress is a formula over the time since the last
  claim (capped at 12 h), so nothing runs while players are away.
- **Changing zone** pays the progress of the zone being left, at that zone's rates, when a claim is
  allowed (60 s after the previous one, and 60 s after arriving in a zone). Before that, the server
  refuses the move (`409 would_forfeit`, with the time left and what would be lost, nothing saved)
  unless the request says `forfeit: true`. The page asks first in a dialog; confirming moves and
  loses the time since the last claim. Leaving town never asks: nothing is farmed there.
- **Changing gear** keeps the older rule: it pays the same way when a claim is allowed, and otherwise
  forfeits the time since the last claim (under a minute of progress) without asking.
- **Shop, in town only:** buying and selling answer `403 not_in_town` anywhere else. Selling takes one
  item at a time, at the server's price (half the shop price; drops have their own prices). An
  equipped item stays counted in the bag, so its last copy cannot be sold; extra copies can. Both
  lists show each item's attack and defense.
- **Sell All** (`POST /api/sell-all`, in town only) sells every item in the bag except the copies the
  equipped weapon and armor use, in one save, at the same prices. The server works out what is sold
  and for how much; the request body is ignored. A bag with nothing else answers
  `409 nothing_to_sell` and saves nothing. The page asks first in a dialog with the count and gold.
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

Everything below changes a Cloudflare account. It has been done once, for the live game; a new
account repeats every step.

1. **A Cloudflare account** on the Workers Free plan, and sign in from this folder:
   `npx wrangler login`.
2. **The D1 database:**
   ```sh
   npx wrangler d1 create portmmo
   ```
   Copy the printed `database_id` into `wrangler.jsonc` (it holds the live game's database id; a
   new account replaces it). `wrangler.dev.jsonc` keeps an all-zero placeholder; it only uses the
   local database. Then create the tables:
   ```sh
   npx wrangler d1 migrations apply portmmo --remote
   ```
3. **The session secret** `SESSION_KEYS`: a key id, a colon and 32 random bytes in base64url
   (`k1:<base64url 32 bytes>`); with more than one key, space-separated, newest first. It is never
   in the repository. Without it the API answers `503 not_configured` to everything except the
   health check.
4. **First deploy.** `wrangler.jsonc` lists `SESSION_KEYS` under `secrets.required`, so a deploy
   without it fails, and `wrangler secret put` cannot target a Worker that does not exist yet. So the
   first deploy uploads the secret from a temporary file outside the repository (`mktemp`, in the
   system temp folder) and deletes the file in the same command, also when the deploy fails:
   ```sh
   npm run build
   F="$(mktemp)"; node -e "console.log(JSON.stringify({ SESSION_KEYS: 'k1:' + require('node:crypto').randomBytes(32).toString('base64url') }))" > "$F"; npx wrangler deploy --secrets-file "$F"; rm -f "$F"
   npx wrangler secret list
   curl https://portmmo.<your-subdomain>.workers.dev/api/health
   ```
   Expected: `secret list` shows `SESSION_KEYS` with type `secret_text` (never its value), and the
   health check answers `{"status":"ok","migration":"0004_flood_block.sql"}`. The first deploy also
   creates the `ZoneChannel` Durable Object class (migration `v1`, SQLite-backed, as Workers Free
   requires). Later deploys are `npm run build && npx wrangler deploy`; secrets stay as they are.
5. **Check that clients cannot choose their own address.** The per-IP creation limit reads
   `CF-Connecting-IP`. Send six creations, each with a different made-up address:
   ```sh
   SITE=https://portmmo.<your-subdomain>.workers.dev
   for i in 1 2 3 4 5 6; do
     curl -s -o /dev/null -w "%{http_code} " -X POST -H "Origin: $SITE" \
       -H "Content-Type: application/json" -H "CF-Connecting-IP: 203.0.113.$i" -d '{}' "$SITE/api/guest"
   done
   ```
   - **Production:** `403 403 403 403 403 403`. Cloudflare answers `403` with the body
     `error code: 1000` to any request that carries its own `CF-Connecting-IP`, before the Worker
     runs. No character is created, and the per-IP limit cannot be faked with that header (measured
     on the live game on 2026-12-06; Cloudflare's
     [Error 1000](https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-1xxx-errors/error-1000/)
     page lists this header as a cause).
   - **Local** (`wrangler dev`, `SITE=http://127.0.0.1:8790`): `201 201 201 201 201 201`. The local
     server passes the header through, so each made-up address counts as its own address. A local
     run of this check says nothing about production.

After the first day online, compare the dashboard's Workers, D1 and Durable Objects metrics with
`docs/budget.md`, especially Durable Object duration, which can only be measured in production.

## Settings

| Setting                   | Where                      | Default | Meaning                                    |
| ------------------------- | -------------------------- | ------- | ------------------------------------------ |
| `SESSION_KEYS`            | secret                     | none    | Session signing keys, newest first         |
| `GUEST_LIMIT_PER_DAY`     | `vars` in `wrangler.jsonc` | 1000    | New characters per day (0 closes creation) |
| `GUEST_LIMIT_PER_IP_HOUR` | `vars` in `wrangler.jsonc` | 5       | New characters per IP address per hour     |
| `CHANNEL_CAP`             | `vars` in `wrangler.jsonc` | 40      | Players per channel before channel 2 opens |

**Rotating the session key:** the Worker exists by then, so run `npx wrangler secret put SESSION_KEYS`
and enter `k2:<new> k1:<old>` (space-separated, newest first). New cookies are signed with `k2`;
cookies signed with `k1` keep working and are re-signed on the next visit. After 30 days, put
`k2:<new>` alone; cookies still signed with `k1` then stop working.

## Limits against abuse

One scripted client should not be able to use up the free daily limits for everyone. In code, per
character:

- Zone, gear and shop changes (buying, selling, Sell All): 10 at once, then 1 per minute
  (`429 too_many_actions`); a Sell All is one change. A move refused for its confirmation
  (`409 would_forfeit`) and a refused Sell All (`403`, `409 nothing_to_sell`) spend none.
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
