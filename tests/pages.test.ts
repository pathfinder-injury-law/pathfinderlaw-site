// Checks on the built site (dist/). Run `npm run build` first; without a build these tests skip.
// Covers the Eastern Shore page: it is built, listed in the sitemaps, linked from the pages
// that should link to it, carries LegalService data, and every internal link on it resolves.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

const dist = new URL('../dist/', import.meta.url);
const built = existsSync(new URL('index.html', dist));
const opts = { skip: built ? false : 'dist/ not built; run npm run build first' };

const SHORE = '/eastern-shore-workers-comp-lawyer/';
const fileFor = (path: string) => new URL(`.${path.endsWith('/') ? path + 'index.html' : path}`, dist);
const read = (path: string) => readFileSync(fileFor(path), 'utf8');

// Every JSON-LD block on a page, flattened to a list of graph nodes.
function graphOf(html: string): any[] {
  const out: any[] = [];
  for (const m of html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)) {
    out.push(...(JSON.parse(m[1])['@graph'] ?? []));
  }
  return out;
}

// Same-site links (not mailto, tel, files or anchors only) found in href attributes.
function internalLinks(html: string): string[] {
  const links = new Set<string>();
  for (const m of html.matchAll(/<a\b[^>]*\shref="([^"]+)"/g)) {
    const href = m[1].split('#')[0];
    if (href.startsWith('/') && !href.startsWith('//') && !/\.[a-z0-9]+$/i.test(href)) links.add(href);
  }
  return [...links];
}

