import { chromium } from 'playwright';
const file = process.argv[2];
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1200, height: 760 }, deviceScaleFactor: 2 });
await page.addInitScript(() => {
  const cbs = [];
  window.requestAnimationFrame = (cb) => { cbs.push(cb); return cbs.length; };
  window.__step = (t) => { cbs.splice(0, cbs.length).forEach(cb => cb(t)); };
});
const errs = [];
page.on('pageerror', e => errs.push(String(e)));
await page.goto('file://' + file, { waitUntil: 'load' });
await page.waitForTimeout(250);

const report = await page.evaluate(() => {
  const out = { nan: [], legChecks: [], bbox: {}, overlaps: [] };
  const ids = ['wheel-rear','wheel-front','leg-near','leg-far','pedal-near','pedal-far',
               'foot-near','foot-far','pelican','neck-group','head-group','pouch',
               'scarf-a','scarf-b','crank-near','crank-far','frame','frame-o'];

  const parsePts = (d) => d.trim().split(/\s*[MLml]\s*/).filter(Boolean).map(s => s.trim().split(/[\s,]+/).map(Number));

  for (const t of [0, 200, 400, 620, 800, 1000, 1240, 1500, 1860, 2100, 2400]) {
    window.__step(t);
    // NaN 扫描：全文档所有属性
    if (t === 0) {
      document.querySelectorAll('*').forEach(n => {
        for (const a of n.attributes) {
          if (/NaN|Infinity|undefined/.test(a.value))
            out.nan.push(n.tagName + '#' + (n.id||'') + '[' + a.name + ']=' + a.value);
        }
      });
    }
    const legNear = document.getElementById('leg-near').getAttribute('d');
    const pedNear = document.getElementById('pedal-near').getAttribute('transform');
    const pts = parsePts(legNear);
    const ped = pedNear.match(/translate\(([-\d.]+) ([-\d.]+)\)/).slice(1).map(Number);
    const knee = pts[1], ankle = pts[2];
    out.legChecks.push({
      t,
      ankleErr: +Math.hypot(ankle[0]-ped[0], ankle[1]-ped[1]).toFixed(3),
      kneeIsForward: knee[0] > pts[0][0],           // 膝盖在髋前方
      kneeAboveAnkle: knee[1] < ankle[1],           // 膝盖高于脚踝
      kneeAngle: +(Math.acos(Math.max(-1,Math.min(1,
        ((pts[0][0]-knee[0])*(ankle[0]-knee[0]) + (pts[0][1]-knee[1])*(ankle[1]-knee[1])) /
        (Math.hypot(pts[0][0]-knee[0], pts[0][1]-knee[1]) * Math.hypot(ankle[0]-knee[0], ankle[1]-knee[1]))
      ))) * 180 / Math.PI).toFixed(1)
    });
  }

  // 关键元素包围盒（viewBox 0 0 900 560）
  for (const id of ids) {
    const b = document.getElementById(id).getBBox();
    out.bbox[id] = { x: +b.x.toFixed(1), y: +b.y.toFixed(1), w: +b.width.toFixed(1), h: +b.height.toFixed(1),
                     r: +(b.x+b.width).toFixed(1), b: +(b.y+b.height).toFixed(1) };
  }
  // 身体与车轮是否穿插
  const body = document.getElementById('pelican').getBBox();
  for (const [name, cx, cy, r] of [['rear',300,392,62],['front',560,392,62]]) {
    const nx = Math.max(body.x, Math.min(cx, body.x+body.width));
    const ny = Math.max(body.y, Math.min(cy, body.y+body.height));
    const dist = Math.hypot(cx-nx, cy-ny);
    out.overlaps.push({ wheel: name, gap: +(dist - r).toFixed(1), intersects: dist < r });
  }
  return out;
});

console.log('pageerrors:', errs.length ? errs : 'none');
console.log('NaN/undefined 属性:', report.nan.length ? report.nan : 'none');
console.log('\n腿部 IK 校验 (ankleErr 应为 0, 膝盖应前伸且高于脚踝):');
console.table(report.legChecks.map(r => ({ t: r.t, ankleErr: r.ankleErr, 膝盖前伸: r.kneeIsForward, 膝高于踝: r.kneeAboveAnkle, 膝角: r.kneeAngle })));
console.log('\n包围盒:');
console.table(report.bbox);
console.log('\n身体 vs 车轮:');
console.table(report.overlaps);
await browser.close();
