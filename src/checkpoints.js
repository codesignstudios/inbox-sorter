"use strict";

// Job membership and results are independent records. Progress is derived from
// committed results, so a crash cannot advance a separate cursor past a write.
let checkpointDB;
function openCheckpoints() {
  if (checkpointDB) return checkpointDB;
  checkpointDB = new Promise((resolve,reject) => {
    const request = indexedDB.open("inbox-sorter-cleanup-v3",1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore("jobs");
      request.result.createObjectStore("results");
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => { db.close(); checkpointDB = null; };
      resolve(db);
    };
    request.onerror = () => { checkpointDB = null; reject(request.error); };
  });
  return checkpointDB;
}

async function checkpoint(storeName, key, value) {
  const db = await openCheckpoints();
  const write = value !== undefined;
  return new Promise((resolve,reject) => {
    const tx = write ? db.transaction(storeName,"readwrite",{durability:"strict"})
                     : db.transaction(storeName,"readonly");
    const store = tx.objectStore(storeName);
    const request = write ? store.put(value,key) : store.get(key);
    tx.oncomplete = () => resolve(request.result);
    tx.onabort = () => reject(tx.error || Error("Checkpoint write aborted."));
  });
}

async function digestKey(fields) {
  const bytes = new TextEncoder().encode(JSON.stringify(fields));
  const hash = await crypto.subtle.digest("SHA-256",bytes);
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2,"0")).join("");
}

let recoveryReady=false;
let accountKey, savedJob, byKey = new Map();
async function getAccountKey() {
  return digestKey(["cleanup3",profileHash,account.id,account.identities?.map(i=>i.email).sort() || [],account.name]);
}

function resultKey(id, mode) {
  return [accountKey,id,mode ? 1 : 0];
}

function displayResult(row, result) {
  row.ai = true;
  row.usedText = result.usedText;
  row.category = result.category;
  row.reason = result.reason;

}

async function readResults(rows) {
  const db = await openCheckpoints();
  return new Promise((resolve,reject) => {
    const tx = db.transaction("results","readonly");
    const store = tx.objectStore("results");
    const reads = rows.map(r => [store.get(resultKey(r.uid,false)),store.get(resultKey(r.uid,true))]);
    tx.oncomplete = () => resolve(reads.map(([headers,body])=>[headers.result,body.result]));
    tx.onabort = () => reject(tx.error || Error("Cannot read saved work."));
  });
}

async function restoreProgress() {
  accountKey = await getAccountKey();
  savedJob = await checkpoint("jobs",accountKey);
  byKey.clear();
  let restored = 0;
  beginStage("Matching messages",records.length);
  for (let i=0;i<records.length;i+=100) {
    if (stopping) throw Error("Stopped during recovery.");
    const part = records.slice(i,i+100);
    await Promise.all(part.map(async row => {
      row.uid = await digestKey([row.source.path,row.key || "",row.author,row.subject,row.date,row.size]);
    }));
    advance(i+part.length,"Checking message identities");
    for (const row of part) {
      if (byKey.has(row.uid)) {
        const previous = byKey.get(row.uid);
        if (previous) previous.duplicate = true;
        row.duplicate = true;
        byKey.set(row.uid,null);
      } else byKey.set(row.uid,row);
    }
  }
  beginStage("Restoring results",records.length);
  for (let i=0;i<records.length;i+=100) {
    if (stopping) throw Error("Stopped during recovery.");
    const part = records.slice(i,i+100);
    const results = await readResults(part);
    results.forEach(([headers,body],j) => {
      const row = part[j];
      if (row.duplicate || row.category !== "Unknown") return;
      const result = body || headers;
      if (!result || !allowedLabels.includes(result.category)) return;
      row.savedModes = [Boolean(headers),Boolean(body)];
      displayResult(row,result);
      restored++;
    });
    advance(i+part.length,count(restored)+" saved results restored");
  }
  ui.aiStatus.textContent = restored ? count(restored) + " local results restored. No tags applied yet." : "";
  recoveryReady=true;
  showJob();
}

function isDone(row, job) {
  return Boolean(row?.savedModes?.[Number(job.excerpt)]);
}

function progress(done,total) {
  ui.progressPanel.hidden = false;
  ui.meter.max = Math.max(1,total);
  ui.meter.value = done;
  ui.tally.textContent = count(done) + " / " + count(total) + " saved · " +
    Math.floor(100*done/Math.max(1,total)) + "%";
}

function showJob() {
  const job = savedJob;
  ui.progressPanel.hidden = !job?.ids.length;
  ui.resume.hidden = ui.endBatch.hidden = true;
  ui.runAI.disabled = !recoveryReady;
  if (!recoveryReady) return;
  if (!job?.ids.length) return;
  let done = 0, available = 0;
  for (const id of job.ids) {
    const row = byKey.get(id);
    if (isDone(row,job)) done++;
    else if (row && eligible(row,job.excerpt)) available++;
  }
  progress(done,job.ids.length);
  const pending = job.ids.length - done;
  const different = job.scope !== ui.scope.value;
  const mode = job.excerpt ? "Sender, subject and excerpts" : "Sender and subject";
  ui.detail.textContent = mode + " · " + (job.state || "Interrupted") + " · " +
    new Date(job.updated).toLocaleString();
  if (!pending || job.state === "Complete") {
    if (pending) ui.progressPanel.hidden = true;
    else ui.detail.textContent = mode + " · Complete";
    return;
  }
  ui.runAI.disabled = true;
  ui.endBatch.hidden = false;
  ui.resume.hidden = false;
  ui.resume.disabled = different || !available || !scanState.startsWith("Finished");
  if (different) {
    ui.detail.textContent += " · Rescan " + job.scopeName + ".";
  } else if (!scanState.startsWith("Finished")) {
    ui.detail.textContent += " · Finish a complete scan before resuming.";
  } else {
    ui.detail.textContent += " · " + available + " ready to resume";
    if (pending > available) ui.detail.textContent += " · " + (pending-available) + " unavailable or changed";
  }
}
