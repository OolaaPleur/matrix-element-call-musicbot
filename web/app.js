// The web player: a remote control for the music in one call. The page plays no sound; it shows the state
// the bot sends and asks for changes. The link's token is in the address, after the #.
// Everything from tracks and file names is put into the page with textContent.

const token = location.hash.slice(1);
const $ = (id) => document.getElementById(id);
/** the queue has a column of its own; below that it is a tab */
const wide = matchMedia("(min-width: 1100px)");
/** one column with a mini player that opens */
const narrow = matchMedia("(max-width: 799px)");
const dark = matchMedia("(prefers-color-scheme: dark)");

let texts = {};
let language = "en";
let state = null;
let receivedAt = 0;
let tab = "search";
let folder = "";
let dead = false;

// ── texts ────────────────────────────────────────────────────────────────────

function t(key, values = {}) {
  let entry = (texts[language] ?? texts.en ?? {})[key] ?? key;
  if (typeof entry === "object") {
    const form = new Intl.PluralRules(language).select(values.count ?? 0);
    entry = entry[form] ?? entry.other ?? entry.many ?? Object.values(entry)[0];
  }
  return String(entry).replace(/\{(\w+)\}/g, (all, name) => (name in values ? String(values[name]) : all));
}

function translate() {
  document.documentElement.lang = language;
  document.title = t("title");
  for (const node of document.querySelectorAll("[data-text]")) node.textContent = t(node.dataset.text);
  for (const node of document.querySelectorAll("[data-label]")) label(node, t(node.dataset.label));
  for (const node of document.querySelectorAll("[data-placeholder]")) node.placeholder = t(node.dataset.placeholder);
}

function label(node, text) {
  node.setAttribute("aria-label", text);
  if (node.tagName === "BUTTON") node.title = text;
}

// ── small helpers ────────────────────────────────────────────────────────────

const ICONS = {
  play: ["M7 4.5v15l12-7.5z", true],
  pause: ["M7 5h3v14H7zM14 5h3v14h-3z", true],
  prev: ["M6 5h2v14H6zM19 5v14L9 12z", true],
  skip: ["M16 5h2v14h-2zM5 5l10 7-10 7z", true],
  shuffle: ["M3 7h4l10 10h4M3 17h4l3-3M14 10l3-3h4M18 4l3 3-3 3M18 14l3 3-3 3"],
  loop: ["M4 11V9a3 3 0 0 1 3-3h12M16 3l3 3-3 3M20 13v2a3 3 0 0 1-3 3H5M8 21l-3-3 3-3"],
  loopOne: ["M4 11V9a3 3 0 0 1 3-3h12M16 3l3 3-3 3M20 13v2a3 3 0 0 1-3 3H5M8 21l-3-3 3-3M11 10.5l1.5-1v5"],
  volume: ["M4 9v6h4l5 4V5L8 9zM16.5 9a4 4 0 0 1 0 6M19 6.5a8 8 0 0 1 0 11"],
  search: ["M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM20 20l-4-4"],
  queue: ["M4 6h16M4 12h10M4 18h10M18 12v6l3-1.5"],
  folder: ["M3 7a2 2 0 0 1 2-2h4l2 2.5h8a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"],
  playlist: ["M4 6h12M4 11h12M4 16h7M16 19a2 2 0 1 0 0-.1zM18 19v-7l3 1"],
  history: ["M4 12a8 8 0 1 0 2.4-5.7L4 8.5M4 4v4.5h4.5M12 8v4.5l3 2"],
  more: ["M5 12h.01M12 12h.01M19 12h.01"],
  back: ["M15 5l-7 7 7 7"],
  down: ["M5 9l7 7 7-7"],
  close: ["M6 6l12 12M18 6L6 18"],
  now: ["M8 5.5v13l10.5-6.5z", true],
  next: ["M4 6h16M4 12h7M4 18h7M15 11l5 3.5-5 3.5z"],
  end: ["M12 5v14M5 12h14"],
  handle: ["M9 6h.01M15 6h.01M9 12h.01M15 12h.01M9 18h.01M15 18h.01"],
  note: ["M9 18V6l10-2v12M9 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0zM19 16a3 3 0 1 1-6 0 3 3 0 0 1 6 0z"],
  radio: ["M4 10h16v10H4zM7 10l10-6M8 15a1.5 1.5 0 1 0 0-.1M14 13.5h3M14 16.5h3"],
  wait: ["M12 3a9 9 0 1 0 9 9"],
};

