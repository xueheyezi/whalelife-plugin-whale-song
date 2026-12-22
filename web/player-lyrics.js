/*! Copyright (c) 2026 Whale Song contributors. SPDX-License-Identifier: AGPL-3.0-only */
/* File overrides stay local. Network lyrics are optional and only retained in this view. */
export const MAX_BYTES = 128 * 1024;
const MAX_LINES = 2000;
const MAX_CHARS = 800;
const LIMIT_ROWS = "歌词行数过多（最多 2000 行）。";

export function parseLyrics(source, kind = "lrc") {
  if (typeof source !== "string" || source.length > MAX_BYTES) throw new Error("歌词文件不能超过 128 KiB。");
  const lines = source.replace(/^\uFEFF/, "").split(/\r\n?|\n/);
  if (lines.length > MAX_LINES + 1) throw new Error(LIMIT_ROWS);
  let offset = 0;
  const rows = [];
  for (const raw of lines) {
    let line = raw.trim();
    if (!line) continue;
    if (kind === "txt") {
      if (line.length > MAX_CHARS) throw new Error("歌词单行过长。");
      rows.push({ ms: null, text: line });
      continue;
    }
    const offsetTag = /^\[offset:\s*([+-]?\d{1,8})\s*\]$/i.exec(line);
    if (offsetTag) { offset = Number(offsetTag[1]); continue; }
    const times = [];
    let stamp;
    while ((stamp = /^\[(\d{1,3}):([0-5]\d)(?:[.:](\d{1,3}))?\]\s*/.exec(line))) {
      times.push((Number(stamp[1]) * 60 + Number(stamp[2])) * 1000 + Number((stamp[3] || "").padEnd(3, "0")));
      if (times.length + rows.length > MAX_LINES) throw new Error(LIMIT_ROWS);
      line = line.slice(stamp[0].length);
    }
    if (!times.length) continue; // Ignore title/artist/encoder and unknown metadata.
    if (line.length > MAX_CHARS) throw new Error("歌词单行过长。");
    for (const ms of times) rows.push({ ms, text: line });
  }
  if (rows.length > MAX_LINES) throw new Error(LIMIT_ROWS);
  if (!rows.some(row => row.text)) throw new Error(kind === "txt" ? "文件没有可显示的歌词。" : "没有读到带时间戳的歌词，请使用 [00:12.34] 这样的 LRC 行。");
  if (kind === "txt") return { timed: false, rows };
  rows.sort((a,b) => a.ms-b.ms);
  const merged = [];
  let groupedChars = 0;
  for (const row of rows) {
    const ms = Math.max(0, row.ms - offset); // Positive LRC offset displays earlier.
    const prev = merged.at(-1);
    if (prev && prev.ms === ms) {
      if (row.text && !prev.text.split("\n").includes(row.text)) {
        groupedChars += row.text.length + 1;
        if (groupedChars > MAX_CHARS * 4) throw new Error("同一时间戳的歌词过多。");
        prev.text = prev.text ? prev.text + "\n" + row.text : row.text;
      }
    } else { merged.push({ ms, text: row.text }); groupedChars = row.text.length; }
  }
  return { timed: true, rows: merged };
}

export function activeLyric(rows, ms) {
  if (!Number.isFinite(ms)) return -1;
  let lo = 0, hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (rows[mid].ms <= ms) lo = mid + 1; else hi = mid;
  }
  return lo - 1;
}

const storeKey = id => "whale-song:local-lyrics:v1:" + encodeURIComponent(id);
const timeText = ms => {
  const sec = Math.floor(ms / 1000);
  return Math.floor(sec / 60) + ":" + String(sec % 60).padStart(2, "0");
};
export const lyricsMarkup = `
  <section class="lyrics-panel" data-lyrics-panel aria-label="成品歌词">
    <button type="button" class="lyrics-toggle" data-lyrics-toggle aria-expanded="false" aria-controls="lyricsBody">
      <span><b>歌词</b> <small data-lyrics-summary></small></span><span data-lyrics-toggle-label></span>
    </button>
    <div id="lyricsBody" data-lyrics-body hidden>
      <div class="lyrics-toolbar">
        <button type="button" data-lyrics-import>导入歌词</button>
        <button type="button" data-lyrics-follow aria-pressed="true" hidden>自动跟随：开</button>
        <button type="button" data-lyrics-remove hidden>移除歌词</button>
        <input type="file" accept=".lrc,.txt" data-lyrics-file hidden>
        <button type="button" data-lyrics-online aria-pressed="false" hidden>联网歌词：关</button>
        <button type="button" data-lyrics-online-retry hidden>重查歌词</button>
      </div>
      <p class="lyrics-empty" data-lyrics-empty></p>
      <div class="lyrics-scroll" data-lyrics-scroll role="region" aria-label="歌词内容" tabindex="0" hidden><ol data-lyrics-list></ol></div>
      <p class="lyrics-note" data-lyrics-note></p>
      <p class="lyrics-message" data-lyrics-message role="status"></p>
      <p class="lyrics-note" data-lyrics-online-source hidden>在线歌词来源：<a href="https://lrclib.net/" target="_blank" rel="noopener noreferrer">LRCLIB</a> · 仅本机临时显示</p>
    </div>
  </section>`;

