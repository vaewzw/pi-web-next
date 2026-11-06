import { chromium } from 'playwright';
const file = process.argv[2];
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 900, height: 560 }, deviceScaleFactor: 1 });
await page.addInitScript(() => {
  const cbs = [];
  window.requestAnimationFrame = (cb) => { cbs.push(cb); return cbs.length; };
  window.__step = (t) => { cbs.splice(0, cbs.length).forEach(cb => cb(t)); };
});
await page.goto('file://' + file, { waitUntil: 'load' });
await page.waitForTimeout(250);
await page.evaluate(() => { window.__step(0); window.__step(620); });   // 先归零，再取 t=620

const r = await page.evaluate(() => {
  const svg = document.querySelector('svg');
  const P = (x, y) => { const p = svg.createSVGPoint(); p.x = x; p.y = y; return p; };
  const hit = (el, x, y) => el.isPointInFill(P(x,y)) || el.isPointInStroke(P(x,y));
  const span = (el, xs, y0, y1) => xs.map(x => {
    let top = null, bot = null;
    for (let y = y0; y <= y1; y += 0.5) if (hit(el, x, y)) { if (top === null) top = y; bot = y; }
    return { x, 顶: top, 底: bot, 厚度: (top!==null&&bot!==null) ? +(bot-top).toFixed(1) : 0 };
  });

  const head = document.getElementById('head-group');
  const paths = [...head.querySelectorAll('path')];
  const beak  = paths.find(p => p.getAttribute('d').startsWith('M 484 138'));
  const pouch = document.getElementById('pouch');
  const tail  = document.querySelector('#pelican > path');
  const legNear = document.getElementById('leg-near');

  // 逐层覆盖：喙应压在喉囊之上
  const order = paths.map((p,i) => ({ i, id: p.id || '(无)', d: p.getAttribute('d').slice(0,14) }));

  return {
    order,
    beakSpan:  span(beak,  [490,510,530,545,560,575,590,600], 120, 200),
    pouchSpan: span(pouch, [500,520,545,570,590], 150, 240),
    tailBBox: (b => ({x:+b.x.toFixed(1),y:+b.y.toFixed(1),w:+b.width.toFixed(1),h:+b.height.toFixed(1)}))(tail.getBBox()),
    tailHit: [[250,205],[255,210],[260,200],[265,205],[270,210],[262,215],[275,200],[258,195],[245,198],[268,196]]
      .map(([x,y]) => ({ 点: x+','+y, 命中: hit(tail,x,y) })),
    legD: legNear.getAttribute('d'),
  };
});
console.log('head-group 内 path 顺序:'); console.table(r.order);
console.log('\n上喙垂直跨度:'); console.table(r.beakSpan);
console.log('\n喉囊垂直跨度:'); console.table(r.pouchSpan);
console.log('\n尾羽 bbox:', r.tailBBox); console.table(r.tailHit);
console.log('\n近侧腿 d =', r.legD);
await browser.close();