function icon(name) {
  const [path, solid] = ICONS[name];
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  if (solid) svg.classList.add("solid");
  const line = document.createElementNS("http://www.w3.org/2000/svg", "path");
  line.setAttribute("d", path);
  svg.append(line);
  return svg;
}

function setIcon(node, name) {
  if (node.dataset.icon === name && node.querySelector(":scope > svg")) return;
  node.dataset.icon = name;
  node.querySelector(":scope > svg")?.remove();
  node.prepend(icon(name));
}

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (name === "class") node.className = value;
    else if (name === "text") node.textContent = value;
    else if (name === "label") label(node, value);
    else if (name === "click") node.addEventListener("click", value);
    else node.setAttribute(name, value);
  }
  node.append(...children);
  return node;
}

const iconButton = (name, text, click, extra = "") =>
  el("button", { type: "button", class: `icon ${extra}`.trim(), label: text, click }, icon(name));

function time(seconds) {
  if (seconds === null || seconds === undefined) return "";
  const s = Math.max(0, Math.floor(seconds));
  const [h, m] = [Math.floor(s / 3600), Math.floor(s / 60) % 60];
  return `${h ? `${h}:${String(m).padStart(2, "0")}` : m}:${String(s % 60).padStart(2, "0")}`;
}

let toastTimer = 0;
function toast(text) {
  $("toast").textContent = text;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $("toast").textContent = ""; }, 4000);
}

function confirmed(text) {
  const dialog = $("confirm");
  $("confirm-text").textContent = text;
  dialog.returnValue = "no";
  dialog.showModal();
  return new Promise((resolve) => dialog.addEventListener("close", () => resolve(dialog.returnValue === "yes"), { once: true }));
}

// ── talking to the bot ───────────────────────────────────────────────────────
// Addresses are relative: the page may live under a path of a web server.

const headers = () => ({ Authorization: `Bearer ${token}` });

class Failed extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function api(path, body) {
  let response;
  try {
    response = await fetch(path, body === undefined ? { headers: headers() } : { method: "POST", headers: headers(), body: JSON.stringify(body) });
  } catch {
    throw new Failed(0, t("lost"));
  }
  if (response.status === 401) expire();
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Failed(response.status, data.error ?? t("lost"));
  return data;
}

/** An action, with what it said or why not. True if it was done. */
async function act(body, control) {
  if (control) control.disabled = true;
  document.body.classList.add("busy");
  try {
    const { message } = await api("api/action", body);
    if (message) toast(message);
    return true;
  } catch (e) {
    toast(e.message);
    return false;
  } finally {
    document.body.classList.remove("busy");
    if (control) control.disabled = false;
    if (control) render();
  }
}

function expire() {
  if (dead) return;
  dead = true;
  $("app").hidden = true;
  $("menu").hidden = true;
  if ($("confirm").open) $("confirm").close();
  $("expired").hidden = false;
}

/** The state stream; a lost connection is tried again, later and later. */
async function listen() {
  let pause = 1000;
  while (!dead) {
    const quiet = new AbortController();
    let watchdog = 0;
    // The bot says something every 20 s: silence means the connection is gone.
    const alive = () => {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => quiet.abort(), 45_000);
    };
    try {
      alive();
      const response = await fetch("api/events", { headers: headers(), signal: quiet.signal });
      if (response.status === 401) return expire();
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let text = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        alive();
        text += value;
        for (let end = text.indexOf("\n\n"); end >= 0; end = text.indexOf("\n\n")) {
          const block = text.slice(0, end);
          text = text.slice(end + 2);
          const event = /^event: (.*)$/m.exec(block)?.[1];
          if (event === "gone") return expire();
          if (event !== "state") continue;
          pause = 1000;
          $("banner").hidden = true;
          receive(JSON.parse(/^data: (.*)$/m.exec(block)[1]));
        }
      }
    } catch { /* tried again below */ } finally {
      clearTimeout(watchdog);
    }
    if (dead) return;
    $("banner").textContent = t("lost");
    $("banner").hidden = false;
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, pause);
      addEventListener("online", () => { clearTimeout(timer); resolve(); }, { once: true });
    });
    pause = Math.min(pause * 2, 30_000);
  }
}

function receive(next) {
  const before = state;
  state = next;
  receivedAt = performance.now();
  if (next.lang !== language || !before) {
    language = next.lang;
    try { localStorage.setItem("language", language); } catch { /* private window */ }
    translate();
    if (before) show(tab);
  }
  render();
  // What just finished belongs to the history; saved queues may have changed in the chat.
  if (tab === "playlists" && before?.queue.length !== next.queue.length) loadPlaylists();
}

// ── pictures ─────────────────────────────────────────────────────────────────
// They need the token, so they are fetched here and shown from memory.

