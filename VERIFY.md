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

## Doctor

```sh
npm run doctor
```

Expected: `http://127.0.0.1:8790/api/health -> 200 {"status":"ok","migration":"0001_init.sql"}`.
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
| By hand                        | Open `http://127.0.0.1:8790/?dev=1` (add `&lang=en` for English); the test clock panel appears only on the dev server |

## Evidence

| Feature      | What proves it                                                                                                                                            |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Health       | Doctor output above; `test/worker/health.test.ts`                                                                                                         |
| Browser flow | `npm run e2e` exits 0 and prints one `ok` line per check; `artifacts/e2e/e2e.json` and three screenshots per language and width                           |
| Budget       | A fresh `npm run budget` run reproduces the request, row and message counts in the committed `docs/budget.md` (only the date and local wall times change) |

## Cleanup

```sh
npm run stop
```

Kills only the process tree that `launch` started (from `.wrangler/serve-8790.json`) and reports
whether ports 8790 and 8791 are free. Local data stays in `.wrangler/state`; delete that folder to
start from an empty database.

## Feature map

| Feature                                                                                                                                                                                                                                                            | Code                                                          | Tests                                                                    |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Health endpoint with migration version                                                                                                                                                                                                                             | `src/worker/app.ts`                                           | `test/worker/health.test.ts`                                             |
| Production and dev configs stay in sync                                                                                                                                                                                                                            | `wrangler.jsonc`, `wrangler.dev.jsonc`                        | `test/unit/config.test.ts`                                               |
| Guest sessions: server-generated id, `__Host-pm` cookie, tamper/forgery/expiry -> 401, key rotation, Origin check, deny when keys are missing                                                                                                                      | `src/worker/session.ts`, `src/worker/app.ts`                  | `test/worker/session.test.ts`                                            |
| Guest creation limits (per IP and hour, then per day; refused attempts write nothing and never use the day quota; 0 closes creation), 503 on database failure                                                                                                      | `src/worker/app.ts`                                           | `test/worker/session.test.ts`                                            |
| Progress formula: equals a kill-by-kill replay in both hunting zones (also above a zone's levels), deterministic, 12 h cap, splitting a window pays the same XP, gold and kills (whole points per kill)                                                            | `src/shared/progress.ts`                                      | `test/unit/progress.test.ts`                                             |
| Progress benchmark: 12 h vs 1 min claim CPU                                                                                                                                                                                                                        | `src/shared/progress.ts`                                      | `test/unit/progress-bench.test.ts`                                       |
| Claim: pays the formula once per window, 60 s cooldown, concurrent duplicates pay once, client values ignored                                                                                                                                                      | `src/worker/app.ts`, `src/worker/game.ts`, `src/worker/db.ts` | `test/worker/game.test.ts`                                               |
| Shop: fixed list and prices, client price ignored, gold and stack checked, non-shop items refused, concurrent purchases spend gold once; bought armor raises defense                                                                                               | `src/worker/app.ts`, `src/shared/content.ts`                  | `test/worker/shop.test.ts`                                               |
| Second zone (Ash Ridge, levels 5-10): closed below level 5, two monsters and two drops paid by the formula                                                                                                                                                         | `src/shared/content.ts`, `src/worker/app.ts`                  | `test/worker/shop.test.ts`, `test/unit/progress.test.ts`                 |
| Content consistency: weights add up, drops and shop items exist, drops are not sold, PT and EN names for every item, zone, emote and error                                                                                                                         | `src/shared/content.ts`, `src/client/i18n.ts`                 | `test/unit/content.test.ts`                                              |
| Zone change and equip (ownership, slot, stats)                                                                                                                                                                                                                     | `src/worker/app.ts`, `src/worker/game.ts`                     | `test/worker/game.test.ts`                                               |
| Dev clock only in the dev entry; production denies every override                                                                                                                                                                                                  | `src/worker/dev.ts`, `src/worker/index.ts`                    | `test/worker/prod-clock.test.ts`                                         |
| Channels: cap (worker tests use 2), third client in channel 2, isolation per channel and zone, leave updates presence, concurrent last place, interrupted join, reconnect replaces the old socket                                                                  | `src/worker/lobby.ts`, `src/worker/channel.ts`                | `test/worker/channel.test.ts`                                            |
| Forced eviction: presence rebuilt from sockets and attachments; emote rate limit survives eviction and reconnect                                                                                                                                                   | `src/worker/channel.ts`                                       | `test/worker/channel.test.ts`                                            |
| Emotes: ids only (unknown ids, extra fields, free text, binary rejected), 1 per 3 s per player, broadcast only in the channel, nothing written to D1 or object storage                                                                                             | `src/worker/channel.ts`, `src/shared/content.ts`              | `test/worker/channel.test.ts`, `test/unit/channel-source.test.ts`        |
| Channel object has no timers or alarms; admission has no await                                                                                                                                                                                                     | `src/worker/channel.ts`, `eslint.config.js`                   | `test/unit/channel-source.test.ts`                                       |
| Browser flow: guest, generated name, zone, test clock +2 h, claim matches the formula, second claim pays nothing, equip changes attack, shop purchase, second zone, emote round trip, reload keeps state, no ghosts from closed tabs, PT and EN at 1280 and 390 px | `src/client/*`                                                | `scripts/e2e.mjs`                                                        |
| Security headers on the static page (CSP, nosniff, no referrer)                                                                                                                                                                                                    | `src/client/public/_headers`                                  | `scripts/e2e.mjs` (header check; CSP violations count as console errors) |
| Budget bot: per player-day units for a new and a returning player, failure paths, projected players per Free limit (1:1 and 20:1), duration model                                                                                                                  | `scripts/budget.mjs`                                          | `docs/budget.md`                                                         |
| Channel SQL cost per operation (budget input)                                                                                                                                                                                                                      | `src/worker/channel.ts`                                       | `test/worker/channel-cost.test.ts`                                       |
