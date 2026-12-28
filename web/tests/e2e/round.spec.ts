// The permanent, re-runnable replacement for this project's earlier
// scratch Playwright scripts (written fresh each session, then deleted).
// Drives a real full round -- title screen through all 9 holes to the
// round summary -- using real strokes (not a fast-forward debug hook),
// asserting zero console errors throughout and a correct final summary.
import { test, expect } from '@playwright/test';

test('a full round plays through all 9 holes with zero console errors', async ({ page }) => {
  // Direct, confirmed finding (not guessed): this test always confirms the
  // default straight aim with zero steering, by design, for a stable,
  // deterministic run -- on a hole with a real bend that reliably never
  // sinks the ball, burning through the full MAX_STROKES (10) before the
  // game gives up and advances. A diagnostic run (logging every header/
  // prompt change in real time) confirmed the game itself is NOT stuck --
  // strokes climb steadily, MAX_STROKES give-up fires and advances holes
  // correctly, zero console errors throughout -- this budget was just
  // calibrated against an earlier, easier roster where most holes sank in
  // a stroke or two even without steering. The roster-wide difficulty
  // pass (more real bends, by direct user request after "too easy")
  // means most holes now hit the full 10-stroke give-up path every time,
  // which this test's own timing has to budget for honestly rather than
  // assume away.
  // The precision/steadiness meter's own timeout (input.ts's
  // PRECISION_TIMEOUT) was raised 2.6->20s per direct user request --
  // riding that full timeout on every single stroke here (this test
  // never used to press anything during it) would make an already-long
  // test take dramatically longer for no real coverage benefit, so this
  // test presses Enter/Space during that phase too now (see the loop
  // below), same as a real player actually would, instead of assuming
  // the old short timeout stays small forever. Kept at 34 min anyway,
  // not reverted back down -- real added overhead still exists (the
  // precision bar's own brief result-hold beat, plus whatever a
  // genuinely late lock costs before the loop below's own timeout path
  // even fires), and headroom here is cheap compared to another 18-
  // minute-hang-style surprise.
  test.setTimeout(34 * 60 * 1000);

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
  const precisionBarEl = page.locator('.hud-precision-bar');

  const seenHeaders = new Set<string>();
  // See this test's own setTimeout comment -- raised alongside it for the
  // same reason, with real headroom below the 28-minute outer timeout so
  // the summary-visible assertion below still gets its own few seconds to
  // run after this loop exits normally rather than via the outer timeout.
  const deadline = Date.now() + 32 * 60 * 1000;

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
    } else if (await precisionBarEl.isVisible().catch(() => false)) {
      // The precision/steadiness meter (input.ts's 'precision' phase) --
      // has no `.hud-prompt` text of its own (see enterPrecision's own
      // clearPrompt call), so this checks the meter's own visibility
      // instead. A real player would actually try to time this; this
      // test doesn't care where the needle lands (deviation is still a
      // real, legitimate outcome either way, not a failure condition) --
      // it just needs to press promptly instead of riding
      // PRECISION_TIMEOUT's own much longer fallback on every stroke.
      await page.waitForTimeout(150);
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