const pictures = new Map();
const wanting = [];
let fetching = 0;

function picture(id, large = false) {
  const key = `${id}${large ? "?large" : ""}`;
  let promise = pictures.get(key);
  if (promise) return promise;
  promise = new Promise((resolve) => {
    wanting.push(async () => {
      try {
        const response = await fetch(`cover/${key}`, { headers: headers() });
        resolve(response.ok ? URL.createObjectURL(await response.blob()) : null);
      } catch {
        pictures.delete(key);
        resolve(null);
      }
    });
    fetchNext();
  });
  pictures.set(key, promise);
  if (pictures.size > 400) {
    const [old, url] = pictures.entries().next().value;
    pictures.delete(old);
    url.then((u) => u && !document.querySelector(`img[src="${u}"]`) && URL.revokeObjectURL(u));
  }
  return promise;
}

function fetchNext() {
  if (fetching >= 4 || !wanting.length) return;
  fetching++;
  wanting.shift()().finally(() => {
    fetching--;
    fetchNext();
  });
}

const seen = new IntersectionObserver((entries) => {
  for (const entry of entries) {
    if (!entry.isIntersecting) continue;
    seen.unobserve(entry.target);
    fill(entry.target, entry.target.dataset.cover);
  }
}, { rootMargin: "200px" });

async function fill(box, id, large = false) {
  const url = await picture(id, large);
  if (url && box.dataset.cover === id) box.replaceChildren(el("img", { src: url, alt: "" }));
}

function art(cover, radio = false) {
  const box = el("span", { class: "art" }, icon(radio ? "radio" : "note"));
  if (cover) {
    box.dataset.cover = cover;
    seen.observe(box);
  }
  return box;
}

// ── rows ─────────────────────────────────────────────────────────────────────

const under = (...parts) => parts.filter(Boolean).join(" · ");

function what(title, sub) {
  const box = el("span", { class: "what" }, el("strong", { text: title }));
  if (sub) box.append(el("small", { class: "muted", text: sub }));
  return box;
}

/** Keep the rows of unchanged things: covers don't blink, focus and scrolling stay. */
function sync(list, items, key, build) {
  const old = new Map([...list.children].map((node) => [node.dataset.key, node]));
  let at = list.firstElementChild;
  for (const [index, item] of items.entries()) {
    const id = key(item);
    let node = old.get(id);
    old.delete(id);
    if (!node) {
      node = build(item, index);
      node.dataset.key = id;
    }
    if (node === at) at = at.nextElementSibling;
    else list.insertBefore(node, at);
  }
  for (const node of old.values()) node.remove();
}

// ── drawing the state ────────────────────────────────────────────────────────

let shownCover = null;

function render() {
  if (!state || dead) return;
  const { track } = state;
  $("room").textContent = state.room || t("title");
  $("status").textContent = state.away ? t("away") : !state.inCall ? (state.loading ? t("loading") : t("not_in_call")) :
    under(t("listeners", { count: state.listeners }), state.loading ? t("loading") : "");

  const title = track?.title ?? (state.loading ? t("loading") : t("nothing_playing"));
  $("title").textContent = title;
  $("artist").textContent = track ? under(track.artist, track.album, track.radio ? t("radio") : "") : "";
  renderArt(track);

  const play = $("play");
  const paused = !track || state.paused;
  setIcon(play, state.loading && !track ? "wait" : paused ? "play" : "pause");
  play.querySelector("svg").classList.toggle("spin", state.loading && !track);
  label(play, t(paused ? "play" : "pause"));
  play.disabled = !track || !state.inCall;
  $("skip").disabled = !track || !state.inCall;
  $("prev").disabled = !state.inCall || !state.history.length;
  $("shuffle").disabled = state.queue.length < 2;
  const loop = $("loop");
  setIcon(loop, state.loop === "track" ? "loopOne" : "loop");
  loop.setAttribute("aria-pressed", String(state.loop !== "off"));
  label(loop, t(`loop_${state.loop}`));
  loop.disabled = !state.inCall;

  if (!dragging.has($("volume"))) {
    $("volume").value = state.volume;
    $("volume-value").textContent = `${state.volume}%`;
    paint($("volume"));
  }
  tickPosition();
  renderQueue();
  renderHistory();
  $("upload-button").hidden = !state.uploads;
}

