"use strict";
const ui=Object.fromEntries([...document.querySelectorAll("[id]")].map(e=>[e.id,e]));
const names={Keep:"Must keep",Review:"Review before deletion",Unknown:"Unknown",Safe:"Safe to delete"};
const categories=Object.keys(names);
const tagKey=k=>"inboxsorter3"+k.toLowerCase();
const tagName=k=>"Cleanup · "+names[k];
const count=n=>n.toLocaleString();
const statusText=s=>{ui.status.textContent=s};
const api=messenger.messages;
let account, records=[], matches=[], page=0, stopping=false, scanState="", busy=false;
const pageSize=50;
function reset(){
  records=[]; matches=[]; savedJob=null; recoveryReady=false; byKey.clear();
  ui.rows.replaceChildren(); ui.results.hidden=ui.resume.hidden=ui.endBatch.hidden=ui.progressPanel.hidden=true;
  ui.settings.hidden=false; ui.aiStatus.textContent=""; ui.search.value=ui.category.value=""; ui.aiOnly.checked=false;
}
async function settingsAction(fn){
  if(busy)return;
  busy=ui.configPanel.disabled=true;
  try{await fn();statusText("Settings saved locally. Ready to scan.")}
  catch(e){statusText("Settings unchanged. "+e.message)}
  finally{busy=ui.configPanel.disabled=false}
}
async function initialize(){
  await initConfig();
  ui.category.add(new Option("All tags",""));
  for(const k of categories)ui.category.add(new Option(names[k],k));
  const accounts=(await messenger.accounts.list(false)).filter(a=>a.rootFolder && !["rss","nntp","chat"].includes(a.type));
  for(const a of accounts)ui.account.add(new Option(a.name+" · "+a.type,a.id));
  const last=await checkpoint("jobs","lastAccount");
  ui.account.value=accounts.find(a=>a.id===last)?.id || accounts.find(a=>a.type==="imap")?.id || accounts[0]?.id || "";
  ui.configPanel.disabled=false; ui.scan.disabled=!accounts.length;
  await hint();
}
async function hint(){
  const id=ui.account.value;
  if(!id)return statusText("No mail accounts available.");
  try{
    const a=await messenger.accounts.get(id,false);
    if(busy || id!==ui.account.value)return;
    account=a;
    const j=await checkpoint("jobs",await getAccountKey());
    if(!busy && id===ui.account.value)statusText(j?.ids?.length && j.state!=="Complete" ?
      "Saved batch found. Select "+j.scopeName+" and scan to resume. "+(j.excerpt?"This batch uses excerpts.":"Sender and subject only.") :
      "Ready. No changes until you confirm tags.");
  }catch(e){statusText(e.message)}
}
async function sources(){
  const result=[];
  function walk(items,parents=[],arch=false){
    for(const f of items){
      const uses=f.specialUse||[];
      if(f.accountId!==account.id||f.isVirtual||f.isUnified||f.isTag||
        uses.some(x=>!["inbox","archives"].includes(x))||
        profile.excludeFolders.some(n=>n.trim().toLowerCase()===f.name.trim().toLowerCase())) continue;
      const path=[...parents,f.name], inbox=uses.includes("inbox")||(!parents.length && /^inbox$/i.test(f.name));
      const archive=arch||uses.includes("archives")||(!parents.length && /^archives?$/i.test(f.name));
      if(!f.isRoot)result.push({id:f.id,path:path.join(" › "),inbox,archive});
      walk(f.subFolders||[],path,archive);
    }
  }
  walk(await messenger.folders.getSubFolders(account.rootFolder.id,true));
  if(profile.scope==="both" && !result.some(f=>f.inbox||f.archive) && account.type==="none")return result;
  return result.filter(f=>profile.scope==="all" || (profile.scope!=="archives"&&f.inbox) || (profile.scope!=="inbox"&&f.archive));
}
function senderOf(author){return (author.match(/<([^<>]+@[^<>]+)>/)?.[1]||author).trim().toLowerCase()}
function signature(m){
  return JSON.stringify([m.folder?.id,m.folder?.accountId,m.headerMessageId,m.author,m.subject,+m.date,m.size,m.read,m.flagged,m.junk,m.replied,m.forwarded,[...(m.tags||[])].sort()]);
}
async function stillInSource(row){
  const m=await api.get(row.id);
  return Array.isArray(m.tags) && !m.external && !m.junk && m.folder?.accountId===account.id && m.folder.id===row.source.id && signature(m)===row.signature;
}
async function qualifies(m){
  if(!profile.allowSafe || m.read!==true || !m.headerMessageId || !m.author || !m.subject ||
    !(+m.date>0 && Date.now()-Number(m.date)>=profile.days*86400000) ||
    m.replied || m.forwarded || m.flagged || m.junk || !Array.isArray(m.tags) ||
    !/^[^@\s]+@[^@\s]+$/.test(senderOf(m.author)) || /^(re|fw|fwd)\s*:/i.test(m.subject))return false;
  try{
    const headers=await api.getHeaders(m.id);
    const h=Object.fromEntries(Object.entries(headers).map(([k,v])=>[k.toLowerCase(),v]));
    if(!/(?:https?:\/\/|mailto:)/i.test(String(h["list-unsubscribe"]||"")) || h.references || h["in-reply-to"] || h["auto-submitted"] && !/^auto-generated$/i.test(String(h["auto-submitted"])))return false;
    const attachments=await api.listAttachments(m.id);
    return Array.isArray(attachments) && !attachments.length;
  }catch{return false}
}
async function describe(m,source){
  const author=m.author||"",sender=senderOf(author),subject=m.subject||"";
  const row={id:m.id,key:m.headerMessageId,author,sender,subject,source,size:m.size,date:+m.date,signature:signature(m),tags:m.tags||[],selected:false};
  const set=(category,reason)=>Object.assign(row,{category,reason});
  if(m.flagged || m.replied || m.forwarded || row.tags.some(t=>!categories.some(k=>k!=="Keep" && tagKey(k)===t)))
    return set("Keep","Starred, replied, forwarded, personally tagged or previously kept");
  const rule=matchRule(subject.trim(),sender);
  if(!rule)return set("Unknown","No clear match");
  if(rule.label==="Safe" && !await qualifies(m))return set("Review","Promotion did not pass every low-risk check");
  return set(rule.label,rule.reason);
}
async function scan(){
  if(busy)return;
  reset(); busy=ui.configPanel.disabled=true; stopping=false; ui.stop.hidden=false;scanState="";
  beginStage("Preparing scan");
  try{
    await activateConfig(draft(),true);
    account=await messenger.accounts.get(ui.account.value,false);
    await checkpoint("jobs","lastAccount",account.id);
    const folders=await sources();
    if(!folders.length)throw Error("No matching folders. Try All eligible folders.");
    let total=0,checked=0;
    for(const [i,f] of folders.entries()){
      if(stopping)throw Error("Scan stopped.");
      advance(i,"Counting folder "+(i+1)+" of "+folders.length+" · "+f.path,true);
      try{
        const n=(await messenger.folders.getFolderInfo(f.id)).totalMessageCount;
        if(!Number.isSafeInteger(n)||n<0)throw Error();
        total+=n;
      }catch{total=null;break}
    }
    beginStage("Scanning mail",total);
    const seen=new Set();
    for(const [index,f] of folders.entries()){
      if(stopping)break;
      const folderInfo="Folder "+(index+1)+" of "+folders.length+" · "+f.path;
      advance(checked,folderInfo,true);
      statusText("Checking messages against your rules. Folder totals may change during sync.");
      let chunk=await api.list(f.id);
      while(chunk){
        for(const m of chunk.messages){
          if(stopping)break;
          advance(checked,folderInfo);
          checked++;
          if(m.external || m.junk || m.folder?.id!==f.id || m.folder.accountId!==account.id || seen.has(m.id))continue;
          seen.add(m.id); records.push(await describe(m,f));
          if(records.length%100===0){
            statusText(f.path+" · "+count(records.length)+" scanned");
            await new Promise(r=>setTimeout(r,0));
          }
        }
        advance(checked,folderInfo,true);
        if(!chunk.id)break;
        if(stopping){await api.abortList(chunk.id);break}
        chunk=await api.continueList(chunk.id);
      }
    }
    if(stopping)throw Error("Scan stopped.");
    scanState="Finished";
    statusText("Restoring saved results…");
    await restoreProgress();
    if(stopping)throw Error("Scan stopped.");
    ui.settings.hidden=true; ui.results.hidden=false;
    ui.aiLabel.textContent=profile.model+" · "+(profile.batch>200?"All eligible":profile.batch)+" per batch · "+(profile.excerpt?"Includes excerpts":"Sender and subject only");
    statusText(account.name+" · "+folders.length+" folders scanned. Preview only.");
    summarize(); filter();
  }catch(e){reset();statusText(e.message+" No mail changed.")}
  finally{endStage();ui.stop.hidden=true;busy=ui.configPanel.disabled=false}
}
function summarize(){
  ui.total.textContent=count(records.length)+" messages";
  ui.summary.replaceChildren();
  for(const k of categories){
    const card=document.createElement("div"),title=document.createElement("b");
    title.textContent=names[k];card.append(title);card.append(count(records.filter(r=>r.category===k).length));ui.summary.append(card);
  }
}
function filter(){
  const q=ui.search.value.trim().toLowerCase();
  matches=records.filter(r=>(!ui.category.value||r.category===ui.category.value)&&(!ui.aiOnly.checked||r.ai)&&
    (!q||[r.author,r.subject,r.source.path].some(t=>t.toLowerCase().includes(q))));
  page=0;render();
}
const visible=()=>matches.slice(page*pageSize,(page+1)*pageSize);
function selection(){
  const n=records.filter(r=>r.selected).length;
  ui.count.textContent=count(matches.length)+" matching · "+count(n)+" selected across all filters";
  ui.review.disabled=!n;ui.pageCheck.checked=visible().length>0 && visible().every(r=>r.selected);
  if(savedJob && !activePass)showJob();
}
function render(){
  ui.rows.replaceChildren();
  for(const r of visible()){
    const tr=ui.rows.insertRow(),check=document.createElement("input");
    check.type="checkbox";check.checked=r.selected;check.onchange=()=>{r.selected=check.checked;selection()};
    tr.insertCell().append(check);
    for(const [main,detail] of [[r.sender,r.source.path],[r.subject||"(no subject)",new Date(r.date).toLocaleDateString()],[names[r.category],r.reason]]){
      const cell=tr.insertCell(),sub=document.createElement("small");
      cell.textContent=main;sub.textContent=detail;cell.append(sub);
    }
  }
  ui.prev.disabled=!page;ui.next.disabled=(page+1)*pageSize>=matches.length;
  ui.page.textContent=(page+1)+" / "+Math.max(1,Math.ceil(matches.length/pageSize));selection();
}
function preview(){
  ui.plan.replaceChildren();ui.source.textContent=account.name;
  for(const k of categories){
    const n=records.filter(r=>r.selected&&r.category===k).length;
    if(n){const item=document.createElement("li");item.textContent=names[k]+" · "+count(n);ui.plan.append(item)}
  }
  ui.confirm.showModal();
}
async function ensureTags(rows){
  const tags=await api.tags.list();
  for(const k of categories){
    if(tags.some(t=>(t.key===tagKey(k))!==(t.tag===tagName(k))))throw Error("Tag conflict for "+names[k]+". Check Thunderbird tags.");
  }
  for(const k of new Set(rows.map(r=>r.category))){
    if(!tags.some(t=>t.key===tagKey(k)))await api.tags.create(tagKey(k),tagName(k),profile.colors[k]);
  }
}
async function apply(){
  if(busy || activePass)return;
  ui.confirm.close();busy=true;stopping=false;ui.stop.hidden=false;ui.results.inert=ui.recovery.inert=true;
  const rows=records.filter(r=>r.selected);
  let done=0,skipped=0,error="";
  beginStage("Applying tags",rows.length);
  try{
    await navigator.locks.request("inbox-sorter-classification",{ifAvailable:true},async lock=>{
      if(!lock)throw Error("Another operation is running.");
      const current=new Map((await sources()).map(f=>[f.id,f.path]));
      await ensureTags(rows);
      for(const row of rows){
        if(stopping)break;
        advance(done+skipped,count(done)+" confirmed · "+count(skipped)+" skipped · "+row.source.path);
        if(current.get(row.source.id)!==row.source.path || !await stillInSource(row)){skipped++;continue}
        if(row.category==="Safe" && (!await qualifies(await api.get(row.id)) || !await stillInSource(row))){skipped++;continue}
        if(stopping)break;
        const tags=row.tags.filter(t=>!categories.some(k=>tagKey(k)===t));
        tags.push(tagKey(row.category));
        if(tags.length!==row.tags.length || !tags.every(t=>row.tags.includes(t))){
          await api.update(row.id,{tags});
          const check=await api.get(row.id);
          if(!tags.every(t=>check.tags?.includes(t)))throw Error("Tag update unconfirmed. Check mailbox support.");
        }
        done++;
        advance(done+skipped,count(done)+" confirmed · "+count(skipped)+" skipped");
      }
    });
  }catch(e){error=e.message}
  finally{
    endStage();reset();busy=false;ui.stop.hidden=true;ui.results.inert=ui.recovery.inert=false;
    statusText((error|| (stopping?"Stopped.":"Finished."))+" "+done+" confirmed, "+skipped+" changed or skipped, "+(rows.length-done-skipped)+" unconfirmed. Rescan to verify.");
  }
}
ui.export.onclick=()=>{
  const quote=x=>{let s=String(x);if(/^[\s]*[=+@-]/.test(s))s="'"+s;return '"'+s.replaceAll('"','""')+'"'};
  const data=[["Folder","Sender","Subject","Date","Recommendation","Reason"],...matches.map(r=>[r.source.path,r.sender,r.subject,new Date(r.date).toLocaleDateString(),names[r.category],r.reason])];
  const a=document.createElement("a");a.href=URL.createObjectURL(new Blob(["\uFEFF"+data.map(r=>r.map(quote).join(",")).join("\r\n")],{type:"text/csv"}));a.download="cleanup-preview.csv";a.click();setTimeout(()=>URL.revokeObjectURL(a.href),30000);
};
ui.account.onchange=hint;ui.scan.onclick=scan;ui.stop.onclick=()=>{stopping=true;statusText("Stopping after the current operation…")};
ui.back.onclick=()=>{reset();hint()};
ui.category.onchange=ui.search.oninput=filter;
ui.prev.onclick=()=>{page--;render()};ui.next.onclick=()=>{page++;render()};
ui.choose.onclick=()=>{matches.forEach(r=>r.selected=true);render()};
ui.clear.onclick=()=>{records.forEach(r=>r.selected=false);render()};
ui.pageCheck.onchange=()=>{visible().forEach(r=>r.selected=ui.pageCheck.checked);render()};
ui.review.onclick=preview;ui.cancel.onclick=()=>ui.confirm.close();ui.apply.onclick=apply;
initialize().catch(e=>statusText("Startup failed. "+e.message));
