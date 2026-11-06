import { chromium } from 'playwright';

const file = process.argv[2];
const outDir = process.argv[3];
const times = [0, 310, 620, 930, 1240, 1860];

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1200, height: 760 }, deviceScaleFactor: 2 });

// 虚拟时钟：接管 rAF，让每帧时间可控
await page.addInitScript(() => {
  window.__vt = 0;
  const cbs = [];
  window.requestAnimationFrame = (cb) => { cbs.push(cb); return cbs.length; };
  window.cancelAnimationFrame = () => {};
  window.__step = (t) => { window.__vt = t; const q = cbs.splice(0, cbs.length); q.forEach(cb => cb(t)); };
});

await page.goto('file://' + file, { waitUntil: 'load' });
await page.waitForTimeout(300);

for (const t of times) {
  await page.evaluate((tt) => window.__step(tt), t);
  await page.waitForTimeout(60);
  await page.screenshot({ path: `${outDir}/t${String(t).padStart(4,'0')}.png` });
}

// 控制台错误检查
const errs = [];
page.on('pageerror', e => errs.push(String(e)));
console.log('errors:', errs.length ? errs : 'none');
await browser.close();