function renderArt(track) {
  const id = track?.cover ?? null;
  const box = $("art");
  if (id === shownCover && box.firstChild) return;
  shownCover = id;
  $("backdrop").replaceChildren();
  box.dataset.cover = id ?? "";
  box.replaceChildren(icon(track?.radio ? "radio" : "note"));
  if (!id) return accent(null);
  picture(id, true).then((url) => {
    if (shownCover !== id) return;
    if (!url) return accent(null);
    const image = el("img", { src: url, alt: "" });
    image.addEventListener("load", () => accent(image));
    box.replaceChildren(image);
    $("backdrop").replaceChildren(el("img", { src: url, alt: "" }));
  });
}

function position() {
  if (!state?.track) return 0;
  const running = state.playing ? (performance.now() - receivedAt) / 1000 : 0;
  return Math.min(state.position + running, state.track.duration ?? Infinity);
}

function tickPosition() {
  const slider = $("position");
  const duration = state?.track?.duration ?? null;
  slider.disabled = !duration || !state.inCall;
  slider.max = Math.max(1, Math.floor(duration ?? 1));
  $("length").textContent = state?.track?.radio ? t("radio") : time(duration);
  if (dragging.has(slider)) return;
  const at = position();
  slider.value = Math.floor(at);
  $("elapsed").textContent = state?.track ? time(at) : "";
  slider.setAttribute("aria-valuetext", `${time(at)} / ${time(duration)}`);
  paint(slider);
}

/** How far the slider is filled, for the style sheet. */
const paint = (input) => input.style.setProperty("--done", `${(100 * (input.value - input.min)) / (input.max - input.min)}%`);

function renderQueue() {
  if (drag) return; // drawn when the row is let go
  const { queue } = state;
  $("queue-count").textContent = queue.length ? t("tracks", { count: queue.length }) : "";
  $("queue-note").hidden = queue.length > 0;
  $("clear").hidden = !queue.length;
  sync($("queue"), queue, (track) => `${track.id} ${track.unloaded} ${track.title} ${track.cover}`, queueRow);
}

function queueRow(track) {
  const handle = el("span", { class: "handle", label: t("drag"), "aria-hidden": "true" }, icon("handle"));
  const open = el("button", { type: "button", class: "open", click: () => act({ action: "jump", id: track.id }) },
    art(track.cover, track.radio),
    what(track.title, under(track.artist, track.radio ? t("radio") : time(track.duration), track.unloaded ? t("waiting") : "")));
  const more = iconButton("more", t("more"), (event) => queueMenu(event.currentTarget, track.id));
  const row = el("li", { class: track.unloaded ? "item waiting" : "item" }, handle, open, more);
  row.dataset.id = track.id;
  handle.addEventListener("pointerdown", (event) => startDrag(event, row));
  return row;
}

function move(id, offset) {
  const ids = state.queue.map((track) => track.id);
  const from = ids.indexOf(id);
  const to = from + offset;
  if (from < 0 || to < 0 || to >= ids.length) return;
  const rest = ids.filter((other) => other !== id);
  act({ action: "move", id, before: rest[to] ?? null });
}

function queueMenu(button, id) {
  const index = state.queue.findIndex((track) => track.id === id);
  openMenu(button, [
    [t("play_this"), () => act({ action: "jump", id })],
    [t("move_up"), () => move(id, -1), index <= 0],
    [t("move_down"), () => move(id, 1), index >= state.queue.length - 1],
    [t("remove"), () => act({ action: "remove", id })],
  ]);
}

// Drag and drop with the pointer: the same for mouse and finger.
let drag = null;

function startDrag(event, row) {
  if (drag || event.button > 0) return;
  event.preventDefault();
  const handle = event.currentTarget;
  handle.setPointerCapture(event.pointerId);
  drag = { row, from: event.clientY, next: row.nextElementSibling };
  row.classList.add("dragging");
  const moving = (e) => {
    const list = row.parentElement;
    const box = $("tab-queue");
    const edge = box.getBoundingClientRect();
    if (e.clientY < edge.top + 70) box.scrollTop -= 12;
    else if (e.clientY > edge.bottom - 40) box.scrollTop += 12;
    // The row changes places with a neighbour once the pointer is past that one's middle.
    for (const other of list.children) {
      if (other === row) continue;
      const at = other.getBoundingClientRect();
      const middle = at.top + at.height / 2;
      const below = Boolean(row.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_FOLLOWING);
      if (below && e.clientY > middle) list.insertBefore(other, row);
      else if (!below && e.clientY < middle) {
        list.insertBefore(other, row.nextElementSibling);
        break;
      }
    }
  };
  const drop = (e) => {
    handle.removeEventListener("pointermove", moving);
    handle.removeEventListener("pointerup", drop);
    handle.removeEventListener("pointercancel", drop);
    const { next } = drag;
    const now = row.nextElementSibling;
    drag = null;
    row.classList.remove("dragging");
    if (e.type === "pointerup" && now !== next) act({ action: "move", id: row.dataset.id, before: now?.dataset.id ?? null }).then(renderQueue);
    else {
      $("queue").replaceChildren();
      renderQueue();
    }
  };
  handle.addEventListener("pointermove", moving);
  handle.addEventListener("pointerup", drop);
  handle.addEventListener("pointercancel", drop);
}

