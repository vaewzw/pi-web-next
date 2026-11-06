import { chromium } from 'playwright';
const file = process.argv[2];
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1200, height: 760 }, deviceScaleFactor: 2 });
await page.addInitScript(() => {
  const cbs = [];
  window.requestAnimationFrame = (cb) => { cbs.push(cb); return cbs.length; };
  window.__step = (t) => { cbs.splice(0, cbs.length).forEach(cb => cb(t)); };
});
const errs = []; page.on('pageerror', e => errs.push(String(e)));
await page.goto('file://' + file, { waitUntil: 'load' });
await page.waitForTimeout(250);

const r = await page.evaluate(() => {
  const out = {};
  // 1) 太阳射线径向一致性
  const d = document.querySelector('.sun-rays path').getAttribute('d');
  const rays = d.trim().split(/\s*M\s*/).filter(Boolean).map(s => {
    const n = s.trim().split(/\s*L\s*/).map(p => p.trim().split(/\s+/).map(Number));
    return n;
  });
  out.rays = rays.map(([a, b]) => {
    const ang = (p) => Math.atan2(p[1]-110, p[0]-130) * 180 / Math.PI;
    const rad = (p) => Math.hypot(p[0]-130, p[1]-110);
    return { r_in: +rad(a).toFixed(2), r_out: +rad(b).toFixed(2),
             ang_in: +ang(a).toFixed(2), ang_out: +ang(b).toFixed(2),
             dAng: +Math.abs(ang(a)-ang(b)).toFixed(3) };
  });

  // 2) 树根是否被路面(y=432)切掉
  out.trees = [...document.querySelectorAll('#hillsNearUnit > g[transform]')].map((u, i) => {
    const g = u;
    const m = g.getAttribute('transform').match(/translate\(([-\d.]+) ([-\d.]+)\) scale\(([\d.]+)\)/);
    const [, x, y, s] = m.map(Number);
    const b = g.getBBox();
    return { i, x, y, scale: s, 树根底: +(y + 2*s).toFixed(1), 被路面切: (y + 2*s) > 432, bbox底: +(b.y+b.height).toFixed(1) };
  });

  // 3) 图层顺序：暖雾必须在近山之前
  const kids = [...document.querySelector('svg').children].map(n => n.tagName + (n.getAttribute('class')||'') + (n.getAttribute('fill')||''));
  const iHaze = kids.findIndex(k => k.includes('hazeGrad'));
  const iNear = kids.findIndex(k => k.includes('hills-near'));
  out.图层顺序 = { 暖雾索引: iHaze, 近山索引: iNear, 正确: iHaze < iNear, 序列: kids };

  // 4) 牙盘 vs 远侧脚踏 遮挡面积
  const ring = document.querySelector('#rider > g:nth-of-type(4)') ;
  return out;
});
console.log('pageerrors:', errs.length ? errs : 'none');
console.log('\n太阳射线 (r_in 应恒为 66, r_out 恒为 88, dAng 应恒为 0):');
console.table(r.rays);
console.log('\n树根 vs 路面 y=432:');
console.table(r.trees);
console.log('\n图层顺序:', { 暖雾索引: r.图层顺序.暖雾索引, 近山索引: r.图层顺序.近山索引, 正确: r.图层顺序.正确 });
await browser.close();
