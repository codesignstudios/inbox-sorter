"use strict";

// Every request is to the installed local model. Never follow HTTP redirects.

const localOrigin = "http://127.0.0.1:11434";
const allowedLabels = ["Keep","Review","Unknown"];
let activePass;

async function requestLocal(path, signal, body) {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  signal.throwIfAborted();
  signal.addEventListener("abort", cancel, {once:true});
  const timeout = setTimeout(cancel, body ? 120000 : 8000);
  try {
    const response = await fetch(localOrigin + path, {
      method: body ? "POST" : "GET", credentials:"omit", redirect:"error",
      cache:"no-store", referrerPolicy:"no-referrer", signal:controller.signal,
      headers: body ? {"Content-Type":"application/json"} : {},
      body: body ? JSON.stringify(body) : undefined
    });
    if (!response.ok) throw Error("Ollama returned HTTP " + response.status + ". Check the model and local access.");
    return await response.json();
  } catch (error) {
    if (signal.aborted) throw Error("Stopped by user.");
    if (controller.signal.aborted) throw Error("Ollama timed out. Check the local service and model.");
    if (error instanceof TypeError) throw Error("Cannot reach Ollama. Check that it is running and that Thunderbird allows access to 127.0.0.1.");
    throw error;
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort",cancel);
  }
}

async function checkModel(signal) {
  const data = await requestLocal("/api/tags",signal);
  const match = data.models?.find(m => m.name === profile.model || m.model === profile.model);
  if (!match || match.remote_host || match.remote_model) throw Error("Install the local model with ollama pull " + profile.model + ".");
}

function cleanText(text, limit) {
  return text.replace(/https?:\/\/\S+/gi,"[link]").replace(/\b\d{5,}\b/g,"[number]")
    .replace(/\s+/g," ").trim().slice(0,limit);
}

async function excerptFor(id) {
  const parts = await messenger.messages.listInlineTextParts(id);
  const plain = parts.find(p => p.contentType === "text/plain" && p.content?.trim());
  if (plain) return cleanText(plain.content,1000);
  const html = parts.find(p => p.contentType === "text/html" && p.content);
  if (!html) return "";
  // Treat HTML as a string. Never render messages or load embedded resources.
  return cleanText(html.content.slice(0,150000).replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi," ")
    .replace(/<[^>]*>/g," ").replace(/&nbsp;|&#160;/gi," ").replace(/&amp;/gi,"&"),1000);
}

async function modelSuggestion(row, excerpt, signal) {
  const body = {
    model: profile.model, stream:false, think:false, system:systemPrompt(),
    prompt:JSON.stringify({sender:row.sender.slice(0,200),subject:cleanText(row.subject,300),excerpt}),
    options:{temperature:0,num_ctx:2048,num_predict:96,num_thread:profile.threads,num_batch:64},
    format:{type:"object",required:["category","reason"],additionalProperties:false,
      properties:{category:{type:"string",enum:allowedLabels},reason:{type:"string"}}}
  };
  const answer = await requestLocal("/api/generate",signal,body);
  let value;
  try { value = JSON.parse(answer.response); } catch { return null; }
  if (!allowedLabels.includes(value?.category) || typeof value.reason !== "string") return null;
  return {category:value.category,reason:"Local AI · " + cleanText(value.reason,140)};
}

function eligible(row,excerpt) {
  return !row.duplicate && row.category === "Unknown" && !row.selected &&
    (!row.ai || (excerpt && !row.savedModes?.[1]));
}

function interruptible(task,signal,timeoutMs=30000) {
  return new Promise((resolve,reject) => {
    const abort = () => reject(Error("Interrupted"));
    const timer = setTimeout(() => reject(Error("Thunderbird timed out. Sync mail and resume.")),timeoutMs);
    signal.addEventListener("abort",abort,{once:true});
    task.then(resolve,reject).finally(() => {
      clearTimeout(timer);
      signal.removeEventListener("abort",abort);
    });
    if (signal.aborted) abort();
  });
}

function coolDown(delay,signal) {
  return new Promise(resolve => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort",finish);
      resolve();
    };
    const timer = setTimeout(finish,delay);
    signal.addEventListener("abort",finish,{once:true});
    if (signal.aborted) finish();
  });
}

function interrupt(state) {
  if (!activePass || activePass.signal.aborted) return;
  ui.aiStatus.textContent = "Stopping after any pending save…";
  activePass.abort(state);
}

async function storeJob(job,state) {
  const next = {...job,state,updated:Date.now(),revision:crypto.randomUUID()};
  await checkpoint("jobs",accountKey,next);
  savedJob = next;
}