function renderHistory() {
  $("history-note").hidden = state.history.length > 0;
  sync($("history"), state.history, (track) => `${track.id} ${track.cover}`, (track) =>
    el("li", { class: "item" }, art(track.cover, track.radio), what(track.title, under(track.artist, time(track.duration))),
      adds(addButton("next", (when) => ({ action: "again", id: track.id, when })),
        addButton("end", (when) => ({ action: "again", id: track.id, when })))));
}

const addButton = (when, body) => {
  const button = iconButton(when, t(when), () => act(body(when), button));
  return button;
};

/** The buttons of a row that adds something. */
const adds = (...buttons) => el("span", { class: "adds" }, ...buttons);

// ── menus ────────────────────────────────────────────────────────────────────

let menuOwner = null;

function openMenu(owner, entries) {
  const menu = $("menu");
  menuOwner = owner;
  menu.replaceChildren(...entries.map(([text, run, disabled]) => {
    const item = el("button", { type: "button", role: "menuitem", text, click: () => { closeMenu(); run(); } });
    item.disabled = Boolean(disabled);
    return item;
  }));
  menu.hidden = false;
  const at = owner.getBoundingClientRect();
  menu.style.left = `${Math.max(8, Math.min(at.right - menu.offsetWidth, innerWidth - menu.offsetWidth - 8))}px`;
  menu.style.top = `${at.bottom + menu.offsetHeight + 8 > innerHeight ? Math.max(8, at.top - menu.offsetHeight - 4) : at.bottom + 4}px`;
  menu.querySelector("button:not(:disabled)")?.focus();
}

function closeMenu() {
  if ($("menu").hidden) return;
  $("menu").hidden = true;
  if (menuOwner?.isConnected) menuOwner.focus();
}

// ── tabs ─────────────────────────────────────────────────────────────────────

function show(name) {
  if (name === "queue" && wide.matches) name = "search";
  tab = name;
  for (const button of $("tabs").children) button.setAttribute("aria-selected", String(button.dataset.tab === name));
  for (const id of ["search", "music", "playlists", "history"]) $(`tab-${id}`).hidden = id !== name;
  $("app").classList.toggle("on-queue", name === "queue");
  if (name === "music") openFolder(folder);
  if (name === "playlists") loadPlaylists();
}

// ── search ───────────────────────────────────────────────────────────────────

const looksLikeLink = (text) => /^(https?:\/\/|spotify:|(www\.)?(youtube\.com|youtu\.be|music\.youtube\.com|soundcloud\.com|open\.spotify\.com)\/)/i.test(text);
let searches = 0;

function note(id, text) {
  $(id).textContent = text ?? "";
  $(id).hidden = !text;
}

async function search(text) {
  const mine = ++searches;
  $("results").replaceChildren();
  note("search-note", t("searching"));
  try {
    const { results } = await api("api/search", { query: text });
    if (mine !== searches) return;
    note("search-note", results.length ? "" : t("results_empty"));
    $("results").replaceChildren(...results.map((result) => {
      const add = (when) => addButton(when, () => ({ action: "play", input: result.url, single: true, when }));
      return el("li", { class: "item" }, art(result.cover), what(result.title, under(result.channel, time(result.duration))),
        adds(add("now"), add("next"), add("end")));
    }));
  } catch (e) {
    if (mine === searches) note("search-note", e.message);
  }
}

async function addLink(when, control) {
  const input = $("search-input").value.trim();
  if (!input) return;
  note("search-note", t("loading"));
  const done = await act({ action: "play", input, when }, control);
  note("search-note", "");
  if (done && $("search-input").value.trim() === input) {
    $("search-input").value = "";
    $("link-card").hidden = true;
  }
}

// ── my music ─────────────────────────────────────────────────────────────────

let listings = 0;
let filterTimer = 0;

function folderRow(entry) {
  const open = el("button", { type: "button", class: "open", click: () => openFolder(entry.path) },
    el("span", { class: "art" }, icon("folder")), what(entry.name, t("tracks", { count: entry.count })));
  return el("li", { class: "item" }, open, iconButton("more", t("more"), (event) => folderMenu(event.currentTarget, entry.path)));
}

