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

| Feature | How to exercise it |
| ------- | ------------------ |
| Health  | `npm run doctor`   |

## Evidence

| Feature | What proves it                                    |
| ------- | ------------------------------------------------- |
| Health  | Doctor output above; `test/worker/health.test.ts` |

## Cleanup

```sh
npm run stop
```

Kills only the process tree that `launch` started (from `.wrangler/serve-8790.json`) and reports
whether ports 8790 and 8791 are free. Local data stays in `.wrangler/state`; delete that folder to
start from an empty database.

## Feature map

| Feature                                                                                                                                       | Code                                                          | Tests                              |
| --------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- | ---------------------------------- |
| Health endpoint with migration version                                                                                                        | `src/worker/app.ts`                                           | `test/worker/health.test.ts`       |
| Production and dev configs stay in sync                                                                                                       | `wrangler.jsonc`, `wrangler.dev.jsonc`                        | `test/unit/config.test.ts`         |
| Guest sessions: server-generated id, `__Host-pm` cookie, tamper/forgery/expiry -> 401, key rotation, Origin check, deny when keys are missing | `src/worker/session.ts`, `src/worker/app.ts`                  | `test/worker/session.test.ts`      |
| Guest creation limits (per IP and hour, per day), 503 on database failure                                                                     | `src/worker/app.ts`                                           | `test/worker/session.test.ts`      |
| Progress formula: equals a kill-by-kill replay, deterministic, 12 h cap, splitting pays the same                                              | `src/shared/progress.ts`                                      | `test/unit/progress.test.ts`       |
| Progress benchmark: 12 h vs 1 min claim CPU                                                                                                   | `src/shared/progress.ts`                                      | `test/unit/progress-bench.test.ts` |
| Claim: pays the formula once per window, 60 s cooldown, concurrent duplicates pay once, client values ignored                                 | `src/worker/app.ts`, `src/worker/game.ts`, `src/worker/db.ts` | `test/worker/game.test.ts`         |
| Zone change and equip (ownership, slot, stats)                                                                                                | `src/worker/app.ts`, `src/worker/game.ts`                     | `test/worker/game.test.ts`         |
| Dev clock only in the dev entry; production denies every override                                                                             | `src/worker/dev.ts`, `src/worker/index.ts`                    | `test/worker/prod-clock.test.ts`   |
