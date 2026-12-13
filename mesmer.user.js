// ==UserScript==
// @name         Mesmer — AI text flagger
// @namespace    mesmer
// @version      1.4.1
// @description  Highlights passages that read as AI-written or AI-edited, in the text of pages you read and in text boxes as you write.
// @match        *://*/*
// @noframes
// @run-at       document-idle
// @grant        GM_xmlhttpRequest
// @grant        GM.xmlHttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM.getValue
// @grant        GM.setValue
// @grant        GM_registerMenuCommand
// @connect      vrbm.net
// @downloadURL  https://vrbm.net/mesmer-3f52212c/k/4f-GvFgwWO4Ds2PGmNPqnz8TXcpBp41K/mesmer.user.js
// @updateURL    https://vrbm.net/mesmer-3f52212c/k/4f-GvFgwWO4Ds2PGmNPqnz8TXcpBp41K/mesmer.user.js
// ==/UserScript==

(async () => {
  "use strict";
  const API = "https://vrbm.net/mesmer-3f52212c/k/4f-GvFgwWO4Ds2PGmNPqnz8TXcpBp41K/api/detect";
  const LOCAL = /^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(API);   // the local-only build talks to this Mac alone
  const HOST = location.hostname;

  const MIN_WORDS_FIELD = 40;     // shorter text can't be judged
  const CHUNK_MIN = 120;          // page text is sent in chunks of whole paragraphs
  const CHUNK_MAX = 400;
  const MAX_CHUNKS = 40;
  const DEBOUNCE_MS = 2500;       // after typing stops
  const GAP_MS = 3500;            // between requests: stays under the 20/min key limit

  // ---------- works in Tampermonkey, Violentmonkey and Userscripts (Safari) ----------
  const G = typeof GM !== "undefined" ? GM : {};
  const xhr = typeof GM_xmlhttpRequest === "function" ? GM_xmlhttpRequest : G.xmlHttpRequest?.bind(G);
  async function getVal(k, d) {
    try { if (G.getValue) return await G.getValue(k, d); if (typeof GM_getValue === "function") return GM_getValue(k, d); } catch {}
    try { return JSON.parse(localStorage.getItem("mesmer:" + k)) ?? d; } catch { return d; }
  }
  async function setVal(k, v) {
    try { if (G.setValue) return await G.setValue(k, v); if (typeof GM_setValue === "function") return GM_setValue(k, v); } catch {}
    try { localStorage.setItem("mesmer:" + k, JSON.stringify(v)); } catch {}
  }
  const menu = typeof GM_registerMenuCommand === "function" ? GM_registerMenuCommand : null;

  const offHosts = new Set(await getVal("offHosts", []));
  const toggleSite = async () => {
    offHosts.has(HOST) ? offHosts.delete(HOST) : offHosts.add(HOST);
    await setVal("offHosts", [...offHosts]); location.reload();
  };
  menu?.(offHosts.has(HOST) ? `Turn Mesmer on for ${HOST}` : `Turn Mesmer off for ${HOST}`, toggleSite);
  if (offHosts.has(HOST)) return;
  menu?.("Rescan this page", () => scanPage(true));
  menu?.("Clear highlights", clearPage);

  // ---------- styles: highlights in the page, controls in a shadow root ----------
  const css = document.createElement("style");
  css.textContent = `::highlight(mesmer-ai){background-color:rgba(255,79,160,.30)}
    ::highlight(mesmer-edited){background-color:rgba(241,213,72,.42)}`;
  (document.head || document.documentElement).appendChild(css);
  const HL = typeof Highlight === "function" && window.CSS?.highlights ? { ai: new Highlight(), ai_edited: new Highlight() } : null;
  if (HL) { CSS.highlights.set("mesmer-ai", HL.ai); CSS.highlights.set("mesmer-edited", HL.ai_edited); }

  const shell = document.createElement("mesmer-ui");
  shell.style.cssText = "all:initial;display:block;position:fixed;inset:0 auto auto 0;width:0;height:0;margin:0;padding:0;border:0;" +
                        "background:none;overflow:visible;z-index:2147483646;pointer-events:none";
  const root = shell.attachShadow({ mode: "closed" });
  root.innerHTML = `<style>
    * { box-sizing: border-box; font: 500 12px/1.25 "Avenir Next", -apple-system, system-ui, sans-serif; }
    .b { position: fixed; pointer-events: auto; cursor: pointer; border: 0; border-radius: 999px;
         padding: 4px 9px 4px 7px; display: flex; align-items: center; gap: 6px; color: #1d2942;
         background: #fff; box-shadow: 0 1px 3px rgba(29,41,66,.25), 0 0 0 1px rgba(29,41,66,.12); }
    .b i { width: 8px; height: 8px; border-radius: 50%; background: #9aa3b2; flex: none; }
    .b.ai i { background: #ff4fa0; } .b.ai_edited i { background: #e0bf1c; } .b.human i { background: #2f8f6a; }
    .b.human { opacity: .55; } .b.human:hover { opacity: 1; }
    .b.busy i { animation: p 1s ease-in-out infinite alternate; } @keyframes p { to { opacity: .25; } }
    /* Progress while checking: a filled track for the share done, and a sweep that shows a request is in flight. */
    .b { overflow: hidden; }
    .b.busy::before, .b.busy::after { content: ""; position: absolute; left: 0; bottom: 0; height: 3px; background: #ff4fa0; }
    .b.busy::before { width: calc(var(--p, 0) * 100%); opacity: .55; transition: width .4s ease-out; }
    .b.busy::after { width: 34%; opacity: .9; animation: sweep 1.3s ease-in-out infinite; }
    @keyframes sweep { from { transform: translateX(-110%); } to { transform: translateX(310%); } }
    .el { color: #66728a; font-variant-numeric: tabular-nums; }
    .b:focus-visible, .x:focus-visible { outline: 2px solid #1d2942; outline-offset: 2px; }
    .chip { padding-right: 4px; }
    .chip b { font-weight: 700; }
    .t { position: fixed; pointer-events: none; display: flex; align-items: center; gap: 4px; border-radius: 999px;
         padding: 1px 6px 1px 5px; font-size: 10px; font-weight: 700; letter-spacing: .02em; color: #1d2942;
         background: #fff; box-shadow: 0 1px 2px rgba(29,41,66,.25), 0 0 0 1px rgba(29,41,66,.14); white-space: nowrap; }
    .t i { width: 6px; height: 6px; border-radius: 50%; background: #ff4fa0; flex: none; }
    .t.ai_edited i { background: #e0bf1c; }
    .x { all: unset; cursor: pointer; padding: 0 6px; margin-left: 2px; color: #66728a; border-left: 1px solid rgba(29,41,66,.15); }
    .x:hover { color: #1d2942; }
    .pop { position: fixed; pointer-events: auto; width: min(380px, 90vw); max-height: 50vh; overflow: auto;
           background: #fdfdfe; color: #1d2942; border-radius: 10px; padding: 12px 14px;
           box-shadow: 0 8px 28px rgba(29,41,66,.28), 0 0 0 1px rgba(29,41,66,.1); }
    .pop h3 { font: 700 15px/1.2 "Avenir Next Condensed", "Avenir Next", system-ui, sans-serif; margin: 0 0 6px; }
    .pop p { margin: 0 0 8px; color: #4b5872; }
    .pop q { display: block; quotes: none; font: 14px/1.45 "Iowan Old Style", Georgia, serif; padding: 6px 8px;
             margin: 0 0 6px; border-radius: 4px; background: rgba(255,79,160,.16); }
    .pop q.ai_edited { background: rgba(241,213,72,.3); }
    .pop q small { display: block; font: 500 11px/1.3 "Avenir Next", system-ui, sans-serif; color: #4b5872; margin-top: 2px; }
    .pop button { all: unset; cursor: pointer; text-decoration: underline; color: inherit; margin-right: 12px; }
    @media (prefers-color-scheme: dark) {
      .b, .t { background: #232c3d; color: #e6e9ef; } .pop { background: #1b2232; color: #e6e9ef; }
      .pop p, .pop q small, .x, .el { color: #a9b2c3; }
    }
    @media (prefers-reduced-motion: reduce) { .b.busy i { animation: none; } .b.busy::after { animation: none; width: 100%; opacity: .25; } }
  </style>`;
  document.documentElement.appendChild(shell);
  // The top layer keeps the controls above the page and tied to the screen even when the page
  // transforms or filters its root element (which would otherwise carry "fixed" boxes away).
  try { shell.popover = "manual"; shell.showPopover(); } catch {}
  // Every control is placed at measured screen coordinates. If the shell's own origin is not the
  // screen's corner (a transformed ancestor, a zoomed visual viewport), the difference is taken off.
  const moveTo = (el, x, y) => { const o = shell.getBoundingClientRect(); el.style.left = `${x - o.left}px`; el.style.top = `${y - o.top}px`; };
  function placeChip() {
    if (!chip) return;
    const vv = window.visualViewport, w = chip.offsetWidth, h = chip.offsetHeight;
    const right = vv ? vv.offsetLeft + vv.width : document.documentElement.clientWidth;
    const bottom = vv ? vv.offsetTop + vv.height : document.documentElement.clientHeight;
    moveTo(chip, Math.max(4, right - w - 14), Math.max(4, bottom - h - 14));
  }

  // ---------- request queue ----------
  const queue = [];
  let running = false, nextAt = 0;
  const enqueue = job => { queue.push(job); pump(); };
  async function pump() {
    if (running || !queue.length) return;
    running = true;
    const wait = Math.max(0, nextAt - Date.now());
    if (wait) await sleep(wait);
    const job = queue.shift();
    let res;
    try { res = await post(job.texts); } catch (e) { res = { status: 0, body: { error: String(e.message || e) } }; }
    nextAt = Date.now() + GAP_MS;
    if (res.status === 503 || res.status === 504) {           // model loading or busy: retry
      job.onWait?.(res.status === 503 ? "Loading the model, a minute or more" : "Mesmer is busy, retrying");
      nextAt = Date.now() + 1000 * (res.body?.retry_after || 20);
      if ((job.tries = (job.tries || 0) + 1) < (LOCAL ? 150 : 20)) queue.unshift(job);
    } else if (res.status === 429) {
      job.onWait?.("Rate limit reached; waiting…");
      nextAt = Date.now() + 60_000; queue.unshift(job);
    } else if (res.status === 200) {
      job.onDone(res.body.results || [res.body]);
    } else {
      job.onFail?.(res.body?.error || `error ${res.status}`);
    }
    running = false; pump();
  }
  async function post(texts) {
    if (LOCAL) {   // the local server loads the model on demand: ask it to start, then wait, rather than queue behind the load
      const h = await call("GET", API.replace("/v1/detect", "/health"), undefined, 8000).catch(() => null);
      if (!h || h.status !== 200) throw new Error("the detector on this Mac isn't running");
      if (!h.body.loaded) {
        if (!h.body.loading) await call("POST", API.replace("/v1/detect", "/v1/warm"), "{}", 8000).catch(() => {});
        return { status: 503, body: { retry_after: 5 } };
      }
    }
    return call("POST", API, JSON.stringify({ texts }), 95_000);
  }
  function call(method, url, data, ms) {
    return new Promise((resolve, reject) => {
      if (!xhr) return reject(new Error("userscript manager can't make requests"));
      const t = setTimeout(() => resolve({ status: 504, body: {} }), ms + 5000);
      xhr({
        method, url, timeout: ms, anonymous: true,
        headers: { "Content-Type": "application/json" },
        data,
        onload: r => {
          clearTimeout(t);
          let b = {}; try { b = JSON.parse(r.responseText ?? r.response); } catch {}
          resolve({ status: r.status, body: b });
        },
        onerror: () => { clearTimeout(t); reject(new Error("network error")); },
        ontimeout: () => { clearTimeout(t); resolve({ status: 504, body: {} }); },
      });
    });
  }
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const words = s => (s.match(/\S+/g) || []).length;
  const pct = x => Math.round(100 * (x || 0));
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const NAME = { ai: "AI-written", ai_edited: "AI-edited", human: "Reads as human" };
  const PILL = { ai: "AI", ai_edited: "Mixed", human: "Human" };   // short labels shown on pills
  const flaggedOf = r => (r.sentences || []).filter(s => s.label && s.label !== "human");

  // ---------- highlights (CSS Custom Highlights: the page's DOM is never changed) ----------
  const owned = new Map();   // key -> ranges we added
  function highlight(key, els, sentences) {
    if (!HL) return 0;
    unhighlight(key);
    const maps = els.map(textMap), mine = [], marks = [];
    let prev = null;
    for (const s of sentences) {
      for (let k = 0; k < maps.length; k++) {
        const rg = findRange(maps[k], s.text);
        if (!rg) continue;
        const label = s.label === "ai" ? "ai" : "ai_edited";
        HL[label].add(rg); mine.push(rg);
        // One labelled pill per run of same-label sentences in a paragraph, so the
        // colour reads as Mesmer's mark and not as part of the page.
        if (typeof key === "string" && (!prev || prev.k !== k || prev.label !== label)) {
          const tag = document.createElement("div");
          tag.className = `t ${label}`; tag.innerHTML = `<i></i>${PILL[label]}`;
          root.appendChild(tag); marks.push({ tag, rg });
        }
        prev = { k, label };
        break;
      }
    }
    owned.set(key, mine);
    if (marks.length) { pills.set(key, marks); marks.forEach(placeTag); }
    return mine.length;
  }
  function unhighlight(key) {
    for (const rg of owned.get(key) || []) { HL.ai.delete(rg); HL.ai_edited.delete(rg); }
    owned.delete(key);
    for (const m of pills.get(key) || []) m.tag.remove();
    pills.delete(key);
  }
  // Pills sit in the margin beside the start of a passage, or just above it when there is no margin.
  const pills = new Map();   // key -> [{ tag, rg }]
  function placeTag({ tag, rg }) {
    const r = rg.getClientRects()[0];
    if (!r || r.bottom < 0 || r.top > innerHeight || (!r.width && !r.height)) { tag.style.display = "none"; return; }
    const node = rg.startContainer, host = (node.nodeType === 1 ? node : node.parentElement)?.closest(BLOCK + ", div");
    const over = document.elementFromPoint(Math.min(innerWidth - 1, r.left + 3), r.top + r.height / 2);   // a dialog or bar on top?
    if (host && over && !host.contains(over) && !over.contains(host)) { tag.style.display = "none"; return; }
    tag.style.display = "";
    const w = tag.offsetWidth, h = tag.offsetHeight;
    const edge = Math.min(r.left, host ? host.getBoundingClientRect().left : r.left);   // the paragraph's left edge
    const inMargin = edge - w - 6 >= 2;
    moveTo(tag, inMargin ? edge - w - 6 : Math.max(2, r.left), inMargin ? r.top + (r.height - h) / 2 : r.top - h - 1);
  }
  // Collapse whitespace while remembering where each kept character came from.
  function textMap(container) {
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    let flat = "", pos = [], prevSpace = true;
    for (let n; (n = walker.nextNode());) {
      const t = n.data;
      for (let i = 0; i < t.length; i++) {
        const sp = /\s/.test(t[i]);
        if (sp && prevSpace) continue;
        flat += sp ? " " : t[i]; pos.push([n, i]); prevSpace = sp;
      }
    }
    return { flat, pos };
  }
  function findRange({ flat, pos }, sentence) {
    const needle = (sentence || "").replace(/\s+/g, " ").trim();
    if (needle.length < 12) return null;
    let i = flat.indexOf(needle), len = needle.length;
    if (i < 0) {                                            // fall back to the first 60 characters
      const head = needle.slice(0, 60);
      i = flat.indexOf(head); len = Math.min(needle.length, flat.length - i);
      if (i < 0) return null;
    }
    const [sn, so] = pos[i], [en, eo] = pos[Math.min(pos.length - 1, i + len - 1)];
    const rg = document.createRange();
    rg.setStart(sn, so); rg.setEnd(en, eo + 1);
    return rg;
  }

  // ---------- page text, reading-mode style ----------
  const SKIP = "mesmer-ui, nav, footer, header, aside, form, button, menu, dialog, code, pre, script, style, noscript, " +
               "textarea, [contenteditable=''], [contenteditable=true], [aria-hidden=true], [role=navigation], " +
               "[role=banner], [role=contentinfo], [role=complementary], [role=dialog], .comments, #comments";
  const BLOCK = "p, li, blockquote, dd, figcaption, td, h1, h2, h3, h4";

  function ownWords(div) {   // words in a div's direct text and inline children
    let n = 0;
    for (const c of div.childNodes) {
      if (c.nodeType === 3) n += words(c.data);
      else if (c.nodeType === 1 && getComputedStyle(c).display.startsWith("inline")) n += words(c.textContent || "");
    }
    return n;
  }
  function readingRoot() {
    const score = new Map();
    for (const el of document.querySelectorAll("p, div, td, li")) {
      if (el.closest(SKIP)) continue;
      const w = el.tagName === "DIV" ? ownWords(el) : words(el.textContent || "");
      if (w < 15) continue;
      const a = el.parentElement, b = a?.parentElement;
      if (a) score.set(a, (score.get(a) || 0) + w);
      if (b) score.set(b, (score.get(b) || 0) + w / 2);
    }
    let best = null, top = 0;
    for (const [el, s] of score) if (s > top) { top = s; best = el; }
    // Widen to the nearest article/main around the best cluster, if there is one.
    const wrap = best?.closest("article, main, [role=main], [itemprop=articleBody]");
    if (wrap && words(wrap.innerText || "") < 20000) best = wrap;
    return top >= 60 ? best : document.body;
  }
  function paragraphs(rootEl) {
    const out = [];
    const cands = rootEl.querySelectorAll(BLOCK + ", div");
    for (const el of cands) {
      if (el.closest(SKIP) || !el.getClientRects().length) continue;
      const post = el.matches(POST_TEXT);
      if (!post) {
        // Inside a post only its own text counts: not the name, date and counters around it.
        if (el.closest(POST_TEXT) || el.closest(POST)) continue;
        if (el.tagName === "DIV") { if (el.querySelector(BLOCK) || ownWords(el) < 15) continue; }
        else if (el.querySelector(BLOCK)) continue;          // innermost blocks only
      }
      const t = (el.innerText || "").trim();
      const w = words(t);
      if (w < 6) continue;
      if (/^H\d$/.test(el.tagName) && w < 12) continue;
      out.push({ el, text: t, w });
    }
    // A div and a div inside it can both qualify; keep the innermost so no text is sent twice.
    return out.filter(a => !out.some(b => b !== a && a.el.contains(b.el)));
  }
  const POST = "[data-testid=tweet]", POST_TEXT = "[data-testid=tweetText]";   // X / Twitter
  // On a feed (a timeline, a comment thread) each post has its own author, so posts are never
  // joined into one chunk; a post under 40 words is too short to judge and is left alone.
  const ITEM = "article, [role=article], [data-testid=tweet]";
  function chunksOf(paras) {
    const chunks = [];
    const feed = new Set(paras.map(p => p.el.closest(ITEM)).filter(Boolean)).size >= 2;
    let cur = null;
    const flush = () => {
      if (!cur) return;
      if (cur.w >= 40) chunks.push(cur);
      else if (chunks.length && chunks.at(-1).item === cur.item) mergeInto(chunks.at(-1), cur);
    };
    for (const p of paras) {
      const item = feed ? p.el.closest(ITEM) : null;
      if (!cur || cur.w >= CHUNK_MIN || cur.w + p.w > CHUNK_MAX || item !== cur.item) {
        flush();
        cur = { els: [], parts: [], w: 0, item };
      }
      cur.els.push(p.el); cur.parts.push(p.text.slice(0, 6000)); cur.w += p.w;
    }
    flush();
    return chunks.slice(0, MAX_CHUNKS).map(c => ({ ...c, text: c.parts.join("\n\n") }));
  }
  const mergeInto = (a, b) => { a.els.push(...b.els); a.parts.push(...b.parts); a.w += b.w; };

  const seen = new Map();          // chunk text -> result (saves requests on rescans)
  const inflight = new Set();      // chunk texts already sent and not yet answered
  let chip = null, hits = [], hitIdx = -1, scanId = 0, tally = { ai: 0, mixed: 0, human: 0 }, lastSig = "";
  const sigOf = chunks => chunks.map(c => c.text.length + ":" + c.text.slice(0, 24)).join("|");
  // soft: a rescan after the page changed (new posts loaded); the pill is kept, not flashed.
  function scanPage(manual, soft) {
    clearPage(soft);
    const id = ++scanId;
    const chunks = chunksOf(paragraphs(readingRoot()));
    lastSig = sigOf(chunks);
    if (!chunks.length) { if (manual) setChip("", "No text long enough to check"); else clearChip(); return; }
    const apply = (c, r) => {
      const f = flaggedOf(r);
      const kind = r.verdict === "ai" ? "ai" : (f.length || r.verdict === "ai_edited") ? "mixed" : "human";
      tally[kind]++;
      if (kind === "human") return;
      const n = highlight(c.text, c.els, f.length ? f : c.parts.map(t => ({ text: t, label: r.verdict })));
      if (n) hits.push(c.els[0]);
    };
    const todo = [];
    let waiting = 0;
    for (const c of chunks) {
      if (seen.has(c.text)) apply(c, seen.get(c.text));
      else if (inflight.has(c.text)) waiting++;          // an earlier scan asked; it rescans when answered
      else todo.push(c);
    }
    let done = chunks.length - todo.length - waiting;
    const progress = () => chip?.style.setProperty("--p", chunks.length ? done / chunks.length : 0);
    const count = () => `${done} of ${chunks.length}`;
    // Page verdict pill: AI (every passage reads as AI), Mixed (some flagged), Human (none).
    const report = () => {
      const more = done < chunks.length;
      const flagged = tally.ai + tally.mixed, n = hits.length || flagged;
      if (flagged) {
        const v = tally.human || tally.mixed ? "ai_edited" : "ai";
        setChip(more ? `busy ${v}` : v, `${n} passage${n === 1 ? "" : "s"} flagged${more ? `, checked ${count()}` : ""}`, PILL[v]);
      } else if (!more) setChip("human", "nothing flagged", PILL.human);
      else setChip("busy", `Checking this page, ${count()}`);
      progress();
    };
    report();
    for (let i = 0; i < todo.length;) {                       // small batches, so the progress bar moves
      const batch = []; let chars = 0;
      while (i < todo.length && batch.length < 8 && chars + todo[i].text.length < 55000) { chars += todo[i].text.length; batch.push(todo[i++]); }
      batch.forEach(c => inflight.add(c.text));
      const settle = () => batch.forEach(c => inflight.delete(c.text));
      enqueue({
        texts: batch.map(c => c.text),
        onWait: msg => { if (id === scanId) { setChip("busy", msg); progress(); } },
        onFail: msg => { settle(); if (id === scanId) { setChip("", `Mesmer: ${msg}`); if (!manual) setTimeout(() => !hits.length && clearChip(), 5000); } },
        onDone: results => {
          settle();
          results.forEach((r, k) => seen.set(batch[k].text, r));
          if (id !== scanId) return scanPage(false, true);     // the page moved on; redraw from what is known
          results.forEach((r, k) => apply(batch[k], r));
          done += batch.length; report();
        },
      });
    }
  }
  function clearPage(keepChip) {
    for (const k of [...owned.keys()]) if (typeof k === "string") unhighlight(k);
    hits = []; hitIdx = -1; tally = { ai: 0, mixed: 0, human: 0 };
    if (!keepChip) clearChip();
  }
  function clearChip() { chip?.remove(); chip = null; chipBusy = 0; }
  // While a pill is busy it shows the seconds elapsed, so a slow model load is visibly still alive.
  let chipBusy = 0;
  const elapsed = since => { const s = Math.round((Date.now() - since) / 1000); return s >= 3 ? ` · ${s}s` : ""; };
  setInterval(() => {
    if (chip && chipBusy) { const e = chip.querySelector(".el"); if (e) e.textContent = elapsed(chipBusy); }
    fields.forEach(st => { if (st.badge && st.busy) { const e = st.badge.querySelector(".el"); if (e) e.textContent = elapsed(st.busy); } });
  }, 1000);
  function setChip(cls, label, verdict) {
    if (!chip) {
      chip = document.createElement("div");
      chip.className = "b chip"; chip.setAttribute("role", "button"); chip.tabIndex = 0;
      chip.addEventListener("click", e => {
        if (e.target.classList?.contains("x")) return openChipMenu();
        if (!hits.length) return;
        hitIdx = (hitIdx + 1) % hits.length;
        hits[hitIdx].scrollIntoView({ block: "center", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
      });
      root.appendChild(chip);
    }
    chip.className = `b chip ${cls}`;
    chipBusy = /\bbusy\b/.test(cls) ? (chipBusy || Date.now()) : 0;
    chip.innerHTML = `<i></i><span>${verdict ? `<b>${esc(verdict)}</b> · ` : ""}${esc(label)}<span class="el">${chipBusy ? elapsed(chipBusy) : ""}</span></span><button class="x" title="Mesmer options" aria-label="Mesmer options">⋯</button>`;
    chip.title = hits.length ? "Click to jump to the next flagged passage" : "";
    placeChip();
  }
  function openChipMenu() {
    closePop();
    pop = document.createElement("div"); pop.className = "pop"; popAnchor = chip;
    pop.innerHTML = `<h3>Mesmer on ${esc(HOST)}</h3>
      <p>Pink, tagged AI: reads as AI-written. Yellow, tagged Mixed: reads as AI-edited.</p>
      <p><button data-a="rescan">Rescan</button><button data-a="clear">Clear highlights</button><button data-a="off">Turn off on this site</button></p>`;
    pop.addEventListener("click", e => {
      const a = e.target.dataset?.a; if (!a) return;
      closePop();
      if (a === "rescan") { seen.clear(); scanPage(true); } else if (a === "clear") clearPage(); else toggleSite();
    });
    root.appendChild(pop); placePop();
  }

  // Scan once the page is visible, and again after in-page navigation.
  const whenVisible = fn => document.hidden ? document.addEventListener("visibilitychange", function h() { if (!document.hidden) { document.removeEventListener("visibilitychange", h); fn(); } }) : fn();
  whenVisible(() => setTimeout(() => scanPage(false), 1200));
  let lastUrl = location.href, autoLeft = 25, lastAuto = 0, moTimer = 0;
  setInterval(() => { if (location.href !== lastUrl) { lastUrl = location.href; autoLeft = 25; whenVisible(() => setTimeout(() => scanPage(false), 1500)); } }, 1500);
  // Feeds add posts as you scroll: rescan when the readable text has changed. At most once every
  // 6 seconds and 25 times per page, so a page that keeps changing can't use up the key's quota.
  function autoRescan() {
    if (document.hidden || !scanId || autoLeft <= 0) return;
    if (Date.now() - lastAuto < 6000) { clearTimeout(moTimer); moTimer = setTimeout(autoRescan, 6000 - (Date.now() - lastAuto)); return; }
    const chunks = chunksOf(paragraphs(readingRoot()));
    if (sigOf(chunks) === lastSig) return;
    if (chunks.some(c => !seen.has(c.text) && !inflight.has(c.text))) { autoLeft--; lastAuto = Date.now(); }
    scanPage(false, true);
  }
  new MutationObserver(() => { clearTimeout(moTimer); moTimer = setTimeout(autoRescan, 2000); })
    .observe(document.body, { childList: true, subtree: true, characterData: true });

  // ---------- text boxes you write in ----------
  const fields = new Map();
  function fieldOf(t) {
    if (!(t instanceof Element)) return null;
    if (t.tagName === "TEXTAREA" && !t.readOnly && !t.disabled) return t;
    if (t.isContentEditable) { let r = t; while (r.parentElement?.isContentEditable) r = r.parentElement; return r; }
    return null;
  }
  const textOf = el => el.tagName === "TEXTAREA" ? el.value : el.innerText;
  document.addEventListener("input", e => {
    const el = fieldOf(e.target);
    if (!el || el.closest("[data-mesmer=off]")) return;
    let st = fields.get(el);
    if (!st) { st = { el, last: "", timer: 0, badge: null, result: null }; fields.set(el, st); }
    unhighlight(el);
    clearTimeout(st.timer);
    st.timer = setTimeout(() => checkField(st), DEBOUNCE_MS);
  }, true);

  function checkField(st) {
    const text = textOf(st.el).trim();
    if (words(text) < MIN_WORDS_FIELD) { removeBadge(st); return; }
    if (text === st.last) return;
    st.last = text;
    showBadge(st, "busy", "Checking");
    enqueue({
      texts: [text.slice(0, 20000)],
      onWait: msg => showBadge(st, "busy", msg),
      onFail: msg => showBadge(st, "", msg),
      onDone: ([r]) => {
        if (textOf(st.el).trim() !== text) return;          // edited meanwhile; a newer check is coming
        st.result = r;
        const v = r.verdict || "human";
        showBadge(st, v, v === "human" ? PILL.human : `${PILL[v] || PILL.ai_edited} ${pct(1 - (r.probs?.human ?? 0))}%`);
        if (st.el.isContentEditable) highlight(st.el, [st.el], flaggedOf(r));
      },
    });
  }
  function showBadge(st, cls, label) {
    if (!st.badge) {
      st.badge = document.createElement("button");
      st.badge.addEventListener("click", ev => { ev.preventDefault(); popAnchor === st.badge ? closePop() : openFieldPop(st); });
      st.badge.addEventListener("mousedown", ev => ev.preventDefault());   // keep focus in the field
      root.appendChild(st.badge);
    }
    st.badge.className = `b ${cls}`;
    st.busy = /\bbusy\b/.test(cls) ? (st.busy || Date.now()) : 0;
    st.badge.innerHTML = `<i></i>${esc(label)}<span class="el">${st.busy ? elapsed(st.busy) : ""}</span>`;
    st.badge.title = "Mesmer: click for details";
    place(st);
  }
  function removeBadge(st) { if (popAnchor === st.badge) closePop(); st.badge?.remove(); st.badge = null; }
  function place(st) {
    if (!st.badge) return;
    if (!st.el.isConnected) { removeBadge(st); fields.delete(st.el); return; }
    const r = st.el.getBoundingClientRect();
    const vis = r.width > 40 && r.height > 16 && r.bottom > 0 && r.top < innerHeight;
    st.badge.style.display = vis ? "" : "none";
    if (!vis) return;
    const b = st.badge.getBoundingClientRect();
    moveTo(st.badge, Math.min(innerWidth - b.width - 4, r.right - b.width - 6), Math.min(innerHeight - b.height - 4, r.bottom - b.height - 6));
  }
  let raf = 0;
  const relayout = () => { if (raf) return; raf = requestAnimationFrame(() => { raf = 0; placeChip(); fields.forEach(place); pills.forEach(ms => ms.forEach(placeTag)); placePop(); }); };
  addEventListener("scroll", relayout, true); addEventListener("resize", relayout);
  window.visualViewport?.addEventListener("resize", relayout); window.visualViewport?.addEventListener("scroll", relayout);
  setInterval(relayout, 800);

  // ---------- popovers ----------
  let pop = null, popAnchor = null;
  function closePop() { pop?.remove(); pop = popAnchor = null; }
  function openFieldPop(st) {
    closePop();
    const r = st.result;
    pop = document.createElement("div"); pop.className = "pop"; popAnchor = st.badge;
    if (!r) pop.innerHTML = `<h3>Mesmer</h3><p>${esc(st.badge?.textContent || "Not checked yet")}</p>`;
    else {
      const v = r.verdict || "human", p = r.probs || {}, f = flaggedOf(r);
      pop.innerHTML = `<h3>${NAME[v]}</h3>
        <p>Human ${pct(p.human)}%, AI-edited ${pct(p.ai_edited)}%, AI-written ${pct(p.ai)}%</p>
        ${f.length ? f.map(s => `<q class="${s.label}">${esc(s.text)}<small>${NAME[s.label]}, ${pct(s.p)}%</small></q>`).join("") : "<p>No sentences flagged.</p>"}`;
    }
    root.appendChild(pop); placePop();
  }
  function placePop() {
    if (!pop || !popAnchor) return;
    const b = popAnchor.getBoundingClientRect(), w = pop.offsetWidth, h = pop.offsetHeight;
    moveTo(pop, Math.max(8, Math.min(innerWidth - w - 8, b.right - w)), b.top - h - 8 > 8 ? b.top - h - 8 : Math.min(innerHeight - h - 8, b.bottom + 8));
  }
  document.addEventListener("keydown", e => { if (e.key === "Escape") closePop(); }, true);
  document.addEventListener("click", e => { if (pop && e.target !== shell) closePop(); }, true);
})();
