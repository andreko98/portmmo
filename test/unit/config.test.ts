import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/** Reads a .jsonc file: drops comments and trailing commas (no strings in our configs contain them). */
function readJsonc(path: string): Record<string, unknown> {
  const text = readFileSync(path, 'utf8')
    .replace(/^\s*\/\/.*$/gm, '')
    .replace(/,(\s*[}\]])/g, '$1');
  return JSON.parse(text) as Record<string, unknown>;
}

describe('wrangler configs', () => {
  const production = readJsonc('wrangler.jsonc');
  const dev = readJsonc('wrangler.dev.jsonc');

  it('production uses the worker name portmmo and the production entry', () => {
    expect(production['name']).toBe('portmmo');
    expect(production['main']).toBe('src/worker/index.ts');
  });

  it('declares the channel object as a SQLite-backed class (required on Workers Free)', () => {
    expect(production['migrations']).toEqual([{ tag: 'v1', new_sqlite_classes: ['ZoneChannel'] }]);
  });

  it('dev config differs from production only in name, entry point and the D1 id', () => {
    // The dev config only uses the local database, so only wrangler.jsonc needs the real id.
    const strip = ({
      name: _name,
      main: _main,
      d1_databases,
      ...rest
    }: Record<string, unknown>) => ({
      ...rest,
      d1_databases: (d1_databases as Record<string, unknown>[]).map(
        ({ database_id: _id, ...db }) => db,
      ),
    });
    expect(dev['main']).toBe('src/worker/dev.ts');
    expect(dev['name']).not.toBe(production['name']);
    expect(strip(dev)).toEqual(strip(production));
  });
});
