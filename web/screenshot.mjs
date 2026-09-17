import { chromium } from 'playwright';

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });

const errors = [];
page.on('pageerror', (err) => errors.push(String(err)));
page.on('console', (msg) => {
  console.log(`[console.${msg.type()}]`, msg.text());
  if (msg.type() === 'error') errors.push(msg.text());
});

await page.goto('http://localhost:5173/', { waitUntil: 'load' });
await page.waitForTimeout(2500); // let the arm finish loading + a few render frames settle

await page.screenshot({ path: 'screenshot.png' });

if (process.argv.includes('--putt')) {
  // M4's real controls: Enter/Space confirms aim (as-is, straight at the
  // hole by default), then confirms power -- hold Up first for something
  // more than a bare-minimum tap.
  await page.keyboard.press('Enter');
  await page.waitForTimeout(150);
  await page.keyboard.down('ArrowUp');
  await page.waitForTimeout(700);
  await page.keyboard.up('ArrowUp');
  await page.keyboard.press('Enter');

  await page.waitForTimeout(500);
  await page.screenshot({ path: 'screenshot-putt-mid.png' });
  await page.waitForTimeout(6000);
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
