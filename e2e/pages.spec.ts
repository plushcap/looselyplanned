import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';

test.use({ storageState: 'e2e/results/state.json' });
const wide = [
  ['tasks', 'Table'],
  ['purchases', 'Table'],
  ['contacts', 'Table'],
  ['calendar', 'Month'],
  ['calendar', 'Agenda'],
] as const;
const list = (ids: Record<string, string>): [string, string][] => [
  ['home', '/'],
  ['calendar', '/calendar'],
  ['tasks', '/tasks'],
  ['task', `/tasks/${ids['first']}`],
  ['projects', '/projects'],
  ['project', `/projects/${ids['project']}`],
  ['project-milestone', `/projects/${ids['project']}?milestone=${ids['wiring']}`],
  ['project-task', `/projects/${ids['project']}?task=${ids['circuits']}`],
  ['project-work', `/projects/${ids['project']}?work=${ids['work']}`],
  ['project-budget', `/projects/${ids['project']}/budget`],
  ['project-documents', `/projects/${ids['project']}/documents`],
  ['project-links', `/projects/${ids['project']}/links`],
  ['trips', '/trips'],
  ['trip', `/trips/${ids['trip']}`],
  ['purchases', '/purchases'],
  ['purchase', `/purchases/${ids['purchase']}`],
  ['stuff', '/stuff'],
  ['stuff-one', `/stuff/${ids['dishwasher']}`],
  ['stuff-maintenance', `/stuff/${ids['dishwasher']}/maintenance`],
  ['stuff-task', `/stuff/${ids['dishwasher']}/maintenance/${ids['repair']}`],
  ['stuff-parts', `/stuff/${ids['dishwasher']}/parts`],
  ['stuff-purchases', `/stuff/${ids['dishwasher']}/purchases`],
  ['stuff-warranty', `/stuff/${ids['dishwasher']}/warranty`],
  ['stuff-documents', `/stuff/${ids['dishwasher']}/documents`],
  ['purchase-documents', `/purchases/${ids['purchase']}/documents`],
  ['purchase-links', `/purchases/${ids['purchase']}/links`],
  ['autos', '/autos'],
  ['auto', `/autos/${ids['car']}`],
  ['auto-by-hand', `/autos/${ids['truck']}`],
  ['auto-task', `/tasks/${ids['oilTask']}`],
  ['auto-routine', `/autos/${ids['car']}/maintenance/${ids['oilChange']}`],
  ['auto-parts', `/autos/${ids['car']}/parts`],
  ['auto-specs', `/autos/${ids['car']}/specs`],
  ['auto-work', `/autos/${ids['car']}/maintenance/${ids['shopWork']}`],
  ['auto-purchases', `/autos/${ids['car']}/purchases`],
  ['auto-warranty', `/autos/${ids['car']}/warranty`],
  ['auto-documents', `/autos/${ids['car']}/documents`],
  ['auto-links', `/autos/${ids['car']}/links`],
  ['house', `/house/${ids['home']}`],
  ['house-projects', `/house/${ids['home']}/projects`],
  ['house-supplies', `/house/${ids['home']}/supplies`],
  ['house-appliances', `/house/${ids['home']}/appliances`],
  ['house-rooms', `/house/${ids['home']}/rooms`],
  ['house-room', `/house/${ids['home']}/rooms/${ids['kitchen']}`],
  ['house-history', `/house/${ids['home']}/maintenance/${ids['roof']}`],
  ['house-purchases', `/house/${ids['home']}/purchases`],
  ['house-documents', `/house/${ids['home']}/documents`],
  ['house-links', `/house/${ids['home']}/links`],
  ['house-task', `/tasks/${ids['filterTask']}`],
  ['contacts', '/contacts'],
  ['contact', `/contacts/${ids['gran']}`],
  ['doctor-contact', `/contacts/${ids['hale']}`],
  ['practice-contact', `/contacts/${ids['practice']}`],
  ['documents', '/documents'],
  ['documents-folder', `/documents/${ids['papers']}`],
  ['documents-deep', `/documents/${ids['deep']}`],
  ['family', '/family'],
  ['health', '/healthcare'],
  ['health-fitness', '/fitness'],
  ['health-fitness-marker', '/fitness/activity/resting-heart-rate'],
  ['health-body', '/fitness/body'],
  ['health-body-marker', '/fitness/body/weight'],
  ['health-weigh-ins', '/fitness/body/weigh-ins'],
  ['health-workouts', '/fitness/workouts'],
  ['health-workout', `/fitness/workouts/${ids['lifted']}`],
  ['health-workout-tracked', `/fitness/workouts/${ids['walked']}`],
  ['health-exercises', '/fitness/workouts/exercises'],
  ['health-exercise', `/fitness/workouts/x-${ids['bench']}`],
  ['health-workout-trends', '/fitness/workouts/trends'],
  ['health-journal', '/fitness/journal'],
  ['health-journal-trends', '/fitness/journal/trends'],
  ['health-journal-topics', '/fitness/journal/topics'],
  ['health-journal-tag', `/fitness/journal/${ids['lateCoffee']}`],
  ['health-blood', '/healthcare/blood'],
  ['health-marker', '/healthcare/blood/ldl-c'],
  ['health-draw', `/healthcare/draws/${ids['draw']}`],
  ['health-medications', '/healthcare/medications'],
  ['health-vaccine-list', '/healthcare/vaccines'],
  ['health-eyes', '/healthcare/eyes'],
  ['health-notes', '/healthcare/notes'],
  ['health-documents', '/healthcare/documents'],
  ['health-insurance', '/healthcare/insurance'],
  ['health-visits', '/healthcare/visits'],
  ['health-visit', `/healthcare/visits/${ids['visit']}`],
  ['health-visit-done', `/healthcare/visits/${ids['past']}`],
  ['health-doctors', '/healthcare/doctors'],
  ['health-reports', '/healthcare/reports'],
  ['health-summary', '/healthcare/reports/summary'],
  ['health-emergency', '/healthcare/reports/emergency'],
  ['health-vaccines', '/healthcare/reports/vaccines'],
  ['roles', '/settings/roles'],
  ['mcp', '/settings/mcp'],
  ['categories', '/settings/categories'],
  ['purchase-categories', '/settings/purchase-categories'],
  ['notifications', '/settings/notifications'],
  ['account', '/settings/account'],
  ['email', '/settings/email'],
  ['backups', '/settings/backups'],
  ['s3-guide', '/settings/s3-guide'],
  ['whoop', '/settings/whoop'],
  ['home-assistant', '/settings/home-assistant'],
  ['withings', '/settings/withings'],
  ['security', '/settings/security'],
  ['search', '/search?q=lake'],
];
// A page is loaded once and looked at in every size: dark is the same page in other colors, and a phone's is the wide one
// turned narrow, which keeps what it has read. A person may ask for only so many things in five minutes.
const looks = [
  { size: 'large', width: 3840, height: 2160, schemes: ['light'] },
  { size: 'desktop', width: 1440, height: 900, schemes: ['light', 'dark'] },
  { size: 'phone', width: 390, height: 844, schemes: ['light', 'dark'] },
] as const;
// Small enough for a slow machine to finish each in its time. The last two are the other views of some pages.
const PARTS = 8;
for (let part = 0; part < PARTS + 2; part++)
  test(`every page loads and fits: part ${part + 1}`, async ({ page }) => {
    const problems: string[] = [],
      asking = new Set<unknown>();
    page.on('pageerror', (e) => problems.push(`${page.url()}: ${e.message}`));
    page.on('console', (m) => {
      if (m.type() === 'error') problems.push(`${page.url()}: ${m.text()}`);
    });
    page.on('request', (r) => asking.add(r));
    page.on('requestfinished', (r) => asking.delete(r));
    page.on('requestfailed', (r) => asking.delete(r));
    const widen = async () => {
      await page.setViewportSize({ width: looks[0].width, height: looks[0].height });
      await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
    };
    const look = async (name: string, fullPage: boolean, sizes: readonly (typeof looks)[number][] = looks) => {
      for (const { size, width, height, schemes } of sizes) {
        await page.setViewportSize({ width, height });
        // A narrow page can show what the wide one hadn't asked for.
        await page.evaluate(() => new Promise((then) => requestAnimationFrame(() => requestAnimationFrame(then))));
        await expect.poll(() => asking.size, { intervals: [20, 50, 100] }).toBe(0);
        await expect(page.locator('main h1').first()).toBeVisible();
        for (const colorScheme of schemes) {
          await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
          await page.screenshot({ path: `e2e/shots/${name}-${size}-${colorScheme}.png`, fullPage });
          if (await page.evaluate(() => document.documentElement.scrollWidth > innerWidth))
            problems.push(`${name} scrolls sideways: ${size}, ${colorScheme}`);
        }
      }
      await widen();
    };
    await widen();
    const ids = JSON.parse(readFileSync('e2e/results/ids.json', 'utf8')) as Record<string, string>;
    for (const [name, path] of list(ids).filter((_, i) => i % PARTS === part)) {
      await page.goto(path, { waitUntil: 'networkidle' });
      await look(name, true);
    }
    if (part === PARTS)
      for (const [name, view] of wide) {
        await page.goto(`/${name}`, { waitUntil: 'networkidle' });
        await page.getByRole('button', { name: view, exact: true }).click();
        await page.waitForLoadState('networkidle');
        await look(`${name}-${view.toLowerCase()}`, false, looks.slice(0, 2));
      }
    if (part === PARTS + 1) {
      await page.goto(`/projects/${ids['project']}`, { waitUntil: 'networkidle' });
      for (const view of ['Board', 'Timeline']) {
        await page.getByRole('button', { name: view, exact: true }).click();
        await look(`project-${view.toLowerCase()}`, true);
      }
    }
    expect(problems).toEqual([]);
  });
