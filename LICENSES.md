# Licenses

## Shipped to the browser

Nothing from third parties. The page (`dist/client`) contains only this project's code:

| What                                                     | Source                                                                  | License       |
| -------------------------------------------------------- | ----------------------------------------------------------------------- | ------------- |
| HTML, CSS and JavaScript                                 | `src/client`, `src/shared` (written for PortMMO)                        | Project's own |
| Characters, monsters, scenes, equipment on the character | Drawn in code on a canvas (`src/client/scene.ts`, `src/client/gear.ts`) | Project's own |
| Names, texts and translations                            | `src/client/i18n.ts` (written for PortMMO)                              | Project's own |

- No image, font, sound or script files are shipped or loaded from other sites.
- Text uses the visitor's system fonts (`system-ui`, Segoe UI, Roboto). Emoji in emotes are
  characters drawn by the visitor's own emoji font; no emoji images are shipped.
- The build adds no runtime from Vite (the module-preload polyfill is off and there are no dynamic
  imports).

`test/unit/shipped-code.test.ts` checks that client and shared code import only project files and
that the page, styles and public files load nothing from other origins.

## Development tools (not shipped)

Used to build, test and run PortMMO locally. They stay in `node_modules` and never reach the
browser or the deployed Worker bundle, except that Wrangler and esbuild bundle the Worker from
`src/worker` and `src/shared` only.

| Package                   | Version | License           | Used for                            |
| ------------------------- | ------- | ----------------- | ----------------------------------- |
| wrangler                  | 4.171.0 | MIT OR Apache-2.0 | Local server, types, deploy dry run |
| @cloudflare/vitest-plugin | 1.10.3  | MIT               | Worker, D1 and Durable Object tests |
| vitest                    | 5.1.2   | MIT               | Test runner                         |
| vite                      | 8.4.1   | MIT               | Client build                        |
| typescript                | 6.0.3   | Apache-2.0        | Type checks                         |
| eslint                    | 10.16.0 | MIT               | Lint                                |
| @eslint/js                | 10.0.1  | MIT               | Lint rules                          |
| typescript-eslint         | 8.74.0  | MIT               | Lint rules for TypeScript           |
| globals                   | 17.15.0 | MIT               | Lint globals                        |
| prettier                  | 3.10.2  | MIT               | Formatting                          |
| @types/node               | 22.20.7 | MIT               | Types for the Node scripts          |
| playwright-core           | 1.65.2  | Apache-2.0        | Browser flow (`npm run e2e`)        |

Versions and licenses come from each package's `package.json` in `node_modules`.

## This project

No license has been chosen for PortMMO itself yet; the owner decides.