// The stage can rerender. Keep only this track's embedded text in memory;
// browser-local overrides take precedence and are never sent to the host.
export function createLyricsPlayer({ audio, seekTo, confirmRemove, loadEmbeddedLyrics, canUseOnline, confirmOnline, loadOnlineLyrics }) {
  let root = null, trackId = null, current = null, open = false, follow = true, active = -2, version = 0;
  let buttons = [], lastMessage = "", transient = false;
  let manual = null, embedded = null, hasEmbedded = false, attached = false, openedManually = false;
  let autoState = "idle", epoch = 0;
  const onlineKey = "whale-song:online-lyrics:lrclib:v2";
  let onlineEnabled = false, onlineEligible = false, online = null, onlineState = "idle", onlineRequest = null;
  try { onlineEnabled = localStorage.getItem(onlineKey) === "1"; } catch {}
  const refreshCurrent = () => { current = manual ?? embedded ?? online; };
  const onlineMessages = {
    loading: "正在匹配联网歌词…",
    "not-found": "LRCLIB 未找到匹配歌词，可手动导入。",
    ambiguous: "找到多个可能的版本，已避免错配；可手动导入。",
    unavailable: "联网歌词暂不可读，可稍后重查或手动导入。",
    "rate-limited": "歌词服务要求等待，请稍后再查。",
    busy: "歌词查询正忙，请稍后重查。",
    "not-eligible": "这首成品缺少可靠的歌曲信息，未联网。",
  };
  function clearOnline() {
    onlineRequest?.abort();
    onlineRequest = null;
    online = null;
    onlineState = "idle";
    refreshCurrent();
  }
  const el = key => root?.querySelector("[data-lyrics-" + key + "]");
  function read(id) {
    try {
      const raw = localStorage.getItem(storeKey(id));
      if (!raw || raw.length > MAX_BYTES * 2 + 256) return null;
      const saved = JSON.parse(raw);
      if (!["txt","lrc"].includes(saved?.kind)) return null;
      return parseLyrics(saved.source, saved.kind);
    } catch { return null; }
  }
  function center(line, animate = false) {
    const scroll = el("scroll");
    if (!scroll || !line || !scroll.clientHeight) return;
    const delta = line.getBoundingClientRect().top - scroll.getBoundingClientRect().top - (scroll.clientHeight - line.offsetHeight)/2;
    const smooth = animate && !audio.paused && !audio.seeking && !matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (Math.abs(delta) > 1) scroll.scrollTo({ top: scroll.scrollTop + delta, behavior: smooth ? "smooth" : "instant" });
  }
  function sync(force = false) {
    if (!root?.isConnected || !open || !current?.timed || !buttons.length) return;
    const ms = audio.dataset.trackId === trackId ? Math.round((audio.currentTime || 0)*1000) : 0;
    const next = activeLyric(current.rows, ms);
    if (!force && next === active) return;
    if (active >= 0) buttons[active]?.removeAttribute("aria-current");
    const advanced = !force && active >= 0 && next === active + 1;
    active = next;
    if (active >= 0) buttons[active]?.setAttribute("aria-current","true");
    if (follow) center(buttons[Math.max(active,0)], advanced);
  }
  function setFollow(value) {
    follow = value;
    const button = el("follow");
    if (!button) return;
    button.setAttribute("aria-pressed", String(value));
    button.textContent = "自动跟随：" + (value ? "开" : "关");
    if (follow) sync(true);
  }
  function note(text) {
    lastMessage = text;
    if (el("message")) el("message").textContent = text;
  }
  async function loadAutomatic() {
    if (!open || !hasEmbedded || manual || autoState !== "idle") return;
    const task = epoch;
    autoState = "loading";
    paint();
    try {
      const loaded = await loadEmbeddedLyrics(trackId);
      if (task !== epoch) return;
      embedded = loaded?.rows?.length ? loaded : null;
      autoState = "ready";
    } catch {
      if (task !== epoch) return;
      autoState = "failed";
    }
    refreshCurrent();
    paint();
  }
  async function loadOnline() {
    if (!root || !open || !onlineEnabled || !onlineEligible || current || onlineState !== "idle") return;
    const request = new AbortController();
    onlineRequest = request;
    onlineState = "loading";
    paint();
    try {
      const result = await loadOnlineLyrics(trackId,request.signal);
      if (onlineRequest !== request) return;
      online = result?.state === "found" && result.lyrics?.rows?.length ? result.lyrics : null;
      onlineState = online ? "found" : Object.hasOwn(onlineMessages,result?.state) ? result.state : "unavailable";
    } catch {
      if (onlineRequest !== request) return;
      onlineState = "unavailable";
    }
    onlineRequest = null;
    refreshCurrent();
    paint();
  }

  function paint() {
    if (!root) return;
    el("toggle").setAttribute("aria-expanded",String(open));
    el("toggle-label").textContent = open ? "收起歌词 ▴" : "展开歌词 ▾";
    root.classList.toggle("has-lines",Boolean(open && current));
    root.classList.toggle("synced",Boolean(open && current?.timed));
    el("summary").textContent = !current
      ? (hasEmbedded && ["idle","loading"].includes(autoState) ? (attached ? "有原曲歌词" : "有内嵌歌词") : "尚未关联")
      : (manual ? "" : online ? "联网匹配 · " : attached ? "原曲歌词 · " : "自动继承 · ") + (current.timed ? "逐行同步" : "纯文本");
    el("body").hidden = !open;
    if (!open) { el("list").replaceChildren(); buttons = []; return; }
    const list = el("list"), frag = document.createDocumentFragment();
    buttons = [];
    if (current) for (const [idx, row] of current.rows.entries()) {
      const li = document.createElement("li");
      if (current.timed) {
        const b = document.createElement("button");
        b.type = "button"; b.dataset.lyricIndex = String(idx);
        const t = document.createElement("span");
        t.className = "lyric-time"; t.textContent = timeText(row.ms);
        const words = document.createElement("span"); words.textContent = row.text || "♪";
        b.append(t, words); li.append(b); buttons.push(b);
      } else li.textContent = row.text;
      frag.append(li);
    }
    list.replaceChildren(frag);
    el("scroll").hidden = !current;
    el("empty").hidden = !!current;
    el("empty").textContent = onlineMessages[onlineState] ?? (autoState === "loading" ? "正在读取原曲的内嵌歌词…"
      : autoState === "failed" ? "暂时读不到内嵌歌词，重新展开可重试，也可以手动导入。"
      : "这首成品没有可用的内嵌歌词。导入带时间戳的 LRC，即可随音乐逐行显示。");
    el("online").hidden = !canUseOnline() || (!onlineEligible && !onlineEnabled);
    el("online").setAttribute("aria-pressed",String(onlineEnabled));
    el("online").textContent = "联网歌词：" + (onlineEnabled ? "开" : "关");
    el("online-retry").hidden = !onlineEligible || !onlineEnabled || Boolean(current) || !["busy","rate-limited","unavailable","not-found"].includes(onlineState);
    el("online-source").hidden = !online || Boolean(manual || embedded);
    el("import").textContent = manual ? "替换歌词" : (embedded || online) ? "导入自选歌词" : "导入歌词";
    el("remove").hidden = !manual;
    el("remove").textContent = hasEmbedded ? (attached ? "恢复原曲歌词" : "恢复内嵌歌词") : "移除歌词";
    el("follow").hidden = !current?.timed;
    el("note").textContent = (current?.timed ? "点击歌词跳转；手动滚动会暂停跟随。" : current ? "纯文本没有时间戳，不会自动滚动。" : "支持 UTF-8 的 .lrc 和 .txt，最大 128 KiB。") + (transient ? " 当前仅临时显示。" : manual ? " 自选歌词只保存在此浏览器。"
      : embedded ? " 由原曲文件继承，不联网找词，不会随音频导出或发送。" : online ? " 查询结果不保存，不随音频导出或发送。" : " 手动导入的歌词只保存在此浏览器。");
    el("message").textContent = lastMessage;
    active = -2; setFollow(follow); sync(true);
  }
  async function importFile(file) {
    if (!file || !trackId) return;
    const id = trackId, task = ++version;
    try {
      const kind = /\.lrc$/i.test(file.name) ? "lrc" : /\.txt$/i.test(file.name) ? "txt" : "";
      if (!kind) throw new Error("请选择 .lrc 或 .txt 歌词文件。");
      if (file.size > MAX_BYTES) throw new Error("歌词文件不能超过 128 KiB。");
      let source;
      try { source = new TextDecoder("utf-8",{fatal:true}).decode(await file.arrayBuffer()); }
      catch { throw new Error("读取失败，请将歌词保存为 UTF-8 编码再导入。"); }
      const parsed = parseLyrics(source, kind);
      if (trackId !== id || task !== version) return;
      try {
        localStorage.setItem(storeKey(id), JSON.stringify({source,kind})); transient = false;
      } catch { transient = true; }
      manual = parsed; clearOnline(); follow = true; note(transient ? "存储不可用，歌词仅供本次查看。" : "");
      paint();
    } catch (e) {
      if (trackId === id && task === version) note(e.message || "无法读取歌词。");
    }
  }
  function forget(id, restore = false) {
    try { localStorage.removeItem(storeKey(id)); } catch {}
    if (id === trackId) {
      ++version;
      manual = null; transient = false; follow = true;
      if (!restore) { ++epoch; embedded = null; hasEmbedded = false; autoState = "idle"; clearOnline(); }
      else if (autoState === "failed") autoState = "idle";
      refreshCurrent(); note(""); paint();
      if (restore) { void loadAutomatic(); void loadOnline(); }
    }
  }
  function mount(node, track) {
    root = node;
    if (!node || !track) {
      buttons = []; clearOnline();
      if (attached) { ++epoch; trackId = null; embedded = null; autoState = "idle"; refreshCurrent(); }
      return;
    }
    onlineEligible = Boolean(canUseOnline() && track.onlineLyricsEligible && !track.hasEmbeddedLyrics && !track.hasAttachedLyrics);
    if (!onlineEligible && (online || onlineRequest)) clearOnline();
    if (track.id !== trackId || attached !== Boolean(track.hasAttachedLyrics)) {
      trackId = track.id; ++version; ++epoch;
      manual = read(track.id); embedded = null; clearOnline();
      attached = Boolean(track.hasAttachedLyrics);
      hasEmbedded = Boolean(track.hasEmbeddedLyrics || attached);
      autoState = "idle";
      if (!openedManually) open = Boolean(manual || hasEmbedded || (onlineEligible && onlineEnabled));
      refreshCurrent(); transient = false;
      lastMessage = ""; follow = true;
    }
    el("toggle").onclick = () => {
      openedManually = true;
      open = !open;
      if (open && autoState === "failed") autoState = "idle";
      if (!open) clearOnline();
      paint();
      void loadAutomatic();
      void loadOnline();
    };
    el("online").onclick = async () => {
      if (!canUseOnline() || (!onlineEligible && !onlineEnabled)) return;
      if (!onlineEnabled && !(await confirmOnline())) return;
      if ((!onlineEligible && !onlineEnabled) || !root) return;
      onlineEnabled = !onlineEnabled;
      try { localStorage.setItem(onlineKey,onlineEnabled ? "1" : "0"); } catch {}
      clearOnline();
      paint();
      void loadOnline();
    };
    el("online-retry").onclick = () => { clearOnline(); void loadOnline(); };
    el("import").onclick = () => el("file").click();
    el("file").onchange = e => { const file = e.target.files?.[0]; e.target.value = ""; void importFile(file); };
    el("remove").onclick = async () => {
      const id = trackId;
      if (await confirmRemove(hasEmbedded,attached) && trackId === id) {
        forget(id,true);
        note(hasEmbedded ? (attached ? "已恢复原曲歌词。" : "已移除自选歌词，恢复内嵌歌词。") : "歌词已移除，音频未更改。");
        el("import")?.focus({preventScroll:true});
      }
    };
    el("follow").onclick = () => setFollow(!follow);
    const scroll = el("scroll");
    const pauseFollowing = () => { if (current?.timed && follow) setFollow(false); };
    for (const evt of ["wheel","touchmove"]) scroll.addEventListener(evt,pauseFollowing,{passive:true});
    scroll.addEventListener("keydown",e=>{ if (["PageUp","PageDown","ArrowUp","ArrowDown","Home","End"].includes(e.key)) pauseFollowing(); });
    el("list").onclick = e => {
      const btn = e.target.closest("[data-lyric-index]");
      if (!btn || !current?.timed) return;
      const row = current.rows[Number(btn.dataset.lyricIndex)];
      if (row) { setFollow(true); seekTo(trackId,row.ms/1000); }
    };
    paint();
    void loadAutomatic();
    void loadOnline();
  }
  return { mount, sync, forget };
}