function folderMenu(button, path) {
  openMenu(button, ["now", "next", "end"].map((when) => [t(when), () => act({ action: "local", kind: "folder", path, when })])
    .concat([[t("shuffle_all"), () => act({ action: "local", kind: "folder", path, when: "end", shuffle: true })]]));
}

function localRow(track) {
  const add = (when) => addButton(when, () => ({ action: "local", kind: "track", path: track.path, when }));
  return el("li", { class: "item" }, art(track.cover), what(track.title, under(track.artist, time(track.duration))),
    adds(add("now"), add("next"), add("end")));
}

async function openFolder(path, again = 0) {
  const mine = ++listings;
  const query = $("filter-input").value.trim();
  folder = path;
  if (state && !state.library) {
    $("music-list").replaceChildren();
    return note("music-note", t("library_off"));
  }
  let data;
  try {
    data = await api(query ? `api/library/search?q=${encodeURIComponent(query)}` : `api/library?folder=${encodeURIComponent(path)}`);
  } catch (e) {
    if (mine === listings) note("music-note", e.message);
    return;
  }
  if (mine !== listings || tab !== "music") return;
  const empty = !data.folders.length && !data.tracks.length;
  // The folder is gone meanwhile: back to the top.
  if (empty && !query && path && !data.scanning) return openFolder("");
  $("folder-back").hidden = !path || Boolean(query);
  $("folder-name").textContent = query ? "" : path ? data.name : t("music_tab");
  $("play-all").hidden = $("shuffle-all").hidden = empty || Boolean(query);
  note("music-note", data.scanning ? t("scanning") : empty ? t(query ? "results_empty" : "library_empty") : "");
  $("music-list").replaceChildren(...data.folders.map(folderRow), ...data.tracks.map(localRow));
  if (data.scanning && again < 20) setTimeout(() => mine === listings && tab === "music" && openFolder(path, again + 1), 3000);
}

// ── uploads ──────────────────────────────────────────────────────────────────

const toUpload = [];
let uploading = 0;

function upload(files) {
  if (!state?.uploads) return;
  if (tab !== "music") show("music");
  for (const file of files) {
    const bar = el("progress", { max: "1", value: "0" });
    const name = el("span", { class: "clip", text: t("uploading", { name: file.name }) });
    const row = el("p", { class: "upload" }, name, bar);
    $("uploads").append(row);
    const fail = (text) => {
      row.className = "upload failed";
      name.textContent = `${file.name}: ${text}`;
      bar.remove();
      row.append(iconButton("close", t("close"), () => row.remove()));
    };
    if (file.size > state.uploadMaxMb * 1024 * 1024) fail(t("too_large", { size: state.uploadMaxMb }));
    else toUpload.push({ file, row, bar, fail });
  }
  uploadNext();
}

/** Two at a time, as many as the bot takes. */
function uploadNext() {
  if (uploading >= 2 || !toUpload.length || dead) return;
  uploading++;
  const { file, row, bar, fail } = toUpload.shift();
  // fetch can't tell how far an upload is.
  const request = new XMLHttpRequest();
  request.open("POST", `api/upload?name=${encodeURIComponent(file.name)}`);
  request.setRequestHeader("Authorization", `Bearer ${token}`);
  request.upload.addEventListener("progress", (e) => e.lengthComputable && (bar.value = e.loaded / e.total));
  request.addEventListener("loadend", () => {
    uploading--;
    let answer = {};
    try { answer = JSON.parse(request.responseText); } catch { /* cut off */ }
    if (request.status === 401) expire();
    if (request.status === 200) {
      row.remove();
      toast(answer.message);
      if (tab === "music") openFolder(folder);
    } else fail(answer.error ?? t("lost"));
    uploadNext();
  });
  request.send(file);
  uploadNext();
}

// ── saved queues ─────────────────────────────────────────────────────────────

async function loadPlaylists() {
  let queues;
  try {
    ({ queues } = await api("api/queues"));
  } catch (e) {
    return note("playlists-note", e.message);
  }
  note("playlists-note", queues.length ? "" : t("no_playlists"));
  $("playlists").replaceChildren(...queues.map(({ name, count, duration }) =>
    el("li", { class: "item" }, el("span", { class: "art" }, icon("playlist")),
      what(name, under(t("tracks", { count }), duration ? time(duration) : "")),
      el("button", { type: "button", class: "small", text: t("load"), click: async () => {
        if (state.queue.length || state.track) {
          if (!(await confirmed(t("load_confirm", { name })))) return;
        }
        await act({ action: "load", name });
      } }),
      el("button", { type: "button", class: "small", text: t("delete"), click: async () => {
        if (await confirmed(t("delete_confirm", { name }))) await act({ action: "delete", name });
        loadPlaylists();
      } }))));
}

