// Title cards for agent-browser test videos.
//
// The MCP server loads this into every page (AGENT_BROWSER_INIT_SCRIPTS),
// after every navigation too. It defines window.__ksVideo:
//
//   __ksVideo.start()                          mark the start of the recording; click marks, captions and address bar on
//   __ksVideo.stop()                           click marks, captions and address bar off (call before stopping the recording)
//   __ksVideo.card(title, subtitle, ms, step)  title card over the blurred page for ms (default 6000)
//   __ksVideo.verdict(pass, note, ms)          PASS/FAIL banner at the top for ms (default 6000)
//   __ksVideo.note(text)                       transcript line, shown as a caption while recording
//                                              ("Observed: …" warns when no show() just before had it all in view)
//   __ksVideo.show(selector)                   promise: scroll the element to the middle, outline it 1.5 s,
//                                              resolve {text, whole, hiddenParts, warning?} with only the text in view
//                                              (in view: inside the window and every clipping scroll container,
//                                              with 32 px to spare from their edges)
//   __ksVideo.hold(ms)                         promise that resolves after ms (the card's wait, in the same eval)
//   __ksVideo.until(predicate, timeoutMs)      promise that resolves when predicate() is true (polls every 500 ms)
//   __ksVideo.chapters()                       JSON {t0, chapters[]} for finish-video.mjs
//
// Look (the "Test video title cards" design canvas): a card blurs and dims
// the page behind it and shows a rounded charcoal panel in the middle, with a
// small step label, a large title and a subtitle. A verdict is a compact
// charcoal pill near the top with a green check or red cross, over the page
// left sharp, so the result it's about stays visible.
//
// Click marks (Loom style), from start() to stop(): every real press
// (pointerdown) shows a yellow circle at the pointer that fades in, grows
// with an ease-out curve and fades out in 0.7 s; nothing stays on screen.
// A double-click shows two, each at its own press. A field focused without
// a click (a `fill`) gets the same mark, so the viewer sees where typing
// goes. Script clicks (element.click()) fire no pointer events and show
// nothing. agent-browser's own `--cursor` draws the pointer itself.
//
// Captions, from start() to stop(): each note shows at the bottom of the page
// as white text in a black box (at the bottom, or the top while the pointer
// or the field being typed in is in the bottom 30%), for its reading time (15 characters a second,
// 2 to 12 s; finish-video.mjs keeps the video at real speed for the same
// time). A note written while one is still up joins it as a second line in
// the same box, two lines at most.
// They're drawn into the page, so they're in the recording itself and look
// the same in every player. Captions still up survive a navigation.
//
// Address bar, from start() to stop(): Chrome's screencast has no browser
// chrome, so a slim dark bar across the top of the page shows its URL (as a
// browser does: no https://, a lock, the host bright), following every load and
// in-app route change, and stepping aside while the action is up by it. Each
// new URL becomes a transcript line ("URL: …").
//
// Cards, verdicts, notes and URLs all become lines of the video's VTT transcript.
// card() and verdict() return at once; follow them with `wait <ms>` so the
// next action happens after they're gone. They are inert (no clicks, no
// focus) and hidden from accessibility snapshots. A thin progress bar runs
// along the bottom of each, which keeps the frames changing, so cutting the
// video's still stretches leaves them whole. Chapters live in localStorage,
// so they survive navigation within one origin.
(() => {
  if (window.__ksVideo) return 'ks-video ready';

  const KEY = '__ksVideo';
  const CARD_MS = 6000;
  const VERDICT_MS = 6000;
  const FADE_MS = 200;

  const load = () => {
    try {
      return JSON.parse(localStorage.getItem(KEY)) || { t0: null, chapters: [] };
    } catch {
      return { t0: null, chapters: [] };
    }
  };
  const save = (s) => {
    try {
      localStorage.setItem(KEY, JSON.stringify(s));
    } catch {}
  };

  const CSS = `
    :host { all: initial; }
    .layer { position: fixed; inset: 0; z-index: 2147483647; pointer-events: none;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      animation: in ${FADE_MS}ms ease-out, out ${FADE_MS}ms ease-in forwards;
      animation-delay: 0ms, var(--out-at); }
    .backdrop { position: absolute; inset: 0; background: rgba(20, 22, 26, 0.10);
      -webkit-backdrop-filter: blur(6px); backdrop-filter: blur(6px); }
    .center { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; }
    .card { position: relative; overflow: hidden; min-width: 520px; max-width: min(760px, 86vw);
      box-sizing: border-box; padding: 52px 72px 60px; border-radius: 28px; background: #45474b;
      box-shadow: 0 30px 80px rgba(0, 0, 0, 0.35), 0 4px 14px rgba(0, 0, 0, 0.18);
      display: flex; flex-direction: column; align-items: center; gap: 14px; text-align: center; }
    .step { font-size: 14px; font-weight: 600; letter-spacing: 0.16em; text-transform: uppercase; color: #b9bcc2; }
    .title { font-size: 46px; font-weight: 650; line-height: 1.15; color: #fff; }
    .sub { font-size: 22px; line-height: 1.4; color: #d3d5d9; }
    .top { position: absolute; top: 32px; left: 0; right: 0; display: flex; justify-content: center; }
    .pill { position: relative; overflow: hidden; display: flex; align-items: center; gap: 18px;
      max-width: 86vw; box-sizing: border-box; padding: 18px 32px 22px 22px; border-radius: 22px;
      background: #45474b; box-shadow: 0 20px 50px rgba(0, 0, 0, 0.30), 0 3px 10px rgba(0, 0, 0, 0.16); }
    .icon { flex: none; width: 44px; height: 44px; border-radius: 50%; display: flex; align-items: center; justify-content: center; }
    .pass .icon, .pass .fill { background: #1f9d55; }
    .fail .icon, .fail .fill { background: #d4472f; }
    .label { font-size: 14px; font-weight: 700; letter-spacing: 0.16em; }
    .pass .label { color: #8fe0a8; }
    .fail .label { color: #ffb4a8; }
    .note { font-size: 22px; font-weight: 600; color: #fff; }
    .track { position: absolute; left: 0; right: 0; bottom: 0; height: 5px; background: rgba(255, 255, 255, 0.10); }
    .fill { height: 100%; width: 100%; transform-origin: left; background: rgba(255, 255, 255, 0.55);
      animation: shrink linear forwards; animation-duration: var(--ms); }
    @keyframes shrink { from { transform: scaleX(1); } to { transform: scaleX(0); } }
    @keyframes in { from { opacity: 0; } to { opacity: 1; } }
    @keyframes out { from { opacity: 1; } to { opacity: 0; } }
  `;

  const CHECK = '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
  const CROSS = '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="3" stroke-linecap="round"><path d="M6.5 6.5l11 11M17.5 6.5l-11 11"/></svg>';

  const overlay = (html, ms) => {
    const host = document.createElement('div');
    host.setAttribute('aria-hidden', 'true');
    host.setAttribute('inert', '');
    host.dataset.ksVideo = '';
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `<style>${CSS}</style><div class="layer">${html}</div>`;
    const layer = root.querySelector('.layer');
    layer.style.setProperty('--ms', `${ms}ms`);
    layer.style.setProperty('--out-at', `${Math.max(0, ms - FADE_MS)}ms`);
    (document.body || document.documentElement).appendChild(host);
    setTimeout(() => host.remove(), ms);
  };

  const esc = (v) =>
    String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

  const record = (entry) => {
    const s = load();
    s.chapters.push(entry);
    save(s);
    return entry.t;
  };

  // --- Pointer highlight ----------------------------------------------------
  const ON_KEY = '__ksVideoHighlight';
  const CLICK_MS = 700;
  // One click: a yellow circle fades in fast, grows with an ease-out curve,
  // and fades out as it reaches full size; nothing stays on screen after.
  const POINTER_CSS = `
    :host { all: initial; }
    .wrap { position: fixed; inset: 0; z-index: 2147483646; pointer-events: none; }
    .click { position: absolute; width: 56px; height: 56px; margin: -28px 0 0 -28px; border-radius: 50%;
      background: rgba(255, 204, 0, 0.38); box-shadow: 0 0 0 3px rgba(255, 159, 10, 0.9);
      animation: click ${CLICK_MS}ms cubic-bezier(0.22, 1, 0.36, 1) forwards; }
    @keyframes click {
      0% { transform: scale(0.35); opacity: 0; }
      18% { opacity: 1; }
      100% { transform: scale(1.7); opacity: 0; }
    }
  `;
  let pointerWrap = null;
  let lastPointerAt = 0;
  const highlightOn = () => {
    try {
      return localStorage.getItem(ON_KEY) === '1';
    } catch {
      return false;
    }
  };
  const ensurePointerLayer = () => {
    if (pointerWrap && pointerWrap.isConnected) return true;
    const parent = document.body || document.documentElement;
    if (!parent) return false;
    const host = document.createElement('div');
    host.setAttribute('aria-hidden', 'true');
    host.setAttribute('inert', '');
    host.dataset.ksVideoPointer = '';
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `<style>${POINTER_CSS}</style><div class="wrap"></div>`;
    pointerWrap = root.querySelector('.wrap');
    parent.appendChild(host);
    return true;
  };
  const clickAt = (x, y) => {
    if (!highlightOn() || !ensurePointerLayer()) return;
    const mark = document.createElement('div');
    mark.className = 'click';
    mark.style.left = `${x}px`;
    mark.style.top = `${y}px`;
    pointerWrap.appendChild(mark);
    setTimeout(() => mark.remove(), CLICK_MS + 50);
  };
  // Where the action is, for placing captions out of its way.
  const trackAction = (y) => {
    actionY = y;
    placeCaptions();
    // The address bar steps aside while the action is up by it.
    if (highlightOn() && y != null && y < BAR_H + 24) barAway(BAR_AWAY_MS);
  };
  const listen = { capture: true, passive: true };
  addEventListener('pointermove', (e) => {
    lastPointerAt = Date.now();
    if (highlightOn()) trackAction(e.clientY);
  }, listen);
  // Each press gets its own mark at once, so a double-click shows two. If a
  // double-click arrives with only one press (some drivers send a single
  // press with clickCount 2), dblclick adds the second mark.
  let pressesForDouble = 0;
  let lastDownAt = 0;
  addEventListener('pointerdown', (e) => {
    const now = Date.now();
    pressesForDouble = now - lastDownAt < 500 ? pressesForDouble + 1 : 1;
    lastDownAt = now;
    lastPointerAt = now;
    if (!highlightOn()) return;
    trackAction(e.clientY);
    clickAt(e.clientX, e.clientY);
  }, listen);
  addEventListener('dblclick', (e) => {
    if (!highlightOn() || pressesForDouble >= 2) return;
    clickAt(e.clientX, e.clientY);
  }, listen);
  // A field filled without a click gets the same mark, so the viewer sees
  // where typing goes.
  addEventListener('focusin', (e) => {
    if (!highlightOn() || Date.now() - lastPointerAt < 400) return;
    const el = e.target;
    if (!(el instanceof Element) || !el.matches('input, textarea, select, [contenteditable=""], [contenteditable="true"]')) return;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) return;
    const x = r.left + Math.min(r.width / 2, 60);
    const y = r.top + r.height / 2;
    trackAction(y);
    clickAt(x, y);
  }, listen);
  // --- Captions --------------------------------------------------------------
  const CAPTIONS_KEY = '__ksVideoCaptions';
  const CAPTION_CSS = `
    :host { all: initial; }
    .wrap { position: fixed; left: 0; right: 0; bottom: 12px; z-index: 2147483645; pointer-events: none;
      display: flex; flex-direction: column; align-items: center;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
    .wrap:empty { display: none; }
    .wrap.top { bottom: auto; top: 120px; }
    .cap { max-width: min(80vw, 1100px); box-sizing: border-box; padding: 9px 18px; border-radius: 8px;
      background: rgba(0, 0, 0, 0.86); color: #fff; font-size: 18px; line-height: 1.4; letter-spacing: 0.02em; text-align: center;
      animation: in 150ms ease-out; }
    @keyframes in { from { opacity: 0; } to { opacity: 1; } }
  `;
  const captionMs = (text) => Math.min(12000, Math.max(2000, (text.length / 15) * 1000));
  let captionWrap = null;
  // Captions sit at the bottom unless the action is down there: the pointer,
  // or the field being typed in, in the bottom 30% of the window. Then they
  // move to the top, below where verdict pills show.
  let actionY = null;
  const placeCaptions = () => {
    if (!captionWrap) return;
    let y = actionY;
    const el = document.activeElement;
    if (el && el !== document.body && el.matches?.('input, textarea, select, [contenteditable=""], [contenteditable="true"]')) {
      y = Math.max(y ?? 0, el.getBoundingClientRect().bottom);
    }
    captionWrap.classList.toggle('top', y != null && y > innerHeight * 0.7);
  };
  const loadCaptions = () => {
    try {
      return (JSON.parse(sessionStorage.getItem(CAPTIONS_KEY)) || []).filter((c) => c.until > Date.now());
    } catch {
      return [];
    }
  };
  const drawCaptions = () => {
    const caps = loadCaptions();
    if (!caps.length && !captionWrap) return;
    if (!captionWrap || !captionWrap.isConnected) {
      const parent = document.body || document.documentElement;
      if (!parent) return;
      const host = document.createElement('div');
      host.setAttribute('aria-hidden', 'true');
      host.setAttribute('inert', '');
      host.dataset.ksVideoCaptions = '';
      const root = host.attachShadow({ mode: 'open' });
      root.innerHTML = `<style>${CAPTION_CSS}</style><div class="wrap"></div>`;
      captionWrap = root.querySelector('.wrap');
      parent.appendChild(host);
    }
    // One box, a line per caption.
    captionWrap.innerHTML = caps.length ? `<div class="cap">${caps.map((c) => `<div>${esc(c.text)}</div>`).join('')}</div>` : '';
    placeCaptions();
    if (caps.length) setTimeout(drawCaptions, Math.min(...caps.map((c) => c.until)) - Date.now() + 20);
  };
  const caption = (text) => {
    if (!highlightOn() || !text) return;
    const caps = loadCaptions();
    caps.push({ text, until: Date.now() + captionMs(text) });
    try {
      sessionStorage.setItem(CAPTIONS_KEY, JSON.stringify(caps.slice(-2)));
    } catch {}
    drawCaptions();
  };

  // --- Address bar -----------------------------------------------------------
  // Chrome's screencast records only the page, never the browser's own address
  // bar, so from start() to stop() a slim bar of our own across the top shows
  // the page's URL: updated on every load and every in-app route change
  // (pushState, replaceState, back/forward, hash). It steps aside for 2 s
  // while the pointer is near the top, and while show() frames an element up
  // there, so the app's own header stays usable and visible. Each new URL is
  // also a transcript line ("URL: …").
  const BAR_H = 30;
  const BAR_AWAY_MS = 2000;
  const BAR_CSS = `
    :host { all: initial; }
    .bar { position: fixed; left: 0; right: 0; top: 0; height: ${BAR_H}px; z-index: 2147483644; pointer-events: none;
      display: flex; align-items: center; gap: 8px; padding: 0 14px; box-sizing: border-box;
      background: rgba(32, 33, 36, 0.92); border-bottom: 1px solid rgba(255, 255, 255, 0.08);
      font: 13px/1 ui-monospace, SFMono-Regular, Menlo, monospace; transition: opacity 150ms ease-out; }
    .bar.away { opacity: 0; }
    .lock { flex: none; display: flex; opacity: 0.7; }
    .url { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; color: #9aa0a6; }
    .host { color: #fff; }
  `;
  const LOCK = '<span class="lock"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="#e8eaed" stroke-width="2.5" stroke-linecap="round"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg></span>';
  let barEl = null;
  let barUrl = null;
  let barAwayUntil = 0;
  const placeBar = () => {
    if (barEl) barEl.classList.toggle('away', Date.now() < barAwayUntil);
  };
  const barAway = (ms) => {
    barAwayUntil = Math.max(barAwayUntil, Date.now() + ms);
    placeBar();
    setTimeout(placeBar, ms + 50);
  };
  // A new URL while recording: one transcript line, once per URL in a row.
  const recordUrl = (href) => {
    const s = load();
    if (s.t0 == null || s.lastUrl === href) return;
    s.lastUrl = href;
    s.chapters.push({ kind: 'url', url: href, t: Date.now() });
    save(s);
  };
  const drawBar = () => {
    if (!highlightOn()) {
      if (barEl) barEl.getRootNode().host.remove();
      barEl = null;
      barUrl = null;
      return;
    }
    if (!barEl || !barEl.isConnected) {
      const parent = document.body || document.documentElement;
      if (!parent) return;
      const host = document.createElement('div');
      host.setAttribute('aria-hidden', 'true');
      host.setAttribute('inert', '');
      host.dataset.ksVideoAddress = '';
      const root = host.attachShadow({ mode: 'open' });
      root.innerHTML = `<style>${BAR_CSS}</style><div class="bar"></div>`;
      barEl = root.querySelector('.bar');
      parent.appendChild(host);
      barUrl = null;
    }
    const href = location.href;
    if (href !== barUrl) {
      barUrl = href;
      let u = null;
      try {
        u = new URL(href);
      } catch {}
      // As a browser shows it: no https://, the host bright, the rest dimmed.
      barEl.innerHTML = u && /^https?:$/.test(u.protocol)
        ? `${u.protocol === 'https:' ? LOCK : ''}<span class="url">${u.protocol === 'http:' ? 'http://' : ''}<span class="host">${esc(u.host)}</span>${esc(u.pathname + u.search + u.hash)}</span>`
        : `<span class="url">${esc(href)}</span>`;
      recordUrl(href);
    }
    placeBar();
  };
  for (const m of ['pushState', 'replaceState']) {
    const orig = history[m];
    if (typeof orig !== 'function') continue;
    history[m] = function (...args) {
      const r = orig.apply(this, args);
      setTimeout(drawBar, 0);
      return r;
    };
  }
  addEventListener('popstate', () => drawBar());
  addEventListener('hashchange', () => drawBar());
  // A route change the hooks above missed, or start()/stop() from another tab.
  setInterval(() => {
    if (highlightOn() ? location.href !== barUrl || !barEl || !barEl.isConnected : barEl) drawBar();
  }, 1000);

  // --- Show what an Observed note is based on --------------------------------
  // show(target) scrolls the element to the middle of the window, outlines it
  // for a moment and returns only the text a viewer can read in the frame: text
  // inside the window and clear of the caption box. Never verify with
  // innerText, which includes text scrolled out of view.
  const SHOW_MS = 1500;
  const SHOW_FRESH_MS = 60000;
  let lastShow = null;
  const outline = (r) => {
    if (!ensurePointerLayer()) return;
    const box = document.createElement('div');
    box.style.cssText = `position:absolute;left:${r.left - 4}px;top:${r.top - 4}px;width:${r.width + 8}px;height:${r.height + 8}px;` +
      'box-sizing:border-box;border:3px solid rgba(255,159,10,0.95);border-radius:8px;box-shadow:0 0 0 4px rgba(255,204,0,0.25);';
    pointerWrap.appendChild(box);
    setTimeout(() => box.remove(), SHOW_MS);
  };
  const captionRect = () => {
    const cap = captionWrap && captionWrap.isConnected ? captionWrap.firstElementChild : null;
    return cap ? cap.getBoundingClientRect() : null;
  };
  // The part of the window where el's content can be seen: the window cut by
  // every ancestor that clips its overflow (a grid's own scroll viewport, a
  // panel with overflow: hidden), per axis.
  const clipOf = (el) => {
    const c = { top: 0, left: 0, bottom: innerHeight, right: innerWidth };
    for (let a = el && el.parentElement; a && a !== document.body && a !== document.documentElement; a = a.parentElement) {
      const cs = getComputedStyle(a);
      const clipX = cs.overflowX !== 'visible';
      const clipY = cs.overflowY !== 'visible';
      if (!clipX && !clipY) continue;
      const r = a.getBoundingClientRect();
      if (clipX) { c.left = Math.max(c.left, r.left); c.right = Math.min(c.right, r.right); }
      if (clipY) { c.top = Math.max(c.top, r.top); c.bottom = Math.min(c.bottom, r.bottom); }
    }
    return c;
  };
  // Room an element needs between it and the edges of what clips it, so it
  // isn't flush with a grid's bottom edge or the window's: 32 px, less when the
  // element nearly fills the space (then centred).
  const BUFFER = 32;
  const roomIn = (span, size) => Math.max(0, Math.min(BUFFER, (span - size) / 2));
  const inset = (c, r) => {
    const y = roomIn(c.bottom - c.top, r.height);
    const x = roomIn(c.right - c.left, r.width);
    return { top: c.top + y, bottom: c.bottom - y, left: c.left + x, right: c.right - x };
  };
  // Scroll each scroll container (innermost first: a grid's own viewport) so
  // el clears its edges by the buffer; scrollIntoView alone can leave it at the
  // very edge, or cut off, in a grid that positions its rows itself.
  const ensureBuffer = (el) => {
    for (let a = el.parentElement; a && a !== document.body && a !== document.documentElement; a = a.parentElement) {
      const cs = getComputedStyle(a);
      const r = el.getBoundingClientRect();
      const ar = a.getBoundingClientRect();
      if (/(auto|scroll)/.test(cs.overflowY) && a.scrollHeight > a.clientHeight) {
        const y = roomIn(a.clientHeight, r.height);
        if (r.bottom > ar.top + a.clientTop + a.clientHeight - y) a.scrollTop += r.bottom - (ar.top + a.clientTop + a.clientHeight - y);
        else if (r.top < ar.top + a.clientTop + y) a.scrollTop -= ar.top + a.clientTop + y - r.top;
      }
      if (/(auto|scroll)/.test(cs.overflowX) && a.scrollWidth > a.clientWidth) {
        const x = roomIn(a.clientWidth, r.width);
        if (r.right > ar.left + a.clientLeft + a.clientWidth - x) a.scrollLeft += r.right - (ar.left + a.clientLeft + a.clientWidth - x);
        else if (r.left < ar.left + a.clientLeft + x) a.scrollLeft -= ar.left + a.clientLeft + x - r.left;
      }
    }
  };
  // 1 px of slack for sub-pixel layout.
  const readable = (rect, cap, clip) =>
    rect.width > 0 && rect.height > 0 &&
    rect.top >= clip.top - 1 && rect.left >= clip.left - 1 && rect.bottom <= clip.bottom + 1 && rect.right <= clip.right + 1 &&
    !(cap && rect.bottom > cap.top && rect.top < cap.bottom && rect.right > cap.left && rect.left < cap.right);
  const visibleText = (el) => {
    const cap = captionRect();
    const shown = [];
    let hidden = 0;
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node.nodeValue.replace(/\s+/g, ' ').trim();
      if (!text) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      // A line break (white-space: pre-line, <br>) gives an empty box: no text to read.
      const rects = [...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0);
      if (!rects.length) continue; // not rendered (display: none)
      const clip = clipOf(node.parentElement);
      if (rects.every((r) => readable(r, cap, clip))) shown.push(text);
      else hidden++;
    }
    return { shown, hidden };
  };
  const show = (target) => {
    const el = typeof target === 'string' ? document.querySelector(target) : target;
    if (!(el instanceof Element)) return Promise.reject(new Error(`show: nothing matches ${target}`));
    el.scrollIntoView({ block: 'center', inline: 'nearest' });
    return new Promise((resolve) => {
      // Let the scroll (and a smooth-scrolling page) settle, give the element
      // room inside its scroll containers, then move the captions out of the
      // way and read what is on screen.
      setTimeout(() => ensureBuffer(el), 250);
      setTimeout(() => {
        const r = el.getBoundingClientRect();
        trackAction(r.bottom);
        if (r.top < BAR_H + 8) barAway(SHOW_MS + 1500);
        if (highlightOn()) outline(r);
        const { shown, hidden } = visibleText(el);
        const whole = hidden === 0 && readable(r, captionRect(), inset(clipOf(el), r));
        lastShow = { at: Date.now(), whole };
        resolve({
          text: shown.join(' · '),
          whole,
          hiddenParts: hidden,
          ...(whole ? {} : { warning: 'part of it is outside the window, cut off by a scroll container (a grid\'s viewport) or under the caption: scroll that container and show() each part, and leave out what you could not see' }),
        });
      }, 650);
    });
  };

  // Captions still up, and the address bar while recording, are drawn again
  // after a navigation, once there's a body.
  const drawAll = () => {
    drawCaptions();
    drawBar();
  };
  if (document.readyState === 'loading') addEventListener('DOMContentLoaded', drawAll, { once: true });
  else drawAll();

  window.__ksVideo = {
    start() {
      const s = { t0: Date.now(), chapters: [] };
      save(s);
      try {
        localStorage.setItem(ON_KEY, '1');
      } catch {}
      barUrl = null; // the first URL of this recording is a transcript line
      drawBar();
      return s.t0;
    },
    stop() {
      try {
        localStorage.removeItem(ON_KEY);
      } catch {}
      try {
        sessionStorage.removeItem(CAPTIONS_KEY);
      } catch {}
      if (captionWrap) captionWrap.innerHTML = '';
      drawBar();
      return 'highlight, captions and address bar off';
    },
    card(title, subtitle = '', ms = CARD_MS, step = '') {
      overlay(
        '<div class="backdrop"></div><div class="center"><div class="card">' +
          (step ? `<div class="step">${esc(step)}</div>` : '') +
          `<div class="title">${esc(title)}</div>` +
          (subtitle ? `<div class="sub">${esc(subtitle)}</div>` : '') +
          '<div class="track"><div class="fill"></div></div></div></div>',
        ms,
      );
      return record({ kind: 'card', title: String(title), subtitle: String(subtitle || ''), step: String(step || ''), t: Date.now() });
    },
    verdict(pass, note = '', ms = VERDICT_MS) {
      overlay(
        `<div class="top"><div class="pill ${pass ? 'pass' : 'fail'}">` +
          `<div class="icon">${pass ? CHECK : CROSS}</div>` +
          `<div><div class="label">${pass ? 'PASS' : 'FAIL'}</div>${note ? `<div class="note">${esc(note)}</div>` : ''}</div>` +
          '<div class="track"><div class="fill"></div></div></div></div>',
        ms,
      );
      return record({ kind: 'verdict', pass: !!pass, note: String(note || ''), t: Date.now() });
    },
    note(text) {
      const line = String(text ?? '');
      caption(line);
      const t = record({ kind: 'note', text: line, t: Date.now() });
      // An Observed note must rest on what show() found on screen just before.
      if (/^\s*observed\b/i.test(line)) {
        const fresh = lastShow && Date.now() - lastShow.at < SHOW_FRESH_MS;
        if (!fresh) return { t, warning: 'Observed note without a show() in the last minute: verify with __ksVideo.show(selector) first' };
        if (!lastShow.whole) return { t, warning: 'the last show() target was not wholly in view: the note may claim text that is not on screen' };
      }
      return t;
    },
    show,
    hold(ms) {
      return new Promise((resolve) => setTimeout(() => resolve(`held ${ms} ms`), ms));
    },
    until(predicate, timeoutMs = 120000) {
      const started = Date.now();
      return new Promise((resolve, reject) => {
        const tick = () => {
          let ok = false;
          try {
            ok = !!predicate();
          } catch {}
          if (ok) return resolve(`ready after ${Date.now() - started} ms`);
          if (Date.now() - started >= timeoutMs) return reject(new Error(`not ready after ${timeoutMs} ms`));
          setTimeout(tick, 500);
        };
        tick();
      });
    },
    chapters() {
      return JSON.stringify(load());
    },
  };
  return 'ks-video ready';
})();