async function processBatch(action,signal) {
  const latest = await checkpoint("jobs",accountKey);
  if (latest?.revision !== savedJob?.revision) throw Error("Another tab updated this batch. Rescan first.");
  if (action === "end") {
    await storeJob({ids:[]},"Complete");
    return "Batch closed. Saved classifications will be reused on the next scan.";
  }
  let queue,job,done;
  if (action === "resume") {
    job = savedJob;
    if (!job || job.scope !== ui.scope.value || !scanState.startsWith("Finished"))
      throw Error("Rescan the original folders and settings before resuming.");
    if(job.excerpt && !ui.excerpt.checked)throw Error("This batch uses excerpts. Enable excerpts in settings and rescan to resume.");
    const rows = job.ids.map(id=>byKey.get(id));
    done = rows.filter(row=>isDone(row,job)).length;
    queue = rows.filter(row=>row && !isDone(row,job) && eligible(row,job.excerpt));
  } else {
    if (ui.runAI.disabled) throw Error("Resume or close the saved batch first.");
    const excerpt = ui.excerpt.checked;
    queue = matches.filter(row=>eligible(row,excerpt)).slice(0,Number(ui.batch.value));
    if (queue.some(row=>!row.uid)) throw Error("Rescan to prepare recovery keys.");
    done = 0;
    job = {ids:queue.map(row=>row.uid),scope:ui.scope.value,
      scopeName:ui.scope.selectedOptions[0].text,excerpt};
  }
  if (!queue.length) return "No eligible messages. Check filters, selections and prior results.";
  await storeJob(job,"Interrupted");
  beginStage("Local AI · saved",job.ids.length,done);
  advance(done,"Checking Ollama",true);
  let evaluated = 0, skipped = 0, error = "";
  try {
    ui.aiStatus.textContent = "Running locally · Esc to pause";
    await checkModel(signal);
    for (const row of queue) {
      signal.throwIfAborted();
      const remaining = queue.length - evaluated - skipped;

      advance(done,"Processing "+(evaluated+skipped+1)+" of "+queue.length+" in this run · "+row.source.path,true);
      if (!await interruptible(stillInSource(row),signal)) { skipped++; continue; }
      let excerpt = "";
      if (job.excerpt) excerpt = await interruptible(excerptFor(row.id),signal);
      const prediction = await modelSuggestion(row,excerpt,signal);
      signal.throwIfAborted();
      if (!prediction) throw Error("Invalid model response. Retry with Resume.");
      const result = {...prediction,usedText:Boolean(excerpt)};
      await checkpoint("results",resultKey(row.uid,job.excerpt),result);
      row.savedModes ??= [false,false];
      row.savedModes[Number(job.excerpt)] = true;
      displayResult(row,result);
      evaluated++;
      done++;
      advance(done,remaining>1?"Saved locally · cooling down":"Saved locally",true);
      if (remaining > 1) await coolDown(Number(ui.restMs.value),signal);
    }
  } catch (failure) {
    if (!signal.aborted) error = failure.message;
  }
  const state = done === job.ids.length ? "Complete" : signal.aborted ? signal.reason : "Paused";
  await storeJob(job,state);
  return state + ". " + evaluated + " newly saved. " + (skipped ? skipped + " changed messages skipped. Rescan to reconcile. " : "") + error;
}

async function runPass(action) {
  if (activePass) return;
  activePass = new AbortController();
  const signal = activePass.signal;
  ui.progressPanel.hidden=true;
  beginStage(action==="test"?"Testing Ollama":"Preparing AI batch");
  ui.results.inert = true; ui.settings.inert = true;
  ui.aiStatus.scrollIntoView({block:"nearest"});
  ui.configPanel.disabled = ui.account.disabled = ui.scope.disabled = ui.scan.disabled = true;
  ui.resume.hidden = ui.endBatch.hidden = true;
  ui.pause.hidden = action === "test" || action === "end";
  ui.cancelAI.hidden = action === "end";
  ui.aiStatus.textContent = "Preparing local classifier…";
  try {
    const outcome = await navigator.locks.request("inbox-sorter-classification",{ifAvailable:true},async lock=>{
      if (!lock) return "A classifier is already running in another tab.";
      if (action === "test") {
        await checkModel(signal);
        const answer = await modelSuggestion({sender:"test@example.invalid",subject:"Payment received for your order"},"",signal);
        return answer ? "Test result · " + answer.category : "Unexpected model response.";
      }
      return processBatch(action,signal);
    });
    ui.aiStatus.textContent = outcome;
  } catch (error) {
    ui.aiStatus.textContent = "Stopped. " + error.message + " Only committed results count. Rescan if necessary.";
  } finally {
    endStage();
    activePass = null;
    ui.pause.hidden = ui.cancelAI.hidden = true;
    ui.results.inert = false; ui.settings.inert = false;
    ui.configPanel.disabled = ui.account.disabled = ui.scope.disabled = ui.scan.disabled = false;
    summarize();
    filter();
    showJob();
  }
}

ui.pause.onclick = () => interrupt("Paused");
ui.cancelAI.onclick = () => interrupt("Cancelled");
ui.resume.onclick = () => runPass("resume");
ui.endBatch.onclick = () => {
  if (confirm("Close this queue? Saved results stay available. A new batch can include the remaining messages.")) runPass("end");
};
ui.testAI.onclick = () => runPass("test");
ui.runAI.onclick = () => runPass("start");
ui.aiOnly.onchange = filter;

document.addEventListener("keydown", event => {
  if (event.key === "Escape" && activePass) {
    event.preventDefault();
    interrupt("Paused");
  }
});
