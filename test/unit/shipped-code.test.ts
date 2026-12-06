// Brief item 12: what ships to the browser is only this project's code. The client and the shared
// modules import nothing from packages, and the page loads no external files (fonts, images,
// scripts or styles), so there is no third-party asset or package to license. See LICENSES.md.
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = resolve(import.meta.dirname, '..', '..');

function files(dir: string, pattern: RegExp): string[] {
  return readdirSync(join(root, dir), { recursive: true, encoding: 'utf8' })
    .filter((f) => pattern.test(f))
    .map((f) => join(dir, f));
}

describe('code shipped to the browser', () => {
  it('client and shared modules import only relative project files', () => {
    const sources = [...files('src/client', /\.ts$/), ...files('src/shared', /\.ts$/)];
    expect(sources.length).toBeGreaterThan(5);
    for (const file of sources) {
      const text = readFileSync(join(root, file), 'utf8');
      const specifiers = [...text.matchAll(/(?:from|import)\s*\(?\s*'([^']+)'/g)].map((m) => m[1]!);
      for (const specifier of specifiers) {
        expect(
          specifier.startsWith('./') || specifier.startsWith('../'),
          `${file}: ${specifier}`,
        ).toBe(true);
      }
    }
  });

  it('the page, styles and public files load nothing from other origins', () => {
    const assets = [
      'src/client/index.html',
      ...files('src/client', /\.css$/),
      ...files('src/client/public', /.*/),
    ];
    for (const file of assets) {
      const text = readFileSync(join(root, file), 'utf8');
      expect(text, file).not.toMatch(/https?:\/\/|@import|url\(\s*['"]?(?!data:)/);
    }
  });
});
