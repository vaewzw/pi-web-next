const { chromium } = require('playwright');
const fs = require('fs');
const { execFileSync } = require('child_process');
const FILE='file:///root/vibecoding/pi-web-next/.data/outputs/c17b6be7-c7a0-4428-87d8-75d39447a3df/pelican-bicycle.html';
const args = process.argv.slice(2).map(Number); // x,y,w,h,cols,rows
(async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 1100, height: 900 }, deviceScaleFactor: 2 });
    await page.goto(FILE, { waitUntil: 'load' });
    await page.waitForTimeout(900);
    const box = await page.locator('#scene').boundingBox();
    const sx = box.width / 900, sy = box.height / 520;
    const [x, y, w, h] = args;
    await page.screenshot({ path: '/tmp/crop.png', clip: { x: box.x + x * sx, y: box.y + y * sy, width: w * sx, height: h * sy } });
  } finally { await browser.close(); }
  const cols = args[4] || 110, rows = args[5] || 50;
  execFileSync('ffmpeg', ['-y','-loglevel','error','-i','/tmp/crop.png','-vf',`scale=${cols}:${rows}`,'-pix_fmt','rgb24','/tmp/crop.ppm']);
  const buf = fs.readFileSync('/tmp/crop.ppm');
  let pos = 0, fields = [];
  while (fields.length < 4) {
    while (/\s/.test(String.fromCharCode(buf[pos]))) pos++;
    if (buf[pos] === 0x23) { while (buf[pos] !== 0x0a) pos++; continue; }
    let s = '';
    while (!/\s/.test(String.fromCharCode(buf[pos]))) s += String.fromCharCode(buf[pos++]);
    fields.push(s);
  }
  pos++;
  const CW = +fields[1], CH = +fields[2];
  const classify = (r, g, b) => {
    const mx = Math.max(r,g,b), mn = Math.min(r,g,b);
    let ch = '.';
    if (mx > 244 && mn > 238) ch = 'W';
    else if (b > r + 25 && b > 175) ch = '~';
    else if (r > 200 && g > 140 && b < 140 && r - b > 60) ch = 'o';
    else if (r > 165 && g < 120 && b < 125) ch = 'R';
    else if (r < 120 && g < 120 && b < 130) ch = '#';
    else if (g > r + 12 && g > b + 12) ch = 'v';
    else if (r > 205 && g > 195 && b < 205) ch = 'y';
    else if (r > 200 && g < 190 && b > 150) ch = 'p';
    else if (mx - mn < 26 && mx > 150) ch = 'n';
    else if (mx - mn < 40 && mx < 150) ch = '+';
    return ch;
  };
  let out = '';
  for (let yy = 0; yy < CH; yy++) {
    let line = '';
    for (let xx = 0; xx < CW; xx++) {
      const i = pos + (yy * CW + xx) * 3;
      line += classify(buf[i], buf[i+1], buf[i+2]);
    }
    out += line + '\n';
  }
  console.log(out);
})().catch(e => { console.error('FAIL', e.message); process.exit(1); });
