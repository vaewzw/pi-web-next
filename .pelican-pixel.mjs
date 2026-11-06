import { chromium } from 'playwright';
import { readFileSync } from 'node:fs';
import { decodePNG, pixel } from './.pngread.mjs';

const file = process.argv[2];
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 900, height: 560 }, deviceScaleFactor: 1 });
await page.addInitScript(() => {
  const cbs = [];
  window.requestAnimationFrame = (cb) => { cbs.push(cb); return cbs.length; };
  window.__step = (t) => { cbs.splice(0, cbs.length).forEach(cb => cb(t)); };
});
const errs = []; page.on('pageerror', e => errs.push(String(e)));
await page.goto('file://' + file, { waitUntil: 'load' });
await page.waitForTimeout(250);
await page.evaluate(() => { window.__step(0); window.__step(620); });

// 冻结 CSS 动画，避免截图时机影响取样
await page.addStyleTag({ content: '*{animation-play-state:paused !important}' });
await page.waitForTimeout(120);

const svg = await page.$('svg');
await svg.screenshot({ path: '/tmp/pelican-shots/svg-620.png' });
await browser.close();

const img = decodePNG(readFileSync('/tmp/pelican-shots/svg-620.png'));
const k = img.width / 900;
console.log(`截图 ${img.width}x${img.height}, 通道 ${img.channels}, 缩放 ${k.toFixed(4)}`);
const probe = (部位, x, y, 期望) => {
  const p = pixel(img, Math.round(x*k), Math.round(y*k));
  return { 部位, 坐标: `${x},${y}`, 期望, 实际: p.hex };
};
console.table([
  probe('太阳中心', 130, 110, '亮黄'),
  probe('天空', 60, 260, '蓝'),
  probe('云', 186, 88, '白'),
  probe('远山', 382, 340, '浅绿'),
  probe('近山', 480, 400, '中绿'),
  probe('路面', 700, 500, '灰'),
  probe('鹈鹕头', 466, 148, '近白'),
  probe('上喙(中段)', 545, 152, '橙'),
  probe('上喙(近尖)', 585, 170, '橙'),
  probe('喉囊', 545, 205, '浅橙'),
  probe('鹈鹕身体', 335, 250, '近白'),
  probe('围巾', 340, 172, '玫红'),
  probe('后轮胎', 300, 331, '深灰'),
  probe('车架', 390, 330, '红'),
  probe('翅膀', 490, 232, '近白'),
  probe('尾羽', 250, 205, '近白'),
  probe('近侧腿(大腿)', 392, 309, '橙黄'),
  probe('牙盘', 432, 385, '灰白'),
  probe('草地树冠', 70, 380, '深绿'),
]);
console.log('pageerrors:', errs.length ? errs : 'none');
