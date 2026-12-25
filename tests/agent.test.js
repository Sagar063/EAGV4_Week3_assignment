// Run with: node --test tests/*.test.js
// The model and the websites are stand-ins here, so these tests need no keys.
const test = require("node:test");
const assert = require("node:assert/strict");
const T = require("../agent/tools.js");
const A = require("../agent/agents.js");
const Loop = require("../agent/loop.js");
const B = require("../brain.js");

const reply = (body, status = 200) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const site = (routes) => async (url) => {
  const hit = Object.entries(routes).find(([k]) => url.includes(k));
  if (!hit) throw new Error("no route for " + url);
  return typeof hit[1] === "function" ? hit[1](url) : reply(hit[1]);
};
const ctx = (extra = {}) => ({ today: "2026-12-25", memory: {}, page: {}, sleep: async () => {}, fetch: site({}), ...extra });
const pageCtx = (text) => ctx({ readTab: async () => ({ title: "A page", text }) });

test("calculate: the assignment's own example, dates and precedence", () => {
  assert.ok(Math.abs(T.evaluate("sum(exp(0), exp(1), exp(1), exp(2), exp(3), exp(5))") - (1 + 2 * Math.E + Math.E ** 2 + Math.E ** 3 + Math.E ** 5)) < 1e-9);
  assert.equal(T.evaluate("2026-12-25 - 2026-12-01"), 24);
  assert.equal(T.evaluate("-2^2"), -4);
  assert.equal(T.evaluate("2^3^2"), 512);
  assert.equal(T.evaluate("(120/48)*100"), 250);
  assert.equal(T.evaluate("round(10/3, 2)"), 3.33);
});

