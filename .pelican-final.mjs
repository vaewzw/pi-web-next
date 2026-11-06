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

const geo = await page.evaluate(() => {
  const svg = document.querySelector('svg');
  const P = (x,y) => { const p = svg.createSVGPoint(); p.x=x; p.y=y; return p; };
  const hit = (el,x,y) => el.isPointInFill(P(x,y)) || el.isPointInStroke(P(x,y));
  const span = (el, xs, y0, y1) => xs.map(x => {
    let top=null,bot=null;
    for (let y=y0;y<=y1;y+=0.5) if (hit(el,x,y)) { if(top===null) top=y; bot=y; }
    return { x, 顶: top, 底: bot, 厚度: (top!==null&&bot!==null)?+(bot-top).toFixed(1):0 };
  });
  const paths = [...document.getElementById('head-group').querySelectorAll('path')];
  const beak = paths.find(p => p.getAttribute('d').startsWith('M 484 134'));
  const pouch = document.getElementById('pouch');
  const eyes = [...document.getElementById('head-group').querySelectorAll('circle')];
  const pupil = eyes[eyes.length-2];
  const px = +pupil.getAttribute('cx'), py = +pupil.getAttribute('cy'), pr = +pupil.getAttribute('r');
  // 瞳孔是否被喙盖住（喙在上层绘制，所以只要喙覆盖瞳孔中心就算遮挡）
  const eyeCovered = hit(beak, px, py);
  // 喉囊顶边与喙底边的缝隙
  const seam = [500,520,540,560,580,595].map(x => {
    let beakBot=null, pouchTop=null;
    for (let y=120;y<=200;y+=0.5) if (hit(beak,x,y)) beakBot=y;
    for (let y=150;y<=240;y+=0.5) if (hit(pouch,x,y)) { pouchTop=y; break; }
    return { x, 喙底: beakBot, 囊顶: pouchTop, 缝隙: (beakBot!==null&&pouchTop!==null)?+(pouchTop-beakBot).toFixed(1):null };
  });
  return { beakSpan: span(beak,[490,510,530,545,560,575,590,600,606],120,200),
           pupil:{x:px,y:py,r:pr}, eyeCovered, seam };
});
console.log('上喙垂直跨度 (厚度应全程 >= 12px):'); console.table(geo.beakSpan);
console.log('\n瞳孔中心', geo.pupil, '被喙覆盖:', geo.eyeCovered);
console.log('\n喙底 / 喉囊顶 缝隙 (<=4px 即视觉闭合):'); console.table(geo.seam);

await page.addStyleTag({ content: '*{animation-play-state:paused !important}' });
await page.waitForTimeout(120);
const svgEl = await page.$('svg');
await svgEl.screenshot({ path: '/tmp/pelican-shots/final.png' });
await browser.close();

const img = decodePNG(readFileSync('/tmp/pelican-shots/final.png'));
const k = img.width/900;
const probe = (部位,x,y,期望) => ({ 部位, 坐标:`${x},${y}`, 期望, 实际: pixel(img, Math.round(x*k), Math.round(y*k)).hex });
console.log('\n像素采样:'); console.table([
  probe('喙基', 495, 150, '橙'), probe('喙中', 545, 150, '橙'), probe('喙尖', 600, 165, '橙'),
  probe('喉囊', 545, 205, '浅橙'), probe('瞳孔', 473, 140, '深色'),
  probe('头顶', 466, 130, '近白'), probe('身体', 335, 250, '近白'),
  probe('围巾', 350, 158, '玫红'), probe('车架', 390, 330, '红'),
  probe('近腿', 392, 309, '橙黄'), probe('尾羽', 250, 205, '近白'),
]);
console.log('pageerrors:', errs.length ? errs : 'none');