test('Eastern Shore page is built with its title, heading and no Spanish markup', opts, () => {
  const html = read(SHORE);
  assert.match(html, /<title>Eastern Shore Workers(?:'|&#39;) Comp Lawyer \| Pathfinder Injury Law<\/title>/);
  assert.match(html, /<h1[^>]*>\s*Eastern Shore Workers’ Compensation Lawyer\s*<\/h1>/);
  assert.match(html, /<html lang="en">/);
});

test('Eastern Shore page uses the Round 3 wording', opts, () => {
  const html = read(SHORE);
  assert.match(html, /Virtually all employers with three or more employees regularly in service in Virginia are required to carry workers’ compensation insurance\./);
  assert.match(html, /must approve all attorney fees in Workers’ Comp cases\. We are generally paid on contingency/);
  assert.match(html, /Costs we advance are subject to reimbursement from the client\./);
  assert.doesNotMatch(html, /sets attorney fees/);
  assert.doesNotMatch(html, /every employer with three or more people/);
  assert.match(html, /give notice to your employer within thirty days of the accident/);
  assert.doesNotMatch(html, /written notice/i);
  assert.doesNotMatch(html, /—/);
});

test('Eastern Shore page links resolve to built pages', opts, () => {
  for (const href of internalLinks(read(SHORE))) {
    assert.ok(existsSync(fileFor(href)), `broken link on the Eastern Shore page: ${href}`);
  }
});

test('Eastern Shore page is linked from Location, Workers Comp page and another city page', opts, () => {
  for (const page of ['/location/', '/virginia-workers-comp-lawyer/', '/richmond-workers-comp-lawyer/', '/about-us/', '/sitemap/']) {
    assert.ok(internalLinks(read(page)).includes(SHORE), `${page} should link to ${SHORE}`);
  }
  assert.match(read('/richmond-workers-comp-lawyer/'), />The Eastern Shore</);
});

test('XML page sitemap lists the Eastern Shore page once, and arears_served does not repeat it', opts, () => {
  const page = readFileSync(new URL('page-sitemap.xml', dist), 'utf8');
  assert.equal(page.split(`https://pathfinderlaw.com${SHORE}</loc>`).length - 1, 1);
  const areas = readFileSync(new URL('arears_served-sitemap.xml', dist), 'utf8');
  assert.ok(!areas.includes(SHORE));
});

test('XML page sitemap lists the accessibility page once', opts, () => {
  const page = readFileSync(new URL('page-sitemap.xml', dist), 'utf8');
  assert.equal(page.split('https://pathfinderlaw.com/accessibility/</loc>').length - 1, 1);
});

test('Open Graph: site name is the firm; blog posts are articles, other pages websites', opts, () => {
  for (const page of ['/', '/contact/']) {
    const html = read(page);
    assert.match(html, /<meta property="og:site_name" content="Pathfinder Injury Law">/);
    assert.match(html, /<meta property="og:type" content="website">/);
  }
  const post = readFileSync(new URL('post-sitemap.xml', dist), 'utf8').match(/<loc>https:\/\/pathfinderlaw\.com(\/[^<]+)<\/loc>/g)!
    .map((l) => l.replace(/<\/?loc>|https:\/\/pathfinderlaw\.com/g, '')).find((p) => p !== '/blog/')!;
  assert.match(read(post), /<meta property="og:type" content="article">/);
});

test('redirects: the occupational-diseases redirect stays and nothing redirects the Eastern Shore address', () => {
  const redirects = readFileSync(new URL('../public/_redirects', import.meta.url), 'utf8');
  assert.ok(/occupational-diseases/.test(redirects));
  assert.ok(!redirects.includes('eastern-shore'));
});

test('redirect targets are built pages', opts, () => {
  const redirects = readFileSync(new URL('../public/_redirects', import.meta.url), 'utf8');
  for (const line of redirects.split('\n')) {
    const [from, to, code] = line.trim().split(/\s+/);
    if (!from || from.startsWith('#') || code !== '301' || !to.startsWith('/') || /[:*]/.test(from + to)) continue;
    assert.ok(existsSync(fileFor(to)), `${from} redirects to ${to}, which is not built`);
  }
});

test('LegalService data: both offices, phone, appointment only, areas, nothing invented', opts, () => {
  const graph = graphOf(read(SHORE));
  const ls = graph.find((n) => n['@id'] === 'https://pathfinderlaw.com/#legalservice');
  assert.ok(ls, 'LegalService missing');
  assert.equal(ls.name, 'Pathfinder Injury Law');
  assert.equal(ls.telephone, '+18045050633');
  // Each office is its own LegalService on the page, which the firm-wide one points to by id.
  const offices = ls.location.map((l: any) => graph.find((n) => n['@id'] === l['@id']));
  for (const o of offices) {
    assert.equal(o?.['@type'], 'LegalService');
    assert.equal(o.telephone, '+18045050633');
    assert.equal(o.parentOrganization['@id'], 'https://pathfinderlaw.com/#organization');
  }
  const streets = offices.map((o: any) => `${o.address.streetAddress}, ${o.address.addressLocality}, ${o.address.addressRegion} ${o.address.postalCode}`);
  assert.deepEqual(streets, [
    '8010 Ridge Road, Suite A, Richmond, VA 23229',
    '6294 Cropper Street, Chincoteague, VA 23336',
  ]);
  const areas = ls.areaServed.map((a: any) => a.name);
  for (const want of ['Accomack County', 'Northampton County', 'Virginia', 'Richmond', 'Virginia Beach', 'Fairfax County']) {
    assert.ok(areas.includes(want), `areaServed missing ${want}`);
  }
  const text = JSON.stringify([ls, ...offices]);
  assert.doesNotMatch(text, /geo|latitude|longitude|aggregateRating|reviewCount|ratingValue|sameAs|knowsLanguage|availableLanguage|Spanish/i);
  assert.match(text, /by appointment only/i);
  // Meetings are by appointment only, so no opening hours on the firm or either office.
  assert.doesNotMatch(text, /openingHours|Saturday|Sunday/);
  assert.doesNotMatch(JSON.stringify(offices), /dayOfWeek|Monday/);
  // The 9 to 5 hours are contact hours, on the firm-wide ContactPoint only.
  assert.equal(ls.contactPoint['@type'], 'ContactPoint');
  assert.equal(ls.contactPoint.telephone, '+18045050633');
  assert.deepEqual(ls.contactPoint.hoursAvailable.dayOfWeek, ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday']);
  assert.equal(ls.contactPoint.hoursAvailable.opens, '09:00');
  assert.equal(ls.contactPoint.hoursAvailable.closes, '17:00');
});

test('Bryn’s Person data is on his bio page and on posts he wrote, with his career facts', opts, () => {
  const post = readFileSync(new URL('post-sitemap.xml', dist), 'utf8').match(/<loc>https:\/\/pathfinderlaw\.com(\/[^<]+)<\/loc>/g)!
    .map((l) => l.replace(/<\/?loc>|https:\/\/pathfinderlaw\.com/g, '')).find((p) => p !== '/blog/')!;
  for (const page of ['/bryn-swartz/', post]) {
    const p = graphOf(read(page)).find((n) => n['@type'] === 'Person');
    assert.ok(p, `${page} lacks Person`);
    assert.equal(p['@id'], 'https://pathfinderlaw.com/#author');
    assert.equal(p.hasCredential.dateCreated, '2011');
    assert.ok(p.alumniOf.some((o: any) => o.name === 'Virginia Office of the Attorney General'));
    assert.match(p.description, /prosecutor/);
    assert.match(p.description, /2019/);
  }
  assert.ok(!graphOf(read('/contact/')).some((n) => n['@type'] === 'Person'), '/contact/ should not carry Person');
});

test('LegalService is on every page type that carries structured data', opts, () => {
  for (const page of ['/', '/contact/', SHORE, '/richmond-workers-comp-lawyer/']) {
    assert.ok(graphOf(read(page)).some((n) => n['@type'] === 'LegalService'), `${page} lacks LegalService`);
  }
});

test('preview build keeps the new page noindex unless PUBLIC_SITE_LIVE=1', opts, () => {
  const robots = read(SHORE).match(/<meta name="robots" content="([^"]*)"/)?.[1] ?? '';
  if (process.env.PUBLIC_SITE_LIVE === '1') assert.doesNotMatch(robots, /noindex/);
  else assert.match(robots, /noindex/);
});

// Launch switches. Run the tests with the same PUBLIC_SITE_LIVE value the build used.
test('robots.txt blocks all in preview builds and opens up only in a live build', opts, () => {
  const text = readFileSync(new URL('robots.txt', dist), 'utf8');
  if (process.env.PUBLIC_SITE_LIVE === '1') {
    assert.match(text, /^Sitemap: https:\/\/pathfinderlaw\.com\/sitemap\.xml$/m);
    assert.doesNotMatch(text, /^Disallow: \/\s*$/m);
  } else {
    assert.match(text, /^Disallow: \/\s*$/m);
    assert.doesNotMatch(text, /Sitemap:/);
  }
});

test('404 and thank-you stay noindex in every build; other pages follow the build', opts, () => {
  const robotsOf = (path: string) => read(path).match(/<meta name="robots" content="([^"]*)"/)?.[1] ?? '';
  assert.match(robotsOf('/404.html'), /noindex/);
  assert.match(robotsOf('/thank-you/'), /noindex/);
  if (process.env.PUBLIC_SITE_LIVE === '1') {
    for (const page of ['/', '/contact/', '/privacy-policy/']) assert.doesNotMatch(robotsOf(page), /noindex/, page);
  }
});

test('privacy policy has no date placeholder', opts, () => {
  const html = read('/privacy-policy/');
  assert.doesNotMatch(html, /TO BE SET/);
  assert.match(html, /last updated on December 24, 2026/);
});

test('Every sitemap URL carries a last-updated date, and none is in the future', opts, () => {
  const today = new Date().toISOString().slice(0, 10);
  for (const kind of ['post', 'page', 'practice_areas', 'attorneys', 'arears_served']) {
    const xml = readFileSync(new URL(`${kind}-sitemap.xml`, dist), 'utf8');
    const urls = [...xml.matchAll(/<url>([\s\S]*?)<\/url>/g)].map((m) => m[1]);
    assert.ok(urls.length > 0, kind);
    for (const u of urls) {
      const loc = u.match(/<loc>([^<]+)<\/loc>/)![1];
      const mod = u.match(/<lastmod>(\d{4}-\d{2}-\d{2})<\/lastmod>/);
      assert.ok(mod, `${kind}: ${loc} has no <lastmod>`);
      assert.ok(mod![1] <= today, `${loc}: ${mod![1]} is in the future`);
      assert.ok(mod![1] >= '2019-01-01', `${loc}: ${mod![1]} looks wrong`);
    }
  }
});

test('Text Us link: a real sms: link for touch screens, plain words with a mouse', opts, () => {
  for (const p of ['/', '/contact/', '/knee-injury-compensation/']) {
    const html = read(p);
    const links = html.match(/<a[^>]*href="sms:[^>]*>/g) ?? [];
    assert.ok(links.length >= 3, p);
    for (const a of links) assert.match(a, /href="sms:\+18045050633\?&(amp;|#38;)?body=Hi%2C%20/);
    // Every text link sits in a touch-only element, so a computer never shows a link that does nothing.
    assert.equal((html.match(/class="[^"]*touch-only/g) ?? []).length, links.length, p);
    assert.match(html, /class="mouse-only"[^>]*>(You can text this number, too\.|Call or text)/);
  }
  assert.match(read('/contact/'), /A text doesn’t make us your lawyers\./);
});

test('footer and privacy policy name the legal entity (A2P texting registration)', opts, () => {
  const line = /Pathfinder Injury Law is a trade name of Pathfinder Law Group, PLLC\./;
  for (const p of ['/', '/contact/', '/privacy-policy/']) assert.match(read(p), line);
  assert.match(read('/privacy-policy/'), /do not share or sell Your mobile phone number, or Your text-message opt-in data and consent/);
  assert.match(read('/privacy-policy/'), /All of the above categories exclude text-messaging originator opt-in data and consent\. This information will not be shared with any third parties, except the phone provider that sends and receives Our text messages, or as required by law\./);
});

test('contact form consent text links to the privacy policy (A2P texting registration)', opts, () => {
  for (const p of ['/', '/contact/']) {
    assert.match(read(p), /Reply STOP to opt out\. See our <a href="\/privacy-policy\/" target="_blank" rel="noopener"[^>]*>Privacy Policy<span class="visually-hidden"[^>]*> \(opens in a new tab\)<\/span><\/a>\./);
  }
});
