import { chromium } from 'playwright';
const file = process.argv[2];
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1200, height: 760 }, deviceScaleFactor: 2 });
await page.addInitScript(() => {
  const cbs = [];
  window.requestAnimationFrame = (cb) => { cbs.push(cb); return cbs.length; };
  window.__step = (t) => { cbs.splice(0, cbs.length).forEach(cb => cb(t)); };
});
await page.goto('file://' + file, { waitUntil: 'load' });
await page.waitForTimeout(250);
await page.evaluate(() => window.__step(620));

const res = await page.evaluate(() => {
  const svg = document.querySelector('svg');
  const pt = svg.createSVGPoint();
  const toClient = (x, y) => {
    pt.x = x; pt.y = y;
    const p = pt.matrixTransform(svg.getScreenCTM());
    return { x: p.x, y: p.y };
  };
  const probe = (label, x, y, expect) => {
    const c = toClient(x, y);
    const el = document.elementFromPoint(c.x, c.y);
    // 向上找带 id 的祖先
    let n = el, chain = [];
    while (n && n !== svg) { chain.push((n.id ? '#' + n.id : n.tagName.toLowerCase())); n = n.parentElement; }
    return { 探测点: label, 坐标: x + ',' + y, 命中: chain.slice(0, 4).join(' < '), 期望: expect };
  };
  return [
    probe('头顶/眼睛',   470, 148, '头部在身体之上'),
    probe('上喙',        545, 160, '喙可见'),
    probe('喉囊',        545, 205, '喉囊可见'),
    probe('身体',        340, 255, '身体可见'),
    probe('翅膀',        490, 232, '翅膀在身体之上'),
    probe('车把握把',    562, 249, '翅膀末端压住车把'),
    probe('近侧大腿',    392, 330, '近侧腿在车架之上'),
    probe('车架下管',    470, 345, '车架可见'),
    probe('后轮轮圈',    300, 331, '轮圈可见'),
    probe('牙盘',        432, 400, '牙盘可见'),
    probe('路面',        700, 500, '路面可见'),
    probe('远山',        120, 400, '山丘可见'),
  ];
});
console.table(res);
await browser.close();
