// Checks on the built site (dist/) for the Dec 20, 2026 modern web guidance fixes. Run `npm run build` first;
// without a build these tests skip.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';

const dist = new URL('../dist/', import.meta.url);
const built = existsSync(new URL('index.html', dist));
const opts = { skip: built ? false : 'dist/ not built; run npm run build first' };
const read = (path: string) => readFileSync(new URL(`.${path}index.html`, dist), 'utf8');

test('The menus mark the page being shown as the current page, and only that page', opts, () => {
  const html = read('/bryn-swartz/');
  const header = html.slice(html.indexOf('<header'), html.indexOf('</header>'));
  const current = header.match(/<a [^>]*aria-current="page"[^>]*>/g) ?? [];
  assert.equal(current.length, 2, 'one link in the wide-screen menu and one in the phone menu');
  for (const a of current) assert.match(a, /href="\/bryn-swartz\/"/);
});

test('The phone menu has its close script (Esc, tap outside, Tab away)', opts, () => {
  const html = read('/');
  const js = readdirSync(new URL('_astro/', dist)).filter((f) => f.endsWith('.js')).map((f) => readFileSync(new URL(`_astro/${f}`, dist), 'utf8')).join('\n');
  assert.ok(/\.nav-mobile/.test(html + js) && /Escape/.test(html + js), 'the menu script ships with the page');
});

test('Every contact form says what to do without JavaScript, and is named by its heading', opts, () => {
  for (const page of ['/', '/contact/', '/richmond-workers-comp-lawyer/']) {
    const html = read(page);
    const forms = html.match(/<form class="contact-form[^>]*>/g) ?? [];
    assert.ok(forms.length > 0, `${page} has a form`);
    for (const f of forms) {
      const id = f.match(/ id="([^"]+)"/)![1];
      assert.match(f, new RegExp(`aria-labelledby="${id}-title"`));
      assert.match(html, new RegExp(`id="${id}-title"`));
    }
    assert.equal((html.match(/<noscript>\s*<p class="intake-note">This form needs JavaScript/g) ?? []).length, forms.length);
  }
});

test('No table on the site has an empty header cell', opts, () => {
  const pages: string[] = [];
  const walk = (dir: URL) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory() && !['_astro', 'images', 'fonts'].includes(e.name)) walk(new URL(`${e.name}/`, dir));
      else if (e.name === 'index.html') pages.push(readFileSync(new URL(e.name, dir), 'utf8'));
    }
  };
  walk(dist);
  for (const html of pages) assert.doesNotMatch(html, /<th[^>]*>\s*<\/th>/);
});
