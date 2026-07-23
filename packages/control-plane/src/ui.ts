/** The FlowWright embedded single-page app, served at `/` by both `flow serve`
 * (local runs only) and the Nest server host (projects, workers, settings).
 * Self-contained — no build step. Talks to the JSON API in ./dashboard.ts and
 * degrades to a runs-only view when `/api/projects` is absent. */
export const UI_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>FlowWright</title>
<style>
  :root {
    --bg: #0e1117; --panel: #161b22; --border: #283040; --text: #d7dde6;
    --dim: #8a93a3; --accent: #4aa3ff;
    --ok: #3fb950; --fail: #f85149; --skip: #6e7681; --warn: #d29922;
  }
  * { box-sizing: border-box; }
  body { margin: 0; font: 14px/1.5 ui-sans-serif, system-ui, sans-serif; background: var(--bg); color: var(--text); }
  #app { display: grid; grid-template-columns: 340px 1fr; height: 100vh; }
  #sidebar { border-right: 1px solid var(--border); overflow-y: auto; background: var(--panel); display: flex; flex-direction: column; }
  #sidebar h1 { font-size: 15px; letter-spacing: .3px; padding: 16px; margin: 0; border-bottom: 1px solid var(--border); }
  #sidebar h1 b { color: var(--accent); }
  .sec-head { display: flex; align-items: center; justify-content: space-between; padding: 12px 16px 6px; font-size: 11px; text-transform: uppercase; letter-spacing: .6px; color: var(--dim); }
  .sec-head button { background: none; border: 1px solid var(--border); color: var(--dim); border-radius: 6px; cursor: pointer; font-size: 13px; line-height: 1; padding: 3px 8px; }
  .sec-head button:hover { color: var(--text); border-color: var(--accent); }
  ul.list { list-style: none; margin: 0; padding: 0; }
  ul.list li { padding: 9px 16px; border-bottom: 1px solid var(--border); cursor: pointer; display: flex; gap: 8px; align-items: center; }
  ul.list li:hover { background: #1c2330; }
  ul.list li.active { background: #1f2937; box-shadow: inset 3px 0 0 var(--accent); }
  .grow1 { flex: 1; min-width: 0; }
  .ellip { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .run-id { font-family: ui-monospace, monospace; font-size: 12px; color: var(--dim); }
  .proj-name { font-weight: 600; }
  .proj-sub { font-size: 12px; color: var(--dim); }
  .dot { width: 9px; height: 9px; border-radius: 999px; flex: 0 0 auto; background: var(--skip); }
  .dot.success { background: var(--ok); } .dot.failed { background: var(--fail); }
  .dot.running { background: var(--accent); } .dot.cancelled { background: var(--warn); }
  .badge { font-size: 10px; color: var(--dim); border: 1px solid var(--border); border-radius: 5px; padding: 0 5px; }
  .runbtn { background: none; border: 1px solid var(--border); color: var(--accent); border-radius: 6px; cursor: pointer; font-size: 12px; padding: 2px 8px; flex: 0 0 auto; }
  .runbtn:hover { border-color: var(--accent); background: rgba(74,163,255,.1); }
  .runbtn[disabled] { opacity: .5; cursor: default; }
  #detail { overflow-y: auto; padding: 24px 28px; }
  .empty { color: var(--dim); margin-top: 40vh; text-align: center; }
  .pill { display: inline-block; font-size: 11px; font-weight: 700; padding: 1px 8px; border-radius: 999px; text-transform: uppercase; letter-spacing: .4px; }
  .s-success { background: rgba(63,185,80,.15); color: var(--ok); }
  .s-failed { background: rgba(248,81,73,.15); color: var(--fail); }
  .s-skipped { background: rgba(110,118,129,.18); color: var(--skip); }
  .s-cancelled { background: rgba(210,153,34,.15); color: var(--warn); }
  .s-running { background: rgba(74,163,255,.15); color: var(--accent); }
  .s-queued { background: rgba(210,153,34,.15); color: var(--warn); }
  .s-pending { background: rgba(110,118,129,.14); color: var(--dim); }
  .dot.queued { background: var(--warn); }
  .live-dot { width: 8px; height: 8px; border-radius: 999px; background: var(--accent); box-shadow: 0 0 0 0 rgba(74,163,255,.6); animation: pulse 1.4s infinite; }
  @keyframes pulse { 0% { box-shadow: 0 0 0 0 rgba(74,163,255,.6); } 70% { box-shadow: 0 0 0 7px rgba(74,163,255,0); } 100% { box-shadow: 0 0 0 0 rgba(74,163,255,0); } }
  .lstages { display: flex; flex-direction: column; gap: 6px; }
  .lstage { display: flex; align-items: center; gap: 10px; padding: 6px 10px; background: #0b0e14; border: 1px solid var(--border); border-radius: 6px; }
  .lstage-name { flex: 1; font-size: 13px; }
  .live-log { background: #0b0e14; border: 1px solid var(--border); border-radius: 6px; margin: 0; padding: 10px 12px; font: 12px/1.5 ui-monospace, monospace; white-space: pre-wrap; overflow-x: auto; max-height: 52vh; overflow-y: auto; color: #c9d1d9; }
  h2 { font-size: 18px; margin: 0 0 4px; display: flex; align-items: center; gap: 10px; }
  .hdr-actions { margin-left: auto; }
  .btn { background: var(--accent); border: none; color: #06121f; font-weight: 600; border-radius: 6px; cursor: pointer; padding: 6px 14px; }
  .btn:hover { filter: brightness(1.08); } .btn[disabled] { opacity: .5; cursor: default; }
  .meta { color: var(--dim); font-size: 13px; margin-bottom: 24px; }
  .meta code { color: var(--text); }
  .section-title { font-size: 12px; text-transform: uppercase; letter-spacing: .6px; color: var(--dim); margin: 28px 0 12px; }
  .gantt { display: flex; flex-direction: column; gap: 6px; }
  .grow { display: grid; grid-template-columns: 160px 1fr 70px; align-items: center; gap: 12px; }
  .gname { font-size: 13px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .gtrack { position: relative; height: 18px; background: #0b0e14; border-radius: 4px; }
  .gbar { position: absolute; top: 0; height: 18px; border-radius: 4px; min-width: 3px; }
  .gbar.success { background: var(--ok); } .gbar.failed { background: var(--fail); }
  .gbar.skipped { background: var(--skip); } .gbar.cancelled { background: var(--warn); }
  .gdur { font-family: ui-monospace, monospace; font-size: 12px; color: var(--dim); text-align: right; }
  table.runs { width: 100%; border-collapse: collapse; }
  table.runs td { padding: 8px 6px; border-bottom: 1px solid var(--border); cursor: pointer; }
  table.runs tr:hover td { background: #1c2330; }
  #search { width: 100%; padding: 8px 10px; background: var(--panel); border: 1px solid var(--border); border-radius: 6px; color: var(--text); margin-bottom: 12px; }
  .log { background: #0b0e14; border: 1px solid var(--border); border-radius: 6px; margin-bottom: 12px; }
  .log summary { cursor: pointer; padding: 8px 12px; font-weight: 600; }
  .log pre { margin: 0; padding: 10px 12px; border-top: 1px solid var(--border); font: 12px/1.5 ui-monospace, monospace; white-space: pre-wrap; overflow-x: auto; color: #c9d1d9; }
  mark { background: #b58900; color: #000; }
  #token { width: 100%; padding: 7px 10px; background: var(--bg); border: 1px solid var(--border); border-radius: 6px; color: var(--text); font-size: 12px; }
  .foot { margin-top: auto; padding: 12px 16px; border-top: 1px solid var(--border); }
  .form { padding: 10px 16px; border-bottom: 1px solid var(--border); display: none; flex-direction: column; gap: 6px; }
  .form.open { display: flex; }
  .form input { padding: 6px 9px; background: var(--bg); border: 1px solid var(--border); border-radius: 6px; color: var(--text); font-size: 12px; }
  .form .row { display: flex; gap: 6px; }
  .err { color: var(--fail); font-size: 12px; }
</style>
</head>
<body>
<div id="app">
  <aside id="sidebar">
    <h1><b>Flow</b>Wright</h1>
    <div id="projects-section" style="display:none">
      <div class="sec-head">Projects <button id="new-proj" title="Add a project">+</button></div>
      <form id="proj-form" class="form">
        <input id="f-name" placeholder="name" />
        <input id="f-repo" placeholder="git repo URL" />
        <div class="row"><input id="f-branch" placeholder="branch (optional)" /><input id="f-file" placeholder="pipeline.ts" /></div>
        <input id="f-schedule" placeholder="schedule cron, e.g. */15 * * * * (optional)" />
        <div class="row"><button class="btn" type="submit">Create</button><span id="f-err" class="err"></span></div>
      </form>
      <ul id="projects" class="list"></ul>
    </div>
    <div class="sec-head">Runs <span id="queue-stat" class="badge" style="display:none"></span><span id="run-scope" class="badge" style="display:none"></span></div>
    <ul id="runs" class="list"></ul>
    <div class="foot"><input id="token" placeholder="bearer token (if required)" /></div>
  </aside>
  <main id="detail"><p class="empty">Select a run</p></main>
</div>
<script>
var API = "/api";
var selectedRun = null;
var selectedProject = null;   // project id, or null for "all runs"
var hasProjects = false;
var liveStream = null;        // EventSource for the currently-streamed run
// Execution-event types we render incrementally in the live view.
var LIVE_TYPES = ["run.started", "stage.started", "stage.finished", "stage.skipped", "step.output", "run.finished"];

function stopLive() { if (liveStream) { liveStream.close(); liveStream = null; } }

function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
function fmtDur(ms) { if (ms == null) return "—"; if (ms < 1000) return Math.round(ms) + "ms"; var s = ms / 1000; return s < 60 ? s.toFixed(1) + "s" : Math.floor(s/60) + "m" + Math.round(s%60) + "s"; }
function fmtTime(ms) { return new Date(ms).toLocaleString(); }
function esc(s) { return String(s).replace(/[&<>]/g, function (c) { return c === "&" ? "&amp;" : c === "<" ? "&lt;" : "&gt;"; }); }
function statusPill(status) { return el("span", "pill s-" + status, status); }
function token() { return (document.getElementById("token").value || "").trim(); }
function authHeaders(extra) { var h = extra || {}; var t = token(); if (t) h.authorization = "Bearer " + t; return h; }

var tokenInput = document.getElementById("token");
tokenInput.value = localStorage.getItem("fw_token") || "";
tokenInput.oninput = function () { localStorage.setItem("fw_token", tokenInput.value); };

// --- Projects --------------------------------------------------------------
async function loadProjects() {
  var res;
  try { res = await fetch(API + "/projects"); } catch (e) { return; }
  if (!res.ok) { document.getElementById("projects-section").style.display = "none"; return; }
  var projects = await res.json();
  hasProjects = true;
  document.getElementById("projects-section").style.display = "block";
  var ul = document.getElementById("projects");
  ul.innerHTML = "";

  var allLi = el("li"); allLi.classList.toggle("active", selectedProject === null);
  allLi.appendChild(el("span", "dot"));
  var allBody = el("div", "grow1"); allBody.appendChild(el("div", "proj-name", "All runs"));
  allLi.appendChild(allBody);
  allLi.onclick = function () { selectProject(null); };
  ul.appendChild(allLi);

  projects.forEach(function (p) {
    var li = el("li"); li.dataset.id = p.id; li.classList.toggle("active", selectedProject === p.id);
    var status = p.lastRun ? p.lastRun.status : "";
    li.appendChild(el("span", "dot " + status));
    var body = el("div", "grow1");
    var top = el("div", "proj-name ellip", p.name);
    body.appendChild(top);
    var sub = el("div", "proj-sub ellip");
    sub.appendChild(document.createTextNode(p.repo.replace(/^https?:\\/\\//, "").replace(/\\.git$/, "")));
    body.appendChild(sub);
    if (p.branch || p.schedule) {
      var badges = el("div");
      if (p.branch) badges.appendChild(el("span", "badge", "⎇ " + p.branch));
      if (p.schedule) { var b = el("span", "badge", "⏱ " + p.schedule); b.style.marginLeft = "4px"; badges.appendChild(b); }
      body.appendChild(badges);
    }
    li.appendChild(body);
    var run = el("button", "runbtn", "Run"); run.title = "Run now";
    run.onclick = function (ev) { ev.stopPropagation(); triggerProject(p.id, run); };
    li.appendChild(run);
    li.onclick = function () { selectProject(p.id); };
    ul.appendChild(li);
  });
}

function selectProject(id) {
  stopLive();
  selectedProject = id;
  selectedRun = null;
  var scope = document.getElementById("run-scope");
  Array.prototype.forEach.call(document.querySelectorAll("#projects li"), function (li) {
    li.classList.toggle("active", (li.dataset.id || null) === id || (id === null && li.querySelector(".proj-name") && li.querySelector(".proj-name").textContent === "All runs"));
  });
  loadProjects();
  if (id === null) { scope.style.display = "none"; loadRuns(); showEmpty(); }
  else { loadProjectDetail(id); }
}

async function triggerProject(id, btn) {
  if (btn) { btn.disabled = true; btn.textContent = "…"; }
  try {
    var res = await fetch(API + "/projects/" + encodeURIComponent(id) + "/run", { method: "POST", headers: authHeaders() });
    if (res.status === 401) { alert("Unauthorized — set a bearer token below."); }
    else if (res.status === 403) { alert("Blocked by policy."); }
  } catch (e) { /* ignore */ }
  setTimeout(function () { loadProjects(); if (selectedProject === id) loadProjectDetail(id); else loadRuns(); }, 600);
  if (btn) setTimeout(function () { btn.disabled = false; btn.textContent = "Run"; }, 600);
}

async function loadProjectDetail(id) {
  document.getElementById("run-scope").style.display = "none";
  var data = await (await fetch(API + "/projects/" + encodeURIComponent(id))).json();
  var p = data.project, runs = data.runs || [];
  var d = document.getElementById("detail");
  d.innerHTML = "";

  var h = el("h2"); h.appendChild(document.createTextNode(p.name));
  var actions = el("span", "hdr-actions");
  var runBtn = el("button", "btn", "Run now");
  runBtn.onclick = function () { triggerProject(id, null); runBtn.disabled = true; runBtn.textContent = "Triggered"; setTimeout(function(){ runBtn.disabled=false; runBtn.textContent="Run now"; }, 1500); };
  actions.appendChild(runBtn);
  h.appendChild(actions);
  d.appendChild(h);

  var meta = el("div", "meta");
  meta.innerHTML = "<code>" + esc(p.repo) + "</code>" + (p.branch ? " · ⎇ " + esc(p.branch) : "") + " · " + esc(p.file) + (p.schedule ? " · ⏱ <code>" + esc(p.schedule) + "</code>" : "");
  d.appendChild(meta);

  d.appendChild(el("div", "section-title", "Runs (" + runs.length + ")"));
  if (!runs.length) { d.appendChild(el("p", "proj-sub", "No runs yet — hit Run now.")); return; }
  var tbl = el("table", "runs");
  runs.forEach(function (r) {
    var tr = el("tr");
    var c1 = el("td"); c1.appendChild(statusPill(r.status)); tr.appendChild(c1);
    tr.appendChild(el("td", "run-id", r.id));
    tr.appendChild(el("td", "proj-sub", r.triggeredBy || "—"));
    tr.appendChild(el("td", null, fmtTime(r.startedAt)));
    tr.appendChild(el("td", "gdur", fmtDur(r.durationMs)));
    tr.onclick = function () { selectRun(r.id); };
    tbl.appendChild(tr);
  });
  d.appendChild(tbl);
}

// --- Runs ------------------------------------------------------------------
async function loadRuns() {
  if (selectedProject !== null) return; // project view drives its own run list
  var runs = await (await fetch(API + "/runs")).json();
  var ul = document.getElementById("runs");
  ul.innerHTML = "";
  if (!runs.length) { ul.appendChild(el("li", null, "No runs yet")); return; }
  runs.forEach(function (r) {
    var li = el("li");
    li.dataset.id = r.id;
    li.classList.toggle("active", r.id === selectedRun);
    var body = el("div", "grow1");
    var top = el("div"); top.appendChild(el("span", "proj-name", r.pipeline + "  ")); top.appendChild(statusPill(r.status));
    body.appendChild(top);
    body.appendChild(el("div", "run-id", r.id + " · " + fmtDur(r.durationMs)));
    li.appendChild(body);
    li.onclick = function () { selectRun(r.id); };
    ul.appendChild(li);
  });
  if (!selectedRun && !hasProjects && runs[0]) selectRun(runs[0].id);
}

function showEmpty() { stopLive(); document.getElementById("detail").innerHTML = '<p class="empty">Select a run</p>'; }

function selectRun(id) {
  stopLive();
  selectedRun = id;
  Array.prototype.forEach.call(document.querySelectorAll("#runs li"), function (li) { li.classList.toggle("active", li.dataset.id === id); });
  loadRun(id);
}

async function loadRun(id) {
  var data = await (await fetch(API + "/runs/" + encodeURIComponent(id))).json();
  var run = data.run, stages = data.stages, logs = data.logs || {};
  // Non-terminal → stream it live from the durable event log; the run may be
  // executing in another process, so we tail the server's event stream.
  if (run && (run.status === "running" || run.status === "queued")) { renderLive(id, run); return; }
  var d = document.getElementById("detail");
  d.innerHTML = "";

  var h = el("h2"); h.appendChild(document.createTextNode(run.pipeline + "  ")); h.appendChild(statusPill(run.status));
  d.appendChild(h);
  var meta = el("div", "meta", run.id + " · " + fmtTime(run.startedAt) + " · " + fmtDur(run.durationMs) + (run.gitBranch ? " · " + run.gitBranch : "") + (run.triggeredBy ? " · by " + run.triggeredBy : "") + " · exit " + (run.exitCode == null ? "—" : run.exitCode));
  d.appendChild(meta);

  d.appendChild(el("div", "section-title", "Timeline"));
  d.appendChild(renderGantt(run, stages));

  d.appendChild(el("div", "section-title", "Logs"));
  var search = el("input"); search.id = "search"; search.placeholder = "Filter log lines…";
  d.appendChild(search);
  var logsWrap = el("div");
  d.appendChild(logsWrap);
  renderLogs(logsWrap, stages, logs, "");
  search.oninput = function () { renderLogs(logsWrap, stages, logs, search.value); };
}

// Live view: reconstruct timeline + streaming output from the run-event log.
// Catch-up replays prior events, then it continues live until the run is done.
function renderLive(id, run) {
  var d = document.getElementById("detail");
  d.innerHTML = "";
  var h = el("h2");
  var title = document.createTextNode((run.pipeline || "run") + "  ");
  h.appendChild(title);
  var pill = statusPill(run.status); h.appendChild(pill);
  var live = el("span", "live-dot"); live.title = "live"; h.appendChild(live);
  d.appendChild(h);
  d.appendChild(el("div", "meta", id + (run.triggeredBy ? " · by " + run.triggeredBy : "") + (run.gitBranch ? " · " + run.gitBranch : "") + " · live"));

  d.appendChild(el("div", "section-title", "Stages"));
  var stagesWrap = el("div", "lstages"); d.appendChild(stagesWrap);
  d.appendChild(el("div", "section-title", "Output"));
  var logPre = el("pre", "live-log"); d.appendChild(logPre);

  var stages = {}, curStage = null, named = false;
  function setHeader(name) { if (name && !named) { title.textContent = name + "  "; named = true; } }
  function initStages(plan) {
    setHeader(plan && plan.name);
    stagesWrap.innerHTML = "";
    stages = {};
    (plan && plan.stages || []).forEach(function (s) {
      var row = el("div", "lstage");
      var p = statusPill("pending");
      row.appendChild(p);
      row.appendChild(el("span", "lstage-name", s.name));
      var dur = el("span", "gdur");
      row.appendChild(dur);
      stagesWrap.appendChild(row);
      stages[s.id] = { pill: p, dur: dur, name: s.name };
    });
  }
  function setStage(sid, status, ms) {
    var st = stages[sid]; if (!st) return;
    var np = statusPill(status); st.pill.replaceWith(np); st.pill = np;
    if (ms != null) st.dur.textContent = fmtDur(ms);
  }
  function appendLog(sid, chunk) {
    if (sid !== curStage) {
      curStage = sid;
      var nm = (stages[sid] && stages[sid].name) || sid;
      logPre.appendChild(document.createTextNode((logPre.childNodes.length ? "\\n" : "") + "── " + nm + " ──\\n"));
    }
    logPre.appendChild(document.createTextNode(chunk));
    logPre.scrollTop = logPre.scrollHeight;
  }
  function apply(ev) {
    switch (ev.type) {
      case "run.started": initStages(ev.plan); break;
      case "stage.started": curStage = ev.stageId; setStage(ev.stageId, "running"); break;
      case "stage.finished": setStage(ev.stageId, ev.status, ev.durationMs); break;
      case "stage.skipped": setStage(ev.stageId, "skipped", 0); break;
      case "step.output": appendLog(ev.stageId, ev.chunk); break;
      case "run.finished": if (pill) { var np = statusPill(ev.status); pill.replaceWith(np); pill = np; } live.style.display = "none"; break;
    }
  }

  var es = new EventSource(API + "/runs/" + encodeURIComponent(id) + "/events");
  liveStream = es;
  LIVE_TYPES.forEach(function (t) {
    es.addEventListener(t, function (e) { try { apply(JSON.parse(e.data).payload); } catch (_) {} });
  });
  es.addEventListener("done", function () {
    es.close();
    if (liveStream === es) liveStream = null;
    if (selectedRun === id) loadRun(id); // settle into the canonical persisted view
  });
}

function renderGantt(run, stages) {
  var total = run.durationMs || 1;
  var g = el("div", "gantt");
  stages.forEach(function (s) {
    var row = el("div", "grow");
    row.appendChild(el("div", "gname", s.name));
    var track = el("div", "gtrack");
    var offset = Math.max(0, (s.startedAt || run.startedAt) - run.startedAt);
    var left = Math.min(99, (offset / total) * 100);
    var width = Math.max(0.6, (s.durationMs / total) * 100);
    var bar = el("div", "gbar " + s.status);
    bar.style.left = left + "%";
    bar.style.width = Math.min(100 - left, width) + "%";
    bar.title = s.name + " · " + s.status + " · " + fmtDur(s.durationMs);
    track.appendChild(bar);
    row.appendChild(track);
    row.appendChild(el("div", "gdur", fmtDur(s.durationMs)));
    g.appendChild(row);
  });
  return g;
}

function renderLogs(wrap, stages, logs, query) {
  wrap.innerHTML = "";
  var q = query.toLowerCase();
  stages.forEach(function (s) {
    var text = logs[s.stageId] || "";
    var lines = text.length ? text.split("\\n") : [];
    if (q) lines = lines.filter(function (l) { return l.toLowerCase().indexOf(q) !== -1; });
    if (q && lines.length === 0) return;
    var det = el("details", "log"); det.open = s.status === "failed" || !!q;
    var sum = el("summary"); sum.appendChild(statusPill(s.status)); sum.appendChild(document.createTextNode(" " + s.name));
    det.appendChild(sum);
    var pre = el("pre");
    pre.innerHTML = lines.map(function (l) {
      var e = esc(l);
      if (q) e = e.replace(new RegExp("(" + q.replace(/[.*+?^()|[\\]\\\\]/g, "\\\\$&") + ")", "ig"), "<mark>$1</mark>");
      return e;
    }).join("\\n") || (text ? "" : "(no output)");
    det.appendChild(pre);
    wrap.appendChild(det);
  });
}

// --- Add-project form ------------------------------------------------------
document.getElementById("new-proj").onclick = function () { document.getElementById("proj-form").classList.toggle("open"); };
document.getElementById("proj-form").onsubmit = async function (ev) {
  ev.preventDefault();
  var errEl = document.getElementById("f-err"); errEl.textContent = "";
  var body = {
    name: document.getElementById("f-name").value.trim(),
    repo: document.getElementById("f-repo").value.trim()
  };
  var branch = document.getElementById("f-branch").value.trim();
  var file = document.getElementById("f-file").value.trim();
  var schedule = document.getElementById("f-schedule").value.trim();
  if (branch) body.branch = branch;
  if (file) body.file = file;
  if (schedule) body.schedule = schedule;
  if (!body.name || !body.repo) { errEl.textContent = "name and repo required"; return; }
  var res = await fetch(API + "/projects", { method: "POST", headers: authHeaders({ "content-type": "application/json" }), body: JSON.stringify(body) });
  if (res.status === 401) { errEl.textContent = "unauthorized — set token"; return; }
  if (!res.ok) { var e = await res.json().catch(function(){ return {}; }); errEl.textContent = e.error || ("error " + res.status); return; }
  ["f-name","f-repo","f-branch","f-file","f-schedule"].forEach(function (id) { document.getElementById(id).value = ""; });
  document.getElementById("proj-form").classList.remove("open");
  loadProjects();
};

// --- Queue -----------------------------------------------------------------
async function loadQueue() {
  var stat = document.getElementById("queue-stat");
  try {
    var q = await (await fetch(API + "/queue")).json();
    if (q && q.concurrency > 0 && (q.queued > 0 || q.running > 0)) {
      stat.style.display = "inline-block";
      stat.textContent = q.running + " running" + (q.queued ? " · " + q.queued + " queued" : "");
    } else { stat.style.display = "none"; }
  } catch (e) { stat.style.display = "none"; }
}

// --- Boot ------------------------------------------------------------------
function refresh() { loadProjects(); loadQueue(); if (selectedProject === null) loadRuns(); }
refresh();
setInterval(refresh, 4000);
</script>
</body>
</html>`;
