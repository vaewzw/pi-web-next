const {chromium}=require('playwright');
(async()=>{
  const b=await chromium.launch();
  const p=await b.newPage({viewport:{width:1060,height:760},deviceScaleFactor:1.6});
  await p.goto('file:///root/vibecoding/.data/outputs/092fd480-66ff-4f14-bc0d-214030181356/pelican-bicycle.html');
  await p.waitForTimeout(600);
  const times=[0,350,700,1050];
  for(const t of times){
    await p.evaluate((t)=>{
      document.querySelectorAll('*').forEach(el=>{
        if(el.getAnimations) el.getAnimations().forEach(a=>{a.pause(); a.currentTime=t;});
      });
      const s=document.querySelector('svg');
      s.pauseAnimations(); s.setCurrentTime(t/1000);
    }, t);
    await p.waitForTimeout(120);
    const svg=await p.$('svg');
    await svg.screenshot({path:`/tmp/frame_${t}.png`});
  }
  await b.close(); console.log('ok');
})();
