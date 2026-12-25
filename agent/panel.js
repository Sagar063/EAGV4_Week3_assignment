// agent/panel.js - the Agent card: pick the specialist, run it, and show
// every query, tool call and tool result as it happens.

const A = WhichAIAgents;
const agentState = {
  id: null, // the specialist you clicked; null = chosen for you
  goal: "",
  page: "", // the page the typed goal belongs to
  file: null, // a picture from your computer
  workGoal: false, // waiting for your yes on a work site
  run: null // the current or last run; stays when you switch tabs
};

function renderAgent() {
  $("#agentModel").textContent = aiInfo().name;
  // A run stays on screen, whichever tab you go to, until you click New task.
  if (agentState.run) { if (!$("#agentSteps")) renderRun(); return; }
  const page = stripHash(state.ctx.url);
  if (agentState.page !== page) Object.assign(agentState, { page, id: null, workGoal: false });

  const auto = A.pick(state.result, state.ctx, agentState.goal);
  const agent = A.byId(agentState.id || auto.id);
  const body = $("#agentBody");
  if (!hasAIKey()) {
    body.replaceChildren(
      h("p", { class: "ai-lead", text: "Agents that do the work for you, step by step, with real tools." }),
      h("div", { class: "row" }, h("button", { class: "btn btn-secondary", type: "button", onclick: () => openSettings(aiInfo().provider === "claude" ? "#claudeKey" : "#geminiKey") }, `Add a ${L.PROVIDERS[aiInfo().provider].label} API key`)));
    return;
  }
  if (agentState.workGoal) {
    body.replaceChildren(
      h("p", { class: "warn-note", text: `This looks like a work site. The agent may send this page's text to ${L.PROVIDERS[aiInfo().provider].org} (${aiInfo().name}). Check your company's AI rules first.` }),
      h("div", { class: "row" },
        h("button", { class: "btn btn-primary", type: "button", onclick: () => { state.aiWorkOk = true; agentState.workGoal = false; runAgent(); } }, "Run anyway"),
        h("button", { class: "btn btn-quiet", type: "button", onclick: () => { agentState.workGoal = false; renderAgent(); } }, "Cancel")));
    return;
  }

  // Coming back to this window redraws the panel: keep the box you're typing in.
  const old = $("#agentGoal");
  const typing = old && document.activeElement === old ? [old.selectionStart, old.selectionEnd] : null;
  const goal = h("textarea", {
    id: "agentGoal", class: "prompt agent-goal", rows: "3", "aria-label": "What should the agent do?", placeholder: "What should it do?",
    oninput: (e) => { agentState.goal = e.target.value; 
      // Typing a different kind of task ("make a presentation") lets go of the agent chosen before.
      if (/^from/.test(A.pick(state.result, state.ctx, agentState.goal).why)) agentState.id = null;
      paintChoice();
    },
    onkeydown: (e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); runAgent(); } }
  });
  goal.value = agentState.goal;

  body.replaceChildren(
    h("div", { class: "agent-picks", role: "group", "aria-label": "Which agent" }, A.AGENTS.map((a) =>
      h("button", { class: "chip-btn agent-pick", type: "button", "data-agent": a.id, onclick: () => { agentState.id = a.id; renderAgent(); } }, a.name))),
    h("p", { class: "ai-lead", id: "agentDoes" }),
    h("p", { class: "agent-tools", id: "agentTools" }),
    h("div", { id: "agentPicture" }),
    goal,
    h("div", { class: "agent-examples", id: "agentExamples" }),
    h("div", { class: "row" }, h("button", { class: "btn btn-primary", id: "agentGo", type: "button", onclick: runAgent }, "Run agent")),
    h("div", { id: "agentKept" })
  );
  paintChoice();
  if (typing) { goal.focus(); goal.setSelectionRange(...typing); }

  function paintChoice() {
    const now = agentState.id ? { id: agentState.id, why: "" } : A.pick(state.result, state.ctx, agentState.goal);
    const a = A.byId(now.id);
    for (const b of body.querySelectorAll("[data-agent]")) b.setAttribute("aria-pressed", String(b.dataset.agent === a.id));
    $("#agentDoes").replaceChildren(a.does, now.why ? h("span", { class: "agent-why", text: ` Chosen ${/^from/.test(now.why) ? "" : "because "}${now.why}.` }) : "");
    $("#agentTools").replaceChildren("Tools: ", ...a.tools.flatMap((t, i) => [i ? " " : "", h("code", { text: t, title: WhichAITools.ALL[t].description })]));
    $("#agentExamples").replaceChildren(...a.examples.map((x) => h("button", { class: "agent-example", type: "button", onclick: () => {
      agentState.id = a.id; agentState.goal = x; goal.value = x; paintChoice(); goal.focus();
    } }, x)));
    $("#agentPicture").replaceChildren(...(a.id === "picture" ? pictureChoice() : []));
    $("#agentGo").textContent = a.button || "Run agent";
    goal.placeholder = a.id === "lecture" ? a.examples[0] : "What should it do?";
    if (a.id === "lecture") keptNotes(); else $("#agentKept").replaceChildren();
  }
}