test("calculate: helpful errors, and no way to run code", () => {
  assert.throws(() => T.evaluate("1,200 * 2"), /extra at the end/);
  assert.throws(() => T.evaluate("5 / 0"), /divides by zero/);
  assert.throws(() => T.evaluate("alert(1)"), /no function "alert"/);
  assert.throws(() => T.evaluate("constructor(1)"), /no function/);
  assert.throws(() => T.evaluate("₹500 * 2"), /Can't read/);
  assert.throws(() => T.evaluate("(1 + 2"), /missing a "\)"/);
});

test("every tool has a name, a description, described fields; every agent has at least 3 tools", () => {
  for (const [name, t] of Object.entries(T.ALL)) {
    assert.equal(t.name, name);
    assert.ok(t.description.length > 60, name);
    for (const [f, s] of Object.entries(t.schema.properties)) assert.ok(s.description, `${name}.${f}`);
    assert.equal(Loop.schemaFor(t).required[0], "reason");
  }
  for (const a of A.AGENTS) { assert.ok(a.tools.length >= 3); a.tools.forEach((n) => assert.ok(T.ALL[n], n)); }
});

test("the page and the goal pick the agent", () => {
  const at = (url, goal = "", extra = {}) => A.pick(B.detectPage({ url, title: "", ...extra }), { url, ...extra }, goal).id;
  assert.equal(at("https://arxiv.org/abs/1706.03762"), "paper");
  assert.equal(at("https://arxiv.org/abs/1706.03762", "make a 5 slide deck"), "slides");
  assert.equal(at("https://photos.google.com/photo/abc"), "picture");
  assert.equal(at("https://example.com/", "", { mediaType: "image" }), "picture");
  assert.equal(at("https://en.wikipedia.org/wiki/Sound"), "slides");
  assert.equal(at("https://example.com/"), "chooser");
  assert.equal(at("https://arxiv.org/abs/1706.03762", "change backgroind of image"), "picture");
  assert.equal(at("https://arxiv.org/abs/1706.03762", "what is the background of this work"), "paper");
  // Each example must lead to its own agent.
  for (const a of A.AGENTS) assert.equal(at("https://example.com/", a.examples[0]), a.id === "paper" ? "paper" : a.id);
});

test("read_page: parts, and a helpful error for a part that isn't there", async () => {
  const c = pageCtx("word ".repeat(4000));
  const one = await T.ALL.read_page.run({}, c);
  assert.equal(one.parts, 3);
  await assert.rejects(T.ALL.read_page.run({ part: 9 }, c), /3 parts, numbered 1 to 3/);
  await assert.rejects(T.ALL.read_page.run({}, ctx({ readTab: async () => { throw new Error("no"); } })), /click the Which AI icon/);
  await assert.rejects(T.ALL.read_page.run({}, ctx({ page: { isPdf: true }, readTab: async () => { throw new Error("no"); } })), /This is a PDF/);
});

test("paper_facts: accepts addresses and versions, waits when busy, explains a miss", async () => {
  let calls = 0, asked;
  const c = ctx({ fetch: async (u) => { asked = u; return ++calls < 3 ? reply({}, 429) : reply({ title: "P", year: 2017, citationCount: 9, externalIds: { ArXiv: "1706.03762" } }); } });
  const r = await T.ALL.paper_facts.run({ paper: "https://arxiv.org/pdf/1706.03762v7" }, c);
  assert.match(asked, /\/paper\/arXiv:1706\.03762\?/);
  assert.equal(r.citations, 9);
  assert.equal(calls, 3);
  await assert.rejects(T.ALL.paper_facts.run({ paper: "arXiv:0000.00000" }, ctx({ fetch: async () => reply({}, 404) })), /exact title/);
  await assert.rejects(T.ALL.paper_facts.run({ paper: "arXiv:1706.03762" }, ctx({ fetch: async () => reply({}, 429) })), /Don't guess/);
});

test("papers: OpenAlex steps in when Semantic Scholar is busy", async () => {
  const asked = [];
  const w = { id: "https://openalex.org/W1", doi: "https://doi.org/10.48550/arxiv.1706.03762", title: "Attention", publication_year: 2017, publication_date: "2017-06-12", cited_by_count: 7, authorships: [{ author: { display_name: "V" } }] };
  const c = ctx({ fetch: async (u) => { asked.push(u); return u.includes("semanticscholar") ? reply({}, 429) : reply(u.includes("filter=") ? { results: [w] } : w); } });
  const f = await T.ALL.paper_facts.run({ paper: "arXiv:1706.03762" }, c);
  assert.deepEqual([f.citations, f.id, f.source, f.first_author], [7, "arXiv:1706.03762", "OpenAlex", "V"]);
  const r = await T.ALL.find_papers.run({ cited_paper: "arXiv:1706.03762", from_year: 2025, limit: 3 }, c);
  assert.equal(r.papers.length, 1);
  assert.match(asked.at(-1), /from_publication_date:2025-01-01,cites:W1&sort=cited_by_count:desc&per_page=3/);
});

test("find_papers: one of topic or cited_paper; year and order", async () => {
  await assert.rejects(T.ALL.find_papers.run({}, ctx()), /exactly one/);
  const c = ctx({ fetch: site({ "/citations": { data: [{ citingPaper: { title: "old", year: 2019, citationCount: 99 } }, { citingPaper: { title: "a", year: 2025, citationCount: 3 } }, { citingPaper: { title: "b", year: 2026, citationCount: 8 } }] } }) });
  const r = await T.ALL.find_papers.run({ cited_paper: "1706.03762", from_year: 2025 }, c);
  assert.deepEqual(r.papers.map((p) => p.title), ["b", "a"]);
});

test("live_ranking: falls back when the filter service is asleep", async () => {
  const row = (rank, category = "overall") => ({ row: { rank, category, model_name: "M" + rank, organization: "o", rating: 1500.4 - rank, leaderboard_publish_date: "2026-12-22" } });
  const c = ctx({ fetch: async (u) => (u.includes("/filter?") ? reply({}, 503) : reply({ rows: [row(2), row(1, "chat"), row(1)] })) });
  const r = await T.ALL.live_ranking.run({ kind: "image_editing", limit: 2 }, c);
  assert.deepEqual(r.models.map((m) => m.rank), [1, 2]);
  assert.equal(r.published, "2026-12-22");
});

test("model_price: dollars per million tokens, and close names on a miss", async () => {
  const c = ctx({ fetch: site({ openrouter: { data: [
    { id: "google/gemini-3.8-flash", name: "Google: Gemini 3.8 Flash", created: 2, pricing: { prompt: "0.00000075", completion: "0.00000375" }, context_length: 1000 },
    { id: "openrouter/auto", name: "Auto", pricing: { prompt: "-1", completion: "-1" } }] } }) });
  const r = await T.ALL.model_price.run({ name: "Gemini 3.8 Flash (High)" }, c);
  assert.deepEqual([r.models[0].input, r.models[0].output], [0.75, 3.75]);
  await assert.rejects(T.ALL.model_price.run({ name: "gemini 9 ultra" }, c), /Close names: Google: Gemini 3.8 Flash/);
});

test("check_slides: finds made-up numbers, ignores formatting", async () => {
  const c = pageCtx("The method scored 28.4 BLEU on 4,500,000 pairs, 12.50 percent better than before.");
  c.memory.page = undefined;
  await T.ALL.read_page.run({}, c);
  c.memory.deck = { title: "t", slides: [{ heading: "Good", bullets: ["28.4 BLEU on 4500000 pairs", "12.5% better, in 3 steps"], notes: "ok" }, { heading: "Bad", bullets: ["It is 97.3% accurate"], notes: "" }] };
  const r = await T.ALL.check_slides.run({}, c);
  assert.equal(r.problems.length, 1);
  assert.match(r.problems[0], /97\.3 is not on the page/);
  await assert.rejects(T.ALL.make_slides.run({ title: "x", subtitle: "", slides: [] }, ctx()), /read_page first/);
});

test("edit_picture: background errors say what to do instead", async () => {
  const c = ctx(); c.memory.original = { bmp: { width: 100, height: 100 }, person: { share: 0.004 } };
  await assert.rejects(T.ALL.edit_picture.run({ background: "beach" }, c), /Edit a photo/);
  await assert.rejects(T.ALL.edit_picture.run({ background: "transparent" }, c), /JPEG can't be transparent/);
  await assert.rejects(T.ALL.edit_picture.run({ background: "#ffffff" }, c), /only works for people/);
});

// ---------- the loop ----------
const gem = (...parts) => ({ candidates: [{ content: { role: "model", parts }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 } });
const gcall = (name, args, sig) => ({ functionCall: { id: "c" + sig, name, args: { reason: "because", ...args } }, thoughtSignature: sig });
const cla = (stop, ...content) => ({ content, stop_reason: stop, usage: { input_tokens: 10, output_tokens: 5 } });
function script(replies) {
  const sent = [];
  return { sent, fetch: async (url, o) => { sent.push({ url, headers: o.headers, body: JSON.parse(o.body) }); const r = replies[sent.length - 1]; return r instanceof Response ? r : reply(r); } };
}
const start = (s, model, extra = {}) => ({ system: "sys", message: "task", toolNames: ["calculate", "read_page", "check_slides"], ctx: pageCtx("Hello ".repeat(30)), cfg: { model, keys: { gemini: "G", claude: "C" }, fetch: s.fetch, waits: [1, 1, 1], ...extra } });

test("Gemini: every query carries everything before it, signatures included", async () => {
  const s = script([gem(gcall("calculate", { expression: "2+" }, "s1")), gem(gcall("calculate", { expression: "2+3" }, "s2")), gem({ text: "It is 5." })]);
  const events = [];
  const r = await Loop.run(start(s, "gemini-3.5-flash-lite"), (e) => events.push(e));
  assert.equal(r.answer, "It is 5.");
  assert.deepEqual(s.sent.map((x) => x.body.contents.length), [1, 3, 5]);
  assert.deepEqual(s.sent[2].body.contents.slice(0, 3), s.sent[1].body.contents);
  assert.equal(s.sent[2].body.contents[1].parts[0].thoughtSignature, "s1");
  assert.match(s.sent[1].body.contents[2].parts[0].functionResponse.response.error, /stops too early/);
  assert.equal(s.sent[2].body.contents[4].parts[0].functionResponse.response.result.result, 5);
  assert.deepEqual(events.map((e) => e.type), ["query", "reply", "tool_call", "tool_result", "query", "reply", "tool_call", "tool_result", "query", "reply"]);
});

test("Claude: two calls in one reply get their results in one message; bad input and unknown tools come back as errors", async () => {
  const s = script([
    cla("tool_use", { type: "thinking", thinking: "x", signature: "z" }, { type: "tool_use", id: "a", name: "calculate", input: { reason: "r" } }, { type: "tool_use", id: "b", name: "fly", input: {} }),
    cla("end_turn", { type: "text", text: "Done." })]);
  const r = await Loop.run(start(s, "claude-haiku-5-5"));
  const m = s.sent[1].body.messages;
  assert.equal(m[1].content[0].type, "thinking");
  assert.deepEqual(m[2].content.map((b) => [b.type, b.tool_use_id, b.is_error]), [["tool_result", "a", true], ["tool_result", "b", true]]);
  assert.match(m[2].content[0].content, /expression is missing/);
  assert.match(m[2].content[1].content, /Your tools: calculate, read_page/);
  assert.ok(r.cost > 0);
});

test("the same call twice is refused, and the last query must answer", async () => {
  const again = () => gem(gcall("calculate", { expression: "1+1" }, "s"));
  const s = script([again(), again(), gem({ text: "2" })]);
  const seen = [];
  await Loop.run(start(s, "gemini-3.5-flash-lite", { maxQueries: 3 }), (e) => seen.push(e));
  assert.deepEqual(seen.filter((e) => e.type === "tool_result").map((e) => e.ok), [true, false]);
  assert.deepEqual(s.sent.map((x) => x.body.toolConfig.functionCallingConfig.mode), ["AUTO", "AUTO", "NONE"]);
});

test("busy servers are waited out; a refused key is not; no key says so", async () => {
  const s = script([reply({ error: { message: "high demand" } }, 503), gem({ text: "ok" })]);
  const seen = [];
  assert.equal((await Loop.run(start(s, "gemini-3.5-flash-lite"), (e) => seen.push(e.type))).answer, "ok");
  assert.ok(seen.includes("wait"));
  await assert.rejects(Loop.run(start(script([reply({ error: { message: "bad key" } }, 401)]), "claude-haiku-5-5")), (e) => e.status === 401);
  await assert.rejects(Loop.run(start(s, "gemini-3.5-flash-lite", { keys: {} })), /No Gemini API key/);
});

test("Stop ends the run", async () => {
  const c = new AbortController();
  const s = { fetch: (u, o) => new Promise((_, no) => o.signal.addEventListener("abort", () => no(Object.assign(new Error("x"), { name: "AbortError" })))) };
  const p = Loop.run(start(s, "gemini-3.5-flash-lite", { signal: c.signal }));
  setTimeout(() => c.abort(), 10);
  await assert.rejects(p, { name: "AbortError" });
});

test("the log shows the conversation and never the key", async () => {
  const s = script([gem(gcall("calculate", { expression: "2+3" }, "s1")), gem({ text: "It is 5." })]);
  const events = [];
  const result = await Loop.run(start(s, "gemini-3.5-flash-lite", { keys: { gemini: "SECRETKEY" } }), (e) => events.push(e));
  const md = Loop.toMarkdown({ agent: "X", date: "d", model: "m", page: "p", goal: "g", toolNames: ["calculate"], system: "sys", message: "task", events, result });
  for (const x of ["### Query 1", "**Tool call: `calculate`**", "**Tool result**", "### Query 2", "**Final result**", "Tools it used: calculate"]) assert.ok(md.includes(x), x);
  assert.ok(!md.includes("SECRETKEY"));
});

// ---------- the Lecture agent ----------
const Lec = require("../agent/lecture.js");
function fakeVideo({ step = 2, rate = 1, end = 600, say = (t) => `line at ${t}` } = {}) {
  const v = { t: 0, wall: 0, lines: [], url: "https://www.youtube.com/watch?v=abc", ended: false };
  v.poll = async (since) => ({ url: v.url, t: v.t, duration: end, paused: false, ended: v.ended, rate, ad: false, lines: v.lines.slice(since).map((l) => ({ ...l })) });
  v.pause = async () => {
    v.t += step * rate; v.wall += step * 1000;
    if (v.t >= end) { v.t = end; v.ended = true; }
    v.lines.forEach((l) => { l.live = false; });
    if (say(v.t)) v.lines.push({ t: v.t, text: say(v.t), live: true });
  };
  v.session = (o) => Lec.session({ id: "abc", title: "T", poll: v.poll, pause: v.pause, now: () => v.wall, ...o });
  return v;
}

test("listen: parts follow each other with nothing lost or repeated, up to the end", async () => {
  const v = fakeVideo(), s = v.session();
  let all = "", parts = 0, r;
  do { r = await s.next(); all += "\n" + r.text; parts++; } while (!r.ended);
  const heard = all.match(/line at \d+/g);
  assert.equal(heard.length, 300);
  assert.equal(new Set(heard).size, 300);
  assert.equal(parts, 5);
  assert.match(all, /\[2:0\d\]/);
});

test("listen: Finish, another video and no captions", async () => {
  const v = fakeVideo(), s = v.session();
  await s.next();
  s.finish();
  assert.equal((await s.next()).why, "the person clicked Finish");
  const w = fakeVideo(), s2 = w.session();
  await s2.next();
  w.url = "https://www.youtube.com/watch?v=other";
  assert.equal((await s2.next()).why, "another video was opened");
  const mute = fakeVideo({ say: () => "" }).session();
  await assert.rejects(T.ALL.listen.run({}, ctx({ lecture: mute })), /turn on CC/);
  await assert.rejects(T.ALL.listen.run({}, ctx()), /only works on a YouTube video/);
});

test("notes: times must have been heard, finishing waits for the end, the file is safe", async () => {
  const v = fakeVideo(), s = v.session(), c = ctx({ lecture: s });
  const note = (time) => T.ALL.add_notes.run({ time, topic: "<b>x</b>", points: ["p"] }, c);
  await assert.rejects(note("0:10"), /Call listen first/);
  await T.ALL.listen.run({}, c);
  await assert.rejects(note("9:59"), /outside what you have heard/);
  await assert.rejects(note("soon"), /must look like 12:40/);
  await note("0:10");
  const end = { summary: ["s"], key_terms: [{ term: "a", meaning: "b" }], quiz: [{ question: "q", answer: "z" }] };
  await assert.rejects(T.ALL.finish_notes.run(end, c), /still going/);
  s.finish();
  await T.ALL.listen.run({}, c);
  await T.ALL.finish_notes.run(end, c);
  const html = await c.memory.files.notes.blob.text();
  assert.ok(html.includes("&lt;b&gt;x") && !html.includes("<b>x"));
  assert.match(html, /watch\?v=abc&amp;t=10s/);
});

test("the loop lets listen repeat, and sends an early finisher back to listening", async () => {
  const v = fakeVideo(), s = v.session();
  const s1 = script([gem(gcall("listen", {}, "1")), gem(gcall("listen", {}, "2")), gem({ text: "All done!" }), gem(gcall("listen", {}, "3")), gem({ text: "Bye." })]);
  const seen = [];
  const r = await Loop.run({ ...start(s1, "gemini-3.5-flash-lite"), toolNames: ["listen"], ctx: ctx({ lecture: s, unfinished: () => (seen.filter((e) => e.type === "tool_result").length < 3 ? "The lecture is still going." : "") }) }, (e) => seen.push(e));
  assert.deepEqual(seen.filter((e) => e.type === "tool_result").map((e) => e.ok), [true, true, true]);
  assert.equal(r.answer, "Bye.");
});

// ---------- the Trip agent ----------
const wiki = (title, lat, lon) => ({ query: { pages: [{ index: 2, title: "x", coordinates: [{ lat: 0, lon: 0 }] }, { index: 1, title, description: "town", coordinates: [{ lat, lon }] }] } });
test("trip pages and goals go to the Trip agent", () => {
  const at = (url, goal = "") => A.pick(B.detectPage({ url, title: "" }), { url }, goal).id;
  assert.equal(at("https://wikitravel.org/en/Kanyakumari"), "trip");
  assert.equal(at("https://example.com/", "make a travel plan from Bangalore for this place"), "trip");
  assert.equal(at("https://www.youtube.com/watch?v=abc"), "lecture");
});
test("trip_route: stop by stop, and a helpful error when there is no road", async () => {
  const c = ctx({ fetch: async (u) => reply(u.includes("wikipedia") ? (u.includes("Bangalore") ? wiki("Bengaluru", 12.97, 77.59) : wiki("Kanyakumari", 8.09, 77.54)) : { routes: [{ distance: 639204, duration: 30746, legs: [{ distance: 639204, duration: 30746 }] }] }) });
  const r = await T.ALL.trip_route.run({ stops: ["Bangalore", "Kanniyakumari"] }, c);
  assert.deepEqual(r.legs[0], { from: "Bengaluru", to: "Kanyakumari", road_km: 639, driving_hours: 8.5 });
  const no = ctx({ fetch: async (u) => (u.includes("wikipedia") ? reply(wiki("A", 1, 1)) : reply({ code: "NoRoute" }, 400)) });
  await assert.rejects(T.ALL.trip_route.run({ stops: ["A", "B"] }, no), /no road route/);
  await assert.rejects(T.ALL.trip_route.run({ stops: ["Zzz", "B"] }, ctx({ fetch: async () => reply({}) })), /Couldn't find a place/);
});
test("trip_route: a stop placed far from where it is gets corrected, or refused", async () => {
  const route = (km) => ({ distance: km * 1000, duration: 9000, legs: [{ distance: km * 1000, duration: 9000 }] });
  const make = (fixed) => { let n = 0; return ctx({ fetch: async (u) => {
    if (u.includes("wikipedia")) return reply(u.includes("Bengaluru") ? wiki("Bengaluru", 12.97889, 77.59167) : wiki("Madurai", 9.92, 78.12));
    const bad = !fixed || ++n < 3;
    return reply({ routes: [route(bad ? 216 : 435)], waypoints: [{ distance: bad ? 169000 : 30 }, { distance: 12 }] });
  } }); };
  assert.equal((await T.ALL.trip_route.run({ stops: ["Bengaluru", "Madurai"] }, make(true))).total.road_km, 435);
  await assert.rejects(T.ALL.trip_route.run({ stops: ["Bengaluru", "Madurai"] }, make(false)), /couldn't place Bengaluru on a nearby road/);
});
test("weather: forecast range, last year, bad dates", async () => {
  let asked;
  const c = ctx({ fetch: async (u) => { if (u.includes("wikipedia")) return reply(wiki("K", 8, 77)); asked = u; return reply({ daily: { time: ["2026-12-26"], temperature_2m_max: [31], temperature_2m_min: [24], precipitation_sum: [0], precipitation_probability_max: [10] } }); } });
  assert.equal((await T.ALL.weather.run({ place: "K", start_date: "2026-12-26", days: 1 }, c)).days[0].high_c, 31);
  assert.match(asked, /forecast\?.*start_date=2026-12-26&end_date=2026-12-26/);
  await assert.rejects(T.ALL.weather.run({ place: "K", start_date: "2027-03-01" }, c), /only reach 2027-01-09.*last_year true/);
  await T.ALL.weather.run({ place: "K", start_date: "2027-03-01", last_year: true }, c);
  assert.match(asked, /archive\?.*start_date=2026-03-02&end_date=2026-03-04/);
  await assert.rejects(T.ALL.weather.run({ place: "K", start_date: "26 Dec" }, c), /must look like/);
});
