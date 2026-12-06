# VERIFY: how to prove PortMMO works

Every claim about PortMMO should be checkable with the commands below. When a feature changes,
update its row in the feature map in the same commit.

## One command for everything that needs no server

```sh
npm ci && npm run verify
```

`verify` runs, in order: Prettier check, ESLint, type checks (`wrangler types --check` + three
`tsc` projects), unit tests (Node), Worker integration tests (workerd with the production config,
real D1 and Durable Objects), the client build, and `wrangler deploy --dry-run`. It opens no fixed
port.

## Launch

```sh
npm run launch
```

Builds the client, creates `.dev.vars` with a random local session key if it is missing, applies
the D1 migrations to the local database in `.wrangler/state`, and starts `wrangler dev` with the
dev config (`wrangler.dev.jsonc`) on `http://127.0.0.1:8790` (inspector port 8791). It refuses to
start if either port is busy and writes the process ID to `.wrangler/serve-8790.json`.

### Other ports

Every script takes the port (`launch`, `stop`, `doctor`) or the base URL (`e2e`, `budget`,
`prod-check`). For example, on 8792 with inspector port 8793:

```sh
npm run launch -- --port 8792 --inspector-port 8793 --var GUEST_LIMIT_PER_IP_HOUR:1000
npm run doctor -- --port 8792
CHROME_PATH=<chrome.exe> npm run e2e -- --base http://127.0.0.1:8792
npm run budget -- --base http://127.0.0.1:8792
npm run stop -- --port 8792
```

`launch` then writes `.wrangler/serve-8792.json`, which `stop --port 8792` uses. To run two servers
at the same time, give each its own database folder with `--state <folder>`.

## Doctor

```sh
npm run doctor
```

Expected: `http://127.0.0.1:8790/api/health -> 200 {"status":"ok","migration":"0004_flood_block.sql"}`.
`migration` is the last D1 migration applied. A `503` means the database is missing or not
migrated.

## Drive

The per-IP guest limit is 5 per hour (same as production), and one browser-flow run creates 4
guests. To run the flow more than once an hour, launch with a higher local limit:
`npm run launch -- --var GUEST_LIMIT_PER_IP_HOUR:1000`.

| Feature                        | How to exercise it                                                                                                    |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| Health                         | `npm run doctor`                                                                                                      |
| Browser flow (PT/EN, 1280/390) | `CHROME_PATH=<chrome.exe> npm run e2e` (Chrome or Chrome for Testing; uses `playwright-core`)                         |
| Budget per player-day          | `npm run budget` (about 3 min; rewrites `docs/budget.md`, raw numbers in `artifacts/budget.json`)                     |
| Message flood over real TCP    | `node scripts/flood-check.mjs` (a client that ignores the close frame: flood, moved, replaced; 20 `ok`, exit 0)       |
| By hand                        | Open `http://127.0.0.1:8790/?dev=1` (add `&lang=en` for English); the test clock panel appears only on the dev server |

### Production config over HTTP

Stop the dev server first (`npm run stop`); these use the production entry (`wrangler.jsonc`) on the
same port with a separate local database.

```sh
node scripts/serve.mjs start --config wrangler.jsonc --state .wrangler/prod-state
node scripts/prod-check.mjs                                  # about 70 s (waits for the cooldown)
node scripts/serve.mjs stop

# the same with misleading settings: must behave identically
node scripts/serve.mjs start --config wrangler.jsonc --state .wrangler/prod-state \
  --var DEV_CLOCK:1 --var DEV:true --var ENVIRONMENT:development --var NODE_ENV:development --var REPORT_USAGE:1
node scripts/prod-check.mjs
node scripts/serve.mjs stop

# session keys missing or invalid: every game route must answer 503
node scripts/serve.mjs start --config wrangler.jsonc --state .wrangler/prod-state --var SESSION_KEYS:
node scripts/prod-check.mjs --expect not_configured
node scripts/serve.mjs stop
node scripts/serve.mjs start --config wrangler.jsonc --state .wrangler/prod-state --var SESSION_KEYS:short:abc
node scripts/prod-check.mjs --expect not_configured
node scripts/serve.mjs stop
```

### Lighthouse (start screen, HTTP/1.1)

With the production config running as above (`wrangler dev` serves plain HTTP/1.1):

```sh
CHROME_PATH=<chrome.exe> npx --yes lighthouse@13.7.0 http://127.0.0.1:8790/ \
  --only-categories=performance,accessibility,best-practices --chrome-flags="--headless=new" \
  --output=json --output=html --output-path=artifacts/lighthouse/start-mobile
```

Repeat with `--preset=desktop` and with `http://127.0.0.1:8790/?lang=en`.

