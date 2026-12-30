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
  ['trips', '/trips'],
  ['trip', `/trips/${ids['trip']}`],
  ['purchases', '/purchases'],
  ['purchase', `/purchases/${ids['purchase']}`],
  ['home-purchase', `/purchases/${ids['home']}`],
  ['autos', '/autos'],
  ['auto', `/autos/${ids['car']}`],
  ['auto-by-hand', `/autos/${ids['truck']}`],
  ['auto-job', `/autos/${ids['car']}/maintenance/${ids['oilChange']}`],
  ['auto-parts', `/autos/${ids['car']}/parts`],
  ['auto-specs', `/autos/${ids['car']}/specs`],
  ['auto-history', `/autos/${ids['car']}/history`],
  ['auto-work', `/autos/${ids['car']}/history/${ids['shopWork']}`],
  ['auto-documents', `/autos/${ids['car']}/documents`],
  ['contacts', '/contacts'],
  ['contact', `/contacts/${ids['gran']}`],
  ['doctor-contact', `/contacts/${ids['hale']}`],
  ['practice-contact', `/contacts/${ids['practice']}`],
  ['documents', '/documents'],
  ['family', '/family'],
  ['health', '/wellness'],
  ['health-fitness', '/wellness/fitness'],
  ['health-fitness-marker', '/wellness/fitness/resting-heart-rate'],
  ['health-workouts', '/wellness/workouts'],
  ['health-workout', `/wellness/workouts/${ids['lifted']}`],
  ['health-workout-tracked', `/wellness/workouts/${ids['walked']}`],
  ['health-exercises', '/wellness/workouts/exercises'],
  ['health-exercise', `/wellness/workouts/x-${ids['bench']}`],
  ['health-workout-trends', '/wellness/workouts/trends'],
  ['health-journal', '/wellness/journal'],
  ['health-journal-trends', '/wellness/journal/trends'],
  ['health-journal-topics', '/wellness/journal/topics'],
  ['health-journal-tag', `/wellness/journal/${ids['lateCoffee']}`],
  ['health-blood', '/wellness/blood'],
  ['health-marker', '/wellness/blood/ldl-c'],
  ['health-draw', `/wellness/draws/${ids['draw']}`],
  ['health-medications', '/wellness/medications'],
  ['health-vaccine-list', '/wellness/vaccines'],
  ['health-eyes', '/wellness/eyes'],
  ['health-notes', '/wellness/notes'],
  ['health-documents', '/wellness/documents'],
  ['health-insurance', '/wellness/insurance'],
  ['health-visits', '/wellness/visits'],
  ['health-visit', `/wellness/visits/${ids['visit']}`],
  ['health-visit-done', `/wellness/visits/${ids['past']}`],
  ['health-doctors', '/wellness/doctors'],
  ['health-reports', '/wellness/reports'],
  ['health-summary', '/wellness/reports/summary'],
  ['health-emergency', '/wellness/reports/emergency'],
  ['health-vaccines', '/wellness/reports/vaccines'],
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
  ['security', '/settings/security'],
  ['search', '/search?q=lake'],
];
// A page is loaded once for each layout, a wide one and a phone's, and looked at in the rest: dark is the same page in
// other colors, and a large screen the same one with more room. A person may ask for only so many things in five minutes.
const layouts = [
  {
    layout: 'wide',
    looks: [
      { size: 'large', width: 3840, height: 2160, schemes: ['light'] },
      { size: 'desktop', width: 1440, height: 900, schemes: ['light', 'dark'] },
    ],
  },
  { layout: 'phone', looks: [{ size: 'phone', width: 390, height: 844, schemes: ['light', 'dark'] }] },
] as const;
const PARTS = 4;
for (const { layout, looks } of layouts)
  for (let part = 0; part < PARTS; part++)
    test(`every page loads and fits: ${layout}, part ${part + 1}`, async ({ page }) => {
      const problems: string[] = [];
      page.on('pageerror', (e) => problems.push(`${page.url()}: ${e.message}`));
      page.on('console', (m) => {
        if (m.type() === 'error') problems.push(`${page.url()}: ${m.text()}`);
      });
      const look = async (name: string, fullPage: boolean) => {
        for (const { size, width, height, schemes } of looks) {
          await page.setViewportSize({ width, height });
          for (const colorScheme of schemes) {
            await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
            await page.screenshot({ path: `e2e/shots/${name}-${size}-${colorScheme}.png`, fullPage });
            if (await page.evaluate(() => document.documentElement.scrollWidth > innerWidth))
              problems.push(`${name} scrolls sideways: ${size}, ${colorScheme}`);
          }
        }
        await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
      };
      await page.setViewportSize({ width: looks[0].width, height: looks[0].height });
      await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
      for (const [name, path] of list(
        JSON.parse(readFileSync('e2e/results/ids.json', 'utf8')) as Record<string, string>,
      ).filter((_, i) => i % PARTS === part)) {
        await page.goto(path, { waitUntil: 'networkidle' });
        await expect(page.locator('main h1').first()).toBeVisible();
        await look(name, true);
      }
      if (part === 0 && layout === 'wide')
        for (const [name, view] of wide) {
          await page.goto(`/${name}`, { waitUntil: 'networkidle' });
          await page.getByRole('button', { name: view, exact: true }).click();
          await page.waitForLoadState('networkidle');
          await look(`${name}-${view.toLowerCase()}`, false);
        }
      if (part === 1) {
        const ids = JSON.parse(readFileSync('e2e/results/ids.json', 'utf8')) as Record<string, string>;
        await page.goto(`/projects/${ids['project']}`, { waitUntil: 'networkidle' });
        for (const view of ['Board', 'Timeline']) {
          await page.getByRole('button', { name: view, exact: true }).click();
          await look(`project-${view.toLowerCase()}`, true);
        }
      }
      expect(problems).toEqual([]);
    });
