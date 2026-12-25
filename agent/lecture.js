// agent/lecture.js - follows a YouTube video while you watch it. It reads the
// captions as they appear on the screen; it doesn't download anything.

const WhichAILecture = (() => {
  const clock = (s) => {
    s = Math.max(0, Math.floor(s));
    const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, ss = String(s % 60).padStart(2, "0");
    return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
  };
  const seconds = (t) => (/^\d+(:[0-5]?\d){1,2}$/.test(String(t).trim()) ? String(t).trim().split(":").reduce((a, x) => a * 60 + +x, 0) : NaN);
  const videoId = (url) => {
    try {
      const u = new URL(url);
      if (!/(^|\.)youtube\.com$/.test(u.hostname)) return null;
      return u.searchParams.get("v") || (/^\/live\/([\w-]+)/.exec(u.pathname) || [])[1] || null;
    } catch (e) { return null; }
  };

  // Runs inside the YouTube page, every 2 seconds. Collects each caption line
  // once and says where the video is. since = lines the panel already has.
  function watchPage(sid, since) {
    const video = document.querySelector("#movie_player video") || document.querySelector("video");
    if (!video) return { missing: true };
    const player = document.querySelector("#movie_player"), button = document.querySelector(".ytp-subtitles-button");
    let w = window.__whichaiLecture;
    if (!w || w.sid !== sid) {
      if (w && w.obs) w.obs.disconnect();
      w = window.__whichaiLecture = { sid, lines: [], box: null, obs: null, clicked: false };
      w.read = () => {
        if (player && player.classList.contains("ad-showing")) return;
        const shown = [...document.querySelectorAll(".ytp-caption-window-container .caption-visual-line")];
        const texts = (shown.length ? shown : [...document.querySelectorAll(".ytp-caption-window-container .ytp-caption-segment")])
          .map((e) => e.textContent.replace(/\s+/g, " ").trim()).filter(Boolean);
        for (const l of w.lines) l.live = false;
        for (const text of texts) {
          // Automatic captions grow word by word and then roll up: match the
          // same line again instead of adding it twice.
          const known = w.lines.slice(-5).reverse().find((l) => Math.abs(l.t - video.currentTime) < 30 && (text.startsWith(l.text) || l.text.startsWith(text)));
          if (known) { if (text.length > known.text.length) known.text = text; known.live = true; }
          else w.lines.push({ t: video.currentTime, text, live: true });
        }
      };
    }
    const on = button && button.getAttribute("aria-pressed") === "true";
    if (button && !on && !w.clicked && !(player && player.classList.contains("ad-showing"))) { button.click(); w.clicked = true; }
    const box = document.querySelector(".ytp-caption-window-container");
    if (box && box !== w.box) {
      if (w.obs) w.obs.disconnect();
      w.box = box;
      w.obs = new MutationObserver(w.read);
      w.obs.observe(box, { childList: true, subtree: true, characterData: true });
    }
    w.read();
    return {
      url: location.href, t: video.currentTime, duration: Number.isFinite(video.duration) ? video.duration : null,
      paused: video.paused, ended: video.ended, rate: video.playbackRate, hidden: document.hidden,
      ad: !!(player && player.classList.contains("ad-showing")), captions: !!on, lines: w.lines.slice(since)
    };
  }
  function seekPage(t) {
    const v = document.querySelector("#movie_player video") || document.querySelector("video");
    if (v) { v.currentTime = t; v.play().catch(() => {}); }
  }

  /*
   * One listening session. poll(since) returns what watchPage returns.
   * next() waits until `chunk` seconds of video have been watched and gives
   * that part's captions; it also returns when the video ends or you click
   * Finish. onStatus gets a line for the panel.
   */
  function session({ id, title, poll, chunk = 120, every = 2000, now = Date.now, pause, onStatus = () => {} }) {
    const s = { id, title, notes: [], heardFrom: null, heardTo: 0, finished: false, over: "", finish: () => { s.finished = true; } };
    let taken = 0, last = null, lastWall = 0, watched = 0, silent = 0;
    const seen = [];
    pause = pause || ((ms) => new Promise((r) => setTimeout(r, ms)));
    s.next = async (signal) => {
      if (s.over && !s.pendingEnd) return { ended: true, text: "" };
      let misses = 0;
      for (;;) {
        if (signal && signal.aborted) throw Object.assign(new Error("Stopped"), { name: "AbortError" });
        let p = null;
        try { p = await poll(taken); } catch (e) { p = null; }
        if (!p || p.missing) {
          if (++misses < 5) { onStatus("Looking for the video..."); await pause(every); continue; }
          s.over = "the video's tab was closed or can't be read";
          return { ended: true, text: "", why: s.over };
        }
        misses = 0;
        const moved = videoId(p.url) !== id;
        const wall = now();
        if (!moved && !p.ad) {
          if (last !== null) {
            const d = p.t - last;
            // Playing normally, not a jump forward or back.
            if (d > 0 && d <= ((wall - lastWall) / 1000) * p.rate + 3) { watched += d; silent += d; }
          }
          last = p.t; lastWall = wall;
          if (s.heardFrom === null) s.heardFrom = p.t;
          s.duration = p.duration;
          if (p.lines.length) silent = p.lines.some((l) => l.live) ? 0 : silent;
        }
        const over = moved || p.ended || s.finished;
        const ready = p.lines.filter((l) => over || !l.live);
        if (over || (watched >= chunk && ready.length)) {
          // Lines still on screen may grow: leave them for the next part.
          let n = 0;
          while (n < p.lines.length && (over || !p.lines[n].live)) n++;
          const part = p.lines.slice(0, n).filter((l) => !seen.some((x) => x.text === l.text && Math.abs(x.t - l.t) < 5)); // watched again
          taken += n;
          seen.push(...part);
          watched = 0;
          if (over) s.over = moved ? "another video was opened" : p.ended ? "the video ended" : "the person clicked Finish";
          if (part.length || over) {
            if (part.length) s.heardTo = Math.max(s.heardTo, ...part.map((l) => l.t));
            return { ended: !!over, why: s.over, from: part.length ? part[0].t : p.t, to: part.length ? part[part.length - 1].t : p.t, text: withTimes(part) };
          }
        }
        if (!p.lines.length && !taken && silent > 60) return { noCaptions: true };
        onStatus(p.ad ? "Waiting for the ad to finish" : p.paused ? `Paused with the video at ${clock(p.t)}`
          : p.hidden ? "The video's tab is hidden, so captions may stop. Keep it in view"
            : silent > 30 ? `No captions for a while (${clock(p.t)}). Check that CC is on`
              : `Listening at ${clock(p.t)}${p.duration ? ` of ${clock(p.duration)}` : ""}. Next notes in ${clock(Math.max(0, chunk - watched))} of video`);
        await pause(every);
      }
    };
    return s;
  }

  // "[12:40] words words [13:05] words": a time about every 20 seconds.
  function withTimes(lines) {
    let out = "", at = -Infinity;
    for (const l of lines) {
      if (l.t - at >= 20 || l.t < at) { out += `${out ? "\n" : ""}[${clock(l.t)}] `; at = l.t; } else out += " ";
      out += l.text;
    }
    return out;
  }

  // The file you download: opens in any browser, prints well, times link to the video.
  function toHtml(s) {
    const e = (t) => String(t).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
    const link = (t) => `<a href="https://www.youtube.com/watch?v=${encodeURIComponent(s.id)}&amp;t=${Math.floor(seconds(t))}s">${e(t)}</a>`;
    const f = s.final;
    return `<!DOCTYPE html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Notes: ${e(s.title)}</title>
<style>body{max-width:44rem;margin:2rem auto;padding:0 1rem;font:16px/1.55 system-ui,sans-serif;color:#15191e}h1{font-size:1.6rem;line-height:1.25}h2{margin-top:2rem;color:#0b6e4f;font-size:1.2rem}h3{margin:1.2rem 0 .2rem;font-size:1rem}a{color:#0b6e4f}ul,ol{margin:.2rem 0;padding-left:1.3rem}dt{font-weight:600}dd{margin:0 0 .5rem}.m{color:#56606a;font-size:.9rem}</style>
<h1>${e(s.title)}</h1><p class="m">Notes made by Which AI from the video's captions, ${clock(s.heardFrom || 0)} to ${clock(s.heardTo)}. Captions can mishear words, so check anything important.</p>
${f ? `<h2>Summary</h2><ul>${f.summary.map((x) => `<li>${e(x)}</li>`).join("")}</ul><h2>Key terms</h2><dl>${f.key_terms.map((k) => `<dt>${e(k.term)}</dt><dd>${e(k.meaning)}</dd>`).join("")}</dl>` : ""}
<h2>Notes</h2>${s.notes.map((n) => `<h3>${link(n.time)} ${e(n.topic)}</h3><ul>${n.points.map((x) => `<li>${e(x)}</li>`).join("")}</ul>`).join("\n")}
${f ? `<h2>Check yourself</h2><ol>${f.quiz.map((q) => `<li>${e(q.question)}<details><summary>Answer</summary>${e(q.answer)}</details></li>`).join("")}</ol>` : ""}</html>`;
  }

  return { session, watchPage, seekPage, videoId, clock, seconds, toHtml, withTimes };
})();
if (typeof self !== "undefined") self.WhichAILecture = WhichAILecture;
if (typeof module !== "undefined") module.exports = WhichAILecture;
