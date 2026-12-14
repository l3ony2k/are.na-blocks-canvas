// Shareable views. The address bar carries the view as well as the channel:
//
//   #slug?mode=flow&at=-1200,300,0.6&block=123
//   #slug?mode=canvas&tidy
//   #slug?mode=file&panes=h50(a~list,v40(b,@lok))&focus=1
//   ...&embed            read-only embed (for an <iframe>)
//
// A link's view is shown without touching the visitor's own saved settings:
// it lives in VIEW_SESSION for this tab, in front of localStorage. Changing
// the view by hand saves it as usual (except in an embed, which saves nothing).
// The theme stays the visitor's own.

const VIEW_MODES = ["canvas", "flow", "file"];
// A link opens at most this many File panes; the rest are left out.
const MAX_SHARED_PANES = 4;
const PANE_LINK_MAX_LENGTH = 2000;
const PANE_LINK_MAX_DEPTH = 12;
// Are.na slugs, @users and the !feed; no characters the pane syntax uses.
const VIEW_SLUG_PATTERN = /^[!@]?[\w.-]+$/;
const VIEW_BLOCK_PATTERN = /^(channel:)?\d+$/;

// --- Parsing and formatting (pure) ------------------------------------------------

function splitViewHash(hash) {
  const raw = String(hash || "").replace(/^#/, "");
  const at = raw.indexOf("?");
  return {
    slug: (at < 0 ? raw : raw.slice(0, at)) || null,
    params: new URLSearchParams(at < 0 ? "" : raw.slice(at + 1)),
  };
}

function parseViewHash(hash) {
  const { slug, params } = splitViewHash(hash);
  const view = { slug, embed: params.has("embed") };
  const mode = params.get("mode");
  if (VIEW_MODES.includes(mode)) view.mode = mode;
  if (params.has("tidy")) view.tidy = true;

  const at = (params.get("at") || "").split(",").map(Number);
  if (at.length === 3 && at.every(Number.isFinite) && at[2] > 0) {
    view.at = { x: at[0], y: at[1], zoom: at[2] };
  }

  const block = params.get("block");
  if (block && VIEW_BLOCK_PATTERN.test(block)) view.block = block;

  const panes = params.get("panes");
  if (panes) {
    const decoded = decodePaneLayout(panes);
    if (decoded) {
      view.panes = decoded;
      const focus = Number(params.get("focus"));
      view.focus = Number.isInteger(focus) && focus >= 0 && focus < decoded.count ? focus : 0;
    }
  }
  return view;
}

function formatViewHash(view) {
  const parts = [];
  if (view.mode) parts.push(`mode=${view.mode}`);
  if (view.tidy) parts.push("tidy");
  if (view.at) {
    const { x, y, zoom } = view.at;
    parts.push(`at=${Math.round(x)},${Math.round(y)},${Math.round(zoom * 100) / 100}`);
  }
  if (view.block) parts.push(`block=${view.block}`);
  if (view.panes) parts.push(`panes=${view.panes}`);
  if (view.focus) parts.push(`focus=${view.focus}`);
  if (view.embed) parts.push("embed");
  return `#${view.slug || ""}${parts.length ? `?${parts.join("&")}` : ""}`;
}

// --- File pane layouts ---------------------------------------------------------------
// A split is h<ratio>(a,b) side by side or v<ratio>(a,b) stacked; a pane is
// its slug ("_" when empty) with ~list, ~small/~large and ~<sort> when they
// aren't the defaults. Everything here is a character a URL fragment allows.

function encodePaneLayout(node) {
  if (!node) return "_";
  if (node.type === "split") {
    const ratio = Math.min(90, Math.max(10, Math.round((node.ratio || 0.5) * 100)));
    return `${node.dir === "column" ? "v" : "h"}${ratio}(${encodePaneLayout(node.a)},${encodePaneLayout(node.b)})`;
  }
  const options = [];
  if (node.view === "list") options.push("list");
  if (node.size && node.size !== "medium") options.push(node.size);
  if (node.sort && node.sort !== "position") options.push(node.sort);
  return [node.slug || "_", ...options].join("~");
}

// Returns { root, count, dropped } with plain nodes (no ids), or null when
// the text isn't a layout. More than MAX_SHARED_PANES panes keeps the first
// ones in reading order.
function decodePaneLayout(text) {
  if (typeof text !== "string" || !text || text.length > PANE_LINK_MAX_LENGTH) return null;
  let index = 0;

  const readToken = () => {
    const start = index;
    while (index < text.length && !"(),".includes(text[index])) index += 1;
    return text.slice(start, index);
  };

  const parsePane = (token) => {
    const [slug, ...options] = token.split("~");
    if (slug !== "_" && !VIEW_SLUG_PATTERN.test(slug)) return null;
    const pane = { type: "pane", slug: slug === "_" ? null : slug, view: "grid", size: "medium", sort: "position" };
    for (const option of options) {
      if (option === "list" || option === "grid") pane.view = option;
      else if (option === "small" || option === "medium" || option === "large") pane.size = option;
      else if (Object.hasOwn(PANE_SORTS, option)) pane.sort = option;
      else return null;
    }
    return pane;
  };

  const parseNode = (depth) => {
    if (depth > PANE_LINK_MAX_DEPTH) return null;
    const token = readToken();
    if (text[index] !== "(") return token ? parsePane(token) : null;
    const split = /^([hv])(\d{1,2})$/.exec(token);
    if (!split) return null;
    index += 1;
    const a = parseNode(depth + 1);
    if (!a || text[index] !== ",") return null;
    index += 1;
    const b = parseNode(depth + 1);
    if (!b || text[index] !== ")") return null;
    index += 1;
    const ratio = Math.min(90, Math.max(10, Number(split[2]))) / 100;
    return { type: "split", dir: split[1] === "v" ? "column" : "row", ratio, a, b };
  };

  const root = parseNode(0);
  if (!root || index !== text.length) return null;

  const total = countLayoutPanes(root);
  const kept = prunePaneLayout(root, MAX_SHARED_PANES);
  return { root: kept, count: Math.min(total, MAX_SHARED_PANES), dropped: Math.max(0, total - MAX_SHARED_PANES) };
}

function countLayoutPanes(node) {
  return node.type === "pane" ? 1 : countLayoutPanes(node.a) + countLayoutPanes(node.b);
}

// Keeps the first `budget` panes; a split left with one side becomes that side.
function prunePaneLayout(root, budget) {
  let left = budget;
  const prune = (node) => {
    if (left <= 0) return null;
    if (node.type === "pane") {
      left -= 1;
      return node;
    }
    const a = prune(node.a);
    const b = prune(node.b);
    if (a && b) return { ...node, a, b };
    return a || b;
  };
  return prune(root);
}

// --- File mode's state ---------------------------------------------------------
// panes.js loads later (config.js, LAZY_SCRIPTS); its state lives here so the
// rest of the app can ask whether File mode is open before it has.

const PANES_LAYOUT_KEY = "panesLayout";
// Server-side sorts (lazy loading means the API does the sorting). "position"
// is the channel's own order, top first; only it allows reordering and
// dropping at an exact spot. "added" sorts by when each block was connected
// (the "A" date). The API's updated_at sort isn't offered: it orders by an
// internal timestamp that doesn't match the blocks' visible update dates.
const PANE_SORTS = {
  position: "position_desc",
  "position-asc": "position_asc",
  "added-desc": "created_at_desc",
  "added-asc": "created_at_asc",
};
const PANES = {
  active: false,
  root: null,
  focusedId: null,
  workspace: null,
  layoutEl: null,
  paneEls: new Map(),
  stores: new Map(),
  selection: { paneId: null, keys: new Set(), anchorKey: null },
  drag: null,
  nextId: 1,
  pendingSeq: 1,
  saveTimer: null,
  listeners: [],
  unsubscribeQueue: null,
};

// --- Embed and this tab's view ---------------------------------------------------------

const VIEW_SESSION = new Map();

if (IS_EMBED) {
  // Read-only and the same for everyone: the visitor's login isn't used.
  CONFIG.accessToken = "";
  document.documentElement.classList.add("embed");
}

function prefGet(key) {
  if (VIEW_SESSION.has(key)) return VIEW_SESSION.get(key);
  try {
    return localStorage.getItem(key);
  } catch (error) {
    return null;
  }
}

// A change made here is the visitor's own: it replaces the link's value and
// is saved (an embed keeps it for the tab only).
function prefSet(key, value) {
  if (IS_EMBED) {
    VIEW_SESSION.set(key, value);
    return;
  }
  VIEW_SESSION.delete(key);
  try {
    localStorage.setItem(key, value);
  } catch (error) {
    // Storage full or blocked: the view still changes for this tab.
  }
}

// Seeds this tab's view from a parsed link. Only what the link names is set.
function applyLinkedView(view) {
  const slug = view.slug;
  if (view.mode) VIEW_SESSION.set("layoutMode", view.mode);
  if (slug && view.mode === "canvas") {
    VIEW_SESSION.set(`canvasArrangement:${slug}`, view.tidy ? "tidy" : "free");
  }
  if (slug && view.at) {
    VIEW_SESSION.set(`flowOffset:${slug}`, JSON.stringify(view.at));
  }
  STATE.linkedBlock = view.block && view.mode !== "file" ? view.block : null;
  STATE.linkedPanes = null;
  if (view.mode === "file" && view.panes) {
    let next = 1;
    const withIds = (node) => (node.type === "pane"
      ? { ...node, id: `p${next++}`, back: [], fwd: [] }
      : { ...node, id: `s${next++}`, a: withIds(node.a), b: withIds(node.b) });
    const root = withIds(view.panes.root);
    const ids = [];
    const collect = (node) => (node.type === "pane" ? ids.push(node.id) : (collect(node.a), collect(node.b)));
    collect(root);
    VIEW_SESSION.set(PANES_LAYOUT_KEY, JSON.stringify({ root, focusedId: ids[view.focus] || ids[0] }));
    STATE.linkedPanes = { count: view.panes.count, dropped: view.panes.dropped };
  }
}

// The view on screen, as a link describes it.
function currentView() {
  const view = { slug: STATE.channelSlugs?.[0] || router.currentSlug || null, mode: STATE.layoutMode || "canvas", embed: IS_EMBED };
  if (view.mode === "canvas") {
    view.tidy = isCanvasTidy();
  } else if (view.mode === "flow" && STATE.flow) {
    view.at = { x: STATE.flow.offsetX, y: STATE.flow.offsetY, zoom: STATE.flow.zoom };
  } else if (view.mode === "file" && PANES.active && PANES.root) {
    const encoded = encodePaneLayout(PANES.root);
    if (encoded !== view.slug) view.panes = encoded;
    const ids = allPanes().map((pane) => pane.id);
    const focus = ids.indexOf(PANES.focusedId);
    if (focus > 0) view.focus = focus;
    view.slug = focusedPane()?.slug || view.slug;
  }
  if (view.mode !== "file" && STATE.openDetailKey) view.block = STATE.openDetailKey;
  return view;
}

function viewLink(view = currentView()) {
  return `${window.location.origin}${window.location.pathname}${formatViewHash(view)}`;
}

// The full app, showing the view this embed shows.
function fullAppLink() {
  return viewLink({ ...currentView(), embed: false });
}

// Keeps the address bar on the view, so copying it shares what's on screen.
// Waits out a navigation (its hash is still being settled).
function syncViewUrl() {
  clearTimeout(STATE._viewUrlTimer);
  STATE._viewUrlTimer = setTimeout(() => {
    if (router.isNavigating) return;
    const view = currentView();
    if (!view.slug) return;
    const hash = formatViewHash(view);
    if (hash !== window.location.hash) {
      history.replaceState({ ...(history.state || {}), slug: view.slug }, "", hash);
    }
  }, 250);
}

// --- Copy link / embed code (normal app) ---------------------------------------

function copyText(text, message) {
  if (!navigator.clipboard) {
    showToast({ message: "Copying isn't available here", seconds: 3 });
    return;
  }
  navigator.clipboard.writeText(text)
    .then(() => showToast({ message, seconds: 2 }))
    .catch(() => showToast({ message: "Couldn't copy", seconds: 3 }));
}

function copyViewLink() {
  copyText(viewLink({ ...currentView(), embed: false }), "Link to this view copied");
}

function embedCode() {
  const src = viewLink({ ...currentView(), embed: true });
  const title = STATE.currentChannelInfo?.title || currentView().slug || "Are.na Blocks Canvas";
  const escape = (value) => String(value).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
  return `<iframe src="${escape(src)}" title="${escape(title)}" width="100%" height="600" style="border:0" loading="lazy" allowfullscreen></iframe>`;
}

function copyEmbedCode() {
  copyText(embedCode(), "Embed code copied");
}

// --- Embed: read only, no surfing ------------------------------------------------

function openInFullApp(slug = null) {
  const link = slug ? viewLink({ slug, embed: false }) : fullAppLink();
  window.open(link, "_blank", "noopener");
}

function showEmbedReadOnlyNotice() {
  showToast({
    message: "This embed is read only",
    actionLabel: "open full view",
    onAction: () => openInFullApp(),
    seconds: 5,
  });
}

// A link's open block, once its channel has rendered (canvas and flow).
function openLinkedBlock() {
  const key = STATE.linkedBlock;
  STATE.linkedBlock = null;
  if (!key || STATE.layoutMode === "file") return;
  const block = STATE.blockById.get(key);
  if (!block) return;
  const element = STATE.layoutMode === "canvas"
    ? document.querySelector(`[data-block-id="${CSS.escape(key)}"]`)
    : null;
  showDetailView({ currentTarget: element || detailTargetFor(block) });
}

// The embed's top bar: the channel title is a label, and GO becomes the way
// to the full app.
// An embed shows only the newest blocks of a big channel (CONFIG.embedMaxBlocks):
// a corner note says how many, and opens the rest in the full app.
function updateEmbedShownNote() {
  if (!IS_EMBED) return;
  let note = document.getElementById("embed-shown-note");
  const shown = STATE.shownOfTotal;
  if (!shown || getSavedLayoutMode() === "file") {
    note?.remove();
    return;
  }
  if (!note) {
    note = document.createElement("div");
    note.id = "embed-shown-note";
    const label = document.createElement("span");
    label.className = "embed-shown-count";
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = "see all ↗";
    button.title = "Open the whole channel in Are.na Blocks Canvas";
    button.addEventListener("click", () => openInFullApp());
    note.append(label, button);
    document.body.appendChild(note);
  }
  note.querySelector(".embed-shown-count").textContent = `latest ${shown.shown} of ${shown.total}`;
}

function initEmbedHeader() {
  if (!IS_EMBED) return;
  const title = document.getElementById("channel-title-display");
  title?.setAttribute("tabindex", "-1");
  title?.setAttribute("aria-label", "Channel");
  const go = document.getElementById("goto-button");
  if (go) {
    const open = go.cloneNode(false);
    open.textContent = "↗";
    open.title = "Open in Are.na Blocks Canvas";
    open.setAttribute("aria-label", "Open in Are.na Blocks Canvas");
    open.addEventListener("click", () => openInFullApp());
    go.replaceWith(open);
  }
}
