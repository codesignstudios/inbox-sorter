"use strict";
let tracking=null;
function duration(seconds){
  const s=Math.max(0,Math.round(seconds));
  return (s>=3600?Math.floor(s/3600)+"h ":"")+(s>=60?Math.floor(s/60)%60+"m ":"")+s%60+"s";
}
function beginStage(title,total=null,initial=0){
  clearInterval(tracking?.timer);
  tracking={title,total,initial,done:initial,started:Date.now(),last:Date.now(),info:"",paint:0};
  ui.live.hidden=false;
  ui.stage.textContent=title;
  ui.work.setAttribute("aria-label",title);
  tracking.timer=setInterval(paintStage,1000);
  paintStage();
  ui.live.scrollIntoView({block:"nearest"});
}
function advance(done,info="",force=false){
  if(!tracking)return;
  if(done!==tracking.done)tracking.last=Date.now();
  tracking.done=done;tracking.info=info;
  if(force||Date.now()-tracking.paint>125||done===tracking.total)paintStage();
}
function paintStage(){
  if(!tracking)return;
  const t=tracking,now=Date.now(),elapsed=(now-t.started)/1000,n=t.done-t.initial;
  t.paint=now;
  const known=t.total>0 && t.done<=t.total;
  if(known){ui.work.max=t.total;ui.work.value=t.done}
  else ui.work.removeAttribute("value");
  const percent=known?Math.floor(100*t.done/t.total)+"%":"";
  ui.done.textContent=count(t.done)+(known?" / "+count(t.total)+" · "+percent:" processed");
  const stats=[duration(elapsed)+" elapsed"];
  if(elapsed>=1 && n>0){
    const rate=n/elapsed;
    stats.push(rate>=1?rate.toFixed(1)+" / sec":(60*rate).toFixed(1)+" / min");
    if(known && n>=2 && t.total>t.done)stats.push("About "+duration((t.total-t.done)/rate)+" left in this stage");
  }
  if(now-t.last>=15000)stats.push("Waiting · "+duration((now-t.last)/1000)+" since last advance");
  ui.metrics.textContent=stats.join(" · ");
  ui.activity.textContent=t.info;
  document.title=(percent?percent+" · ":"")+t.title+" | Inbox Sorter";
}
function endStage(){
  clearInterval(tracking?.timer);tracking=null;ui.live.hidden=true;
  document.title="Inbox Sorter";
}
