// Font sizes that grow with the screen must also grow with the reader's own text size (browser or phone
// setting). A clamp() whose middle value is only vw ignores that setting, so every fluid size needs a rem part:
// clamp(2rem, 0.5rem + 3.7vw, 2.75rem), not clamp(2rem, 4.5vw, 2.75rem). Reads the source, so no build is needed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const src = fileURLToPath(new URL('../src/', import.meta.url));
const files: string[] = [];
const walk = (dir: string) => {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p);
    else if (/\.(css|astro)$/.test(name)) files.push(p);
  }
};
walk(src);

test('No font size grows with the screen width alone (each fluid size has a rem part)', () => {
  const bad: string[] = [];
  for (const f of files) {
    readFileSync(f, 'utf8').split('\n').forEach((line, i) => {
      if (/font-size:\s*clamp\([^,]+,\s*-?[0-9.]+vw\s*,/.test(line) || /font-size:\s*-?[0-9.]+vw\b/.test(line)) bad.push(`${f.replace(src, 'src/')}:${i + 1}`);
    });
  }
  assert.deepEqual(bad, []);
});