async function save() {
  const name = $("save-name").value.trim();
  if (!name) return $("save-name").focus();
  try {
    let done;
    try {
      done = await api("api/action", { action: "save", name });
    } catch (e) {
      if (e.status !== 412) throw e;
      if (!(await confirmed(t("replace_confirm", { name })))) return;
      done = await api("api/action", { action: "save", name, force: true });
    }
    toast(done.message);
    $("save-name").value = "";
    loadPlaylists();
  } catch (e) {
    toast(e.message);
  }
}

// ── the accent from the cover ────────────────────────────────────────────────

const luminance = (rgb) => rgb.map((v) => (v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
  .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
const contrast = (a, b) => {
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (high + 0.05) / (low + 0.05);
};
const mix = (a, b, share) => a.map((v, i) => Math.round(v + (b[i] - v) * share));
const css = (rgb) => `rgb(${rgb.join(" ")})`;

/** The most colourful of the common colours; null for a black and white picture. */
function mainColour(image) {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 32;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  context.drawImage(image, 0, 0, 32, 32);
  const { data } = context.getImageData(0, 0, 32, 32);
  const hues = Array.from({ length: 12 }, () => ({ weight: 0, rgb: [0, 0, 0] }));
  for (let i = 0; i < data.length; i += 4) {
    const [r, g, b] = [data[i], data[i + 1], data[i + 2]];
    const max = Math.max(r, g, b), spread = max - Math.min(r, g, b);
    if (spread < 24 || max < 40) continue;
    const hue = max === r ? ((g - b) / spread + 6) % 6 : max === g ? (b - r) / spread + 2 : (r - g) / spread + 4;
    const bucket = hues[Math.floor(hue * 2) % 12];
    const weight = spread / 255;
    bucket.weight += weight;
    [r, g, b].forEach((v, c) => { bucket.rgb[c] += v * weight; });
  }
  const best = hues.reduce((a, b) => (b.weight > a.weight ? b : a));
  return best.weight > 4 ? best.rgb.map((v) => Math.round(v / best.weight)) : null;
}

let coloured = null;

function accent(image) {
  coloured = image;
  const style = document.documentElement.style;
  const colour = image ? mainColour(image) : null;
  if (!colour) {
    for (const name of ["--accent", "--on-accent", "--tint"]) style.removeProperty(name);
    return;
  }
  // Lighter on dark, darker on light, until it reads well as text (4.5:1) even on the tinted
  // background; the label on an accent button is the background's opposite.
  const night = dark.matches;
  const surface = mix(night ? [23, 21, 28] : [247, 244, 239], colour, 0.18);
  const towards = night ? [255, 255, 255] : [0, 0, 0];
  let readable = colour;
  for (let share = 0; contrast(readable, surface) < 4.6 && share < 1; share += 0.05) readable = mix(colour, towards, share);
  const onAccent = [[255, 255, 255], [20, 16, 26]].sort((a, b) => contrast(b, readable) - contrast(a, readable))[0];
  style.setProperty("--tint", css(colour));
  style.setProperty("--accent", css(readable));
  style.setProperty("--on-accent", css(onAccent));
}

dark.addEventListener("change", () => accent(coloured));

// ── wiring ───────────────────────────────────────────────────────────────────

/** Sliders somebody is holding: the state doesn't move them meanwhile. */
const dragging = new Set();

function slider(input, label_, done) {
  input.addEventListener("input", () => {
    dragging.add(input);
    paint(input);
    $(label_).textContent = input === $("volume") ? `${input.value}%` : time(Number(input.value));
  });
  input.addEventListener("change", async () => {
    await done(Number(input.value));
    // The new state is on its way.
    setTimeout(() => { dragging.delete(input); render(); }, 400);
  });
}

function wire() {
  for (const node of document.querySelectorAll("[data-icon]")) node.prepend(icon(node.dataset.icon));
  for (const button of $("tabs").children) button.addEventListener("click", () => show(button.dataset.tab));
  wide.addEventListener("change", () => show(tab));
  narrow.addEventListener("change", () => $("player").classList.remove("open"));

  const toggle = () => state?.track && act({ action: state.paused ? "resume" : "pause" });
  $("play").addEventListener("click", toggle);
  $("skip").addEventListener("click", () => act({ action: "skip", id: state?.track?.id }, $("skip")));
  $("prev").addEventListener("click", () => act({ action: "prev" }, $("prev")));
  $("shuffle").addEventListener("click", () => act({ action: "shuffle" }));
  $("loop").addEventListener("click", () => act({ action: "loop", mode: { off: "queue", queue: "track", track: "off" }[state.loop] }));
  slider($("position"), "elapsed", (value) => act({ action: "seek", position: value }));
  slider($("volume"), "volume-value", (value) => act({ action: "volume", percent: value }));

  $("player-open").addEventListener("click", () => narrow.matches && $("player").classList.add("open"));
  $("player-close").addEventListener("click", () => $("player").classList.remove("open"));
  $("menu-button").addEventListener("click", (event) => openMenu(event.currentTarget, [
    [t("stop"), async () => (await confirmed(t("stop_confirm"))) && act({ action: "stop" })],
    [t("leave"), async () => (await confirmed(t("leave_confirm"))) && act({ action: "leave" })],
  ]));
  document.addEventListener("pointerdown", (event) => {
    if (!$("menu").contains(event.target)) $("menu").hidden = true;
  });
  $("clear").addEventListener("click", async () => (await confirmed(t("clear_confirm"))) && act({ action: "clear" }));

  $("search-input").addEventListener("input", () => {
    const text = $("search-input").value.trim();
    $("link-card").hidden = !looksLikeLink(text);
    $("link-text").textContent = text;
  });
  $("search-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const text = $("search-input").value.trim();
    if (!text) return;
    if (looksLikeLink(text)) addLink("end");
    else search(text);
  });
  for (const button of $("link-card").querySelectorAll("button")) button.addEventListener("click", () => addLink(button.dataset.when, button));

  $("folder-back").addEventListener("click", () => openFolder(folder.split("/").slice(0, -1).join("/")));
  $("play-all").addEventListener("click", () => act({ action: "local", kind: "folder", path: folder, when: "end" }, $("play-all")));
  $("shuffle-all").addEventListener("click", () => act({ action: "local", kind: "folder", path: folder, when: "end", shuffle: true }, $("shuffle-all")));
  $("filter-form").addEventListener("submit", (event) => event.preventDefault());
  $("filter-input").addEventListener("input", () => {
    clearTimeout(filterTimer);
    filterTimer = setTimeout(() => openFolder(folder), 250);
  });
  $("upload-button").addEventListener("click", () => $("upload-input").click());
  $("upload-input").addEventListener("change", () => {
    upload([...$("upload-input").files]);
    $("upload-input").value = "";
  });
  const files = (event) => state?.uploads && !dead && event.dataTransfer?.types.includes("Files");
  addEventListener("dragover", (event) => {
    if (!files(event)) return;
    event.preventDefault();
    $("drop").hidden = false;
  });
  addEventListener("dragleave", (event) => {
    if (!event.relatedTarget) $("drop").hidden = true;
  });
  addEventListener("drop", (event) => {
    $("drop").hidden = true;
    if (!files(event)) return;
    event.preventDefault();
    upload([...event.dataTransfer.files]);
  });
  $("save-form").addEventListener("submit", (event) => {
    event.preventDefault();
    save();
  });

  addEventListener("keydown", (event) => {
    if (dead || !state || $("confirm").open) return;
    if (event.key === "Escape") {
      if (!$("menu").hidden) closeMenu();
      else $("player").classList.remove("open");
      return;
    }
    // Media keys reach a page that plays no sound only while it has the focus.
    if (event.key === "MediaPlayPause") return void toggle();
    if (event.key === "MediaTrackNext") return void $("skip").click();
    if (event.key === "MediaTrackPrevious") return void $("prev").click();
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.target.closest("input, textarea, button, [role=menu]")) return;
    if (event.key === " ") {
      event.preventDefault();
      toggle();
    } else if ((event.key === "ArrowLeft" || event.key === "ArrowRight") && state.track?.duration) {
      event.preventDefault();
      act({ action: "seek", position: Math.max(0, Math.floor(position()) + (event.key === "ArrowLeft" ? -10 : 10)) });
    }
  });

  // Another link pasted into the same tab.
  addEventListener("hashchange", () => location.reload());
  setInterval(() => state && !dead && tickPosition(), 500);
}

async function main() {
  try {
    texts = await (await fetch("strings.json")).json();
  } catch { /* the keys show; the stream below says that the connection is gone */ }
  let remembered = null;
  try { remembered = localStorage.getItem("language"); } catch { /* private window */ }
  language = [remembered, navigator.language.slice(0, 2), "en"].find((l) => l && texts[l]) ?? "en";
  translate();
  wire();
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return expire();
  $("app").hidden = false;
  show("search");
  listen();
}

main();
