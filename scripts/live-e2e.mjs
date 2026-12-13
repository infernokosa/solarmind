// Opens the live judge link in a fresh phone-sized browser, runs one goal in the Agent tab and
// prints what a person would see, plus every planner request/response and any page errors.
// Usage: node scripts/live-e2e.mjs https://<server>   (token from SOLARMIND_TOKEN, never printed)
import { chromium, devices } from 'playwright';

const base = (process.argv[2] || '').replace(/\/$/, '');
const token = process.env.SOLARMIND_TOKEN || '';
const goal = process.argv[3] || 'هل لوح B بحاجة تنظيف اليوم؟';
const mask = (s) => (token ? String(s).split(token).join('<TOKEN>') : String(s));

const browser = await chromium.launch();
const ctx = await browser.newContext({ ...devices['Pixel 7'] });
const page = await ctx.newPage();
const t0 = Date.now();
const at = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;
page.on('pageerror', (e) => console.log(`[${at()}] PAGE ERROR: ${mask(e.message)}`));
page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') console.log(`[${at()}] console.${m.type()}: ${mask(m.text()).slice(0, 300)}`); });
page.on('requestfailed', (r) => console.log(`[${at()}] REQUEST FAILED: ${r.method()} ${mask(r.url()).slice(0, 120)} ${r.failure()?.errorText}`));
page.on('response', async (r) => {
  const u = r.url();
  if (!/\/v1\/plan-step|\/health/.test(u)) return;
  let body = '';
  try { body = await r.text(); } catch {}
  console.log(`[${at()}] ${r.request().method()} ${new URL(u).pathname} → ${r.status()} ${mask(body).slice(0, 600)}`);
});

await page.goto(`${base}/?planner=${encodeURIComponent(base)}&token=${encodeURIComponent(token)}`, { waitUntil: 'networkidle' });
await page.waitForTimeout(2500);
await page.getByText('Ask AI', { exact: true }).first().click();
await page.waitForTimeout(1500);
const box = page.locator('textarea').first();
await box.fill(goal);
await page.getByText('Ask / اسأل', { exact: true }).first().click();
console.log(`[${at()}] pressed Ask with goal: ${goal}`);
for (let i = 0; i < 12; i++) {
  await page.waitForTimeout(10000);
  const txt = await page.locator('body').innerText();
  const steps = txt.slice(Math.max(0, txt.indexOf('Clear'))).slice(0, 2500);
  console.log(`\n[${at()}] ---- screen (answer and steps) ----\n${mask(steps)}`);
  if (!(await page.getByText('Working…').count())) break;
}
// open the folded steps so the full agent trace is printed
const fold = page.getByText(/How it got there/).first();
if (await fold.count()) {
  const t = await page.locator('body').innerText();
  if (!/TOOL/.test(t)) await fold.click();
  await page.waitForTimeout(500);
  const t2 = await page.locator('body').innerText();
  console.log(`\n---- steps ----\n${mask(t2.slice(t2.indexOf('How it got there')).slice(0, 2500))}`);
}
const tabBox = await page.getByText('Settings', { exact: true }).last().boundingBox();
console.log(`\ntab bar: Settings tab at y=${tabBox ? Math.round(tabBox.y) : 'missing'} of viewport height ${page.viewportSize().height}`);
await page.screenshot({ path: 'live-e2e.png', fullPage: true });
console.log(`\nscreenshot: live-e2e.png`);
await browser.close();