function pictureChoice() {
  const input = h("input", { type: "file", accept: "image/*", hidden: true, onchange: (e) => { agentState.file = e.target.files[0] || null; agentState.id = "picture"; renderAgent(); } });
  const f = agentState.file, open = pictureInUse();
  return [h("div", { class: "agent-picture" },
    f ? h("span", {}, "Picture: ", h("b", { text: f.name })) : h("span", { text: open ? "Picture: the one on this page." : "No picture yet. Right-click one on the page and choose Which AI for this?, or:" }),
    h("button", { class: "btn btn-quiet", type: "button", onclick: () => input.click() }, f ? "Change" : "Use a picture from my computer"),
    f && open ? h("button", { class: "btn btn-quiet", type: "button", onclick: () => { agentState.file = null; renderAgent(); } }, "Use the page's") : null, input)];
}

// The picture for the tools: your file, or the one on the page (the file
// itself if the site allows it, otherwise a copy from the screen).
async function agentPicture(file, src) {
  if (file) return { blob: file };
  if (!src) return null;
  try {
    const res = await withTimeout(fetch(src), 6000);
    const blob = res.ok ? await res.blob() : null;
    if (blob && /^image\//.test(blob.type)) return { blob };
  } catch (e) { /* the site doesn't allow downloads */ }
  const { png, error } = await getPicturePng();
  if (!png) return { help: pictureHelp(error) };
  return { blob: png, note: "The site doesn't allow downloads, so this is a copy from the screen. The original may be larger, and its file size is unknown." };
}

// Chrome only lets an extension read a tab after you click its icon there.
// When that hasn't happened, ask for this one site; Chrome remembers a yes.
async function runAgent() {
  if (agentState.asking) return;
  const url = state.ctx.url || "", agent = A.byId(agentState.id || A.pick(state.result, state.ctx, agentState.goal).id);
  const readable = state.ctx.signals || B.arxivId(url) || window.__WHICHAI_TEST_CONTEXT__;
  if (agent.tools.includes("read_page") && !readable && /^https?:/i.test(url) && !/\.pdf($|[?#])/i.test(url) && (agentState.goal.trim() || agent.id === "lecture") && !(state.result.isWork && !state.aiWorkOk)) {
    agentState.asking = true;
    try { await chrome.permissions.request({ origins: [new URL(url).origin + "/*"] }); } catch (e) { console.info("Which AI agent: permission:", e.message); }
    agentState.asking = false;
  }
  startAgent();
}

function startAgent() {
  let goal = agentState.goal.trim();
  // "Listen with me" needs no typing.
  if (!goal && A.byId(agentState.id || A.pick(state.result, state.ctx).id).id === "lecture") goal = A.byId("lecture").examples[0];
  if (!goal) { $("#agentGoal").focus(); return; }
  if (state.result && state.result.isWork && !state.aiWorkOk) { agentState.workGoal = true; renderAgent(); return; }

  const agent = A.byId(agentState.id || A.pick(state.result, state.ctx, goal).id);
  const page = { ...state.ctx }, ctrl = new AbortController();
  const today = new Date().toLocaleDateString("en-CA"); // 2026-12-25
  const run = {
    agent: agent.title, toolNames: agent.tools, goal, model: aiInfo().name, date: new Date().toLocaleString("en-GB"),
    page: page.url ? `${page.title} (${page.url})` : "none", system: A.systemPrompt(agent), message: A.firstMessage(page, state.result, goal, today),
    status: "running", events: [], started: Date.now(), ctrl, wait: 0, open: true
  };
  agentState.run = run;

  // Get the picture now: a screenshot only works while its tab is in front.
  const picture = agent.id === "picture" ? agentPicture(agentState.file, pictureInUse()) : null;
  if (picture) picture.catch(() => {});
  run.ctx = {
    today, signal: ctrl.signal, memory: {}, fetch: (u, o) => fetch(u, o),
    page: { arxivId: B.arxivId(page.url), isPdf: state.result.kind === "pdf" || /\.pdf($|[?#])|\/pdf\//i.test(page.url || "") },
    getPicture: () => picture,
    cutOut: (bmp) => WhichAIPerson.cutOut(bmp),
    readTab: async (func) => {
      const now = await chrome.tabs.get(page.tabId);
      if (B.unwrapViewerUrl(now.url || page.url) !== page.url) throw new Error("the tab moved to another page");
      const [res] = await withTimeout(chrome.scripting.executeScript({ target: { tabId: page.tabId }, func }), 5000);
      if (!res || !res.result) throw new Error("nothing read");
      return res.result;
    }
  };
  if (agent.id === "lecture") startLecture(run, page);
  renderRun();
  const tick = setInterval(paintStatus, 1000);
  WhichAILoop.run({ system: run.system, message: run.message, toolNames: agent.tools, cfg: { ...state.llm, signal: ctrl.signal, maxQueries: agent.maxQueries, ...(agent.maxQueries ? { waits: [5000, 15000, 30000, 60000, 60000] } : {}) }, ctx: run.ctx }, (ev) => {
    run.wait = ev.type === "wait" ? ev.seconds : 0;
    run.events.push(ev);
    if (agentState.run === run) addStep(ev);
  }).then((result) => { run.result = result; run.status = "done"; }, (e) => {
    run.status = e.name === "AbortError" ? "stopped" : "error";
    run.error = e.name === "AbortError" ? "stopped by you" : L.friendlyError(e, aiInfo());
    if (e.name !== "AbortError") (e.status || e.code ? console.info : console.warn)("Which AI agent:", e);
  }).finally(() => {
    clearInterval(tick);
    run.ended = Date.now();
    if (run.status !== "stopped") notify(run, page.windowId);
    if (agentState.run === run) renderRun();
  });
}

function notify(run, windowId) {
  const ok = run.status === "done";
  chrome.notifications.create(`agent-${windowId || 0}-${Date.now()}`, {
    type: "basic", iconUrl: chrome.runtime.getURL("icons/icon128.png"),
    title: ok ? `${run.agent} has finished` : `${run.agent} couldn't finish`,
    message: (ok ? run.result.answer : run.error).replace(/\*\*/g, "").slice(0, 240)
  }).catch((e) => console.info("Which AI agent: notification:", e.message));
}

// ---------- showing a run ----------
function renderRun() {
  const run = agentState.run;
  const running = run.status === "running";
  $("#agentModel").textContent = run.model;
  const steps = h("ol", { class: "agent-steps", id: "agentSteps" });
  const files = Object.entries(run.ctx.memory.files || {});
  $("#agentBody").replaceChildren(...[
    h("p", { class: "ai-goal" }, `${run.agent}: `, h("q", { text: run.goal })),
    h("p", { class: "ai-status " + run.status, id: "agentStatus", role: "status" }),
    run.status === "done" ? h("div", { class: "agent-answer" }, ...answerLines(run.result.answer)) : null,
    run.lecture ? h("div", { class: "agent-notes", id: "agentNotes" }) : null,
    ...(running ? [] : files.map(([kind, f]) => fileCard(kind, f))),
    h("details", { class: "agent-chain", open: run.open, ontoggle: (e) => { run.open = e.target.open; } }, h("summary", { text: "Step by step: every query, tool call and result" }), steps),
    h("div", { class: "row" }, running
      ? [run.lecture ? h("button", { class: "btn btn-primary", type: "button", onclick: (e) => { run.lecture.finish(); e.target.disabled = true; e.target.textContent = "Finishing..."; } }, "Finish and summarise") : null,
        h("button", { class: "btn btn-quiet", type: "button", onclick: () => run.ctrl.abort() }, "Stop")]
      : [h("button", { class: "btn btn-secondary", type: "button", onclick: () => { agentState.run = null; agentState.id = null; renderAgent(); $("#agentGoal").focus(); } }, "New task"),
        h("button", { class: "btn btn-quiet", type: "button", onclick: () => saveLog(run) }, "Download log")])
  ].filter(Boolean));
  run.events.forEach(addStep);
  if (run.lecture) paintNotes(run);
  paintStatus();
}

// ---------- the Lecture agent's notes ----------
function startLecture(run, page) {
  const id = WhichAILecture.videoId(page.url);
  if (!id || !page.tabId) return; // the listen tool explains what to do
  const inPage = async (func, args) => (await withTimeout(chrome.scripting.executeScript({ target: { tabId: page.tabId }, func, args }), 5000))[0].result;
  const sid = String(Date.now());
  run.lecture = run.ctx.lecture = WhichAILecture.session({
    id, title: (page.title || "Lecture").replace(/^\(\d+\)\s*/, "").replace(/ - YouTube$/, ""),
    poll: (since) => inPage(WhichAILecture.watchPage, [sid, since]),
    onStatus: (text) => { run.hearing = text; }
  });
  run.seek = (time) => inPage(WhichAILecture.seekPage, [WhichAILecture.seconds(time)]).catch(() => {});
  run.ctx.unfinished = () => (run.lecture.over ? run.lecture.notes.length && !run.lecture.final ? "Call finish_notes now." : "" : "The lecture is still going. Call listen again.");
  run.ctx.onNotes = (s) => {
    if (agentState.run === run) paintNotes(run);
    // Kept in Chrome, so closing the panel by mistake doesn't lose them.
    const { id: v, title, heardFrom, heardTo, notes, final } = s;
    chrome.storage.local.set({ lastNotes: { id: v, title, heardFrom, heardTo, notes, final: final || null } });
  };
}

function paintNotes(run) {
  const box = $("#agentNotes");
  if (!box) return;
  const atEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
  const { notes, final: f } = run.lecture;
  box.replaceChildren(...(notes.length ? [
    f ? h("div", {}, h("h3", { text: "Summary" }), h("ul", {}, f.summary.map((x) => h("li", { text: x })))) : null,
    ...notes.map((n) => h("div", {},
      h("h3", {}, h("button", { class: "agent-time", type: "button", title: "Go to this moment", onclick: () => run.seek(n.time) }, n.time), " " + n.topic),
      h("ul", {}, n.points.map((x) => h("li", { text: x })))))
  ].filter(Boolean) : [h("p", { class: "hint", text: "Your notes appear here as you watch, about every 2 minutes. Keep this panel open and the video in view. Which AI turns on the video's captions (CC) and reads them." })]));
  if (f) box.scrollTop = 0; else if (atEnd) box.scrollTop = box.scrollHeight;
}

async function keptNotes() {
  const { lastNotes: s } = await chrome.storage.local.get("lastNotes");
  const el = $("#agentKept");
  if (el && s) el.replaceChildren(h("button", { class: "link-btn", type: "button", onclick: () => download(new Blob([WhichAILecture.toHtml(s)], { type: "text/html" }), "lecture-notes.html") }, `Download your last notes: ${s.title}`));
}

function paintStatus() {
  const run = agentState.run, el = $("#agentStatus");
  if (!run || !el) return;
  const s = Math.round(((run.ended || Date.now()) - run.started) / 1000);
  const uses = run.events.filter((e) => e.type === "tool_call").length;
  const last = run.events[run.events.length - 1] || {};
  const n = (x, word, many = word + "s") => `${x} ${x === 1 ? word : many}`;
  el.textContent = run.status === "running"
    ? last.type === "tool_call" && last.name === "listen" && run.hearing ? run.hearing
      : run.wait ? `The model is busy; trying again in ${run.wait} s (${s} s)` : `${last.type === "tool_call" ? `Using ${last.name}` : `${run.model} is thinking`}... (${s} s)`
    : run.status === "done" ? `Done in ${s} s: ${n(run.result.queries, "query", "queries")}, ${n(uses, "tool call")}, ${money(run.result.cost)}`
      : run.status === "stopped" ? "Stopped." : run.error;
}

const show = (v) => (typeof v === "string" ? v : JSON.stringify(v, null, 1));
function addStep(ev) {
  const list = $("#agentSteps");
  if (!list) return;
  let li = null;
  if (ev.type === "query") {
    li = h("li", { class: "s-query" }, h("b", { text: `Query ${ev.n}` }), ev.n === 1 ? " Your task and the page details" : ` Sends everything so far (${ev.messages} messages)`);
  } else if (ev.type === "reply" && ev.text && ev.calls.length) {
    li = h("li", { class: "s-say", text: ev.text });
  } else if (ev.type === "reply" && !ev.calls.length) {
    li = h("li", { class: "s-final" }, h("b", { text: ev.text ? "Final answer" : "Empty reply" }), ev.text ? " No more tools needed" : " Asking again");
  } else if (ev.type === "tool_call") {
    li = h("li", { class: "s-call" }, h("code", { text: ev.name }), ev.reason ? h("span", { text: " " + ev.reason }) : null,
      Object.keys(ev.args).length ? h("pre", { text: show(ev.args) }) : null);
  } else if (ev.type === "tool_result") {
    const text = show(ev.value);
    li = h("li", { class: ev.ok ? "s-ok" : "s-bad" }, h("details", { open: !ev.ok || text.length < 420 },
      h("summary", {}, h("b", { text: ev.ok ? "Result" : "Error, sent back to the model" })), h("pre", { text })));
  }
  if (li) list.append(li);
  paintStatus();
}

// The answer's light formatting: "- " lists and **bold**. Built as elements,
// never as HTML, since the text comes from a model.
function answerLines(text) {
  const bold = (s) => s.split(/\*\*(.+?)\*\*/g).map((x, i) => (i % 2 ? h("b", { text: x }) : x));
  const out = [];
  let ul = null;
  for (const line of text.split("\n")) {
    const m = /^\s*[-*•]\s+(.*)/.exec(line);
    if (m) { if (!ul) out.push(ul = h("ul")); ul.append(h("li", {}, bold(m[1]))); } else { ul = null; if (line.trim()) out.push(h("p", {}, bold(line.replace(/^#+\s*/, "")))); }
  }
  return out;
}

function download(blob, name) {
  const url = URL.createObjectURL(blob);
  h("a", { href: url, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

function fileCard(kind, f) {
  let img = null;
  if (kind === "picture") {
    const url = URL.createObjectURL(f.blob);
    img = h("img", { src: url, alt: "The edited picture", onload: () => URL.revokeObjectURL(url) });
  }
  return h("div", { class: "agent-file" }, img,
    h("div", {}, h("b", { text: f.name }), h("span", { text: `${(f.blob.size / 1024).toFixed(1)} KB` })),
    h("button", { class: "btn btn-primary", type: "button", onclick: () => download(f.blob, f.name) }, "Download"));
}

function saveLog(run) {
  const slug = `${run.agent} ${run.goal}`.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 60).replace(/-+$/, "");
  download(new Blob([WhichAILoop.toMarkdown(run)], { type: "text/markdown" }), `log-${slug}.md`);
}
