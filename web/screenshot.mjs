import { chromium } from 'playwright';

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });

const errors = [];
page.on('pageerror', (err) => errors.push(String(err)));
page.on('console', (msg) => {
  console.log(`[console.${msg.type()}]`, msg.text());
  if (msg.type() === 'error') errors.push(msg.text());
});

/** Polls the HUD prompt text instead of a fixed wait -- confirmed
 * directly (not assumed) that a fixed-wait margin here gets flaky over
 * time as more state (audio loading, more phases) gets added between the
 * title screen and aim actually going live; reading the prompt itself is
 * exact regardless of how long the intro card/anything else in front of
 * it takes. */
async function waitForPromptContaining(text, timeoutMs) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const prompt = await page.locator('.hud-prompt').textContent().catch(() => '');
    if (prompt && prompt.includes(text)) return true;
    await page.waitForTimeout(100);
  }
  return false;
}

await page.goto('http://localhost:5173/', { waitUntil: 'load' });
await page.waitForTimeout(2500); // let the arm finish loading + a few render frames settle

await page.screenshot({ path: 'screenshot.png' });

if (process.argv.includes('--putt')) {
  // M7: a title screen now gates everything -- dismiss it, then wait for
  // the aim prompt to actually appear (clears both the title screen and
  // the per-hole intro card) rather than guessing a fixed margin for both.
  await page.keyboard.press('Enter');
  const gotAim = await waitForPromptContaining('AIM', 6000);
  console.log('reached aim phase:', gotAim);

  // M4's real controls: Enter/Space confirms aim (as-is, straight at the
  // hole by default), then confirms power -- hold Up first for something
  // more than a bare-minimum tap.
  await page.keyboard.press('Enter');
  const gotPower = await waitForPromptContaining('POWER', 2000);
  console.log('reached power phase:', gotPower);
  await page.keyboard.down('ArrowUp');
  await page.waitForTimeout(700);
  await page.keyboard.up('ArrowUp');
  await page.keyboard.press('Enter');

  await page.waitForTimeout(500);
  await page.screenshot({ path: 'screenshot-putt-mid.png' });
  await page.waitForTimeout(9000); // settling now has a bounded-but-real wait -- see input.ts's SETTLE_TIMEOUT
  await page.screenshot({ path: 'screenshot-putt-end.png' });
  const prompt = await page.locator('.hud-prompt').textContent();
  console.log('final HUD prompt:', prompt);
}

if (errors.length) {
  console.log('--- console/page errors ---');
  for (const e of errors) console.log(e);
} else {
  console.log('no console/page errors');
}

const statusText = await page.locator('#status').textContent().catch(() => null);
console.log('status element text:', statusText);

await browser.close();
