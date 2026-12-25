/*
 * agent/loop.js - the agent loop (assignment 3).
 *
 *   Query 1 -> model's reply -> tool call -> tool result ->
 *   Query 2 -> model's reply -> tool call -> tool result ->
 *   Query 3 -> ... -> final answer
 *
 * `history` is the whole conversation. It only grows, and every query sends
 * all of it. Works with Gemini (functionCall / functionResponse) and Claude
 * (tool_use / tool_result). The model's replies go back exactly as they came:
 * both providers require that (Gemini checks its thoughtSignature).
 */

const WhichAILoop = (() => {
  const L = typeof WhichAILLM !== "undefined" ? WhichAILLM : require("../llm.js");
  const T = typeof WhichAITools !== "undefined" ? WhichAITools : require("./tools.js");

  const MAX_QUERIES = 12;
  const MAX_TOKENS = 8192; // a whole slide deck fits
  const TIMEOUT_MS = 90000;
  const CLAUDE_VERSION = "2026-10-21";

  // Every tool also asks for a reason. It isn't used by the tool: it makes the
  // model say why it takes each step, and the panel shows it.
  function schemaFor(tool) {
    return {
      type: "object",
      properties: { reason: { type: "string", description: "One short sentence for the person: why you're calling this tool now." }, ...tool.schema.properties },
      required: ["reason", ...tool.schema.required]
    };
  }

  // ---------- the two providers ----------
  const PROVIDER = {
    gemini: {
      user: (text) => ({ role: "user", parts: [{ text }] }),
      request: (info, key, system, history, tools, last) => ({
        url: `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(info.id)}:generateContent`,
        headers: { "x-goog-api-key": key },
        body: {
          systemInstruction: { parts: [{ text: system }] },
          contents: history,
          tools: [{ functionDeclarations: tools.map((t) => ({ name: t.name, description: t.description, parameters: schemaFor(t) })) }],
          toolConfig: { functionCallingConfig: { mode: last ? "NONE" : "AUTO" } },
          generationConfig: { maxOutputTokens: MAX_TOKENS, ...(info.thinkingLevel ? { thinkingConfig: { thinkingLevel: info.thinkingLevel } } : {}) }
        }
      }),
      read: (j) => {
        const cand = (j.candidates || [])[0] || {};
        const message = cand.content && cand.content.parts ? { role: "model", ...cand.content } : null;
        const parts = message ? message.parts : [];
        const u = j.usageMetadata || {};
        return {
          message,
          text: parts.filter((p) => p.text && !p.thought).map((p) => p.text).join("").trim(),
          calls: parts.filter((p) => p.functionCall).map((p) => ({ id: p.functionCall.id, name: p.functionCall.name, args: p.functionCall.args || {} })),
          stop: cand.finishReason || (j.promptFeedback && j.promptFeedback.blockReason) || "",
          usage: { input: u.promptTokenCount || 0, output: (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0) }
        };
      },
      results: (list) => ({
        role: "user",
        parts: list.map(({ call, ok, value }) => ({ functionResponse: { ...(call.id ? { id: call.id } : {}), name: call.name, response: ok ? { result: value } : { error: value } } }))
      })
    },
    claude: {
      user: (text) => ({ role: "user", content: text }),
      request: (info, key, system, history, tools, last) => ({
        url: "https://api.anthropic.com/v1/messages",
        headers: { "x-api-key": key, "anthropic-version": CLAUDE_VERSION, "anthropic-dangerous-direct-browser-access": "true" },
        body: {
          model: info.id, max_tokens: MAX_TOKENS, system, messages: history,
          tools: tools.map((t) => ({ name: t.name, description: t.description, input_schema: schemaFor(t) })),
          tool_choice: { type: last ? "none" : "auto" },
          ...(info.effort ? { output_config: { effort: info.effort } } : {})
        }
      }),
      read: (j) => {
        const blocks = j.content || [];
        const u = j.usage || {};
        return {
          message: blocks.length ? { role: "assistant", content: blocks } : null,
          text: blocks.filter((b) => b.type === "text").map((b) => b.text).join("").trim(),
          calls: blocks.filter((b) => b.type === "tool_use").map((b) => ({ id: b.id, name: b.name, args: b.input || {} })),
          stop: j.stop_reason || "",
          usage: { input: (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0), output: u.output_tokens || 0 }
        };
      },
      results: (list) => ({
        role: "user",
        content: list.map(({ call, ok, value }) => ({ type: "tool_result", tool_use_id: call.id, content: typeof value === "string" ? value : JSON.stringify(value), ...(ok ? {} : { is_error: true }) }))
      })
    }
  };

  const aborted = () => Object.assign(new Error("Stopped"), { name: "AbortError" });
  const wait = (ms, signal) => new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(aborted());
    const t = setTimeout(resolve, ms);
    if (signal) signal.addEventListener("abort", () => { clearTimeout(t); reject(aborted()); }, { once: true });
  });

  // One query. Waits and tries again when the provider is busy.
  async function query(info, cfg, req, onWait) {
    const waits = cfg.waits || [5000, 15000, 30000];
    for (let i = 0; ; i++) {
      const ctrl = new AbortController();
      const stop = () => ctrl.abort();
      if (cfg.signal) { if (cfg.signal.aborted) throw aborted(); cfg.signal.addEventListener("abort", stop, { once: true }); }
      let late = false;
      const timer = setTimeout(() => { late = true; ctrl.abort(); }, cfg.timeoutMs || TIMEOUT_MS);
      let pause;
      try {
        const res = await (cfg.fetch || fetch)(req.url, { method: "POST", headers: { "content-type": "application/json", ...req.headers }, body: JSON.stringify(req.body), signal: ctrl.signal });
        if (res.ok) return await res.json();
        const err = await L.httpError(res, info);
        if (![429, 500, 502, 503, 504, 529].includes(res.status) || err.code || i >= waits.length) throw err;
        pause = Math.min(Math.max((err.retryAfter || 0) * 1000 + (err.retryAfter ? 500 : 0), waits[i]), 60000);
        onWait({ seconds: Math.round(pause / 1000), status: res.status });
      } catch (e) {
        if (late) throw Object.assign(new Error(`${info.name} didn't answer for ${(cfg.timeoutMs || TIMEOUT_MS) / 1000} seconds.`), { code: "timeout" });
        if (e.name === "AbortError" || e.status || e.code) throw e;
        throw Object.assign(new Error(`Couldn't reach ${L.PROVIDERS[info.provider].org} (${e.message}). Check your internet connection.`), { code: "network" });
      } finally {
        clearTimeout(timer);
        if (cfg.signal) cfg.signal.removeEventListener("abort", stop);
      }
      await wait(pause, cfg.signal);
    }
  }

  // Runs one tool call. Never throws (except when you press Stop): a problem
  // becomes a message the model can act on.
  async function runTool(call, tools, ctx, done) {
    const tool = tools.find((t) => t.name === call.name);
    if (!tool) return { ok: false, value: `There is no tool called "${call.name}". Your tools: ${tools.map((t) => t.name).join(", ")}.` };
    const { reason, ...args } = call.args;
    const errors = L.validate(args, { ...tool.schema, additionalProperties: false }).map((e) => e.replace(/^\$\.?/, "Input: "));
    if (errors.length) return { ok: false, value: `${errors.join(" ")} Fix the input of ${tool.name} and call it again.` };
    const same = tool.name + JSON.stringify(args);
    if (!tool.repeats && done.has(same)) return { ok: false, value: `You already called ${tool.name} with exactly this input, and nothing has changed. Use that result, change the input, or give the final answer.` };
    try {
      const value = await tool.run(args, ctx);
      // Only a repeat with nothing new in between is pointless: checking a
      // rebuilt deck, say, is a new check.
      if (tool.name === "make_slides") done.clear();
      done.add(same);
      return { ok: true, value };
    } catch (e) {
      if (e.name === "AbortError" || (ctx.signal && ctx.signal.aborted)) throw aborted();
      if (e instanceof T.ToolError) return { ok: false, value: e.message };
      console.info("Which AI agent: tool problem:", tool.name, e);
      return { ok: false, value: `${tool.name} stopped with an unexpected problem (${e.message}). Try different input or another tool.` };
    }
  }

  /*
   * run({ system, message, toolNames, cfg, ctx }, onEvent) -> { answer, queries, usage, cost, history }
   * onEvent gets each step as it happens:
   *   { type: "query", n, messages }        a query is sent, carrying this many messages
   *   { type: "wait", seconds, status }     the provider is busy
   *   { type: "reply", n, text, calls, usage, ms }
   *   { type: "tool_call", n, name, reason, args }
   *   { type: "tool_result", n, name, ok, value, ms }
   */
  async function run({ system, message, toolNames, cfg, ctx }, onEvent = () => {}) {
    const info = L.modelInfo(cfg.model);
    const key = L.keyFor(cfg);
    if (!key) throw Object.assign(new Error(`No ${L.PROVIDERS[info.provider].label} API key. Add one in Settings.`), { code: "nokey" });
    const P = PROVIDER[info.provider];
    const tools = toolNames.map((n) => T.ALL[n]);
    const history = [P.user(message)];
    const usage = { input: 0, output: 0 };
    const done = new Set();
    let nudges = 0;
    const max = cfg.maxQueries || MAX_QUERIES;

    for (let n = 1; n <= max; n++) {
      const last = n === max; // the last query may not call tools: it must answer
      onEvent({ type: "query", n, messages: history.length });
      const t0 = Date.now();
      const r = P.read(await query(info, cfg, P.request(info, key, system, history, tools, last), (w) => onEvent({ type: "wait", ...w })));
      usage.input += r.usage.input;
      usage.output += r.usage.output;
      const calls = last ? [] : r.calls;
      onEvent({ type: "reply", n, text: r.text, calls, usage: r.usage, ms: Date.now() - t0 });

      if (!calls.length) {
        const cut = /max_tokens/i.test(r.stop);
        // The Lecture agent must not stop while the video is still playing.
        if (!cut && !last && ctx.unfinished && nudges < 3 && ctx.unfinished()) {
          nudges++;
          if (r.message) history.push(r.message);
          history.push(P.user(ctx.unfinished()));
          continue;
        }
        if (r.text && !cut) return finish(r, n);
        if (last) return finish({ ...r, text: r.text || "The agent reached its limit of steps without an answer. The steps above show what it found." }, n);
        // An empty or cut-off reply: say so and go on.
        if (r.message) history.push(r.message);
        history.push(P.user(cut ? "Your reply was cut off because it was too long. Do the same with less text." : "Your reply was empty. Call a tool or give the final answer."));
        continue;
      }

      history.push(r.message);
      const results = [];
      for (const call of calls) {
        const { reason, ...args } = call.args;
        onEvent({ type: "tool_call", n, name: call.name, reason: reason || "", args });
        const t1 = Date.now();
        // A tool call in a cut-off reply is incomplete: don't run it.
        const res = /max_tokens/i.test(r.stop)
          ? { ok: false, value: "Your reply was cut off, so this call was incomplete and didn't run. Call it again with less text." }
          : await runTool(call, tools, ctx, done);
        onEvent({ type: "tool_result", n, name: call.name, ...res, ms: Date.now() - t1 });
        results.push({ call, ...res });
      }
      history.push(P.results(results));
    }

    function finish(r, n) {
      if (r.message) history.push(r.message);
      return { answer: r.text, queries: n, usage, cost: L.costOf(info, usage), history };
    }
  }

  // ---------- the log for the repository ----------
  function toMarkdown(run) {
    const j = (v) => (typeof v === "string" ? v : JSON.stringify(v, null, 2));
    // A fence longer than any run of backticks in the text, so it can't break out.
    const block = (v, lang = "") => { const s = j(v); const f = "`".repeat(Math.max(3, ...(s.match(/`+/g) || []).map((x) => x.length + 1))); return `${f}${lang}\n${s}\n${f}`; };
    const out = [
      `# ${run.agent}: agent log`, "",
      `- Date: ${run.date}`, `- Model: ${run.model}`, `- Page: ${run.page}`, `- Task: ${run.goal}`,
      `- Tools it may use: ${run.toolNames.join(", ")}`,
      `- Tools it used: ${[...new Set(run.events.filter((e) => e.type === "tool_call").map((e) => e.name))].join(", ") || "none"}`,
      ...(run.result ? [`- Queries: ${run.result.queries}, tokens: ${run.result.usage.input} in, ${run.result.usage.output} out`] : [`- Ended early: ${run.error || "stopped"}`]),
      "", "## System prompt", "", block(run.system), "", "## The conversation, step by step", ""
    ];
    for (const e of run.events) {
      if (e.type === "query") {
        out.push(`### Query ${e.n}`, "", e.n === 1 ? block(run.message) : `Sends the whole conversation so far: ${e.messages} messages (everything above).`, "");
      } else if (e.type === "wait") out.push(`_The model's servers were busy (${e.status}); waited ${e.seconds} s._`, "");
      else if (e.type === "reply") {
        const final = !e.calls.length && run.result && run.result.queries === e.n;
        out.push(`**${final ? "Final result" : "LLM response"}** (${e.ms} ms, ${e.usage.input} tokens in, ${e.usage.output} out)`, "", e.text || `_No text; asks for ${e.calls.length} tool call${e.calls.length === 1 ? "" : "s"}._`, "");
      } else if (e.type === "tool_call") out.push(`**Tool call: \`${e.name}\`** ${e.reason}`, "", block(e.args, "json"), "");
      else if (e.type === "tool_result") out.push(`**Tool ${e.ok ? "result" : "error"}** (${e.ms} ms)`, "", block(e.value, "json"), "");
    }
    return out.join("\n");
  }

  return { run, toMarkdown, schemaFor, MAX_QUERIES };
})();

if (typeof self !== "undefined") self.WhichAILoop = WhichAILoop;
if (typeof module !== "undefined") module.exports = WhichAILoop;