## Evidence

| Feature           | What proves it                                                                                                                                            |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Health            | Doctor output above; `test/worker/health.test.ts`                                                                                                         |
| Browser flow      | `npm run e2e` exits 0 and prints one `ok` line per check; `artifacts/e2e/e2e.json` and three screenshots per language and width                           |
| Budget            | A fresh `npm run budget` run reproduces the request, row and message counts in the committed `docs/budget.md` (only the date and local wall times change) |
| Keyboard          | The `keyboard-en-1280` part of `npm run e2e`: Tab reaches every button with a 3 px ring, Enter and Space work, focus stays on the control after updates   |
| Production config | `scripts/prod-check.mjs` exits 0 in all four setups above: 15 `ok` lines when configured, 6 when the keys are missing or invalid                          |
| Lighthouse        | `artifacts/lighthouse/*.report.json`: accessibility ≥ 90 (target), `total-byte-weight` ≤ 500 KB, every request `http/1.1`                                 |

## Cleanup

```sh
npm run stop
```

Kills only the process tree that `launch` started (from `.wrangler/serve-8790.json`) and reports
whether ports 8790 and 8791 are free. Local data stays in `.wrangler/state`; delete that folder to
start from an empty database.

## Feature map

| Feature                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Code                                                                              | Tests                                                                      |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Health endpoint with migration version                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | `src/worker/app.ts`                                                               | `test/worker/health.test.ts`                                               |
| Production and dev configs stay in sync                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | `wrangler.jsonc`, `wrangler.dev.jsonc`                                            | `test/unit/config.test.ts`                                                 |
| Guest sessions: server-generated id, `__Host-pm` cookie, tamper/forgery/expiry and every malformed form (bad MAC length or alphabet, bad fields, extra or missing parts) -> 401, never 5xx, key rotation, Origin check, deny when keys are missing                                                                                                                                                                                                                                                                                       | `src/worker/session.ts`, `src/worker/app.ts`                                      | `test/worker/session.test.ts`                                              |
| Guest creation limits (per IP and hour, then per day; refused attempts write nothing and never use the day quota; 0 closes creation), 503 on database failure                                                                                                                                                                                                                                                                                                                                                                            | `src/worker/app.ts`                                                               | `test/worker/session.test.ts`                                              |
| Progress formula: equals a kill-by-kill replay in both hunting zones (also above a zone's levels), deterministic, 12 h cap, splitting a window pays the same XP, gold and kills (whole points per kill)                                                                                                                                                                                                                                                                                                                                  | `src/shared/progress.ts`                                                          | `test/unit/progress.test.ts`                                               |
| Progress benchmark: 12 h vs 1 min claim CPU                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | `src/shared/progress.ts`                                                          | `test/unit/progress-bench.test.ts`                                         |
| Claim: pays the formula once per window (a later claim pays only the time since the previous one; mutant "window not advanced" fails it), 60 s cooldown, concurrent duplicates pay once, client values ignored                                                                                                                                                                                                                                                                                                                           | `src/worker/app.ts`, `src/worker/game.ts`, `src/worker/db.ts`                     | `test/worker/game.test.ts`                                                 |
| Shop: fixed list and prices, client price ignored, gold and stack checked, non-shop items refused, concurrent purchases spend gold once; bought armor raises defense                                                                                                                                                                                                                                                                                                                                                                     | `src/worker/app.ts`, `src/shared/content.ts`                                      | `test/worker/shop.test.ts`                                                 |
| Second zone (Ash Ridge, levels 5-10): closed below level 5, two monsters and two drops paid by the formula                                                                                                                                                                                                                                                                                                                                                                                                                               | `src/shared/content.ts`, `src/worker/app.ts`                                      | `test/worker/shop.test.ts`, `test/unit/progress.test.ts`                   |
| Content consistency: weights add up, drops and shop items exist, drops are not sold, PT and EN names for every item, zone, emote and error                                                                                                                                                                                                                                                                                                                                                                                               | `src/shared/content.ts`, `src/client/i18n.ts`                                     | `test/unit/content.test.ts`                                                |
| Zone change and equip (ownership, slot, stats)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | `src/worker/app.ts`, `src/worker/game.ts`                                         | `test/worker/game.test.ts`                                                 |
| Change budget: zone, gear and shop changes, 10 at once then 1 per minute per character; refused (429 `too_many_actions`, `Retry-After`) and no-op requests write 0 rows (D1 meta); claims keep their own cooldown                                                                                                                                                                                                                                                                                                                        | `src/worker/app.ts`, `migrations/0003_change_budget.sql`                          | `test/worker/limits.test.ts`                                               |
| Dev clock only in the dev entry; production denies every override                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | `src/worker/dev.ts`, `src/worker/index.ts`                                        | `test/worker/prod-clock.test.ts`                                           |
| Channels: cap (worker tests use 2), third client in channel 2, isolation per channel and zone, leave updates presence, concurrent last place, interrupted join, reconnect replaces the old socket; a zone change removes the character from its old channel at once (others see it leave, its socket closes with 4002, later joins see no ghost), also after that channel was evicted; when the old channel fails (injected fault), the join into the new zone still works and the ghost clears when the old socket closes               | `src/worker/lobby.ts`, `src/worker/channel.ts`                                    | `test/worker/channel.test.ts`                                              |
| Forced eviction: presence rebuilt from sockets and attachments; emote rate limit survives eviction and reconnect                                                                                                                                                                                                                                                                                                                                                                                                                         | `src/worker/channel.ts`                                                           | `test/worker/channel.test.ts`                                              |
| Emotes: ids only (unknown ids, extra fields, free text, binary rejected), 1 per 3 s per player (also across a zone change and a reconnect into another channel, with or without eviction of the old channel), broadcast only in the channel, nothing written to D1 or object storage                                                                                                                                                                                                                                                     | `src/worker/channel.ts`, `src/shared/content.ts`                                  | `test/worker/channel.test.ts`, `test/unit/channel-source.test.ts`          |
| Message flood: every message counts (valid or not), 6 at once then 1 per 3 s per socket; one more closes the socket with 4003, others see it leave, D1 `blocked_until` makes the lobby refuse every join for 5 min (429 `blocked`, 0 channel requests) across reconnects and zone changes, and the channel object resets so nothing more from that socket arrives (the other players reconnect). A socket the server already closed (4001 replaced, 4002 moved) may deliver 6 frames that change nothing; one more gets the same cut-off | `src/worker/channel.ts`, `src/worker/lobby.ts`, `migrations/0004_flood_block.sql` | `test/worker/channel.test.ts` ("message flood"), `scripts/flood-check.mjs` |
| Channel object has no timers or alarms, and no `waitUntil`, outbound requests or standard WebSocket API (stays eligible for hibernation, the premise of the duration model); admission has no await                                                                                                                                                                                                                                                                                                                                      | `src/worker/channel.ts`, `eslint.config.js`                                       | `test/unit/channel-source.test.ts`                                         |
| Browser flow: guest, generated name, zone, test clock +2 h, claim matches the formula, second claim pays nothing, equip changes attack, shop purchase, second zone, emote round trip, reload keeps state, no ghosts from closed tabs, PT and EN at 1280 and 390 px                                                                                                                                                                                                                                                                       | `src/client/*`                                                                    | `scripts/e2e.mjs`                                                          |
| Keyboard: every button reachable with Tab and a visible 3 px focus ring; focus kept on the control when the screen updates and moved to the zone heading after Play; language switch's accessible name starts with its visible text                                                                                                                                                                                                                                                                                                      | `src/client/main.ts`, `src/client/styles.css`, `src/client/i18n.ts`               | `scripts/e2e.mjs` (keyboard run), Lighthouse                               |
| Production entry over real HTTP: test clock route absent, query/header/body overrides ignored, a claim pays real time only, no usage header, missing or invalid keys deny everything                                                                                                                                                                                                                                                                                                                                                     | `src/worker/index.ts`, `wrangler.jsonc`                                           | `scripts/prod-check.mjs`                                                   |
| Nothing from third parties ships to the browser                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | `src/client`, `src/shared`                                                        | `test/unit/shipped-code.test.ts`, `LICENSES.md`                            |
| Deploy-ready: production config, dry run, CI workflow, owner's setup steps                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `wrangler.jsonc`, `.github/workflows/ci.yml`, `README.md`                         | `npm run verify` (`deploy:dry-run`), `test/unit/config.test.ts`            |
| Security headers on the static page (CSP, nosniff, no referrer)                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | `src/client/public/_headers`                                                      | `scripts/e2e.mjs` (header check; CSP violations count as console errors)   |
| Budget bot: per player-day units for a new and a returning player, failure paths, projected players per Free limit (1:1 and 20:1), duration model from the documented billing (50 ms per handled event; the 10 s idle window only as a labelled what-if); one-client abuse scenario before/after the limits, residual Worker-request risk and options                                                                                                                                                                                    | `scripts/budget.mjs`                                                              | `docs/budget.md`                                                           |
| Channel SQL cost per operation (budget input)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | `src/worker/channel.ts`                                                           | `test/worker/channel-cost.test.ts`                                         |
