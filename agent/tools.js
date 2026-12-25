/*
 * agent/tools.js - the custom tools the agents can call (assignment 3).
 *
 * Every tool has:
 *   name         a clear verb_noun name
 *   description  what it does, when to use it, what it gives back
 *   schema       JSON Schema for the input, with a description on every field
 *   run(args, ctx)  does the work and returns plain data
 *
 * When something goes wrong, a tool throws a ToolError. Its message says what
 * failed AND what to try next, and goes back to the model, so the agent can
 * fix the call by itself.
 *
 * ctx (one per run) is what the tools share: { page, readTab, getPicture,
 * fetch, memory }. Memory holds the text read, the picture and the slides.
 */

const WhichAITools = (() => {
  class ToolError extends Error {}
  const fail = (message) => { throw new ToolError(message); };
  const round = (x, n = 2) => Math.round(x * 10 ** n) / 10 ** n;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function getUrl(ctx, url, site, { type = "json", waits = [] } = {}) {
    for (let i = 0; ; i++) {
      let res;
      try {
        res = await ctx.fetch(url, { signal: ctx.signal });
      } catch (e) {
        if (e.name === "AbortError") throw e;
        throw Object.assign(new ToolError(`Couldn't reach ${site}. The internet connection or the site may be down. Try once more, or finish without this and say so.`), { busy: true });
      }
      if (res.ok) return type === "json" ? res.json() : res.text();
      if ((res.status === 429 || res.status >= 500) && i < waits.length) { await (ctx.sleep || sleep)(waits[i]); continue; }
      const e = new ToolError(res.status === 429
        ? `${site} is busy (too many requests right now). Try another tool, or finish and say this number could not be checked. Don't guess it.`
        : `${site} answered with error ${res.status}.`);
      e.status = res.status;
      e.busy = res.status === 429 || res.status >= 500;
      throw e;
    }
  }

  // ---------- read_page ----------
  const PART = 9000; // characters per part

  // Runs inside the web page.
  function grabText() {
    const pick = document.querySelector("article, main, [role=main], .ltx_document, #content") || document.body;
    const text = (pick && pick.innerText.length > 500 ? pick : document.body || {}).innerText || "";
    const meta = (n) => { const m = document.querySelector(`meta[name="${n}" i]`); return m ? m.content : ""; };
    return { title: document.title, text, doi: meta("citation_doi") || meta("dc.identifier") || "" };
  }

  function htmlToText(html) {
    const doc = new DOMParser().parseFromString(html, "text/html");
    doc.querySelectorAll("script, style, nav, header, footer, .ltx_bibliography").forEach((e) => e.remove());
    // Formulas on arXiv keep their source in alttext; without this, each symbol appears twice.
    doc.querySelectorAll("math[alttext]").forEach((m) => m.replaceWith(m.getAttribute("alttext")));
    doc.querySelectorAll("p, h1, h2, h3, h4, li, tr, blockquote").forEach((e) => e.append("\n"));
    doc.querySelectorAll("td, th").forEach((e) => e.append(" "));
    return { title: doc.title, text: ((doc.querySelector("article, main") || doc.body || {}).textContent || "") };
  }

  const read_page = {
    name: "read_page",
    description: "Reads the text of the page or paper the person has open. Long pages come in parts: part 1 first, and the result says how many parts there are. Use this before you say anything about what the page contains.",
    schema: {
      type: "object",
      properties: { part: { type: "integer", description: "Which part to read, starting at 1. Leave out for part 1." } },
      required: []
    },
    async run({ part = 1 }, ctx) {
      const mem = ctx.memory;
      if (!mem.page) {
        const id = ctx.page.arxivId;
        let got = null;
        if (id) {
          // arXiv: the web version has the full text, even if the PDF is open.
          for (const kind of ["html", "abs"]) {
            try {
              got = { ...htmlToText(await getUrl(ctx, `https://arxiv.org/${kind}/${id}`, "arXiv", { type: "text" })), from: kind === "html" ? "full text" : "abstract page only" };
              if (got.text.trim().length > 300) break;
              got = null;
            } catch (e) { if (!(e instanceof ToolError)) throw e; }
          }
        }
        if (!got) {
          try {
            got = { ...(await ctx.readTab(grabText)), from: "the open page" };
          } catch (e) {
            fail(ctx.page.isPdf
              ? "This is a PDF, and Chrome doesn't let extensions read its PDF viewer. If the page details give a title, use paper_facts with it. Otherwise ask the person to open the web version, or to select the text."
              : "Chrome hasn't allowed reading this tab yet. Ask the person to click the Which AI icon in the toolbar on that tab, then run the agent again.");
          }
        }
        const text = String(got.text || "").replace(/[ \t\u00a0]+/g, " ").replace(/\s*\n\s*/g, "\n").trim();
        if (text.length < 40) fail("The page has almost no text to read (it may be a picture or a video). Work from the page title, or ask the person to paste the text.");
        mem.page = { title: got.title, doi: got.doi || "", text, from: got.from };
      }
      const { title, doi, text, from } = mem.page;
      const parts = Math.ceil(text.length / PART);
      if (part < 1 || part > parts) fail(`There is no part ${part}. This page has ${parts} part${parts > 1 ? "s, numbered 1 to " + parts : ""}.`);
      return { title, ...(doi ? { doi } : {}), source: from, part, parts, words_in_whole_page: text.split(/\s+/).length, text: text.slice((part - 1) * PART, part * PART) };
    }
  };

  // ---------- calculate ----------
  // A small calculator. No eval: Chrome extensions don't allow it, and it
  // wouldn't be safe with text written by a model.
  const FUNCS = {
    sqrt: Math.sqrt, exp: Math.exp, ln: Math.log, log10: Math.log10, abs: Math.abs,
    min: (...a) => Math.min(...a), max: (...a) => Math.max(...a),
    sum: (...a) => a.reduce((s, x) => s + x, 0),
    mean: (...a) => a.reduce((s, x) => s + x, 0) / a.length,
    round: (x, n = 0) => round(x, n)
  };
  function evaluate(src) {
    const tokens = [];
    const re = /\s*(?:(\d{4}-\d{2}-\d{2})|(\d+(?:\.\d+)?(?:e[+-]?\d+)?|\.\d+)|([a-z][a-z0-9]*)|([-+*/^%(),]))/iy;
    const s = String(src).trim();
    let pos = 0;
    while (pos < s.length) {
      re.lastIndex = pos;
      const m = re.exec(s);
      if (!m) fail(`Can't read "${s.slice(pos, pos + 12)}" in the expression. Use only numbers without thousands commas or units, + - * / ^ %, brackets, dates like 2026-01-31, and these functions: ${Object.keys(FUNCS).join(", ")}.`);
      if (m[1]) {
        const day = Date.parse(m[1] + "T00:00:00Z") / 86400000;
        if (Number.isNaN(day)) fail(`${m[1]} is not a real date. Write dates as YYYY-MM-DD.`);
        tokens.push({ n: day });
      } else if (m[2]) tokens.push({ n: +m[2] });
      else if (m[3]) tokens.push({ f: m[3].toLowerCase() });
      else tokens.push({ o: m[4] });
      pos = re.lastIndex;
    }
    let i = 0;
    const isOp = (o) => tokens[i] && tokens[i].o === o;
    const need = (o) => { if (!isOp(o)) fail(`The expression is missing a "${o}". Check the brackets.`); i++; };
    const add = () => { let v = mul(); while (isOp("+") || isOp("-")) v = tokens[i++].o === "+" ? v + mul() : v - mul(); return v; };
    const mul = () => {
      let v = unary();
      while (isOp("*") || isOp("/") || isOp("%")) {
        const o = tokens[i++].o, r = unary();
        if (o !== "*" && r === 0) fail("This divides by zero. Check the numbers you put in.");
        v = o === "*" ? v * r : o === "/" ? v / r : v % r;
      }
      return v;
    };
    const unary = () => { if (isOp("-")) { i++; return -unary(); } if (isOp("+")) { i++; return unary(); } return power(); };
    const power = () => { const b = atom(); if (isOp("^")) { i++; return b ** unary(); } return b; };
    const atom = () => {
      const t = tokens[i++];
      if (!t) fail("The expression stops too early. Write the whole expression.");
      if (t.n !== undefined) return t.n;
      if (t.o === "(") { const v = add(); need(")"); return v; }
      if (t.f === "pi") return Math.PI;
      if (t.f === "e") return Math.E;
      if (t.f) {
        const f = Object.hasOwn(FUNCS, t.f) ? FUNCS[t.f] : null;
        if (!f) fail(`There is no function "${t.f}". Available: ${Object.keys(FUNCS).join(", ")}.`);
        need("(");
        const args = [add()];
        while (isOp(",")) { i++; args.push(add()); }
        need(")");
        return f(...args);
      }
      return fail(`"${t.o}" is in the wrong place in the expression.`);
    };
    const v = add();
    if (i < tokens.length) fail("The expression has something extra at the end. If you want several results, call calculate once for each.");
    if (!Number.isFinite(v)) fail("The result is not a normal number (too big, or not defined). Check the input.");
    return v;
  }
  const calculate = {
    name: "calculate",
    description: "Works out one arithmetic expression exactly. Always use it for sums, averages, percentages, rates and costs instead of doing them in your head. Subtracting two dates gives the number of days between them.",
    schema: {
      type: "object",
      properties: { expression: { type: "string", description: "For example (120 / 48) * 100, or 5400 / ((2026-12-25 - 2017-06-12) / 30.44), or sum(exp(0), exp(1)). Functions: " + Object.keys(FUNCS).join(", ") + ". No thousands commas, no units." } },
      required: ["expression"]
    },
    async run({ expression }) {
      return { expression, result: Number(evaluate(expression).toPrecision(12)) };
    }
  };

  // ---------- paper_facts and find_papers ----------
  const S2 = "https://api.semanticscholar.org/graph/v1/paper/";
  const S2_WAITS = [1500, 4000]; // often busy; after this, OpenAlex steps in
  const paperRow = (p) => ({
    title: p.title, year: p.year, published: p.publicationDate || null,
    first_author: p.authors && p.authors[0] ? p.authors[0].name : null, citations: p.citationCount,
    id: p.externalIds && p.externalIds.ArXiv ? "arXiv:" + p.externalIds.ArXiv : p.externalIds && p.externalIds.DOI ? "DOI:" + p.externalIds.DOI : p.paperId
  });
  // "https://arxiv.org/pdf/1706.03762v7", "1706.03762", "10.1038/..." -> the form Semantic Scholar wants.
  function paperId(text) {
    const id = text.trim().replace(/^https?:\/\/(dx\.)?doi\.org\//i, "DOI:").replace(/^https?:\/\/arxiv\.org\/(abs|pdf|html)\//i, "arXiv:")
      .replace(/^arxiv:\s*/i, "arXiv:").replace(/^(\d{4}\.\d{4,5})/, "arXiv:$1").replace(/^(10\.\d{4,}\/)/, "DOI:$1");
    return id.replace(/^(arXiv:\d{4}\.\d{4,5})(v\d+)?(\.pdf)?$/, "$1");
  }
  const idInUrl = (id) => encodeURIComponent(id).replace(/%3A/gi, ":").replace(/%2F/gi, "/");
  const S2_FIELDS = "title,year,publicationDate,authors,citationCount,externalIds";

  // OpenAlex, the second source: used when Semantic Scholar is busy or down.
  // It works without a key for a small number of calls a day.
  const OA = "https://api.openalex.org/works";
  const OA_FIELDS = "id,doi,title,publication_year,publication_date,authorships,cited_by_count,primary_location";
  const NOTE = "Semantic Scholar was busy, so this is from OpenAlex. The two count citations differently; don't mix their numbers.";
  const oaRow = (w) => {
    const doi = (w.doi || "").replace(/^https:\/\/doi\.org\//i, "");
    const ax = /^10\.48550\/arxiv\.(.+)$/i.exec(doi);
    const a = (w.authorships || [])[0];
    return { title: w.title, year: w.publication_year, published: w.publication_date || null, first_author: a && a.author ? a.author.display_name : null, citations: w.cited_by_count, id: ax ? "arXiv:" + ax[1] : doi ? "DOI:" + doi : w.id };
  };
  async function oaWork(ctx, id) {
    const doi = /^arXiv:/i.test(id) ? "10.48550/arXiv." + id.slice(6) : /^DOI:/i.test(id) ? id.slice(4) : null;
    if (doi) return getUrl(ctx, `${OA}/doi:${doi}?select=${OA_FIELDS}`, "OpenAlex", { waits: [1500] });
    return ((await getUrl(ctx, `${OA}?search=${encodeURIComponent(id)}&per_page=1&select=${OA_FIELDS}`, "OpenAlex", { waits: [1500] })).results || [])[0];
  }
  // Tries the first source; if it's busy or down (not: "no such paper"), the second.
  async function firstOr(first, second) {
    try { return await first(); } catch (e) {
      if (!e.busy) throw e;
      try { return await second(); } catch (e2) {
        if (!(e2 instanceof ToolError)) throw e2;
        return fail("Semantic Scholar is busy and OpenAlex couldn't answer either. Finish with what you have and say this could not be checked. Don't guess it.");
      }
    }
  }

  const paper_facts = {
    name: "paper_facts",
    description: "Looks up a research paper's live numbers on Semantic Scholar (or OpenAlex if that is busy): publication date, venue and citation count. Use it for any citation number; the ones you remember are out of date.",
    schema: {
      type: "object",
      properties: { paper: { type: "string", description: "The paper's id, such as arXiv:1706.03762 or DOI:10.1038/nature14539. If you have no id, its exact title." } },
      required: ["paper"]
    },
    run({ paper }, ctx) {
      return firstOr(() => this.semanticScholar(paper, ctx), async () => {
        const w = await oaWork(ctx, paperId(paper));
        if (!w) fail("not found");
        return { ...oaRow(w), venue: (w.primary_location && w.primary_location.source && w.primary_location.source.display_name) || null, source: "OpenAlex", note: NOTE, checked: ctx.today };
      });
    },
    async semanticScholar(paper, ctx) {
      const fields = "?fields=" + S2_FIELDS + ",venue,influentialCitationCount,referenceCount";
      const id = paperId(paper);
      const isId = /^(arXiv|DOI|CorpusId|PMID|ACL):/i.test(id) || /^[0-9a-f]{40}$/.test(id);
      let p;
      try {
        p = isId
          ? await getUrl(ctx, S2 + idInUrl(id) + fields, "Semantic Scholar", { waits: S2_WAITS })
          : ((await getUrl(ctx, S2 + "search/match" + fields + "&query=" + encodeURIComponent(id), "Semantic Scholar", { waits: S2_WAITS })).data || [])[0];
      } catch (e) {
        if (e.status === 404) p = null; else throw e;
      }
      if (!p) fail(`Semantic Scholar has no paper for "${paper}". ${isId ? "Check the id, or try again with the exact title." : "Try the paper's id instead, such as arXiv:1706.03762 (the number in its arXiv address)."}`);
      return { ...paperRow(p), venue: p.venue || null, influential_citations: p.influentialCitationCount, references: p.referenceCount, source: "Semantic Scholar", checked: ctx.today };
    }
  };

  const find_papers = {
    name: "find_papers",
    description: "Finds research papers on Semantic Scholar (or OpenAlex if that is busy), with live citation counts. Either searches a topic, or lists recent papers that cite a given paper. Use it for related work and follow-ups; never list papers from memory.",
    schema: {
      type: "object",
      properties: {
        topic: { type: "string", description: "3 to 6 words to search for, such as 'efficient long context attention'. Give this or cited_paper, not both." },
        cited_paper: { type: "string", description: "The id of a paper, such as arXiv:1706.03762, to get papers that cite it." },
        from_year: { type: "integer", description: "Only papers from this year on, such as 2025." },
        sort: { type: "string", enum: ["citations", "newest"], description: "Order of the results. Default: citations." },
        limit: { type: "integer", description: "How many papers to return, 1 to 10. Default 5." }
      },
      required: []
    },
    async run({ topic, cited_paper, from_year, sort = "citations", limit = 5 }, ctx) {
      if (!topic === !cited_paper) fail("Give exactly one of topic or cited_paper. For example {\"topic\": \"speculative decoding\"} or {\"cited_paper\": \"arXiv:1706.03762\"}.");
      if (limit < 1 || limit > 10) fail(`limit must be 1 to 10, not ${limit}.`);
      const args = { topic, cited_paper, from_year, sort, limit };
      return firstOr(() => this.semanticScholar(args, ctx), async () => {
        let filter = `to_publication_date:${ctx.today}` + (from_year ? `,from_publication_date:${from_year}-01-01` : "");
        if (cited_paper) {
          const w = await oaWork(ctx, paperId(cited_paper));
          if (!w) fail("not found");
          filter += ",cites:" + w.id.split("/").pop();
        }
        const j = await getUrl(ctx, `${OA}?filter=${filter}${topic ? "&search=" + encodeURIComponent(topic) : ""}&sort=${sort === "newest" ? "publication_date" : "cited_by_count"}:desc&per_page=${limit}&select=${OA_FIELDS}`, "OpenAlex", { waits: [1500] });
        if (!(j.results || []).length) return { source: "OpenAlex", papers: [], note: "Nothing found. Try fewer or more common words, or an earlier from_year." };
        return { source: "OpenAlex", note: NOTE, papers: j.results.map(oaRow) };
      });
    },
    async semanticScholar({ topic, cited_paper, from_year, sort, limit }, ctx) {
      let list;
      if (topic) {
        const j = await getUrl(ctx, `${S2}search?query=${encodeURIComponent(topic)}&limit=50&fields=${S2_FIELDS}${from_year ? `&year=${from_year}-` : ""}`, "Semantic Scholar", { waits: S2_WAITS });
        list = j.data || [];
      } else {
        const j = await getUrl(ctx, `${S2}${idInUrl(paperId(cited_paper))}/citations?limit=500&fields=${S2_FIELDS}`, "Semantic Scholar", { waits: S2_WAITS }).catch((e) => {
          if (e.status === 404) fail(`Semantic Scholar doesn't know the paper id "${cited_paper}". Use the form arXiv:1706.03762 or DOI:10..., or search by topic.`);
          throw e;
        });
        list = (j.data || []).map((d) => d.citingPaper).filter((p) => p && p.title);
      }
      if (from_year) list = list.filter((p) => p.year >= from_year);
      if (!list.length) fail(`No papers found${from_year ? ` from ${from_year} on` : ""}. Try fewer or more common words${from_year ? ", or an earlier from_year" : ""}.`);
      list.sort(sort === "newest" ? (a, b) => String(b.publicationDate || b.year || "").localeCompare(String(a.publicationDate || a.year || "")) : (a, b) => (b.citationCount || 0) - (a.citationCount || 0));
      return {
        source: "Semantic Scholar", looked_through: list.length,
        ...(cited_paper ? { note: "Picked from the first 500 citing papers Semantic Scholar returns. A much-cited paper has more." } : {}),
        papers: list.slice(0, limit).map(paperRow)
      };
    }
  };

  // ---------- inspect_picture and edit_picture ----------
  const kb = (blob) => round(blob.size / 1024, 1);
  const loadPicture = async (ctx) => {
    const mem = ctx.memory;
    if (!mem.original) {
      const got = await ctx.getPicture();
      if (!got || !got.blob) fail((got && got.help) || "There is no picture to work on. Ask the person to right-click a picture and choose \"Which AI for this?\", or to click \"Use a picture from my computer\".");
      const bmp = await createImageBitmap(got.blob).catch(() => fail("This file isn't a picture Chrome can open. Ask for a JPG, PNG or WebP."));
      mem.original = { bmp, blob: got.blob, note: got.note || "" };
    }
    return mem.original;
  };

  const inspect_picture = {
    name: "inspect_picture",
    description: "Measures the person's picture: exact width and height, shape, file size, type, brightness and main colours. It does not describe what the picture shows. Use it first, before edit_picture.",
    schema: { type: "object", properties: {}, required: [] },
    async run(args, ctx) {
      const { bmp, blob, note } = await loadPicture(ctx);
      const c = new OffscreenCanvas(64, 64), g = c.getContext("2d", { willReadFrequently: true });
      g.drawImage(bmp, 0, 0, 64, 64);
      const d = g.getImageData(0, 0, 64, 64).data;
      let light = 0;
      const colours = new Map();
      for (let i = 0; i < d.length; i += 4) {
        light += (0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2]) / 255;
        const key = [d[i], d[i + 1], d[i + 2]].map((v) => Math.min(255, Math.round(v / 51) * 51).toString(16).padStart(2, "0")).join("");
        colours.set(key, (colours.get(key) || 0) + 1);
      }
      return {
        width: bmp.width, height: bmp.height, shape: round(bmp.width / bmp.height, 3) + ":1",
        file_kb: kb(blob), type: blob.type || "unknown",
        average_brightness_percent: round(light / 4096 * 100, 0),
        main_colours: [...colours].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([k, n]) => `#${k} (${round(n / 40.96, 0)}%)`),
        ...(note ? { note } : {})
      };
    }
  };

  const UNSURE = 0.3; // a clear portrait is well below this
  const edit_picture = {
    name: "edit_picture",
    description: "Really edits the picture and makes a new file the person can download: crop to a shape, resize, brightness, contrast, black and white, file type, a file size limit, and a new background behind a person (a plain colour, blurred or transparent). Give everything in one call; each call starts again from the original picture. Returns the measured size of the new file.",
    schema: {
      type: "object",
      properties: {
        width: { type: "integer", description: "New width in pixels." },
        height: { type: "integer", description: "New height in pixels. With both width and height, the picture is cropped to that shape, never stretched." },
        crop_shape: { type: "string", description: "Crop to this shape, as width:height, such as 1:1, 16:9 or 35:45. Not needed when you give both width and height." },
        keep: { type: "string", enum: ["center", "top", "bottom", "left", "right"], description: "Which side to keep when cropping. Use top for a standing person. Default: center." },
        brightness_percent: { type: "integer", description: "100 is unchanged, 120 is brighter, 80 is darker." },
        contrast_percent: { type: "integer", description: "100 is unchanged." },
        black_and_white: { type: "boolean", description: "True for black and white." },
        background: { type: "string", description: "Replaces what is behind the person: a colour such as #ffffff, or blur, or transparent (needs file_type png or webp). Works for people only, and can't make scenery such as a beach." },
        file_type: { type: "string", enum: ["jpeg", "png", "webp"], description: "Default jpeg. PNG can't be squeezed to a size limit." },
        max_kb: { type: "integer", description: "The new file must be at most this many KB." }
      },
      required: []
    },
    async run(a, ctx) {
      const original = await loadPicture(ctx), { bmp } = original;
      const bg = a.background ? a.background.trim().toLowerCase() : "";
      if (bg && !/^(#[0-9a-f]{6}|#[0-9a-f]{3}|blur|transparent)$/.test(bg)) fail(`background must be a colour like #ffffff, or blur, or transparent, not "${a.background}". For scenery, no tool here can do it: tell the person to use "Edit a photo" in the Which AI panel, which opens an AI image app.`);
      if (bg === "transparent" && !["png", "webp"].includes(a.file_type)) fail("JPEG can't be transparent. Use file_type png or webp with background transparent.");
      for (const k of ["width", "height"]) if (a[k] !== undefined && (a[k] < 16 || a[k] > 6000)) fail(`${k} must be 16 to 6000 pixels, not ${a[k]}.`);
      for (const k of ["brightness_percent", "contrast_percent"]) if (a[k] !== undefined && (a[k] < 10 || a[k] > 300)) fail(`${k} must be 10 to 300 (100 is unchanged), not ${a[k]}.`);
      if (a.max_kb !== undefined && a.max_kb < 1) fail("max_kb must be 1 or more.");
      let ratio = bmp.width / bmp.height;
      if (a.width && a.height) ratio = a.width / a.height;
      else if (a.crop_shape) {
        const m = /^\s*(\d+(?:\.\d+)?)\s*[:x/]\s*(\d+(?:\.\d+)?)\s*$/i.exec(a.crop_shape);
        if (!m || !+m[1] || !+m[2]) fail(`crop_shape must look like 1:1 or 16:9, not "${a.crop_shape}".`);
        ratio = m[1] / m[2];
      }
      let sw = bmp.width, sh = bmp.height;
      if (sw / sh > ratio) sw = Math.max(1, Math.round(sh * ratio)); else sh = Math.max(1, Math.round(sw / ratio));
      const sx = a.keep === "left" ? 0 : a.keep === "right" ? bmp.width - sw : Math.round((bmp.width - sw) / 2);
      const sy = a.keep === "top" ? 0 : a.keep === "bottom" ? bmp.height - sh : Math.round((bmp.height - sh) / 2);
      const w = a.width || (a.height ? Math.max(1, Math.round(a.height * ratio)) : sw);
      const h = a.height || (a.width ? Math.max(1, Math.round(a.width / ratio)) : sh);

      let person = null;
      if (bg) {
        original.person = original.person || await ctx.cutOut(bmp);
        person = original.person;
        if (person.share < 0.02 || person.share > 0.97) fail(`Couldn't tell a person apart from the background (person found in ${round(person.share * 100, 0)}% of the picture). This only works for people. Leave out background, and tell the person to use "Edit a photo" in the Which AI panel for this.`);
      }

      const type = "image/" + (a.file_type || "jpeg");
      const c = new OffscreenCanvas(w, h), g = c.getContext("2d");
      if (type === "image/jpeg") { g.fillStyle = "#fff"; g.fillRect(0, 0, w, h); }
      g.imageSmoothingQuality = "high";
      const look = `brightness(${a.brightness_percent || 100}%) contrast(${a.contrast_percent || 100}%)${a.black_and_white ? " grayscale(100%)" : ""}`;
      if (bg === "blur") { g.filter = `${look} blur(${Math.max(3, Math.round(Math.max(w, h) / 60))}px)`; g.drawImage(bmp, sx, sy, sw, sh, 0, 0, w, h); }
      else if (bg.startsWith("#")) { g.fillStyle = bg; g.fillRect(0, 0, w, h); }
      g.filter = look;
      g.drawImage(person ? person.canvas : bmp, sx, sy, sw, sh, 0, 0, w, h);

      let quality = 0.92, blob = await c.convertToBlob({ type, quality });
      if (a.max_kb && blob.size > a.max_kb * 1024) {
        if (type === "image/png") fail(`As PNG this is ${kb(blob)} KB, over the ${a.max_kb} KB limit, and PNG can't be squeezed. Use file_type jpeg, or a smaller width.`);
        // Find the best quality that fits. Below 0.3 it looks bad, so stop there.
        let lo = 0.3, hi = 0.92;
        const smallest = await c.convertToBlob({ type, quality: lo });
        if (smallest.size > a.max_kb * 1024) {
          const fits = Math.max(16, Math.floor(w * Math.sqrt((a.max_kb * 1024) / smallest.size) * 0.95));
          fail(`${w}x${h} can't fit in ${a.max_kb} KB and still look good: the smallest is ${kb(smallest)} KB. Try a width of about ${fits}, or a bigger max_kb if the person allows it.`);
        }
        blob = smallest; quality = lo;
        for (let i = 0; i < 7; i++) {
          const mid = (lo + hi) / 2, b = await c.convertToBlob({ type, quality: mid });
          if (b.size <= a.max_kb * 1024) { blob = b; quality = lo = mid; } else hi = mid;
        }
      }
      const name = `picture-${w}x${h}.${type === "image/jpeg" ? "jpg" : type.slice(6)}`;
      ctx.memory.files = { ...(ctx.memory.files || {}), picture: { name, blob } };
      return {
        file: name, width: w, height: h, file_kb: kb(blob),
        ...(type === "image/png" ? {} : { quality_percent: round(quality * 100, 0) }),
        ...(bg ? {
          background: bg,
          note: person.unsure > UNSURE ? "The cut-out is probably patchy: this may not be a photo of a person. Say so, and suggest \"Edit a photo\" in the Which AI panel if it looks wrong." : "The edge around hair may look soft. Ask the person to check it."
        } : {}),
        cut_away_percent: round((1 - (sw * sh) / (bmp.width * bmp.height)) * 100, 0),
        ...(w > sw * 1.01 ? { warning: `The new picture is larger than the original area (${sw}x${sh}), so it may look soft.` } : {})
      };
    }
  };

  // ---------- make_slides and check_slides ----------
  const make_slides = {
    name: "make_slides",
    description: "Builds a real PowerPoint file (.pptx) with a title slide and your content slides. Read the page first. Call it again with all slides to replace the deck after check_slides finds problems.",
    schema: {
      type: "object",
      properties: {
        title: { type: "string", description: "The deck's title, at most 12 words." },
        subtitle: { type: "string", description: "One line under the title: the source or the audience." },
        slides: {
          type: "array", description: "The content slides in order, 1 to 15. The title slide is added by itself.",
          items: {
            type: "object",
            properties: {
              heading: { type: "string", description: "The slide's one message, at most 10 words." },
              bullets: { type: "array", items: { type: "string" }, description: "2 to 5 points, at most 14 words each. Numbers only if they are on the page." },
              notes: { type: "string", description: "What the speaker says, 1 to 3 sentences." }
            },
            required: ["heading", "bullets", "notes"]
          }
        }
      },
      required: ["title", "subtitle", "slides"]
    },
    async run({ title, subtitle, slides }, ctx) {
      if (!ctx.memory.page) fail("You haven't read the page yet, so the slides would be made up. Call read_page first, then make_slides.");
      if (!slides.length || slides.length > 15) fail(`Give 1 to 15 slides, not ${slides.length}.`);
      const empty = slides.findIndex((s) => !s.bullets.length);
      if (empty >= 0) fail(`Slide ${empty + 1} ("${slides[empty].heading}") has no bullets. Give every slide 2 to 5.`);
      const P = new (ctx.PptxGenJS || PptxGenJS)();
      P.layout = "LAYOUT_WIDE"; // 13.33 x 7.5 inches
      P.title = title;
      const font = "Calibri", green = "0B6E4F", ink = "15191E";
      const first = P.addSlide();
      first.background = { color: green };
      first.addText(title, { x: 0.8, y: 2.1, w: 11.7, h: 1.9, fontFace: font, fontSize: 42, bold: true, color: "FFFFFF", valign: "bottom", fit: "shrink" });
      first.addText(subtitle, { x: 0.8, y: 4.15, w: 11.7, h: 0.9, fontFace: font, fontSize: 20, color: "D8EFE6", valign: "top" });
      slides.forEach((s, i) => {
        const p = P.addSlide();
        p.background = { color: "FFFFFF" };
        p.addText(s.heading, { x: 0.8, y: 0.5, w: 11.7, h: 1.1, fontFace: font, fontSize: 30, bold: true, color: green, valign: "middle", fit: "shrink" });
        p.addText(s.bullets.map((b) => ({ text: b, options: { bullet: { indent: 18 }, breakLine: true, paraSpaceAfter: 14 } })),
          { x: 0.8, y: 1.9, w: 11.7, h: 4.7, fontFace: font, fontSize: 22, color: ink, valign: "top", fit: "shrink" });
        p.addText(String(i + 2), { x: 11.9, y: 6.85, w: 0.8, h: 0.35, fontFace: font, fontSize: 12, color: "56606A", align: "right" });
        p.addNotes(s.notes);
      });
      const blob = await P.write({ outputType: "blob" });
      const name = (title.replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "slides") + ".pptx";
      ctx.memory.deck = { title, slides };
      ctx.memory.files = { ...(ctx.memory.files || {}), slides: { name, blob } };
      return { file: name, slides_in_file: slides.length + 1, file_kb: kb(blob), next: "Call check_slides to check it." };
    }
  };

  const NUMBER = /\d[\d,]*(?:\.\d+)?/g;
  const numbersIn = (t) => (String(t).match(NUMBER) || []).map((n) => n.replace(/,/g, "").replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, ""));
  const check_slides = {
    name: "check_slides",
    description: "Checks the deck you just made: too many or too long bullets, long headings, repeated headings, and every number that does not appear anywhere on the page (a likely made-up number). Use it after make_slides and fix what it finds.",
    schema: { type: "object", properties: {}, required: [] },
    async run(args, ctx) {
      const deck = ctx.memory.deck;
      if (!deck) fail("There are no slides to check yet. Call make_slides first.");
      const onPage = new Set(numbersIn(ctx.memory.page.text));
      const words = (t) => t.trim().split(/\s+/).length;
      const problems = [], seen = new Map();
      let numbers = 0;
      deck.slides.forEach((s, i) => {
        const at = `Content slide ${i + 1}`;
        if (words(s.heading) > 10) problems.push(`${at}: the heading has ${words(s.heading)} words; use at most 10.`);
        if (s.bullets.length > 5) problems.push(`${at}: ${s.bullets.length} bullets; use at most 5, or split the slide.`);
        const same = seen.get(s.heading.toLowerCase());
        if (same) problems.push(`${at}: same heading as content slide ${same}.`);
        seen.set(s.heading.toLowerCase(), i + 1);
        s.bullets.forEach((b, j) => { if (words(b) > 14) problems.push(`${at}, bullet ${j + 1}: ${words(b)} words; use at most 14.`); });
        for (const n of new Set(numbersIn([s.heading, ...s.bullets, s.notes].join(" \n ")))) {
          if (/^\d$/.test(n)) continue; // "3 steps" and the like
          numbers++;
          if (!onPage.has(n)) problems.push(`${at}: the number ${n} is not on the page. Remove it or correct it.`);
        }
      });
      return { content_slides: deck.slides.length, numbers_checked: numbers, problems, verdict: problems.length ? `${problems.length} problem(s). Fix them and call make_slides again with all slides.` : "No problems found." };
    }
  };

  // ---------- live_ranking and model_price ----------
  const RANKINGS = {
    text: "text_style_control", web_coding: "webdev", vision: "vision_style_control", documents: "document_style_control",
    web_search: "search_style_control", text_to_image: "text_to_image", image_editing: "image_edit", text_to_video: "text_to_video", image_to_video: "image_to_video"
  };
  const live_ranking = {
    name: "live_ranking",
    description: "Gets the latest Arena ranking of AI models for one kind of work, from Arena's public data: rank, score, maker and date. Rankings change every few weeks, so use this instead of what you remember.",
    schema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: Object.keys(RANKINGS), description: "The kind of work. documents: questions about files. web_coding: websites and apps." },
        limit: { type: "integer", description: "How many models, 1 to 15. Default 5." }
      },
      required: ["kind"]
    },
    async run({ kind, limit = 5 }, ctx) {
      if (limit < 1 || limit > 15) fail(`limit must be 1 to 15, not ${limit}.`);
      const base = "https://datasets-server.huggingface.co/";
      const q = `dataset=${encodeURIComponent("lmarena-ai/leaderboard-dataset")}&config=${RANKINGS[kind]}&split=latest&offset=0`;
      let j;
      try {
        j = await getUrl(ctx, `${base}filter?${q}&where=${encodeURIComponent("\"category\"='overall'")}&orderby=${encodeURIComponent('"rank"')}&length=${limit}`, "The Arena data service", { waits: [2000, 5000] });
      } catch (e) {
        if (!(e instanceof ToolError)) throw e;
        // The filter service is sometimes asleep; the plain rows still work.
        j = await getUrl(ctx, `${base}rows?${q}&length=100`, "The Arena data service", { waits: [2000] });
      }
      const rows = (j.rows || []).map((r) => r.row).filter((r) => r.category === "overall").sort((a, b) => a.rank - b.rank).slice(0, limit);
      if (!rows.length) fail("The Arena data came back empty. Try once more, or finish and say the live ranking wasn't available.");
      return { kind, published: rows[0].leaderboard_publish_date, source: "Arena (arena.ai)", models: rows.map((r) => ({ rank: r.rank, model: r.model_name, maker: r.organization, score: Math.round(r.rating) })) };
    }
  };

  const squash = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const model_price = {
    name: "model_price",
    description: "Gets live API prices for AI text models from OpenRouter, in US dollars per 1 million tokens. Search by part of the model's name. These are pay-per-use API prices, not the price of a ChatGPT or Claude subscription.",
    schema: {
      type: "object",
      properties: { name: { type: "string", description: "Part of the model's name, such as 'gemini flash' or 'claude haiku'. Leave out settings like (High)." } },
      required: ["name"]
    },
    async run({ name }, ctx) {
      if (!ctx.memory.models) ctx.memory.models = (await getUrl(ctx, "https://openrouter.ai/api/v1/models", "OpenRouter", { waits: [2000, 5000] })).data || [];
      const want = squash(name.replace(/\([^)]*\)/g, "")).split(" ").filter(Boolean);
      if (!want.length) fail("Give part of a model's name, such as 'gemini flash'.");
      const score = (m) => { const have = new Set(squash(m.id + " " + m.name).split(" ")); return want.filter((w) => have.has(w)).length; };
      const all = ctx.memory.models.filter((m) => m.pricing && +m.pricing.prompt >= 0).map((m) => ({ m, s: score(m) }));
      const hits = all.filter((x) => x.s === want.length).sort((a, b) => (b.m.created || 0) - (a.m.created || 0));
      if (!hits.length) {
        const near = all.filter((x) => x.s > 0).sort((a, b) => b.s - a.s || (b.m.created || 0) - (a.m.created || 0)).slice(0, 6).map((x) => x.m.name);
        fail(`OpenRouter lists no model matching "${name}". ${near.length ? "Close names: " + near.join("; ") + ". Try one of them." : "Try just the family name, such as 'claude' or 'qwen'."}`);
      }
      return {
        currency: "USD per 1 million tokens", source: "OpenRouter", checked: ctx.today, matches: hits.length,
        models: hits.slice(0, 6).map(({ m }) => ({ name: m.name, id: m.id, input: round(m.pricing.prompt * 1e6, 4), output: round(m.pricing.completion * 1e6, 4), context_tokens: m.context_length }))
      };
    }
  };

  // ---------- listen, add_notes, finish_notes ----------
  const Lec = typeof WhichAILecture !== "undefined" ? WhichAILecture : require("./lecture.js");
  const lectureOf = (ctx) => ctx.lecture || fail("This only works on a YouTube video page. Ask the person to open the video on youtube.com and run the agent again.");
  const saveNotes = (ctx) => {
    const s = ctx.lecture;
    const name = (s.title.replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "lecture") + "-notes.html";
    ctx.memory.files = { ...(ctx.memory.files || {}), notes: { name, blob: new Blob([Lec.toHtml(s)], { type: "text/html" }) } };
    if (ctx.onNotes) ctx.onNotes(s);
    return name;
  };

  const listen = {
    name: "listen",
    repeats: true, // the same call gives something new each time
    description: "Waits while the person watches the video, then returns what was said in the next part (about 2 minutes), with times. Call it again and again until lecture_over is true.",
    schema: { type: "object", properties: {}, required: [] },
    async run(args, ctx) {
      const s = lectureOf(ctx);
      const r = await s.next(ctx.signal);
      if (r.noCaptions) fail("The video has played for a minute without any captions, so there is nothing to hear. Tell the person to turn on CC in the player, or choose a video that has captions.");
      return {
        ...(r.text ? { from: Lec.clock(r.from), to: Lec.clock(r.to), said: r.text } : { said: "" }),
        lecture_over: r.ended,
        next: r.ended ? `It's over: ${r.why}. ${r.text ? "Add notes for this last part, then call finish_notes." : s.notes.length ? "Call finish_notes now." : "Nothing was heard. Tell the person."}` : "Call add_notes for this part and listen, both in the same reply."
      };
    }
  };

  const add_notes = {
    name: "add_notes",
    description: "Adds notes to the page the person sees beside the video. Use it once for each part you heard. If a part has nothing worth noting (greetings, jokes, adverts), skip it.",
    schema: {
      type: "object",
      properties: {
        time: { type: "string", description: "When this topic starts, as shown in the captions, such as 12:40." },
        topic: { type: "string", description: "The topic, at most 8 words." },
        points: { type: "array", items: { type: "string" }, description: "1 to 5 short points: ideas, definitions, formulas, examples. Only what was said." }
      },
      required: ["time", "topic", "points"]
    },
    async run({ time, topic, points }, ctx) {
      const s = lectureOf(ctx), t = Lec.seconds(time);
      if (s.heardFrom === null) fail("You haven't heard anything yet. Call listen first.");
      if (Number.isNaN(t)) fail(`time must look like 12:40 or 1:02:40, not "${time}".`);
      if (t < s.heardFrom - 5 || t > s.heardTo + 5) fail(`${time} is outside what you have heard (${Lec.clock(s.heardFrom)} to ${Lec.clock(s.heardTo)}). Use a time from the captions.`);
      if (!points.length || points.length > 5) fail(`Give 1 to 5 points, not ${points.length}.`);
      s.notes.push({ time: Lec.clock(t), topic, points });
      s.notes.sort((a, b) => Lec.seconds(a.time) - Lec.seconds(b.time));
      saveNotes(ctx);
      return { saved: true, notes_so_far: s.notes.length };
    }
  };

  const finish_notes = {
    name: "finish_notes",
    description: "Finishes the notes with a summary, key terms and a short quiz, and makes the file to download. Only after listen says lecture_over is true.",
    schema: {
      type: "object",
      properties: {
        summary: { type: "array", items: { type: "string" }, description: "3 to 7 sentences: what the lecture taught, most important first." },
        key_terms: { type: "array", description: "Up to 10 terms that were explained.", items: { type: "object", properties: { term: { type: "string", description: "The term." }, meaning: { type: "string", description: "What it means, in simple words." } }, required: ["term", "meaning"] } },
        quiz: { type: "array", description: "3 to 5 questions that can be answered from the notes.", items: { type: "object", properties: { question: { type: "string", description: "The question." }, answer: { type: "string", description: "A short answer." } }, required: ["question", "answer"] } }
      },
      required: ["summary", "key_terms", "quiz"]
    },
    async run(a, ctx) {
      const s = lectureOf(ctx);
      if (!s.over) fail("The lecture is still going. Call listen until lecture_over is true, then finish.");
      if (!s.notes.length) fail("There are no notes yet. Use add_notes for what you heard, or tell the person that nothing was heard.");
      if (!a.summary.length) fail("The summary is empty. Write 3 to 7 sentences.");
      s.final = a;
      return { file: saveNotes(ctx), notes: s.notes.length, covers: `${Lec.clock(s.heardFrom)} to ${Lec.clock(s.heardTo)}` };
    }
  };

  // ---------- trip_route, weather, places_nearby ----------
  const WIKI = "https://en.wikipedia.org/w/api.php?action=query&format=json&formatversion=2&origin=*";
  // Finds a place by name. Wikipedia knows other spellings (Kanniyakumari, Bengaluru).
  async function locate(ctx, name) {
    const mem = (ctx.memory.places = ctx.memory.places || {}), key = squash(name);
    if (mem[key]) return mem[key];
    const j = await getUrl(ctx, `${WIKI}&generator=search&gsrlimit=5&gsrsearch=${encodeURIComponent(name)}&prop=coordinates%7Cdescription&colimit=5`, "Wikipedia", { waits: [1500] });
    const hit = ((j.query && j.query.pages) || []).sort((a, b) => a.index - b.index).find((p) => p.coordinates && p.coordinates[0]);
    if (!hit) fail(`Couldn't find a place called "${name}". Use a town, city or landmark, with its state or country, such as "Madurai, Tamil Nadu".`);
    return (mem[key] = { name: hit.title, about: hit.description || "", lat: hit.coordinates[0].lat, lon: hit.coordinates[0].lon });
  }

  const trip_route = {
    name: "trip_route",
    description: "Gets the real road distance and driving time between places, in order, stop by stop. Use it for every distance or travel time; don't estimate them. Driving only: it knows nothing about trains, buses, flights or traffic.",
    schema: {
      type: "object",
      properties: { stops: { type: "array", items: { type: "string" }, description: "2 to 8 places in travel order, with the state or country if the name is common, such as [\"Bangalore\", \"Madurai\", \"Kanyakumari\"]." } },
      required: ["stops"]
    },
    async run({ stops }, ctx) {
      if (stops.length < 2 || stops.length > 8) fail(`Give 2 to 8 stops, not ${stops.length}.`);
      const at = [];
      for (const s of stops) at.push(await locate(ctx, s));
      // One request per leg: with 3 or more stops, the free router sometimes
      // moves a stop to a road far away (it once put Bengaluru 170 km south).
      // So also check how far each stop was moved, and never pass on a wrong distance.
      const FAR = 5000, routes = [];
      for (let i = 1; i < at.length; i++) {
        const pair = [at[i - 1], at[i]];
        let r = null, wrong = [];
        for (const shift of [0, 0.01, -0.02]) {
          let j;
          try {
            j = await getUrl(ctx, `https://router.project-osrm.org/route/v1/driving/${pair.map((p) => `${p.lon},${round(p.lat + shift, 5)}`).join(";")}?overview=false`, "The road router (OSRM)", { waits: [1500, 4000] });
          } catch (e) {
            if (e.status === 400) j = {}; else throw e;
          }
          r = (j.routes || [])[0];
          wrong = (j.waypoints || []).map((w, k) => (w.distance > FAR ? pair[k].name : "")).filter(Boolean);
          if (!r || !wrong.length) break;
        }
        if (!r) fail(`There is no road route from ${pair[0].name} to ${pair[1].name}. One of them may be on an island or in the wrong country: check the names, or plan that part by boat or flight.`);
        if (wrong.length) fail(`The map couldn't place ${wrong.join(" and ")} on a nearby road, so any distance would be wrong. Use a landmark or suburb there instead, such as a railway station.`);
        routes.push(r);
      }
      const leg = (d) => ({ road_km: Math.round(d.distance / 1000), driving_hours: round(d.duration / 3600, 1) });
      return {
        legs: routes.map((l, i) => ({ from: at[i].name, to: at[i + 1].name, ...leg(l) })),
        total: leg({ distance: routes.reduce((t, l) => t + l.distance, 0), duration: routes.reduce((t, l) => t + l.duration, 0) }),
        found: at.map((p) => `${p.name}: ${p.about}`), note: "Without traffic or breaks; real trips in India often take longer.", source: "OpenStreetMap (OSRM)"
      };
    }
  };

  const DAY = 86400000, iso = (ms) => new Date(ms).toISOString().slice(0, 10);
  const weather = {
    name: "weather",
    description: "Gets the day-by-day weather for a place: the forecast up to 15 days ahead or, for later dates, what it was on the same dates last year. Use it before saying anything about the weather.",
    schema: {
      type: "object",
      properties: {
        place: { type: "string", description: "Town or city, such as Kanyakumari." },
        start_date: { type: "string", description: "First day, as YYYY-MM-DD. Leave out for today." },
        days: { type: "integer", description: "How many days, 1 to 10. Default 3." },
        last_year: { type: "boolean", description: "True to get the same dates last year, for trips too far ahead for a forecast." }
      },
      required: ["place"]
    },
    async run({ place, start_date, days = 3, last_year = false }, ctx) {
      if (days < 1 || days > 10) fail(`days must be 1 to 10, not ${days}.`);
      const today = Date.parse(ctx.today + "T00:00:00Z");
      const start = start_date ? Date.parse(start_date + "T00:00:00Z") : today;
      if (Number.isNaN(start) || (start_date && !/^\d{4}-\d{2}-\d{2}$/.test(start_date))) fail(`start_date must look like 2027-01-15, not "${start_date}".`);
      const end = start + (days - 1) * DAY;
      if (start < today && !last_year) fail(`${start_date} is in the past (today is ${ctx.today}). Give a date from today on.`);
      if (!last_year && end > today + 15 * DAY) fail(`Forecasts only reach ${iso(today + 15 * DAY)}. For ${iso(start)}, call weather again with last_year true, and say it's last year's weather, not a forecast.`);
      const p = await locate(ctx, place), back = last_year ? 364 * DAY : 0;
      if (end - back > today - 6 * DAY && last_year) fail("These dates last year aren't over a year ago yet. Use the date of the coming trip as start_date.");
      const daily = "temperature_2m_max,temperature_2m_min,precipitation_sum" + (last_year ? "" : ",precipitation_probability_max");
      const j = await getUrl(ctx, `https://${last_year ? "archive-api.open-meteo.com/v1/archive" : "api.open-meteo.com/v1/forecast"}?latitude=${p.lat}&longitude=${p.lon}&daily=${daily}&timezone=auto&start_date=${iso(start - back)}&end_date=${iso(end - back)}`, "Open-Meteo", { waits: [1500, 4000] });
      const d = j.daily;
      if (!d || !d.time || !d.time.length) fail("The weather service sent nothing back. Finish without the weather and say so.");
      return {
        place: p.name, kind: last_year ? "last year's real weather, not a forecast" : "forecast", source: "Open-Meteo",
        days: d.time.map((t, i) => ({ date: t, high_c: d.temperature_2m_max[i], low_c: d.temperature_2m_min[i], rain_mm: d.precipitation_sum[i], ...(d.precipitation_probability_max ? { rain_chance_percent: d.precipitation_probability_max[i] } : {}) }))
      };
    }
  };

  const places_nearby = {
    name: "places_nearby",
    description: "Lists places with a Wikipedia article within 10 km of a town or landmark, with their distance: sights, temples, beaches, forts, museums, but also schools and offices, so choose. Use it to check what is really close by.",
    schema: {
      type: "object",
      properties: { place: { type: "string", description: "The town or landmark to look around." }, limit: { type: "integer", description: "How many, 5 to 40. Default 25." } },
      required: ["place"]
    },
    async run({ place, limit = 25 }, ctx) {
      if (limit < 5 || limit > 40) fail(`limit must be 5 to 40, not ${limit}.`);
      const p = await locate(ctx, place);
      const j = await getUrl(ctx, `${WIKI}&generator=geosearch&ggscoord=${p.lat}%7C${p.lon}&ggsradius=10000&ggslimit=${limit}&prop=coordinates%7Cdescription&colimit=${limit}`, "Wikipedia", { waits: [1500] });
      const rad = Math.PI / 180;
      const km = (c) => 12742 * Math.asin(Math.sqrt(Math.sin((c.lat - p.lat) * rad / 2) ** 2 + Math.cos(p.lat * rad) * Math.cos(c.lat * rad) * Math.sin((c.lon - p.lon) * rad / 2) ** 2));
      const list = ((j.query && j.query.pages) || []).filter((x) => x.coordinates && x.coordinates[0] && x.title !== p.name)
        .map((x) => ({ name: x.title, what: x.description || "", km_away: round(km(x.coordinates[0]), 1) })).sort((a, b) => a.km_away - b.km_away);
      if (!list.length) fail(`Wikipedia has nothing within 10 km of ${p.name}. Try the nearest larger town.`);
      return { around: `${p.name}: ${p.about}`, places: list, note: "Straight-line distances. No opening hours or tickets.", source: "Wikipedia" };
    }
  };

  const ALL = { trip_route, weather, places_nearby, listen, add_notes, finish_notes, read_page, calculate, paper_facts, find_papers, inspect_picture, edit_picture, make_slides, check_slides, live_ranking, model_price };
  return { ALL, ToolError, evaluate, numbersIn, RANKINGS };
})();

if (typeof self !== "undefined") self.WhichAITools = WhichAITools;
if (typeof module !== "undefined") module.exports = WhichAITools;
