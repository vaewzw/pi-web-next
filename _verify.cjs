const {chromium}=require('playwright');
(async()=>{
  const b=await chromium.launch();
  const p=await b.newPage({viewport:{width:1060,height:760}});
  const errs=[];
  p.on('pageerror',e=>errs.push('pageerror: '+e.message));
  p.on('console',m=>{ if(m.type()==='error') errs.push('console: '+m.text()); });
  await p.goto('file:///root/vibecoding/.data/outputs/092fd480-66ff-4f14-bc0d-214030181356/pelican-bicycle.html');
  await p.waitForTimeout(500);
  console.log("page errors:", errs.length?errs:"none");

  const res = await p.evaluate(()=>{
    const svg=document.querySelector('svg');
    const nearPedal=document.querySelector('[style*="457px 362px"] rect');
    const farPedal =document.querySelector('[style*="413px 362px"] rect');
    const nearFoot =document.querySelector('path[fill="#ffbc57"]');
    const farFoot  =document.querySelector('path[fill="#d99a4a"]');
    const out=[];
    const pt=(el,x,y)=>{const m=el.getCTM(),s=svg.getScreenCTM();
      // map element-local (x,y) -> svg root user space
      const P=svg.createSVGPoint(); P.x=x;P.y=y;
      const q=P.matrixTransform(m); return [q.x,q.y];};
    const ctr=(el)=>{const bb=el.getBBox();return [bb.x+bb.width/2, bb.y+bb.height/2];};
    for(const t of [0,175,350,525,700,875,1050,1225]){
      svg.pauseAnimations(); svg.setCurrentTime(t/1000);
      document.querySelectorAll('*').forEach(el=>{ if(el.getAnimations) el.getAnimations().forEach(a=>{a.pause();a.currentTime=t;}); });
      const fp=pt(nearFoot,415,391), pp=pt(nearPedal,...ctr(nearPedal));
      const fp2=pt(farFoot,415,391), pp2=pt(farPedal,...ctr(farPedal));
      // pedal horizontality: transform two corners of the rect
      const pa=pt(nearPedal,445,355), pb=pt(nearPedal,469,355);
      out.push({t,
        nearGap:+Math.hypot(fp[0]-pp[0],fp[1]-pp[1]).toFixed(1),
        farGap:+Math.hypot(fp2[0]-pp2[0],fp2[1]-pp2[1]).toFixed(1),
        pedalTilt:+Math.atan2(pb[1]-pa[1],pb[0]-pa[0]).toFixed(2),
        nearFoot:[+fp[0].toFixed(0),+fp[1].toFixed(0)],
        nearPedal:[+pp[0].toFixed(0),+pp[1].toFixed(0)]});
    }
    return out;
  });
  console.table(res);
  await b.close();
})();
