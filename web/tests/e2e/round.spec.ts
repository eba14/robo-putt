// The permanent, re-runnable replacement for this project's earlier
// scratch Playwright scripts (written fresh each session, then deleted).
// Drives a real full round -- title screen through all 9 holes to the
// round summary -- using real strokes (not a fast-forward debug hook),
// asserting zero console errors throughout and a correct final summary.
import { test, expect } from '@playwright/test';

test('a full round plays through all 9 holes with zero console errors', async ({ page }) => {
  test.setTimeout(20 * 60 * 1000); // a full round of real strokes genuinely takes several minutes

  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(String(err)));
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text());
  });

  await page.goto('/');
  await page.waitForTimeout(2000); // let the KUKA arm/audio finish loading
  await page.keyboard.press('Enter'); // dismiss the title screen

  const promptEl = page.locator('.hud-prompt');
  const headerEl = page.locator('.hud-header');
  const summaryEl = page.locator('#round-summary');

  const seenHeaders = new Set<string>();
  const deadline = Date.now() + 18 * 60 * 1000;

  while (Date.now() < deadline) {
    if (await summaryEl.isVisible().catch(() => false)) break;

    const prompt = (await promptEl.textContent().catch(() => '')) || '';
    seenHeaders.add(((await headerEl.textContent().catch(() => '')) || '').replace(/\s+/g, ' ').trim());

    if (prompt.includes('AIM')) {
      await page.keyboard.press('Enter'); // confirm straight-at-hole aim, no offset
      await page.waitForTimeout(120);
    } else if (prompt.includes('POWER')) {
      await page.keyboard.down('ArrowUp');
      await page.waitForTimeout(550); // a fairly strong putt
      await page.keyboard.up('ArrowUp');
      await page.keyboard.press('Enter');
      await page.waitForTimeout(120);
    } else {
      await page.waitForTimeout(250);
    }
  }

  await expect(summaryEl).toBeVisible();

  const rows = page.locator('.summary-row');
  await expect(rows).toHaveCount(9);

  // Confirm every hole's name/par actually appeared in the HUD header at
  // some point during the round -- catches a hole silently never being
  // built/reached (a teardown/advance bug), not just "9 rows exist."
  const { HOLES } = await import('../../src/coursePath');
  for (let i = 0; i < HOLES.length; i++) {
    const hole = HOLES[i];
    const matched = [...seenHeaders].some(
      (h) => h.includes(`Hole ${i + 1}/9`) && h.includes(hole.name) && h.includes(`Par ${hole.par}`),
    );
    expect(matched, `hole ${i + 1} ("${hole.name}", par ${hole.par}) never appeared correctly in the HUD header`).toBe(true);
  }

  expect(errors, `console/page errors during the round:\n${errors.join('\n')}`).toEqual([]);
});
