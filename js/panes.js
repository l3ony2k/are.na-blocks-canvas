// Panes mode: a tiling, multi-channel file manager for Are.na.
//
// The layout is a binary split tree. Each leaf is a pane that shows one
// channel (or a user's channel list). Blocks are dragged with pointer events
// so the action (reorder / connect / move) can follow the ⌥ key live; native
// HTML5 drag-and-drop is only used for files, links and text coming from
// outside the page.
//
// Positions: Are.na numbers a channel's connections 1..N with N at the top
// (sort=position_desc). Panes load from the top, so a loaded item at display
// index i has position N - i. Every write is computed from that model and
// the local list is renumbered after each change.

const PANES_LAYOUT_KEY = "panesLayout";
const PANES_PAGE_SIZE = 100;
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
const PANE_SORT_FIELDS = ["position", "added"];
const LEGACY_PANE_SORTS = { newest: "added-desc", oldest: "added-asc" };

function paneSortField(sort) {
  return sort.startsWith("added") ? "added" : "position";
}

function paneSortAscending(sort) {
  return sort.endsWith("-asc");
}

function paneSortKey(field, ascending) {
  if (field === "position") return ascending ? "position-asc" : "position";
  return `${field}-${ascending ? "asc" : "desc"}`;
}
const PANE_SIZES = ["small", "medium", "large"];
const PANE_DRAG_THRESHOLD = 5;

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

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function paneEl(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function paneButton(label, title, onClick, className = "") {
  const button = paneEl("button", className);
  button.type = "button";
  if (label instanceof Node) button.appendChild(label);
  else button.textContent = label;
  if (title) {
    button.title = title;
    button.setAttribute("aria-label", title);
  }
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    onClick(event);
  });
  return button;
}

function paneIcon(kind) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add("pane-icon");
  const paths = {
    "split-right": "M2.5 3.5h11v9h-11z M8 3.5v9",
    "split-down": "M2.5 3.5h11v9h-11z M2.5 8h11",
    close: "M4 4l8 8 M12 4l-8 8",
    back: "M10 3.5L5.5 8l4.5 4.5",
    forward: "M6 3.5L10.5 8 6 12.5",
    more: "M3.5 8h.01 M8 8h.01 M12.5 8h.01",
    move: "M8 1.5v13 M1.5 8h13 M6 3.5l2-2 2 2 M6 12.5l2 2 2-2 M3.5 6l-2 2 2 2 M12.5 6l2 2-2 2",
  };
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", paths[kind] || "");
  svg.appendChild(path);
  return svg;
}

function itemKey(item) {
  if (item.kind === "pending") return item.key;
  return `${item.kind === "channel" ? "Channel" : "Block"}:${item.id}`;
}

function withKey(item) {
  item.key = itemKey(item);
  return item;
}

// Profile sub-pages: are.na/<user>/<section> is the user, not a channel.
const ARENA_USER_SECTIONS = new Set(["channels", "blocks", "followers", "following", "groups", "index", "table"]);

// A slug, "@user", "!feed", or an are.na link to a channel or profile.
// Block links (and anything else that isn't a channel or user) give "".
function parseSlugInput(value) {
  const text = String(value || "").trim();
  if (!text) return "";
  const url = text.match(/^(?:https?:\/\/)?(?:www\.)?are\.na\/([^?#]*)/i);
  if (!url) return text.replace(/^#/, "");
  const parts = url[1].split("/").filter(Boolean).map(safeDecodeURIComponent);
  if (!parts.length) return "";
  const first = parts[0].toLowerCase();
  if (first === "block") return "";
  if (first === "channel") return parts[1] || "";
  if (parts.length === 1 || ARENA_USER_SECTIONS.has(parts[1].toLowerCase())) return `@${parts[0]}`;
  return parts[1];
}

function isTypingTarget(target) {
  return Boolean(target?.closest?.("input, textarea, select, [contenteditable='true']"));
}

function paneErrorMessage(error, verb) {
  if (error?.status === 401) return "Log in to make changes";
  if (error?.status === 403) {
    return `${verb} not allowed. Check that your token has write scope and that you can edit this channel`;
  }
  return `${verb} failed: ${error?.message || error}`;
}

// account.js may not have loaded (or failed to): count that as logged out.
function signedIn() {
  return isLoggedIn();
}

// "@user" pages and the "!feed" are read-only lists, everything else is a channel.
function slugKind(slug) {
  return slug.startsWith("@") ? "user" : slug.startsWith("!") ? "feed" : "channel";
}

function channelName(channel) {
  return channel.title || "channel";
}

// "3 items", or the item's own (shortened) title when it's the only one.
function itemsNoun(count, items = null) {
  if (count === 1 && items?.length === 1) {
    const title = getFileTitle(items[0]);
    return `"${title.length > 40 ? `${title.slice(0, 39)}…` : title}"`;
  }
  return count === 1 ? "1 item" : `${count} items`;
}

// A connection you just made, until a reload brings the real one.
function freshConnection(position = null) {
  const me = STATE.currentUser;
  return {
    id: null,
    position,
    connectedAt: new Date().toISOString(),
    connectedBy: me ? { id: me.id, name: me.name, slug: me.slug } : null,
  };
}

function requireWriteAccess() {
  if (IS_EMBED) {
    showEmbedReadOnlyNotice();
    return false;
  }
  if (signedIn()) return true;
  showToast({
    message: "Log in with a write-scope token to change channels",
    actionLabel: "log in",
    seconds: 6,
    onAction: () => openLoginDialog(),
  });
  return false;
}

// A write changed this channel: drop its cached copy (canvas modes).
function markSlugDirty(slug) {
  if (!slug) return;
  arenaDB.deleteChannel(slug).catch(() => {});
}

// ---------------------------------------------------------------------------
// Layout tree
// ---------------------------------------------------------------------------

// New panes start from the last File view settings (grid/list and size).
function createPaneNode(slug = null) {
  const view = prefGet("fileView") === "list" ? "list" : "grid";
  const size = prefGet(view === "list" ? "fileListSize" : "fileGridSize");
  return {
    type: "pane",
    id: `p${PANES.nextId++}`,
    slug,
    sort: "position",
    view,
    size: PANE_SIZES.includes(size) ? size : "medium",
    back: [],
    fwd: [],
  };
}

// Split ids share the counter with panes ("s3", "p4").
function splitNode(dir, a, b) {
  return { type: "split", id: `s${PANES.nextId++}`, dir, ratio: 0.5, a, b };
}

function walkPanes(node, fn) {
  if (!node) return;
  if (node.type === "pane") fn(node);
  else {
    walkPanes(node.a, fn);
    walkPanes(node.b, fn);
  }
}

function allPanes() {
  const panes = [];
  walkPanes(PANES.root, (pane) => panes.push(pane));
  return panes;
}

function getPane(id) {
  let found = null;
  walkPanes(PANES.root, (pane) => {
    if (pane.id === id) found = pane;
  });
  return found;
}

function findParent(node, target) {
  if (!node || node.type === "pane") return null;
  if (node.a === target) return { parent: node, key: "a" };
  if (node.b === target) return { parent: node, key: "b" };
  return findParent(node.a, target) || findParent(node.b, target);
}

function replaceNode(oldNode, newNode) {
  const location = findParent(PANES.root, oldNode);
  if (!location) PANES.root = newNode;
  else location.parent[location.key] = newNode;
}

function detachNode(node) {
  const location = findParent(PANES.root, node);
  if (!location) return false;
  const sibling = location.key === "a" ? location.parent.b : location.parent.a;
  replaceNode(location.parent, sibling);
  return true;
}

function focusedPane() {
  return getPane(PANES.focusedId) || allPanes()[0] || null;
}

function loadSavedLayout() {
  try {
    const saved = JSON.parse(prefGet(PANES_LAYOUT_KEY) || "null");
    if (!saved?.root) return false;
    let maxId = 0;
    const valid = (node) => {
      if (!node) return false;
      if (node.type === "pane") {
        delete node._cards;
        const isSlug = (value) => typeof value === "string" && value.length > 0;
        node.slug = isSlug(node.slug) ? node.slug : null;
        // Own keys only: "toString" or "__proto__" would find the prototype's.
        node.sort = Object.hasOwn(LEGACY_PANE_SORTS, node.sort) ? LEGACY_PANE_SORTS[node.sort]
          : Object.hasOwn(PANE_SORTS, node.sort) ? node.sort : "position";
        node.view = node.view === "list" ? "list" : "grid";
        node.size = PANE_SIZES.includes(node.size) ? node.size : "medium";
        node.back = Array.isArray(node.back) ? node.back.filter(isSlug).slice(-20) : [];
        node.fwd = Array.isArray(node.fwd) ? node.fwd.filter(isSlug).slice(0, 20) : [];
        maxId = Math.max(maxId, savedIdNumber(node.id));
        return typeof node.id === "string";
      }
      if (node.type !== "split") return false;
      // Split ids share the counter with panes ("s3", "p4").
      maxId = Math.max(maxId, savedIdNumber(node.id));
      node.dir = node.dir === "column" ? "column" : "row";
      node.ratio = Math.min(0.9, Math.max(0.1, Number(node.ratio) || 0.5));
      return valid(node.a) && valid(node.b);
    };
    if (!valid(saved.root)) return false;
    PANES.root = saved.root;
    PANES.nextId = maxId + 1;
    PANES.focusedId = getPane(saved.focusedId) ? saved.focusedId : allPanes()[0].id;
    return true;
  } catch (error) {
    console.warn("Failed to restore pane layout:", error);
    return false;
  }
}

// Runtime-only fields (element caches) start with "_" and aren't saved.
function serializeLayout() {
  return JSON.stringify(
    { root: PANES.root, focusedId: PANES.focusedId },
    (key, value) => (key.startsWith("_") ? undefined : value),
  );
}

// A layout opened from a link stays this tab's until it's kept: closing the
// tab mustn't replace the visitor's own panes with someone else's.
function saveLayoutNow() {
  clearTimeout(PANES.saveTimer);
  if (!PANES.root) return;
  if (PANES.linkedLayout) VIEW_SESSION.set(PANES_LAYOUT_KEY, serializeLayout());
  else prefSet(PANES_LAYOUT_KEY, serializeLayout());
  if (PANES.active) syncViewUrl();
}

function saveLayout() {
  clearTimeout(PANES.saveTimer);
  PANES.saveTimer = setTimeout(saveLayoutNow, 200);
}

// ---------------------------------------------------------------------------
// Channel stores (one per slug + sort, shared by panes showing the same view)
// ---------------------------------------------------------------------------

function getStoreFor(slug, sort) {
  const key = `${slug}|${sort}`;
  let store = PANES.stores.get(key);
  if (!store) {
    // channel: editable contents; user: someone's channel list; feed: your
    // feed. Only channels take writes.
    const kind = slugKind(slug);
    store = {
      key,
      slug,
      sort,
      kind,
      isUser: kind === "user",
      isFeed: kind === "feed",
      readOnly: kind !== "channel",
      info: null,
      items: [],
      meta: null,
      page: 0,
      loading: false,
      error: null,
      generation: 0,
    };
    PANES.stores.set(key, store);
  }
  return store;
}

// A store is reused while panes show it. Opening one that was last loaded a
// while ago refreshes it in place (the old list stays up meanwhile).
const PANE_STALE_MS = 2 * 60 * 1000;

function ensureStoreFresh(store, { force = false } = {}) {
  if (!store) return;
  if (force) {
    loadStorePage(store, { reset: true });
  } else if (store.loading) {
    return;
  } else if (store.page === 0 || !store.info) {
    loadStorePage(store, { reset: true });
  } else if (Date.now() - (store.loadedAt || 0) > PANE_STALE_MS) {
    reloadStore(store);
  }
}

// Forget stores no pane shows, so memory doesn't grow with every channel
// and sort visited, and a channel reopened later is loaded fresh.
function pruneStores() {
  const used = new Set(allPanes().filter((pane) => pane.slug).map((pane) => `${pane.slug}|${pane.sort}`));
  PANES.stores.forEach((store, key) => {
    if (!used.has(key) && !store.loading) PANES.stores.delete(key);
  });
}

function paneStore(pane) {
  return pane?.slug ? getStoreFor(pane.slug, pane.sort) : null;
}

function storesForChannel(channelId) {
  return Array.from(PANES.stores.values()).filter(
    (store) => !store.readOnly && store.info && String(store.info.id) === String(channelId),
  );
}

// On the server: not an upload in progress (kind "pending") and not an
// optimistic copy still waiting for its connection (_pending).
function isConfirmed(item) {
  return !item._pending && item.kind !== "pending";
}

function realCount(store) {
  return store.meta?.total_count ?? store.items.filter(isConfirmed).length;
}

function hasMorePages(store) {
  return Boolean(store.meta?.has_more_pages);
}

// Positions follow the display order: top real item = total_count.
function renumberStore(store) {
  if (store.sort !== "position" || store.readOnly) return;
  let position = realCount(store);
  store.items.forEach((item) => {
    if (!isConfirmed(item)) return;
    if (!item.connection) item.connection = {};
    item.connection.position = position;
    position -= 1;
  });
}

// Position a new connection needs so it lands directly above the item at
// `index`, or its next confirmed neighbour (or at the bottom of what's loaded).
function insertPositionAbove(store, index) {
  for (let i = index + 1; i < store.items.length; i += 1) {
    const item = store.items[i];
    if (isConfirmed(item) && Number.isFinite(item.connection?.position)) {
      return item.connection.position + 1;
    }
  }
  const real = store.items.filter(isConfirmed);
  if (!real.length || !hasMorePages(store)) return 1;
  return real[real.length - 1].connection?.position || 1;
}

// The `position` to send for an item sitting at `index`, or undefined when
// it belongs at the very top (the API's default for new connections).
function positionParam(store, index) {
  if (!store || store.sort !== "position" || index < 0) return undefined;
  const position = insertPositionAbove(store, index);
  return position > realCount(store) ? undefined : position;
}

// The counter part of a saved pane or split id ("p12" → 12). Anything else
// (tampered storage: "p1e400", past 2^53) counts as 0: its string can't
// equal a new id, and taking it would stop the counter from increasing.
function savedIdNumber(id) {
  const match = /^[ps](\d{1,9})$/.exec(String(id || ""));
  return match ? Number(match[1]) : 0;
}

async function loadStorePage(store, options = {}) {
  if (store.loading && !options.reset) return;
  if (!options.reset && store.page > 0 && !hasMorePages(store)) return;
  const generation = options.reset ? ++store.generation : store.generation;
  store.loading = true;
  store.error = null;
  renderStorePanes(store, { bodyOnly: !options.reset && store.page > 0 });

  try {
    let collected = [];
    let meta = null;
    let info = store.info;
    // Items removed here since the last load shifted the server's numbering
    // up: start that many items earlier (the de-dupe below drops repeats),
    // or the next page would skip them.
    const back = options.reset ? 0 : Math.ceil((store.shift || 0) / PANES_PAGE_SIZE);
    const startPage = options.reset ? 1 : Math.max(1, store.page + 1 - back);
    const shiftAtStart = store.shift || 0;
    if (store.isFeed) {
      // Your feed: one request for the latest activity (the API pages feeds
      // by cursor, so this view shows the newest 100 and stops there).
      if (!signedIn()) {
        throw Object.assign(new Error("Log in to see your feed"), { status: 401 });
      }
      const items = await arenaAPI.getFeedItems(100);
      collected = items.map(withKey);
      info = { kind: "feed", slug: store.slug, title: "Your feed", counts: { contents: collected.length } };
      meta = { current_page: 1, has_more_pages: false, total_count: collected.length };
    } else {
      // The info and the first page are asked for together.
      let infoRequest = null;
      if (!info || options.reset) {
        infoRequest = store.isUser
          ? arenaAPI.getUserProfile(store.slug.slice(1)).then((profile) => ({
            kind: "user",
            id: profile.id,
            slug: store.slug,
            title: profile.name ? `${profile.name}` : store.slug,
            counts: { contents: profile.counts?.channels ?? null },
          }))
          : arenaAPI.getChannel(store.slug);
        infoRequest.catch(() => {});
      }
      const fetchPage = (page) => (store.isUser
        ? arenaAPI.getUserChannelsPage(store.slug.slice(1), page, PANES_PAGE_SIZE)
        : arenaAPI.getChannelContentsPage(store.slug, page, PANES_PAGE_SIZE, PANE_SORTS[store.sort]));
      const firstPage = fetchPage(startPage);
      firstPage.catch(() => {});
      // The info's error explains a failure best (e.g. a private channel).
      if (infoRequest) info = await infoRequest;
      const pages = options.reset ? Math.max(1, options.pages || 1) : back + 1;
      for (let page = startPage; page < startPage + pages; page += 1) {
        const result = await (page === startPage ? firstPage : fetchPage(page));
        collected.push(...result.data.map(withKey));
        meta = result.meta;
        if (!meta?.has_more_pages) break;
      }
    }
    // A newer reset replaced this load: drop its info and items alike.
    if (generation !== store.generation) return;
    store.info = info;
    store.shift = Math.max(0, (store.shift || 0) - shiftAtStart);
    store.errorWasReset = false;
    if (options.reset || startPage === 1) store.loadedAt = Date.now();

    if (options.reset) {
      // Keep in-flight uploads visible across a reload.
      // Pages fetched while the channel changed can repeat an item.
      const pending = store.items.filter((item) => item.kind === "pending");
      const seen = new Set();
      store.items = pending.concat(collected.filter((item) => !seen.has(item.key) && seen.add(item.key)));
      store.page = meta?.current_page || startPage;
    } else {
      const seen = new Set(store.items.map((item) => item.key));
      // Pages re-read because of local removals overlap what's loaded. A new
      // item among the overlap was added above the loaded end by someone
      // else: it belongs higher up (the next reload shows it), not here.
      let from = 0;
      if (back > 0) {
        for (let i = collected.length - 1; i >= 0; i -= 1) {
          if (seen.has(collected[i].key)) { from = i + 1; break; }
        }
      }
      store.items.push(...collected.slice(from).filter((item) => !seen.has(item.key)));
      store.page = meta?.current_page || startPage;
    }
    store.meta = meta;
    renumberStore(store);
  } catch (error) {
    if (generation !== store.generation) return;
    store.error = error;
    // "try again" must repeat a failed reload, not just ask for one more page.
    store.errorWasReset = Boolean(options.reset) || store.page === 0;
    console.error("Pane load failed:", error);
  } finally {
    if (generation === store.generation) {
      store.loading = false;
      renderStorePanes(store);
      if (focusedPane() && paneStore(focusedPane()) === store) syncHeaderWithFocusedPane();
      // A tall pane may not scroll yet: keep filling it until it does.
      if (!store.error) {
        requestAnimationFrame(() => allPanes().forEach((pane) => {
          if (paneStore(pane) === store) maybeLoadMore(pane.id);
        }));
      }
    }
  }
}

// Reload everything that is loaded so far (server truth after a failure or
// to pick up connection ids for freshly created blocks).
function reloadStore(store) {
  if (!store) return Promise.resolve();
  return loadStorePage(store, { reset: true, pages: Math.max(1, store.page) });
}

function reloadChannelStores(channelId, except = null) {
  storesForChannel(channelId).forEach((store) => {
    if (store !== except) reloadStore(store);
  });
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function renderLayout() {
  if (!PANES.workspace) return;
  const scrolls = new Map();
  PANES.paneEls.forEach((element, id) => {
    const body = element.querySelector(".pane-body");
    if (body) scrolls.set(id, body.scrollTop);
  });

  const build = (node) => {
    if (node.type === "pane") return ensurePaneElement(node);
    const split = paneEl("div", `pane-split pane-split-${node.dir}`);
    split.dataset.splitId = node.id || "";
    const first = build(node.a);
    const second = build(node.b);
    first.style.flex = `${node.ratio} 1 0`;
    second.style.flex = `${1 - node.ratio} 1 0`;
    const divider = paneEl("div", "pane-divider");
    divider.setAttribute("role", "separator");
    divider.setAttribute("aria-orientation", node.dir === "row" ? "vertical" : "horizontal");
    divider.addEventListener("pointerdown", (event) => startDividerDrag(event, node, split));
    divider.addEventListener("dblclick", () => {
      node.ratio = 0.5;
      renderLayout();
      saveLayout();
    });
    split.append(first, divider, second);
    return split;
  };

  const ids = new Set(allPanes().map((pane) => pane.id));
  const newRoot = build(PANES.root);
  newRoot.style.flex = "1 1 0";
  // The old root may be a pane element that build() just moved into the new
  // tree, so insert the new root first and only drop old split wrappers.
  const oldRoot = PANES.layoutEl;
  PANES.workspace.prepend(newRoot);
  if (oldRoot && oldRoot !== newRoot && oldRoot.parentNode === PANES.workspace) oldRoot.remove();
  PANES.layoutEl = newRoot;

  PANES.paneEls.forEach((element, id) => {
    if (!ids.has(id)) {
      element.remove();
      PANES.paneEls.delete(id);
    }
  });
  scrolls.forEach((top, id) => {
    const body = PANES.paneEls.get(id)?.querySelector(".pane-body");
    if (body) body.scrollTop = top;
  });
  PANES.workspace.classList.toggle("single-pane", ids.size < 2);
  // Close and move are only enabled with 2+ panes, so headers drawn before a
  // split or close need redrawing when the count changes.
  if (PANES.paneCount !== ids.size) {
    PANES.paneCount = ids.size;
    allPanes().forEach((pane) => renderPaneHeader(pane));
  }
  updateFocusClasses();
  renderPaneTabs();
}

function ensurePaneElement(pane) {
  let element = PANES.paneEls.get(pane.id);
  if (!element) {
    element = paneEl("section", "pane");
    element.dataset.paneId = pane.id;
    const header = paneEl("header", "pane-header");
    const toolbar = paneEl("div", "file-toolbar pane-toolbar");
    const body = paneEl("div", "pane-body");
    body.tabIndex = -1;
    element.append(header, toolbar, body);
    element.addEventListener("pointerdown", () => setFocusedPane(pane.id), true);
    header.addEventListener("pointerdown", (event) => startPaneHeaderDrag(event, pane.id));
    body.addEventListener("pointerdown", (event) => handleBodyPointerDown(event, pane.id));
    body.addEventListener("dblclick", (event) => handleBodyDoubleClick(event, pane.id));
    bindMiddleClickNewPane(body, (event) => {
      const card = event.target.closest(".pane-card");
      const item = card && paneStore(pane)?.items.find((entry) => entry.key === card.dataset.key);
      return item?.kind === "channel" ? item.slug : null;
    }, { from: pane.id });
    body.addEventListener("contextmenu", (event) => handleBodyContextMenu(event, pane.id));
    body.addEventListener("scroll", () => maybeLoadMore(pane.id), { passive: true });
    body.addEventListener("dragstart", (event) => event.preventDefault());
    PANES.paneEls.set(pane.id, element);
    renderPaneHeader(pane);
    renderPaneBody(pane);
    if (pane.slug) {
      const store = paneStore(pane);
      ensureStoreFresh(store);
    }
  }
  return element;
}

function renderPane(pane, options = {}) {
  if (!PANES.paneEls.has(pane.id)) return;
  if (!options.bodyOnly) renderPaneHeader(pane);
  renderPaneBody(pane);
}

function renderStorePanes(store, options = {}) {
  allPanes().forEach((pane) => {
    if (paneStore(pane) === store) renderPane(pane, options);
  });
}

// One address bar: the top bar always edits the focused pane, so a pane's
// header is a title bar (name, move, window buttons), not a second address
// field. With a single pane the header is hidden and its controls move into
// the toolbar row.
function isSinglePane() {
  return allPanes().length < 2;
}

function buildPaneNav(pane) {
  const nav = paneEl("div", "file-button-group pane-nav");
  const back = paneButton(paneIcon("back"), "Back", () => paneHistory(pane, -1), "pane-icon-button");
  back.disabled = pane.back.length === 0;
  const forward = paneButton(paneIcon("forward"), "Forward", () => paneHistory(pane, 1), "pane-icon-button");
  forward.disabled = pane.fwd.length === 0;
  nav.append(back, forward);
  return nav;
}

function buildPaneSplitGroup(pane) {
  const splits = paneEl("div", "file-button-group pane-split-group");
  splits.append(
    paneButton(paneIcon("split-right"), "Split right (⌥\\)", () => splitPane(pane.id, "row"), "pane-icon-button"),
    paneButton(paneIcon("split-down"), "Split down (⌥-)", () => splitPane(pane.id, "column"), "pane-icon-button"),
  );
  return splits;
}

function buildPaneWindowGroup(pane) {
  const group = paneEl("div", "file-button-group pane-window-group");
  group.appendChild(
    paneButton(paneIcon("more"), "Pane menu", (event) => openPaneMenu(pane, event.currentTarget), "pane-icon-button pane-more"),
  );
  if (!isSinglePane()) {
    group.appendChild(paneButton(paneIcon("close"), "Close pane (⌥W)", () => closePane(pane.id), "pane-icon-button pane-close"));
  }
  return group;
}

// Focus the pane and hand its address to the top bar's channel field (with
// its channel dropdown); what's entered there opens in this pane.
function editPaneAddress(pane) {
  if (IS_EMBED) return;
  setFocusedPane(pane.id);
  activateChannelInput();
}

function renderPaneHeader(pane) {
  const element = PANES.paneEls.get(pane.id);
  if (!element) return;
  const header = element.querySelector(".pane-header");
  const store = paneStore(pane);
  header.replaceChildren();

  const handle = paneButton(paneIcon("move"), "Drag to move pane", () => {}, "pane-icon-button pane-move-handle");

  const titleWrap = paneEl("div", "pane-title-wrap");
  const title = paneButton("", "Click to change this pane's channel in the address bar, drag to move the pane", () => editPaneAddress(pane), "pane-title");
  const name = paneEl("span", "pane-title-name");
  const meta = paneEl("span", "pane-title-meta");
  if (!store) {
    name.textContent = "new pane";
  } else if (store.info) {
    name.textContent = store.info.title || store.slug;
    if (store.info.kind === "channel" && ["public", "private"].includes(store.info.visibility)) {
      title.classList.add(`pane-title-${store.info.visibility}`);
    }
    const count = store.meta?.total_count ?? store.info.counts?.contents;
    if (Number.isFinite(count)) {
      meta.textContent = store.isUser ? `${count} channels` : store.isFeed ? `${count} items` : `${count} blocks`;
    }
  } else {
    name.textContent = store.slug;
    meta.textContent = store.error ? "failed" : "loading…";
  }
  title.appendChild(name);
  if (meta.textContent) title.appendChild(meta);
  titleWrap.appendChild(title);

  header.append(handle, buildPaneNav(pane), titleWrap, buildPaneSplitGroup(pane), buildPaneWindowGroup(pane));
  renderPaneToolbar(pane);
}

// The view controls use File mode's toolbar markup and classes so both
// modes look and behave the same (S/M/L and grid/list button groups).
function renderPaneToolbar(pane) {
  const toolbar = PANES.paneEls.get(pane.id)?.querySelector(".pane-toolbar");
  if (!toolbar) return;
  const store = paneStore(pane);
  const single = isSinglePane();
  toolbar.replaceChildren();
  toolbar.hidden = !store && !single;
  if (single) toolbar.appendChild(buildPaneNav(pane));
  if (!store) {
    toolbar.append(paneEl("div", "file-toolbar-spacer"), buildPaneSplitGroup(pane), buildPaneWindowGroup(pane));
    return;
  }

  if (!store.readOnly) {
    const ascending = paneSortAscending(pane.sort);
    const sortGroup = createFileButtonGroup("file-sort-group");
    const direction = createFileButton(ascending ? "↑" : "↓", "Reverse sort direction", () => {
      setPaneSort(pane, paneSortKey(paneSortField(pane.sort), !ascending));
    });
    direction.className = "file-direction-button";
    sortGroup.append(
      createFileDropdown({
        value: paneSortField(pane.sort),
        options: PANE_SORT_FIELDS,
        title: "Sort",
        className: "file-sort-select pane-sort",
        // Dates default to newest first, position to the channel's order.
        onChange: (field) => setPaneSort(pane, paneSortKey(field, false)),
      }),
      direction,
    );
    toolbar.appendChild(sortGroup);
  } else {
    toolbar.appendChild(paneEl("span", "pane-toolbar-note", store.isFeed ? "latest activity" : "last updated"));
  }

  toolbar.appendChild(paneEl("div", "file-toolbar-spacer"));

  const sizeGroup = createFileButtonGroup("file-size-group pane-size-group");
  PANE_SIZES.forEach((size, index) => {
    const button = createFileButton(["S", "M", "L"][index], `${size} previews`, () => setPaneView(pane, { size }));
    button.classList.toggle("active", pane.size === size);
    sizeGroup.appendChild(button);
  });
  const viewGroup = createFileButtonGroup("file-view-group");
  ["grid", "list"].forEach((view) => {
    const button = createFileButton(view, `${view} view`, () => setPaneView(pane, { view }));
    button.classList.toggle("active", pane.view === view);
    viewGroup.appendChild(button);
  });
  toolbar.append(sizeGroup, viewGroup);
  if (single) toolbar.append(buildPaneSplitGroup(pane), buildPaneWindowGroup(pane));
}

function setPaneView(pane, { view = pane.view, size = pane.size }) {
  if (view === pane.view && size === pane.size) return;
  pane.view = view;
  pane.size = size;
  // New panes open with the last choice.
  prefSet("fileView", view);
  prefSet(view === "list" ? "fileListSize" : "fileGridSize", size);
  saveLayout();
  renderPaneToolbar(pane);
  renderPaneBody(pane);
}

function setPaneSort(pane, sort) {
  if (!PANE_SORTS[sort] || sort === pane.sort) return;
  pane.sort = sort;
  if (PANES.selection.paneId === pane.id) clearSelection();
  saveLayout();
  const next = paneStore(pane);
  renderPane(pane);
  ensureStoreFresh(next);
  pruneStores();
}

// Channel suggestions under a pane's slug input. Same look and behaviour as
// the top bar's channel dropdown (it reuses its .channel-dropdown-* classes):
// your channels / following / recent, filtered once the user types, arrow
// keys to highlight, Enter or click to open.
let paneSuggest = null;

function closeChannelSuggest() {
  paneSuggest?.close();
}

// A channel list row: the title (coloured by visibility) and "N blocks ·
// <time>", for the suggestions and the empty pane's lists.
function appendChannelRow(row, channel, time, [titleClass, countClass]) {
  const title = paneEl("span", titleClass, channel.title || channel.slug || "Untitled Channel");
  const visibilityClass = getVisibilityClass(channel.visibility);
  if (visibilityClass) title.classList.add(visibilityClass);
  const parts = [];
  if (Number.isFinite(channel.counts?.contents)) parts.push(`${channel.counts.contents} blocks`);
  const ago = time ? formatRelativeTime(time) : "";
  if (ago) parts.push(ago);
  row.append(title, paneEl("span", countClass, parts.join(" · ")));
}

// One "your channels" / "following" / "recent" group of a channel list, for
// the top bar's dropdown and the pane suggestions. `onRow` wires each row.
function renderChannelGroup(container, label, cache, { filter = "", failed = false, excludeSlug = null, emptyText = "nothing here yet", loadMore = null, onRow }) {
  container.appendChild(paneEl("div", "channel-dropdown-header", label));
  if (!cache || (cache.loading && !cache.items?.length)) {
    container.appendChild(paneEl("div", "channel-dropdown-hint", failed ? "couldn't load" : "loading..."));
    return;
  }
  const channels = filterChannels(cache.items || [], filter)
    .filter((channel) => excludeSlug == null || String(channel.slug || channel.id) !== String(excludeSlug));
  if (!channels.length) {
    container.appendChild(paneEl("div", "channel-dropdown-hint", filter ? "no matches" : emptyText));
  }
  channels.forEach((channel) => {
    const row = paneEl("button", "channel-dropdown-item");
    row.type = "button";
    row.dataset.slug = channel.slug || String(channel.id);
    appendChannelRow(row, channel, label === "recent" ? channel.visitedAt : null, ["channel-dropdown-title", "channel-dropdown-count"]);
    onRow(row);
    container.appendChild(row);
  });
  if (loadMore && cache.meta?.has_more_pages) {
    const more = paneEl("button", "channel-dropdown-load-more",
      cache.loading ? "loading..." : `load more (${cache.items.length}/${cache.meta.total_count})`);
    more.type = "button";
    more.disabled = Boolean(cache.loading);
    more.addEventListener("click", loadMore);
    container.appendChild(more);
  }
}

function attachChannelSuggest(input, { openOnFocus = false, onPick }) {
  let dropdown = null;
  let filterActive = false;
  let activeIndex = -1;
  // A failed load resets its cache to null, so "no cache" only means
  // "loading" until the requests have settled.
  let settled = false;

  const rows = () => Array.from(dropdown?.querySelectorAll(".channel-dropdown-item") || []);
  const place = () => {
    if (!dropdown) return;
    const rect = input.getBoundingClientRect();
    const width = Math.max(rect.width, 280);
    dropdown.style.left = `${Math.max(4, Math.min(rect.left, window.innerWidth - width - 4))}px`;
    dropdown.style.top = `${rect.bottom}px`;
    dropdown.style.width = `${width}px`;
  };
  const pick = (slug) => {
    input.value = slug;
    close();
    onPick(slug);
  };

  const render = () => {
    if (!dropdown) return;
    dropdown.replaceChildren();
    activeIndex = -1;
    const filter = filterActive ? input.value.trim().toLowerCase() : "";
    const groups = [];
    if (signedIn()) {
      groups.push(["your channels", STATE.myChannels], ["following", STATE.followingChannels]);
    }
    groups.push(["recent", STATE.recentChannels]);
    groups.forEach(([label, cache]) => renderChannelGroup(dropdown, label, cache, {
      filter,
      failed: !cache && settled,
      onRow: (row) => row.addEventListener("click", () => pick(row.dataset.slug)),
    }));
  };

  const open = () => {
    if (dropdown) return;
    closeChannelSuggest();
    dropdown = paneEl("div", "pane-channel-dropdown");
    // Keep focus in the input so blur doesn't close the list before a click lands.
    dropdown.addEventListener("mousedown", (event) => event.preventDefault());
    dropdown.addEventListener("pointerdown", (event) => event.stopPropagation());
    document.body.appendChild(dropdown);
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    paneSuggest = { input, close };
    render();
    const loads = [loadRecentChannels()];
    if (signedIn()) loads.push(loadMyChannels(), loadFollowingChannels());
    Promise.allSettled(loads).then(() => {
      settled = true;
      render();
    });
  };

  function close() {
    if (!dropdown) return;
    dropdown.remove();
    dropdown = null;
    window.removeEventListener("resize", place);
    window.removeEventListener("scroll", place, true);
    if (paneSuggest?.input === input) paneSuggest = null;
  }

  if (openOnFocus) input.addEventListener("focus", open);
  input.addEventListener("input", () => {
    filterActive = true;
    if (input.value.trim()) open();
    render();
  });
  input.addEventListener("blur", close);
  input.addEventListener("keydown", (event) => {
    if (!dropdown) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        open();
      }
      return;
    }
    const items = rows();
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!items.length) return;
      activeIndex = Math.max(0, Math.min(items.length - 1, activeIndex + (event.key === "ArrowDown" ? 1 : -1)));
      items.forEach((row, index) => row.classList.toggle("active", index === activeIndex));
      items[activeIndex].scrollIntoView({ block: "nearest" });
    } else if (event.key === "Enter") {
      if (items[activeIndex]) input.value = items[activeIndex].dataset.slug;
      close();
    } else if (event.key === "Escape") {
      close();
    }
  });
}

function renderPaneBody(pane) {
  const element = PANES.paneEls.get(pane.id);
  if (!element) return;
  const body = element.querySelector(".pane-body");
  const store = paneStore(pane);
  const scrollTop = body.scrollTop;
  body.replaceChildren();
  body.className = `pane-body pane-view-${pane.view} pane-size-${pane.size}`;

  if (!store) {
    body.appendChild(buildPanePicker(pane));
    return;
  }

  body.removeAttribute("aria-busy");
  if (store.error && !store.items.length) {
    body.appendChild(buildPaneErrorState(pane, store));
    return;
  }
  // First load: placeholder cards/rows in the pane's own layout, so nothing
  // jumps when the real ones arrive.
  if (store.loading && !store.items.length) {
    body.setAttribute("aria-busy", "true");
    body.appendChild(buildPaneSkeleton(pane, store));
    return;
  }

  // Reuse unchanged card elements so loaded images don't flash on re-render.
  const previous = pane._cards || new Map();
  const next = new Map();
  const list = pane.view === "list";
  let items;
  let container;
  if (list) {
    ({ items, tbody: container } = buildPaneTable(pane, store));
  } else {
    items = paneEl("div", `pane-items pane-items-grid file-grid file-grid-${pane.size}`);
    container = items;
  }
  store.items.forEach((item) => {
    const signature = paneItemSignature(item, pane);
    const cached = item.kind === "pending" ? null : previous.get(item.key);
    let element;
    if (cached && cached.signature === signature) {
      element = cached.element;
      previous.delete(item.key);
      element.classList.toggle("selected", isSelected(pane, item));
      element.classList.toggle("is-unconfirmed", Boolean(item._pending));
      element.classList.remove("drop-into");
    } else {
      element = list ? createPaneRow(item, pane) : createPaneCard(item, pane);
    }
    next.set(item.key, { element, signature });
    container.appendChild(element);
  });
  // Cards that were not reused stop watching for their lazy images.
  previous.forEach(({ element }) => {
    element.querySelectorAll(".file-grid-preview").forEach((preview) => preview._imageObserver?.disconnect());
  });
  pane._cards = next;
  if (store.items.length) body.appendChild(items);

  if (!store.items.length && !store.loading) {
    body.appendChild(buildPaneEmptyState(pane, store));
    body.scrollTop = scrollTop;
    return;
  }

  const footer = buildPaneFooter(pane, store);
  if (footer) body.appendChild(footer);
  body.scrollTop = scrollTop;
}

// --- Load states -------------------------------------------------------------

function paneStateBox({ title, hint, actions = [], tone = "" }) {
  const box = paneEl("div", `pane-state ${tone}`.trim());
  box.setAttribute("role", tone === "is-error" ? "alert" : "status");
  box.appendChild(paneEl("div", "pane-state-title", title));
  if (hint) box.appendChild(paneEl("div", "pane-state-hint", hint));
  if (actions.length) {
    const row = paneEl("div", "pane-state-actions");
    actions.forEach(([label, onClick]) => row.appendChild(paneButton(label, label, onClick)));
    box.appendChild(row);
  }
  return box;
}

function describeLoadError(store) {
  const error = store.error || {};
  const status = error.status;
  const loggedIn = signedIn();
  const what = store.isUser ? "this user" : store.isFeed ? "your feed" : "this channel";
  if (error.network || error.timeout || navigator.onLine === false) {
    return navigator.onLine === false
      ? { title: "You're offline", hint: "It loads again as soon as you're back online.", retry: true }
      : { title: error.timeout ? "Are.na is taking too long" : "Couldn't reach Are.na", hint: "Check your connection, then try again.", retry: true };
  }
  if (store.isFeed && status === 401) return { title: "Log in to see your feed", login: true };
  if (status === 401 || status === 403) {
    return {
      title: store.isUser ? "This user is private" : "This channel is private",
      hint: loggedIn ? "Your account doesn't have access to it." : "Log in to see it, if you have access.",
      login: !loggedIn,
      other: true,
    };
  }
  if (status === 404) {
    return {
      title: store.isUser ? `No user "${store.slug.slice(1)}"` : `Couldn't find "${store.slug}"`,
      hint: loggedIn
        ? "Check the slug or URL. Private channels you can't see look like this too."
        : "Check the slug or URL. If it's private, log in to see it.",
      login: !loggedIn,
      other: true,
    };
  }
  if (status === 429) return { title: "Are.na is busy", hint: "Too many requests right now. Try again in a moment.", retry: true };
  if (status >= 500) return { title: "Are.na had a problem", hint: `Server error ${status}. Try again in a moment.`, retry: true, other: true };
  return { title: `Couldn't load ${what}`, hint: error.message, retry: true, other: true };
}

function buildPaneErrorState(pane, store) {
  const info = describeLoadError(store);
  const actions = [];
  if (info.retry) actions.push(["try again", () => loadStorePage(store, { reset: true })]);
  if (info.login) actions.push(["log in", () => openLoginDialog()]);
  if (info.other) actions.push(["open another", () => editPaneAddress(pane)]);
  return paneStateBox({ title: info.title, hint: info.hint, actions, tone: "is-error" });
}

function buildPaneEmptyState(pane, store) {
  if (store.isUser) return paneStateBox({ title: "No channels yet", hint: "This user hasn't made any channels." });
  if (store.isFeed) {
    return paneStateBox({ title: "Your feed is empty", hint: "Follow people and channels on Are.na and their activity shows up here." });
  }
  const loggedIn = signedIn();
  const canAdd = loggedIn && store.info?.can?.add_to !== false;
  return paneStateBox({
    title: "This channel is empty",
    hint: canAdd ? "Drop files, links or text here, paste them, or add something below." : "Nothing has been added yet.",
    actions: canAdd ? [["add text or link…", () => addBlockFlow(pane)], ["upload files…", () => pickFilesFlow(pane)]] : [],
  });
}

function buildPaneFooter(pane, store) {
  const footer = paneEl("div", "pane-status");
  if (store.loading) {
    footer.classList.add("is-loading");
    footer.textContent = "loading more…";
  } else if (store.error) {
    const info = describeLoadError(store);
    footer.classList.add("is-error");
    footer.append(paneEl("span", "", `${info.title}.`), paneButton("try again", "Load more", () => (store.errorWasReset ? reloadStore(store) : loadStorePage(store))));
  } else if (hasMorePages(store)) {
    footer.appendChild(paneButton("load more", "Load more", () => loadStorePage(store)));
  } else if (store.page > 0) {
    const count = realCount(store);
    const noun = store.isUser ? "channels" : store.isFeed ? "latest items" : count === 1 ? "block" : "blocks";
    footer.classList.add("is-end");
    footer.textContent = `${count} ${noun}`;
  } else {
    return null;
  }
  return footer;
}

// File mode's table inside a framed box; the pane body is the scroller.
function buildPaneTable(pane, store) {
  const items = paneEl("div", "pane-items pane-items-list");
  const frame = paneEl("div", "file-list-scroller pane-list-box");
  const table = paneEl("table", `file-table file-table-${pane.size}`);
  const tbody = paneEl("tbody");
  table.append(createFileTableColumns(), createPaneTableHeader(pane, store), tbody);
  frame.appendChild(table);
  items.appendChild(frame);
  return { items, tbody };
}

function buildPaneSkeleton(pane, store) {
  const wrap = paneEl("div", "pane-skeleton");
  wrap.setAttribute("aria-label", `Loading ${store.info?.title || store.slug}`);
  if (pane.view === "list") {
    const { items, tbody } = buildPaneTable(pane, store);
    for (let index = 0; index < 10; index += 1) {
      const row = paneEl("tr", "file-row");
      const thumb = paneEl("td", "file-thumbnail-cell");
      thumb.appendChild(paneEl("div", "file-list-thumbnail pane-skel"));
      row.appendChild(thumb);
      [55 + ((index * 23) % 35), 40, 70, 70, 50, 20].forEach((width) => {
        const cell = paneEl("td");
        const bar = paneEl("span", "pane-skel pane-skel-bar");
        bar.style.width = `${width}%`;
        cell.appendChild(bar);
        row.appendChild(cell);
      });
      tbody.appendChild(row);
    }
    wrap.appendChild(items);
  } else {
    const grid = paneEl("div", `pane-items file-grid file-grid-${pane.size}`);
    for (let index = 0; index < 12; index += 1) {
      const card = paneEl("div", `file-card file-card-${pane.size}`);
      card.appendChild(paneEl("div", "file-grid-preview-wrap pane-skel"));
      const text = paneEl("div", "file-card-text");
      [[60 + ((index * 17) % 30), "pane-skel-title"], [80, ""], [65, ""]].forEach(([width, extra]) => {
        const bar = paneEl("span", `pane-skel pane-skel-bar ${extra}`.trim());
        bar.style.width = `${width}%`;
        text.appendChild(bar);
      });
      card.appendChild(text);
      grid.appendChild(card);
    }
    wrap.appendChild(grid);
  }
  // Only shows if loading drags on (CSS delays it).
  wrap.appendChild(paneEl("div", "pane-skeleton-caption", "still loading…"));
  return wrap;
}

function paneItemSignature(item, pane) {
  return [
    pane.view,
    pane.size,
    item.kind,
    item.updatedAt,
    item.title,
    item.visibility,
    item.counts?.contents,
    item.counts?.channels,
    item.commentCount ?? item.counts?.comments,
    getFileAddedDate(item),
    getPaneImageUrl(item, pane.size),
    item.textPlain?.length,
  ].join("|");
}

function getPaneImageUrl(item, size) {
  const versions = item.coverImageVersions || item.imageVersions;
  if (!versions) return null;
  const version = size === "small"
    ? versions.thumb || versions.display
    : versions.display || versions.large || versions.thumb;
  return (version || versions.original)?.url || null;
}

function isSelected(pane, item) {
  return PANES.selection.paneId === pane.id && PANES.selection.keys.has(item.key);
}

function createPendingPreview(item) {
  const preview = paneEl("div", "pane-pending-preview");
  preview.appendChild(paneEl("div", "pane-pending-label", item.status || "uploading"));
  const bar = paneEl("div", "pane-progress");
  const fill = paneEl("div", "pane-progress-fill");
  fill.style.width = `${Math.round((item.progress || 0) * 100)}%`;
  bar.appendChild(fill);
  preview.appendChild(bar);
  return preview;
}

function decoratePaneItem(element, item, pane, cancelHost = element) {
  element.classList.add("pane-card");
  element.dataset.key = item.key;
  element.dataset.kind = item.kind;
  if (item.kind !== "pending") element.dataset.blockId = canvasKey(item);
  element.classList.toggle("selected", isSelected(pane, item));
  element.classList.toggle("is-unconfirmed", Boolean(item._pending));
  if (item.kind === "pending") {
    element.classList.add("is-pending");
    if (item.error) element.classList.add("is-failed");
    if (item.cancel || item.error) {
      cancelHost.appendChild(
        paneButton(paneIcon("close"), item.error ? "Dismiss" : "Cancel upload", () => {
          if (item.error) dismissPendingItem(item);
          else item.cancel();
        }, "pane-pending-cancel"),
      );
    }
  }
}

function createPaneCard(item, pane) {
  if (item.kind !== "pending") {
    const card = buildFileGridCard(item, pane.size);
    decoratePaneItem(card, item, pane);
    return card;
  }
  const card = buildFileGridCard(
    { kind: "pending", title: item.title, owner: STATE.currentUser },
    pane.size,
    createPendingPreview(item),
  );
  card.querySelector(".file-basic-meta").textContent = item.error ? "failed" : "uploading";
  card.querySelector(".file-grid-details")?.remove();
  decoratePaneItem(card, item, pane);
  return card;
}

function createPaneRow(item, pane) {
  if (item.kind !== "pending") {
    const row = buildFileListRow(item);
    decoratePaneItem(row, item, pane);
    return row;
  }
  const row = paneEl("tr", "file-row");
  const thumb = paneEl("td", "file-thumbnail-cell");
  const box = paneEl("div", "file-list-thumbnail");
  box.appendChild(paneEl("span", "", "…"));
  thumb.appendChild(box);
  // One cell spans the rest of the row, so narrow panes never hide the status.
  const title = paneEl("td", "file-list-title pane-pending-title");
  title.colSpan = 6;
  title.title = item.title;
  title.append(
    paneEl("span", "", item.title),
    paneEl("span", "pane-pending-label", item.status || (item.error ? "failed" : "uploading")),
  );
  row.append(thumb, title);
  decoratePaneItem(row, item, pane, title);
  return row;
}

// File mode's column header. Only "added" maps to a server sort here, and it
// cycles newest → oldest → channel order like File mode's third click.
function createPaneTableHeader(pane, store) {
  const head = paneEl("thead");
  const row = paneEl("tr");
  const field = paneSortField(pane.sort);
  const arrow = paneSortAscending(pane.sort) ? "↑" : "↓";
  [
    ["", "file-thumbnail-cell"],
    ["title", "file-title-header"],
    ["type", ""],
    ["added", ""],
    ["updated", ""],
    ["added by", ""],
    ["comments", ""],
  ].forEach(([label, className]) => {
    const cell = paneEl("th", className);
    if (label === "added" && !store.readOnly) {
      const current = field === label;
      const button = createFileButton(current ? `${label} ${arrow}` : label, `Sort by date ${label}`, () => {
        if (!current) setPaneSort(pane, paneSortKey(label, false));
        else if (!paneSortAscending(pane.sort)) setPaneSort(pane, paneSortKey(label, true));
        else setPaneSort(pane, "position");
      });
      button.classList.toggle("active", current);
      cell.appendChild(button);
    } else {
      cell.textContent = label;
      if (label) cell.classList.add("file-static-header");
    }
    row.appendChild(cell);
  });
  head.appendChild(row);
  return head;
}

// "your channels" (newest update first, with load more) and "recent".
function renderPickerLists(pane, lists, settled = false) {
  lists.replaceChildren();
  const loggedIn = signedIn();

  const addSection = (label, cache, { when, emptyText, loadMore, limit }) => {
    const section = paneEl("div", "pane-picker-section");
    const heading = paneEl("div", "pane-picker-heading");
    heading.appendChild(paneEl("span", "", label));
    const total = cache?.meta?.total_count;
    if (Number.isFinite(total)) heading.appendChild(paneEl("span", "pane-picker-heading-note", `${total}`));
    section.appendChild(heading);

    const items = cache?.items || [];
    if (!items.length) {
      const text = cache?.loading || (!cache && !settled) ? "loading..." : !cache ? "couldn't load" : emptyText;
      section.appendChild(paneEl("div", "channel-dropdown-hint", text));
    }
    items.slice(0, limit || items.length).forEach((channel) => {
      const row = paneButton("", `Open ${channel.title || channel.slug}`, () => openInPane(pane, channel.slug), "pane-picker-row");
      appendChannelRow(row, channel, channel[when], ["pane-picker-name", "pane-picker-count"]);
      section.appendChild(row);
    });

    if (loadMore && cache?.meta?.has_more_pages) {
      const more = paneButton(
        cache.loading ? "loading..." : `load more (${items.length}/${cache.meta.total_count})`,
        "Load more channels",
        async () => {
          more.disabled = true;
          await loadMore();
          if (lists.isConnected) renderPickerLists(pane, lists, true);
        },
        "pane-picker-more",
      );
      more.disabled = Boolean(cache.loading);
      section.appendChild(more);
    }
    lists.appendChild(section);
  };

  if (loggedIn) {
    const userRef = STATE.currentUser?.slug || STATE.currentUser?.id;
    addSection("your channels · last updated", STATE.myChannels, {
      when: "updatedAt",
      emptyText: "no channels yet",
      loadMore: () => loadMoreChannelGroup("myChannels", (page) =>
        arenaAPI.getUserChannelsPage(userRef, page, CONFIG.myChannelsPerPage)),
    });
  }
  addSection("recent", STATE.recentChannels, { when: "visitedAt", emptyText: "no recently opened channels", limit: 10 });
  if (!loggedIn) {
    lists.appendChild(paneEl("div", "pane-empty-hint", "log in to list your channels here"));
  }
}

function buildPanePicker(pane) {
  const picker = paneEl("div", "pane-picker");
  const form = paneEl("form", "pane-picker-form");
  const input = paneEl("input", "pane-picker-input");
  input.type = "text";
  input.placeholder = "channel slug, are.na url or @user";
  input.autocomplete = "off";
  input.spellcheck = false;
  input.addEventListener("pointerdown", (event) => event.stopPropagation());
  // The recent list is already on screen here, so suggestions wait for typing.
  attachChannelSuggest(input, { onPick: () => form.requestSubmit() });
  const open = paneEl("button", "", "open");
  open.type = "submit";
  form.append(input, open);
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const slug = parseSlugInput(input.value);
    if (slug) openInPane(pane, slug);
  });
  picker.appendChild(form);

  const actions = paneEl("div", "pane-picker-actions");
  actions.appendChild(paneButton("new channel…", "Create a channel", () => createChannelFlow(pane)));
  if (STATE.currentUser?.slug) {
    actions.appendChild(paneButton("my channels", "Browse your channels", () => openInPane(pane, `@${STATE.currentUser.slug}`)));
  }
  if (signedIn()) {
    actions.appendChild(paneButton("your feed", "Open your feed", () => openInPane(pane, "!feed")));
  }
  picker.appendChild(actions);

  const lists = paneEl("div", "pane-picker-lists");
  picker.appendChild(lists);
  renderPickerLists(pane, lists);

  // Re-draw once the caches load. A cache that is still loading (the top bar
  // may have started it) is awaited too, not skipped.
  const loads = [];
  if (signedIn()) loads.push(loadMyChannels());
  loads.push(loadRecentChannels());
  Promise.allSettled(loads).then(() => {
    if (lists.isConnected) renderPickerLists(pane, lists, true);
  });
  setTimeout(() => {
    if (document.activeElement === document.body || !document.activeElement) input.focus();
  }, 0);
  return picker;
}

function renderPaneTabs() {
  let tabs = PANES.workspace?.querySelector(".pane-tabs");
  if (!PANES.workspace) return;
  if (!tabs) {
    tabs = paneEl("div", "pane-tabs");
    PANES.workspace.appendChild(tabs);
  }
  tabs.replaceChildren();
  allPanes().forEach((pane) => {
    const store = paneStore(pane);
    const tab = paneButton(store?.info?.title || pane.slug || "new pane", "Show pane", () => setFocusedPane(pane.id), "pane-tab");
    tab.classList.toggle("active", pane.id === PANES.focusedId);
    tabs.appendChild(tab);
  });
}

function updateFocusClasses() {
  PANES.paneEls.forEach((element, id) => {
    element.classList.toggle("focused", id === PANES.focusedId);
  });
  const panes = allPanes();
  PANES.workspace?.querySelectorAll(".pane-tab").forEach((tab, index) => {
    tab.classList.toggle("active", panes[index]?.id === PANES.focusedId);
  });
}

function setFocusedPane(id) {
  if (PANES.focusedId === id || !getPane(id)) return;
  PANES.focusedId = id;
  updateFocusClasses();
  saveLayout();
  syncHeaderWithFocusedPane();
  // A pane that was hidden (phone tabs) fills once it is visible.
  requestAnimationFrame(() => maybeLoadMore(id));
}

// Mirror the focused pane in the app header and URL (without triggering the
// router, which would reload the canvas).
function syncHeaderWithFocusedPane() {
  // Only while File mode is on screen: a store reloading later (an undo run
  // from the canvas) must not point the header at a pane's channel.
  if (!PANES.active) return;
  const pane = focusedPane();
  const store = paneStore(pane);
  if (!pane) return;
  if (!pane.slug) {
    // An empty pane: the address bar is blank for it, and entering the
    // channel that was open before must still navigate.
    router.currentSlug = null;
    updateChannelInputDisplay();
    return;
  }
  STATE.channelSlugs = [pane.slug];
  STATE.currentChannelInfo = store?.info || { title: pane.slug };
  router.currentSlug = pane.slug;
  syncViewUrl();
  document.title = `${store?.info?.title || pane.slug} | are.na blocks canvas`;
  const input = document.getElementById("channel-slug-input");
  if (input) input.value = pane.slug;
  updateChannelInputDisplay();
}

// ---------------------------------------------------------------------------
// Pane operations
// ---------------------------------------------------------------------------

// Leaving the pane's channel: it becomes the newest "back" entry (20 kept).
function rememberPaneSlug(pane) {
  if (!pane.slug) return;
  pane.back.push(pane.slug);
  pane.back = pane.back.slice(-20);
  pane.fwd = [];
}

function openInPane(pane, slug, options = {}) {
  if (!pane || !slug) return;
  // An embed's panes stay as linked; other channels open in the full app.
  if (IS_EMBED && pane.slug !== slug) {
    openInFullApp(slug);
    return;
  }
  if (pane.slug === slug && !options.force) {
    renderPane(pane);
    return;
  }
  if (options.history !== false) rememberPaneSlug(pane);
  pane.slug = slug;
  const kind = slugKind(slug);
  if (kind !== "channel") pane.sort = "position";
  if (PANES.selection.paneId === pane.id) clearSelection();
  const store = paneStore(pane);
  renderPane(pane);
  const body = PANES.paneEls.get(pane.id)?.querySelector(".pane-body");
  if (body) body.scrollTop = 0;
  ensureStoreFresh(store, { force: options.force });
  pruneStores();
  renderPaneTabs();
  saveLayout();
  if (pane.id === PANES.focusedId) syncHeaderWithFocusedPane();
  if (kind === "channel" && !IS_EMBED) {
    arenaDB.addToHistory(slug, store.info?.title || slug, store.info || null).catch(() => {});
  }
}

function paneHistory(pane, direction) {
  const from = direction < 0 ? pane.back : pane.fwd;
  const to = direction < 0 ? pane.fwd : pane.back;
  if (!from.length) return;
  const slug = direction < 0 ? from.pop() : from.shift();
  if (pane.slug) {
    if (direction < 0) to.unshift(pane.slug);
    else to.push(pane.slug);
  }
  openInPane(pane, slug, { history: false });
}

function splitPane(paneId, dir, slug = undefined) {
  const pane = getPane(paneId);
  if (!pane) return null;
  const fresh = createPaneNode(slug || null);
  fresh.view = pane.view;
  fresh.size = pane.size;
  replaceNode(pane, splitNode(dir, pane, fresh));
  PANES.focusedId = fresh.id;
  renderLayout();
  saveLayout();
  // The address bar follows the new pane, including when it starts empty.
  syncHeaderWithFocusedPane();
  return fresh;
}

function closePane(paneId) {
  const pane = getPane(paneId);
  if (!pane || allPanes().length <= 1) return;
  // Focus passes to the pane that takes over the closed one's space.
  const location = findParent(PANES.root, pane);
  const sibling = location ? (location.key === "a" ? location.parent.b : location.parent.a) : null;
  let heir = null;
  walkPanes(sibling, (candidate) => { if (!heir) heir = candidate; });
  detachNode(pane);
  if (PANES.selection.paneId === paneId) clearSelection();
  if (PANES.focusedId === paneId) PANES.focusedId = heir?.id || allPanes()[0]?.id || null;
  pruneStores();
  renderLayout();
  saveLayout();
  syncHeaderWithFocusedPane();
}

// ---------------------------------------------------------------------------
// Opening beside: the multiplexer's "new tab"
// ---------------------------------------------------------------------------

const PANE_MIN_WIDTH = 320;
const PANE_MIN_HEIGHT = 240;

// ⌘/Ctrl-click or middle-click opens beside, as a browser opens a new tab.
function wantsNewPane(event) {
  return Boolean(PANES.active && event && (event.metaKey || event.ctrlKey || event.button === 1));
}

function paneRect(pane) {
  return PANES.paneEls.get(pane.id)?.getBoundingClientRect() || null;
}

function isNarrowPanes() {
  return window.matchMedia("(max-width: 768px)").matches;
}

// Where a new pane goes. An empty pane is reused; otherwise the source pane
// splits along its longer side (wide: side by side, tall: stacked), and a
// pane too small to halve hands the split to the largest pane.
function planNewPane(fromPane) {
  const panes = allPanes();
  const source = fromPane || focusedPane();
  if (source && !source.slug) return { pane: source };
  const empty = panes.find((pane) => !pane.slug);
  if (empty) return { pane: empty };

  const canHalve = (rect) => rect && (rect.width >= PANE_MIN_WIDTH * 2 || rect.height >= PANE_MIN_HEIGHT * 2);
  let base = source;
  let rect = base ? paneRect(base) : null;
  if (!isNarrowPanes() && !canHalve(rect)) {
    let best = null;
    panes.forEach((pane) => {
      const r = paneRect(pane);
      if (r && (!best || r.width * r.height > best.area)) best = { pane, rect: r, area: r.width * r.height };
    });
    if (best) ({ pane: base, rect } = best);
  }
  if (!base) return null;
  const dir = !rect || isNarrowPanes() || rect.width / PANE_MIN_WIDTH >= rect.height / PANE_MIN_HEIGHT ? "row" : "column";
  return { base, dir };
}

function flashPane(paneId) {
  const element = PANES.paneEls.get(paneId);
  if (!element) return;
  element.classList.remove("pane-flash");
  void element.offsetWidth;
  element.classList.add("pane-flash");
  setTimeout(() => element.classList.remove("pane-flash"), 900);
}

// Open a channel, user or feed in a new pane (File mode), focus it and flash
// it. `like` copies another pane's view, size and sort. `announce` shows a
// toast, for when something (the detail view) covers the panes. Outside File
// mode this is a plain navigation.
function openInNewPane(slug, { from = null, like = null, announce = null } = {}) {
  if (!slug) return null;
  slug = String(slug);
  if (IS_EMBED) {
    openInFullApp(slug);
    return null;
  }
  if (!PANES.active) {
    router.navigate(slug, true, false);
    return null;
  }
  const plan = planNewPane(from ? getPane(from) : null);
  if (!plan) return null;
  const pane = plan.pane || splitPane(plan.base.id, plan.dir);
  if (!pane) return null;
  if (like) Object.assign(pane, { view: like.view, size: like.size, sort: like.sort });
  if (plan.pane) setFocusedPane(pane.id);
  openInPane(pane, slug);
  flashPane(pane.id);
  if (announce) showToast({ message: `Opened "${announce}" in a new pane`, seconds: 3 });
  return pane;
}

// Bring a channel into view: focus a pane already showing it, or open it in
// a new one.
function revealChannel(slug) {
  if (!slug) return;
  const open = allPanes().find((pane) => pane.slug === String(slug));
  if (open && PANES.active) {
    setFocusedPane(open.id);
    flashPane(open.id);
    closeAllDetailViews();
    return;
  }
  closeAllDetailViews();
  openInNewPane(slug);
}

// A toast action that shows the channel something was sent to, unless it is
// already on screen.
function revealActions(channel) {
  if (!PANES.active || !channel?.slug) return [];
  if (allPanes().some((pane) => pane.slug === channel.slug)) return [];
  return [{ label: "open in new pane", onAction: () => revealChannel(channel.slug) }];
}

// Middle-click opens in a new pane. The mousedown is stopped so the browser
// doesn't start autoscroll.
function bindMiddleClickNewPane(element, getSlug, options = {}) {
  element.addEventListener("mousedown", (event) => {
    if (event.button === 1 && PANES.active) event.preventDefault();
  });
  element.addEventListener("auxclick", (event) => {
    if (event.button !== 1 || !PANES.active) return;
    const slug = typeof getSlug === "function" ? getSlug(event) : getSlug;
    if (!slug) return;
    event.preventDefault();
    event.stopPropagation();
    const resolved = typeof options === "function" ? options(event) : options;
    openInNewPane(slug, resolved);
  });
}

function movePane(sourceId, targetId, zone) {
  const source = getPane(sourceId);
  const target = getPane(targetId);
  if (!source || !target || source === target) return;
  if (zone === "center") {
    const sourceLoc = findParent(PANES.root, source);
    const targetLoc = findParent(PANES.root, target);
    if (!sourceLoc || !targetLoc) return;
    sourceLoc.parent[sourceLoc.key] = target;
    targetLoc.parent[targetLoc.key] = source;
  } else {
    detachNode(source);
    const dir = zone === "left" || zone === "right" ? "row" : "column";
    const first = zone === "left" || zone === "top";
    replaceNode(target, splitNode(dir, first ? source : target, first ? target : source));
  }
  PANES.focusedId = source.id;
  renderLayout();
  saveLayout();
}

function focusPaneInDirection(direction) {
  const current = PANES.paneEls.get(PANES.focusedId);
  if (!current) return;
  const from = current.getBoundingClientRect();
  const cx = from.left + from.width / 2;
  const cy = from.top + from.height / 2;
  let best = null;
  let bestScore = Infinity;
  PANES.paneEls.forEach((element, id) => {
    if (id === PANES.focusedId) return;
    const rect = element.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    const dx = x - cx;
    const dy = y - cy;
    const ok = { left: dx < -1, right: dx > 1, up: dy < -1, down: dy > 1 }[direction];
    if (!ok) return;
    const primary = direction === "left" || direction === "right" ? Math.abs(dx) : Math.abs(dy);
    const secondary = direction === "left" || direction === "right" ? Math.abs(dy) : Math.abs(dx);
    const score = primary + secondary * 2;
    if (score < bestScore) {
      bestScore = score;
      best = id;
    }
  });
  if (best) setFocusedPane(best);
}

function startDividerDrag(event, node, splitEl) {
  if (event.button !== 0) return;
  event.preventDefault();
  const divider = event.currentTarget;
  divider.setPointerCapture(event.pointerId);
  document.body.classList.add("pane-resizing", node.dir === "row" ? "pane-resizing-row" : "pane-resizing-column");
  const [first, , second] = splitEl.children;
  const move = (moveEvent) => {
    const rect = splitEl.getBoundingClientRect();
    const ratio = node.dir === "row"
      ? (moveEvent.clientX - rect.left) / rect.width
      : (moveEvent.clientY - rect.top) / rect.height;
    // A zero-size split gives 0/0: keep the old ratio rather than NaN.
    if (Number.isFinite(ratio)) node.ratio = Math.min(0.9, Math.max(0.1, ratio));
    first.style.flex = `${node.ratio} 1 0`;
    second.style.flex = `${1 - node.ratio} 1 0`;
  };
  const up = () => {
    divider.removeEventListener("pointermove", move);
    divider.removeEventListener("pointerup", up);
    divider.removeEventListener("pointercancel", up);
    document.body.classList.remove("pane-resizing", "pane-resizing-row", "pane-resizing-column");
    saveLayout();
  };
  divider.addEventListener("pointermove", move);
  divider.addEventListener("pointerup", up);
  divider.addEventListener("pointercancel", up);
}

// ---------------------------------------------------------------------------
// Selection
// ---------------------------------------------------------------------------

function clearSelection() {
  const paneId = PANES.selection.paneId;
  PANES.selection = { paneId: null, keys: new Set(), anchorKey: null };
  if (paneId) refreshSelectionClasses(paneId);
}

function refreshSelectionClasses(paneId) {
  const element = PANES.paneEls.get(paneId);
  element?.querySelectorAll(".pane-card").forEach((card) => {
    card.classList.toggle(
      "selected",
      PANES.selection.paneId === paneId && PANES.selection.keys.has(card.dataset.key),
    );
  });
}

function selectKeys(paneId, keys, anchorKey = null) {
  const previous = PANES.selection.paneId;
  PANES.selection = { paneId, keys: new Set(keys), anchorKey };
  if (previous && previous !== paneId) refreshSelectionClasses(previous);
  refreshSelectionClasses(paneId);
}

function selectableKeys(pane) {
  const store = paneStore(pane);
  return store ? store.items.filter((item) => item.kind !== "pending").map((item) => item.key) : [];
}

function applyClickSelection(pane, key, event) {
  const keys = selectableKeys(pane);
  const sameSelection = PANES.selection.paneId === pane.id;
  if (event.shiftKey && sameSelection && PANES.selection.anchorKey) {
    const from = keys.indexOf(PANES.selection.anchorKey);
    const to = keys.indexOf(key);
    if (from >= 0 && to >= 0) {
      const range = keys.slice(Math.min(from, to), Math.max(from, to) + 1);
      const base = event.metaKey || event.ctrlKey ? Array.from(PANES.selection.keys) : [];
      selectKeys(pane.id, base.concat(range), PANES.selection.anchorKey);
      return;
    }
  }
  if (event.metaKey || event.ctrlKey) {
    const next = sameSelection ? new Set(PANES.selection.keys) : new Set();
    if (next.has(key)) next.delete(key);
    else next.add(key);
    selectKeys(pane.id, next, key);
    return;
  }
  selectKeys(pane.id, [key], key);
}

function selectedItems(pane) {
  const store = paneStore(pane);
  if (!store || PANES.selection.paneId !== pane.id) return [];
  return store.items.filter((item) => PANES.selection.keys.has(item.key) && item.kind !== "pending");
}

// ---------------------------------------------------------------------------
// Pointer interactions inside a pane body: select, marquee, block drag
// ---------------------------------------------------------------------------

function handleBodyPointerDown(event, paneId) {
  // An embed has nothing to select or drag: no writes.
  if (IS_EMBED || event.button !== 0 || isTypingTarget(event.target) || event.target.closest("button")) return;
  const pane = getPane(paneId);
  if (!pane?.slug) return;
  const card = event.target.closest(".pane-card");
  const body = event.currentTarget;

  if (!card) {
    if (event.pointerType !== "mouse") return;
    startMarquee(event, pane, body);
    return;
  }
  if (card.dataset.kind === "pending") return;

  const key = card.dataset.key;
  const alreadySelected = PANES.selection.paneId === pane.id && PANES.selection.keys.has(key);
  const modifier = event.metaKey || event.ctrlKey || event.shiftKey;
  // Finder-style: pressing an unselected item selects it right away so it can
  // be dragged; ⌘/⇧ clicks and clicks inside a selection resolve on release.
  if (!alreadySelected && !(event.metaKey || event.ctrlKey)) applyClickSelection(pane, key, event);

  if (event.pointerType === "touch") {
    if (alreadySelected && !modifier) selectKeys(pane.id, [key], key);
    return;
  }

  PANES.drag = {
    type: "press",
    paneId,
    key,
    startX: event.clientX,
    startY: event.clientY,
    alreadySelected,
    modifierEvent: { shiftKey: event.shiftKey, metaKey: event.metaKey, ctrlKey: event.ctrlKey },
  };
}

function startMarquee(event, pane, body) {
  const items = body.querySelector(".pane-items");
  if (!items) return;
  const additive = event.metaKey || event.ctrlKey || event.shiftKey;
  const base = additive && PANES.selection.paneId === pane.id ? new Set(PANES.selection.keys) : new Set();
  if (!additive) selectKeys(pane.id, [], null);
  const box = paneEl("div", "pane-marquee");
  PANES.drag = {
    type: "marquee-press",
    paneId: pane.id,
    body,
    box,
    base,
    startX: event.clientX,
    startY: event.clientY,
    startScroll: body.scrollTop,
  };
}

function updateMarquee(event) {
  const drag = PANES.drag;
  const body = drag.body;
  const bodyRect = body.getBoundingClientRect();
  if (drag.type === "marquee-press") drag.type = "marquee";
  // A re-render (e.g. a page loaded by the auto-scroll) empties the body.
  if (!drag.box.isConnected) body.appendChild(drag.box);
  drag.lastEvent = { clientX: event.clientX, clientY: event.clientY };
  const startY = drag.startY - bodyRect.top + drag.startScroll;
  const startX = drag.startX - bodyRect.left + body.scrollLeft;
  const currentY = event.clientY - bodyRect.top + body.scrollTop;
  const currentX = event.clientX - bodyRect.left + body.scrollLeft;
  const left = Math.min(startX, currentX);
  const top = Math.min(startY, currentY);
  const width = Math.abs(currentX - startX);
  const height = Math.abs(currentY - startY);
  Object.assign(drag.box.style, { left: `${left}px`, top: `${top}px`, width: `${width}px`, height: `${height}px` });

  const selected = new Set(drag.base);
  body.querySelectorAll(".pane-card:not(.is-pending)").forEach((card) => {
    const rect = card.getBoundingClientRect();
    const cardLeft = rect.left - bodyRect.left + body.scrollLeft;
    const cardTop = rect.top - bodyRect.top + body.scrollTop;
    if (cardLeft < left + width && cardLeft + rect.width > left && cardTop < top + height && cardTop + rect.height > top) {
      selected.add(card.dataset.key);
    }
  });
  selectKeys(drag.paneId, selected, PANES.selection.anchorKey);
  updateAutoScroll(event, body);
}

function handleBodyDoubleClick(event, paneId) {
  const card = event.target.closest(".pane-card");
  const pane = getPane(paneId);
  if (!card || !pane || card.dataset.kind === "pending") return;
  const item = paneStore(pane)?.items.find((entry) => entry.key === card.dataset.key);
  if (!item) return;
  openItem(pane, item, card, { newPane: event.altKey || event.metaKey || event.ctrlKey });
}

function openItem(pane, item, element, options = {}) {
  if (item.kind === "channel") {
    if (options.newPane) openInNewPane(item.slug, { from: pane.id });
    else openInPane(pane, item.slug);
    return;
  }
  STATE.blockById.set(canvasKey(item), item);
  const target = element || PANES.paneEls.get(pane.id)?.querySelector(`[data-key="${CSS.escape(item.key)}"]`);
  if (target) showDetailView({ currentTarget: target });
}

function handlePointerMove(event) {
  const drag = PANES.drag;
  if (!drag) return;
  if (drag.type === "marquee-press" || drag.type === "marquee") {
    if (drag.type === "marquee" || Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) > PANE_DRAG_THRESHOLD) {
      updateMarquee(event);
    }
    return;
  }
  if (drag.type === "press") {
    if (Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < PANE_DRAG_THRESHOLD) return;
    beginBlockDrag(event);
    return;
  }
  if (drag.type === "block") {
    drag.lastEvent = event;
    drag.altKey = event.altKey;
    positionGhost(event);
    updateBlockDropTarget(event);
    return;
  }
  if (drag.type === "pane-press") {
    if (Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < PANE_DRAG_THRESHOLD) return;
    beginPaneMove(event);
    return;
  }
  if (drag.type === "pane-move") {
    positionGhost(event);
    updatePaneMoveTarget(event);
  }
}

function handlePointerUp(event) {
  const drag = PANES.drag;
  if (!drag) return;
  PANES.drag = null;
  stopAutoScroll();

  if (drag.type === "press") {
    const pane = getPane(drag.paneId);
    if (pane && (drag.alreadySelected || drag.modifierEvent.metaKey || drag.modifierEvent.ctrlKey)) {
      applyClickSelection(pane, drag.key, drag.modifierEvent);
    }
    return;
  }
  if (drag.type === "marquee" || drag.type === "marquee-press") {
    drag.box.remove();
    return;
  }
  if (drag.type === "block") {
    const target = drag.target;
    endBlockDragVisuals(drag);
    if (target && event.type === "pointerup") performBlockDrop(drag, target);
    return;
  }
  if (drag.type === "pane-move") {
    const target = drag.target;
    endPaneMoveVisuals(drag);
    swallowNextClick();
    if (target && event.type === "pointerup") movePane(drag.paneId, target.paneId, target.zone);
  }
}

function cancelDrag() {
  const drag = PANES.drag;
  if (!drag) return false;
  PANES.drag = null;
  stopAutoScroll();
  if (drag.type === "block") endBlockDragVisuals(drag);
  if (drag.type === "pane-move") endPaneMoveVisuals(drag);
  if (drag.box) drag.box.remove();
  return true;
}

// --- Block drag ------------------------------------------------------------

function beginBlockDrag(event) {
  const press = PANES.drag;
  const pane = getPane(press.paneId);
  const store = paneStore(pane);
  if (!pane || !store) {
    PANES.drag = null;
    return;
  }
  if (!PANES.selection.keys.has(press.key) || PANES.selection.paneId !== pane.id) {
    selectKeys(pane.id, [press.key], press.key);
  }
  const items = selectedItems(pane).filter((item) => !item._pending);
  if (!items.length) {
    PANES.drag = null;
    return;
  }
  const ghost = paneEl("div", "pane-drag-ghost");
  const stack = paneEl("div", "pane-ghost-stack");
  items.slice(0, 3).forEach((item, index) => {
    const tile = paneEl("div", "pane-ghost-tile");
    const url = getPaneImageUrl(item, "small");
    if (url && item.kind !== "channel") {
      const image = paneEl("img");
      image.src = url;
      image.alt = "";
      tile.appendChild(image);
    } else {
      tile.textContent = (getFileTitle(item) || item.kind).slice(0, 40);
    }
    tile.style.setProperty("--i", index);
    stack.appendChild(tile);
  });
  const badge = paneEl("div", "pane-ghost-badge");
  ghost.append(stack, badge);
  document.body.appendChild(ghost);

  const indicator = paneEl("div", "pane-insert-indicator");
  PANES.drag = {
    type: "block",
    paneId: pane.id,
    sourceStore: store,
    items,
    keys: new Set(items.map((item) => item.key)),
    ghost,
    badge,
    indicator,
    altKey: event.altKey,
    target: null,
    lastEvent: event,
  };
  document.body.classList.add("pane-dragging");
  positionGhost(event);
  updateBlockDropTarget(event);
}

function positionGhost(event) {
  const ghost = PANES.drag?.ghost;
  if (ghost) ghost.style.transform = `translate(${event.clientX + 14}px, ${event.clientY + 14}px)`;
}

// Where in a pane's item list the pointer is: returns { anchorKey, indicator },
// where anchorKey is the item that will sit directly below the drop (null:
// the end) and indicator places the drop line.
function computeInsertion(pane, body, clientX, clientY, excludeKeys = null) {
  const cards = Array.from(body.querySelectorAll(".pane-card"));
  if (!cards.length) return { anchorKey: null, indicator: null };
  const list = pane.view === "list";
  let best = null;
  let bestDistance = Infinity;
  cards.forEach((card, index) => {
    const rect = card.getBoundingClientRect();
    const dx = clientX < rect.left ? rect.left - clientX : clientX > rect.right ? clientX - rect.right : 0;
    const dy = clientY < rect.top ? rect.top - clientY : clientY > rect.bottom ? clientY - rect.bottom : 0;
    const distance = list ? dy * 4 + dx : dy * 3 + dx;
    if (distance < bestDistance) {
      bestDistance = distance;
      best = { card, index, rect };
    }
  });
  const { card, index, rect } = best;
  const after = list
    ? clientY > rect.top + rect.height / 2
    : clientY > rect.bottom || (clientY >= rect.top && clientX > rect.left + rect.width / 2);
  const anchorIndex = after ? index + 1 : index;
  let anchor = cards[anchorIndex] || null;
  // An anchor inside the dragged set means "above the first item after it".
  let i = anchorIndex;
  while (anchor && (excludeKeys?.has(anchor.dataset.key) || anchor.classList.contains("is-pending"))) {
    i += 1;
    anchor = cards[i] || null;
  }
  // Draw the line beside the hovered card, so "after the last card in a row"
  // shows on that card's right edge rather than at the start of the next row.
  return {
    anchorKey: anchor ? anchor.dataset.key : null,
    indicator: { card, before: !after, list },
  };
}

function placeIndicator(indicatorEl, body, placement) {
  if (!placement) {
    indicatorEl.remove();
    return;
  }
  const items = body.querySelector(".pane-items");
  if (!items) return;
  if (indicatorEl.parentNode !== items) items.appendChild(indicatorEl);
  const itemsRect = items.getBoundingClientRect();
  const rect = placement.card.getBoundingClientRect();
  const left = rect.left - itemsRect.left;
  const top = rect.top - itemsRect.top;
  indicatorEl.classList.toggle("horizontal", placement.list);
  if (placement.list) {
    Object.assign(indicatorEl.style, {
      left: `${left}px`,
      top: `${(placement.before ? top : top + rect.height) - 2}px`,
      width: `${rect.width}px`,
      height: "",
    });
  } else {
    // Centre the line in the grid gap between cards.
    Object.assign(indicatorEl.style, {
      left: `${(placement.before ? left : left + rect.width) + (placement.before ? -7 : 4)}px`,
      top: `${top}px`,
      height: `${rect.height}px`,
      width: "",
    });
  }
}

function setDropHighlight(drag, paneElement, cardElement) {
  if (drag.highlightPane && drag.highlightPane !== paneElement) drag.highlightPane.classList.remove("drop-target");
  if (drag.highlightCard && drag.highlightCard !== cardElement) drag.highlightCard.classList.remove("drop-into");
  drag.highlightPane = paneElement;
  drag.highlightCard = cardElement;
  paneElement?.classList.add("drop-target");
  cardElement?.classList.add("drop-into");
}

function updateBlockDropTarget(event) {
  const drag = PANES.drag;
  const element = document.elementFromPoint(event.clientX, event.clientY);
  const paneElement = element?.closest(".pane");
  const pane = paneElement ? getPane(paneElement.dataset.paneId) : null;
  const store = paneStore(pane);
  const sourceChannel = drag.sourceStore.readOnly ? null : drag.sourceStore.info;
  let target = null;

  drag.noDropReason = null;
  if (pane && store?.info) {
    const body = paneElement.querySelector(".pane-body");
    updateAutoScroll(event, body);
    const card = element.closest(".pane-card");
    const overChannelCard = card && card.dataset.kind === "channel" && !drag.keys.has(card.dataset.key) && (() => {
      const rect = card.getBoundingClientRect();
      const insetX = rect.width * 0.2;
      const insetY = rect.height * 0.2;
      return event.clientX > rect.left + insetX && event.clientX < rect.right - insetX
        && event.clientY > rect.top + insetY && event.clientY < rect.bottom - insetY;
    })();

    const overChannel = overChannelCard ? store.items.find((item) => item.key === card.dataset.key) : null;
    if (overChannel && sourceChannel && String(overChannel.id) === String(sourceChannel.id)) {
      // The source channel's own card (e.g. in a user pane).
      target = null;
      drag.noDropReason = "already in this channel";
      setDropHighlight(drag, null, null);
      drag.indicator.remove();
    } else if (overChannelCard) {
      const channel = overChannel;
      if (channel) {
        target = {
          kind: "into-channel",
          pane,
          store,
          channel,
          action: event.altKey && sourceChannel ? "move" : "connect",
        };
        setDropHighlight(drag, null, card);
        drag.indicator.remove();
      }
    } else if (!store.readOnly) {
      const sameChannel = sourceChannel && String(sourceChannel.id) === String(store.info.id);
      const positional = store.sort === "position";
      if (sameChannel && !positional) {
        target = null;
        drag.noDropReason = paneSortField(store.sort) === "position"
          ? "reversed order, can't reorder"
          : `sorted by ${paneSortField(store.sort)}, can't reorder`;
      } else {
        const insertion = positional
          ? computeInsertion(pane, body, event.clientX, event.clientY, sameChannel ? drag.keys : null)
          : { anchorKey: null, indicator: null };
        target = {
          kind: "pane",
          pane,
          store,
          channel: store.info,
          anchorKey: insertion.anchorKey,
          action: sameChannel ? "reorder" : event.altKey && sourceChannel ? "move" : "connect",
        };
        setDropHighlight(drag, sameChannel ? null : paneElement, null);
        if (positional) placeIndicator(drag.indicator, body, insertion.indicator);
        else drag.indicator.remove();
      }
    }
  }

  if (!target) {
    setDropHighlight(drag, null, null);
    drag.indicator.remove();
    if (!pane) stopAutoScroll();
  } else {
    drag.noDropReason = null;
  }
  drag.target = target;
  const label = !target
    ? drag.noDropReason || "no drop"
    : target.action === "reorder"
      ? "reorder"
      : `${target.action} → ${channelName(target.channel)}`;
  drag.badge.textContent = `${itemsNoun(drag.items.length)} · ${label}`;
  drag.ghost.dataset.action = target ? target.action : "none";
}

function endBlockDragVisuals(drag) {
  drag.ghost.remove();
  drag.indicator.remove();
  setDropHighlight(drag, null, null);
  document.body.classList.remove("pane-dragging");
}

// --- Auto-scroll while dragging near a pane edge -----------------------------

function updateAutoScroll(event, body) {
  if (!body) return;
  const rect = body.getBoundingClientRect();
  const edge = Math.min(48, rect.height / 4);
  let speed = 0;
  if (event.clientY < rect.top + edge) speed = -Math.ceil((rect.top + edge - event.clientY) / 3);
  else if (event.clientY > rect.bottom - edge) speed = Math.ceil((event.clientY - (rect.bottom - edge)) / 3);
  if (!speed) {
    stopAutoScroll();
    return;
  }
  PANES.autoScroll = { body, speed };
  if (!PANES.autoScrollFrame) {
    const tick = () => {
      const auto = PANES.autoScroll;
      if (!auto || !PANES.drag) {
        PANES.autoScrollFrame = null;
        return;
      }
      auto.body.scrollTop += auto.speed;
      const drag = PANES.drag;
      // Keep the target (or the selection box) tracking content that
      // scrolls under a pointer held still.
      if (drag.type === "block" && drag.lastEvent) refreshBlockDropTarget(drag);
      else if (drag.type === "marquee" && drag.lastEvent) updateMarquee(drag.lastEvent);
      PANES.autoScrollFrame = requestAnimationFrame(tick);
    };
    PANES.autoScrollFrame = requestAnimationFrame(tick);
  }
}

function stopAutoScroll() {
  PANES.autoScroll = null;
  if (PANES.autoScrollFrame) cancelAnimationFrame(PANES.autoScrollFrame);
  PANES.autoScrollFrame = null;
}

// --- Pane header drag (rearrange panes) --------------------------------------

// The whole title bar moves the pane: its empty space, the title box (a plain
// click still opens the channel picker) and the move handle. Other buttons
// keep their clicks.
function startPaneHeaderDrag(event, paneId) {
  if (IS_EMBED || event.button !== 0) return;
  const control = event.target.closest("button, input, select");
  const draggable = !control || control.matches(".pane-title, .pane-move-handle");
  if (!draggable || allPanes().length < 2) return;
  if (event.pointerType === "touch" && !control?.matches(".pane-move-handle")) return;
  if (control?.matches(".pane-move-handle")) event.preventDefault();
  PANES.drag = { type: "pane-press", paneId, startX: event.clientX, startY: event.clientY };
}

// A drag that started on the title box must not also open the picker.
function swallowNextClick() {
  const swallow = (event) => {
    event.stopPropagation();
    event.preventDefault();
  };
  window.addEventListener("click", swallow, { capture: true, once: true });
  setTimeout(() => window.removeEventListener("click", swallow, true), 0);
}

function beginPaneMove(event) {
  const press = PANES.drag;
  const pane = getPane(press.paneId);
  const ghost = paneEl("div", "pane-drag-ghost pane-move-ghost");
  const badge = paneEl("div", "pane-ghost-badge", paneStore(pane)?.info?.title || pane.slug || "pane");
  ghost.appendChild(badge);
  document.body.appendChild(ghost);
  const zone = paneEl("div", "pane-drop-zone");
  PANES.drag = { type: "pane-move", paneId: press.paneId, ghost, zone, target: null };
  document.body.classList.add("pane-moving");
  PANES.paneEls.get(press.paneId)?.classList.add("is-moving");
  positionGhost(event);
  updatePaneMoveTarget(event);
}

function updatePaneMoveTarget(event) {
  const drag = PANES.drag;
  const element = document.elementFromPoint(event.clientX, event.clientY);
  const paneElement = element?.closest(".pane");
  if (!paneElement || paneElement.dataset.paneId === drag.paneId) {
    drag.target = null;
    drag.zone.remove();
    return;
  }
  const rect = paneElement.getBoundingClientRect();
  const rx = (event.clientX - rect.left) / rect.width;
  const ry = (event.clientY - rect.top) / rect.height;
  let zone = "center";
  const edges = [
    ["left", rx],
    ["right", 1 - rx],
    ["top", ry],
    ["bottom", 1 - ry],
  ].sort((a, b) => a[1] - b[1]);
  if (edges[0][1] < 0.28) zone = edges[0][0];
  drag.target = { paneId: paneElement.dataset.paneId, zone };
  const workspaceRect = PANES.workspace.getBoundingClientRect();
  const box = {
    left: rect.left - workspaceRect.left,
    top: rect.top - workspaceRect.top,
    width: rect.width,
    height: rect.height,
  };
  if (zone === "left") box.width /= 2;
  if (zone === "right") {
    box.left += box.width / 2;
    box.width /= 2;
  }
  if (zone === "top") box.height /= 2;
  if (zone === "bottom") {
    box.top += box.height / 2;
    box.height /= 2;
  }
  Object.assign(drag.zone.style, {
    left: `${box.left}px`,
    top: `${box.top}px`,
    width: `${box.width}px`,
    height: `${box.height}px`,
  });
  drag.zone.textContent = zone === "center" ? "swap" : "";
  if (drag.zone.parentNode !== PANES.workspace) PANES.workspace.appendChild(drag.zone);
}

function endPaneMoveVisuals(drag) {
  drag.ghost.remove();
  drag.zone.remove();
  document.body.classList.remove("pane-moving");
  PANES.paneEls.get(drag.paneId)?.classList.remove("is-moving");
}

// ---------------------------------------------------------------------------
// Mutations: reorder, connect, move, remove
// ---------------------------------------------------------------------------

function connectableType(item) {
  return item.kind === "channel" ? "Channel" : "Block";
}

function performBlockDrop(drag, target) {
  if (!requireWriteAccess()) return;
  if (target.action === "reorder") {
    reorderItems(target.store, drag.items.map((item) => item.key), target.anchorKey);
    return;
  }
  const sourceChannel = drag.sourceStore.readOnly ? null : drag.sourceStore.info;
  const move = target.action === "move";
  // Into a pane: at the drop spot. Onto a channel card: Are.na's default.
  const intoPane = target.kind === "pane";
  const targetChannel = intoPane ? target.store.info : target.channel;
  const confirmed = move && sourceChannel ? confirmMove(drag.items, sourceChannel, targetChannel) : Promise.resolve(true);
  confirmed.then((ok) => {
    if (!ok) return;
    transferItems({
      items: drag.items,
      sourceChannel,
      targetChannel,
      targetStore: intoPane ? target.store : null,
      anchorKey: intoPane ? target.anchorKey : null,
      move,
    });
  });
}

// Compute the moves that turn `fromKeys` into `toKeys` (only `movedKeys`
// change place). Each move puts one item directly above its final lower
// neighbour, processed bottom-up so every neighbour is already in place.
function planReorder(fromKeys, toKeys, movedKeys, total) {
  const sim = fromKeys.slice();
  const ops = [];
  const moved = toKeys.filter((key) => movedKeys.has(key));
  for (let k = moved.length - 1; k >= 0; k -= 1) {
    const key = moved[k];
    const below = toKeys[toKeys.indexOf(key) + 1] ?? null;
    const current = sim.indexOf(key);
    sim.splice(current, 1);
    const finalIndex = below === null ? sim.length : sim.indexOf(below);
    sim.splice(finalIndex, 0, key);
    if (finalIndex === current) continue;
    ops.push({
      key,
      movement: finalIndex === 0 ? "move_to_top" : "insert_at",
      position: total - finalIndex,
    });
  }
  return ops;
}

async function runReorderOps(store, ops) {
  const byKey = new Map(store.items.map((item) => [item.key, item]));
  for (const op of ops) {
    const item = byKey.get(op.key);
    if (!item) continue;
    let connectionId = item.connection?.id;
    if (connectionId == null && store.info) {
      // Just uploaded: the id arrives with the next reconcile. Look it up.
      connectionId = await findConnectionId(connectionFact(item, store.info));
      if (connectionId == null) throw new Error(`Couldn't find "${getFileTitle(item)}" in this channel`);
      item.connection = { ...item.connection, id: connectionId };
    }
    await arenaAPI.moveConnection(connectionId, op.movement, op.position);
    op.done = true;
  }
}

async function reorderItems(store, keys, anchorKey) {
  if (store.info?.can && store.info.can.update === false && store.info.can.add_to === false) {
    showToast({ message: "You can't rearrange this channel", seconds: 4 });
    return;
  }
  const moving = new Set(keys);
  const fromKeys = store.items.filter(isConfirmed).map((item) => item.key);
  const remaining = fromKeys.filter((key) => !moving.has(key));
  const ordered = fromKeys.filter((key) => moving.has(key));
  // The anchor may be an item still being confirmed (not in `remaining`):
  // insert before the next confirmed item after it instead of at the end.
  let insertAt = remaining.length;
  if (anchorKey) {
    const allKeys = store.items.map((item) => item.key);
    const remainingSet = new Set(remaining);
    let index = allKeys.indexOf(anchorKey);
    while (index >= 0 && index < allKeys.length && !remainingSet.has(allKeys[index])) index += 1;
    if (index >= 0 && index < allKeys.length) insertAt = remaining.indexOf(allKeys[index]);
  }
  const toKeys = remaining.slice(0, insertAt).concat(ordered, remaining.slice(insertAt));
  if (toKeys.every((key, index) => key === fromKeys[index])) return;

  const total = realCount(store);
  const ops = planReorder(fromKeys, toKeys, moving, total);
  applyLocalOrder(store, toKeys);
  markSlugDirty(store.slug);

  const channel = store.info;
  const noun = itemsNoun(keys.length, store.items.filter((item) => moving.has(item.key)));
  const entry = beginHistoryEntry(`reordered ${noun} in "${channelName(channel)}"`);
  const steps = {
    undo: () => reorderChannelTo(channel, fromKeys, moving),
    redo: () => reorderChannelTo(channel, toKeys, moving),
    refresh: () => reloadChannelStores(channel.id),
  };
  try {
    await runReorderOps(store, ops);
  } catch (error) {
    // Moves that reached the server stay undoable: the undo rebuilds the old
    // order from a fresh load, so it works from a partial state too.
    if (ops.some((op) => op.done)) entry.commit({ ...steps, message: entry.label });
    else entry.abort();
    showToast({ message: paneErrorMessage(error, "Reorder"), seconds: 6 });
    reloadChannelStores(channel.id);
    return;
  }
  reloadChannelStores(channel.id, store);
  entry.commit({ ...steps, message: `Reordered ${noun}` });
}

// Put `movingKeys` back into the order `orderKeys` had, starting from the
// channel as it is now (freshly loaded, so positions and connection ids are
// current). Items added since stay on top.
async function reorderChannelTo(channel, orderKeys, movingKeys) {
  const store = storesForChannel(channel.id).find((entry) => entry.sort === "position") || getStoreFor(channel.slug, "position");
  await reloadStore(store);
  if (store.error) throw store.error;
  const current = store.items.filter(isConfirmed).map((item) => item.key);
  const restore = orderKeys.filter((key) => current.includes(key));
  const extra = current.filter((key) => !restore.includes(key));
  const target = extra.concat(restore);
  const moving = new Set(Array.from(movingKeys).filter((key) => current.includes(key)));
  const ops = planReorder(current, target, moving, realCount(store));
  applyLocalOrder(store, target);
  await runReorderOps(store, ops);
}

function applyLocalOrder(store, keys) {
  const previous = store.items;
  const byKey = new Map(previous.map((item) => [item.key, item]));
  const next = keys.map((key) => byKey.get(key)).filter(Boolean);
  // Unconfirmed items stay at the index they had.
  previous.forEach((item, index) => {
    if (item.kind === "pending" || item._pending) next.splice(Math.min(index, next.length), 0, item);
  });
  store.items = next;
  renumberStore(store);
  renderStorePanes(store, { bodyOnly: true });
}

function cloneForChannel(item) {
  return { ...item, key: item.key, _pending: true, connection: freshConnection() };
}

// Take items out of these stores, keeping counts and positions right.
function dropKeysFromStores(stores, keys) {
  stores.forEach((store) => {
    const before = store.items.length;
    store.items = store.items.filter((item) => !keys.has(item.key));
    const removed = before - store.items.length;
    if (!removed) return;
    if (store.meta) store.meta.total_count = Math.max(0, (store.meta.total_count || 0) - removed);
    store.shift = (store.shift || 0) + removed;
    renumberStore(store);
    renderStorePanes(store);
  });
  keys.forEach((key) => PANES.selection.keys.delete(key));
}

function removeKeysLocally(channelId, keys) {
  dropKeysFromStores(storesForChannel(channelId), keys);
}

// One check for every connect/move path (drop, menu, dialog, canvas): the
// API says up front when you can't add to a channel, so don't show the
// items arriving only to take them back on the 403.
function refuseIfCantAddTo(channel) {
  if (channel?.can && channel.can.add_to === false) {
    showToast({ message: `You can't add to "${channel.title || "that channel"}"`, seconds: 4 });
    return true;
  }
  return false;
}

// Connect (copy) or move items into a channel. Every connect/move ends here:
// drops, the menus' channel picker, File mode and the canvas views. Loaded
// panes show the change right away (the canvas views drop a moved block via
// hideFactsLocally). If it fails part way, what did happen stays undoable
// under a label that says what it was, and the affected views reload.
async function transferItems({ items, sourceChannel, targetChannel, targetStore = null, anchorKey = null, move }) {
  const targetId = targetChannel.id;
  // Dropping onto the source channel itself (its card in a user pane, or the
  // picker) would connect X to X and, for a move, delete the original.
  if (sourceChannel && String(sourceChannel.id) === String(targetId)) {
    showToast({ message: "Already in this channel", seconds: 3 });
    return;
  }
  if (refuseIfCantAddTo(targetChannel)) return;
  // Anything already in the target, in any loaded view of it.
  const existing = new Set();
  [targetStore, ...storesForChannel(targetId)].forEach((store) => {
    store?.items.forEach((item) => { if (!item._pending) existing.add(item.key); });
  });
  const list = items.filter(
    (item) => !existing.has(item.key) && !(item.kind === "channel" && String(item.id) === String(targetId)),
  );
  const skipped = items.length - list.length;
  const target = channelName(targetChannel);
  if (!list.length) {
    showToast({ message: `Already in "${target}"`, seconds: 3 });
    return;
  }
  const doMove = Boolean(move && sourceChannel);
  const label = (verb, count) => `${verb} ${itemsNoun(count, list)} to "${target}"`;
  const entry = beginHistoryEntry(label(doMove ? "moved" : "connected", list.length));
  const targetFacts = [];
  const sourceFacts = doMove ? list.map((item) => connectionFact(item, sourceChannel)) : [];

  // Optimistic insert into every loaded view of the target channel.
  const clonesByStore = new Map();
  storesForChannel(targetId).forEach((store) => {
    const clones = list.map(cloneForChannel);
    clonesByStore.set(store, clones);
    let index = 0;
    if (store.sort === "position") {
      index = store === targetStore && anchorKey ? store.items.findIndex((item) => item.key === anchorKey) : 0;
      if (store === targetStore && !anchorKey) index = store.items.length;
      if (index < 0) index = 0;
    } else if (paneSortAscending(store.sort)) {
      // Oldest first: new items belong at the end, which may not be loaded.
      index = hasMorePages(store) ? -1 : store.items.length;
    }
    if (index >= 0) store.items.splice(index, 0, ...clones);
    renderStorePanes(store);
  });
  if (doMove) hideFactsLocally(sourceFacts);
  markSlugDirty(targetChannel.slug);
  if (doMove) markSlugDirty(sourceChannel.slug);

  const primaryClones = clonesByStore.get(targetStore);
  try {
    for (let k = list.length - 1; k >= 0; k -= 1) {
      const item = list[k];
      // Dropped into a pane in channel order: land where it was dropped.
      const position = primaryClones && targetStore.sort === "position"
        ? positionParam(targetStore, targetStore.items.indexOf(primaryClones[k]))
        : undefined;
      const connection = await arenaAPI.createConnection(item.id, targetId, connectableType(item), { position });
      targetFacts.push(connectionFact(item, targetChannel, { id: connection.id, position: position ?? null }));
      clonesByStore.forEach((clones, store) => {
        const clone = clones[k];
        clone._pending = false;
        clone.connection = { ...clone.connection, id: connection.id };
        if (store.meta) store.meta.total_count = (store.meta.total_count || 0) + (store.items.includes(clone) ? 1 : 0);
        renumberStore(store);
        renderStorePanes(store, { bodyOnly: true });
      });
      // Dropped onto a channel card: keep its count honest.
      if (!targetStore) bumpChannelCardCount(targetId, 1);
      // disconnectFacts looks up a connection id that isn't known yet (a
      // block uploaded moments ago) and treats an already-gone one as done.
      if (doMove) await disconnectFacts([sourceFacts[k]]);
    }
  } catch (error) {
    const movedFacts = sourceFacts.filter((fact) => fact.removed);
    if (targetFacts.length) {
      entry.label = label(movedFacts.length ? "moved" : "connected", targetFacts.length);
      entry.commit({
        ...(movedFacts.length ? moveSteps(movedFacts, targetFacts) : additionSteps(targetFacts)),
        message: entry.label,
      });
    } else {
      entry.abort();
    }
    showToast({ message: paneErrorMessage(error, doMove ? "Move" : "Connect"), seconds: 6 });
    reloadChannels(doMove ? [targetChannel, sourceChannel] : [targetChannel]);
    return;
  }

  const skippedNote = skipped ? ` (${skipped} already there)` : "";
  entry.commit({
    ...(doMove ? moveSteps(sourceFacts, targetFacts) : additionSteps(targetFacts)),
    message: `${doMove ? "Moved" : "Connected"} ${itemsNoun(list.length, list)} to "${target}"${skippedNote}`,
    actions: targetStore ? [] : revealActions(targetChannel),
  });
}

// Ask for a channel (with suggestions from your channels) and resolve it.
async function pickChannelDialog({ title, note, submitLabel }) {
  const values = await paneDialog({
    title,
    note,
    fields: [{ name: "channel", label: "channel", placeholder: "type to search your channels, or paste a slug or url", required: true }],
    submitLabel,
    setup: (inputs, form) => attachChannelSuggest(inputs.channel, {
      openOnFocus: true,
      onPick: () => form.requestSubmit(),
    }),
  });
  closeChannelSuggest();
  const slug = parseSlugInput(values?.channel || "");
  if (!slug) return null;
  if (slugKind(slug) !== "channel") {
    showToast({ message: "Pick a channel, not a user or feed", seconds: 4 });
    return null;
  }
  try {
    return await arenaAPI.getChannel(slug);
  } catch (error) {
    showToast({ message: `Couldn't find channel "${slug}"`, seconds: 5 });
    return null;
  }
}

// "connect/move to channel…" (File panes and the canvas views): pick the
// target, then transfer. The picker names the items and both channels, so
// it is the confirmation for a move too.
async function pickAndTransfer(items, { source, move }) {
  if (!requireWriteAccess()) return;
  const list = items.filter(isConfirmed);
  if (!list.length) return;
  const one = list.length === 1;
  const what = describeItems(list);
  const targetChannel = await pickChannelDialog({
    title: move ? "Move to channel" : "Connect to channel",
    note: move
      ? `Adds ${what} to the channel you pick and removes ${one ? "it" : "them"} from "${source?.title || "this channel"}".`
      : `Adds ${what} to the channel you pick. ${one ? "It stays" : "They stay"} here too.`,
    submitLabel: move ? "move" : "connect",
  });
  if (targetChannel) transferItems({ items: list, sourceChannel: source, targetChannel, move });
}

function bumpChannelCardCount(channelId, delta) {
  PANES.stores.forEach((store) => {
    let changed = false;
    store.items.forEach((item) => {
      if (item.kind === "channel" && String(item.id) === String(channelId) && Number.isFinite(item.counts?.contents)) {
        item.counts = { ...item.counts, contents: Math.max(0, item.counts.contents + delta) };
        changed = true;
      }
    });
    if (changed) renderStorePanes(store, { bodyOnly: true });
  });
}

// Remove items from a channel (File panes and the canvas views), after
// asking. They leave the screen at once; if some fail, the ones that did go
// stay undoable and the channel reloads.
async function removeFromChannel(items, channel) {
  if (!requireWriteAccess()) return;
  // A block uploaded moments ago has no connection id yet; disconnectFacts
  // looks it up.
  const list = items.filter(isConfirmed);
  if (!list.length || !(await confirmRemoval(list, channel))) return;
  const label = (count) => `removed ${itemsNoun(count, list)} from "${channelName(channel)}"`;
  const entry = beginHistoryEntry(label(list.length));
  const facts = list.map((item) => connectionFact(item, channel));
  hideFactsLocally(facts);
  markSlugDirty(channel.slug);
  try {
    await disconnectFacts(facts);
  } catch (error) {
    const removed = facts.filter((fact) => fact.removed);
    if (removed.length) {
      entry.label = label(removed.length);
      entry.commit({ ...removalSteps(removed), message: entry.label });
    } else {
      entry.abort();
    }
    showToast({ message: `${error.partial || ""} ${paneErrorMessage(error, "Remove")}`.trim(), seconds: 6 });
    reloadChannels([channel]);
    return;
  }
  entry.commit({ ...removalSteps(facts), message: `Removed ${itemsNoun(list.length, list)} from "${channelName(channel)}"` });
}

function removeItems(pane, items) {
  const store = paneStore(pane);
  if (store && !store.readOnly && items.length) removeFromChannel(items, store.info);
}

// ---------------------------------------------------------------------------
// Creating blocks: uploads, dropped links and text
// ---------------------------------------------------------------------------

function insertPendingItems(store, entries, anchorKey) {
  let index = anchorKey ? store.items.findIndex((item) => item.key === anchorKey) : -1;
  if (store.sort !== "position") index = paneSortAscending(store.sort) ? store.items.length : 0;
  else if (index < 0) index = anchorKey === undefined ? 0 : store.items.length;
  store.items.splice(index, 0, ...entries);
  renderStorePanes(store, { bodyOnly: true });
}

function makePendingItem(title, status) {
  const id = PANES.pendingSeq++;
  return { kind: "pending", key: `pending:${id}`, id: `pending-${id}`, title, status, progress: 0 };
}

function updatePendingCard(store, item) {
  allPanes().forEach((pane) => {
    if (paneStore(pane) !== store) return;
    const card = PANES.paneEls.get(pane.id)?.querySelector(`[data-key="${CSS.escape(item.key)}"]`);
    if (!card) return;
    const fill = card.querySelector(".pane-progress-fill");
    if (fill) fill.style.width = `${Math.round((item.progress || 0) * 100)}%`;
    const label = card.querySelector(".pane-pending-label");
    if (label) label.textContent = item.status || "";
  });
}

function findStoreOfPending(item) {
  return Array.from(PANES.stores.values()).find((store) => store.items.includes(item)) || null;
}

function dismissPendingItem(item) {
  const store = findStoreOfPending(item);
  if (!store) return;
  store.items = store.items.filter((entry) => entry !== item);
  renderStorePanes(store, { bodyOnly: true });
}

function failPendingItem(store, item, message) {
  item.error = message;
  item.status = message;
  item.cancel = null;
  renderStorePanes(store, { bodyOnly: true });
}

// Swap a pending placeholder for the created block.
function resolvePendingItem(store, item, block, position) {
  const index = store.items.indexOf(item);
  const real = withKey({ ...block, connection: freshConnection(position) });
  if (index >= 0) store.items.splice(index, 1, real);
  if (store.meta) store.meta.total_count = (store.meta.total_count || 0) + 1;
  renumberStore(store);
  renderStorePanes(store);
}

function canAddToStore(store) {
  if (!store || store.readOnly || !store.info) return false;
  return requireWriteAccess() && !refuseIfCantAddTo(store.info);
}

// Several new blocks created in one go; reconcile once at the end so freshly
// created blocks get their connection ids (needed to move/remove them).
function scheduleReconcile(store) {
  clearTimeout(store.reconcileTimer);
  store.reconcileTimer = setTimeout(() => {
    if (!store.items.some((item) => item.kind === "pending" && !item.error)) reloadStore(store);
    else scheduleReconcile(store);
  }, 1500);
}

// Upload files into a channel (File panes and the canvas views): presign →
// S3 → create block, 50 files per batch, as one undoable step. The hooks
// show progress each view's way, by file index: started(index, cancel),
// progress(index, fraction), processing(index), position(index) (where the
// block lands), created(index, block, position), failed(index, message),
// cancelled(index); message(result) is the toast once some were added.
// Resolves with { added, total, failures }.
async function uploadFilesToChannel(channel, files, { message, ...hooks }) {
  const entry = beginHistoryEntry(`added ${files.length === 1 ? `"${files[0].name}"` : `${files.length} files`} to "${channelName(channel)}"`);
  const facts = [];
  const failures = [];
  const fail = (index, text) => {
    failures.push(`${files[index].name}: ${text}`);
    hooks.failed?.(index, text);
  };
  for (let start = 0; start < files.length; start += 50) {
    const chunk = files.slice(start, start + 50);
    let presigned;
    try {
      presigned = await arenaAPI.presignUploads(chunk);
    } catch (error) {
      chunk.forEach((file, offset) => fail(start + offset, paneErrorMessage(error, "Upload")));
      continue;
    }
    await Promise.all(chunk.map(async (file, offset) => {
      const index = start + offset;
      if (!presigned[offset]) {
        fail(index, "No upload URL");
        return;
      }
      const controller = new AbortController();
      hooks.started?.(index, () => controller.abort());
      try {
        const url = await arenaAPI.uploadToPresignedUrl(presigned[offset], file, (fraction) => hooks.progress?.(index, fraction), controller.signal);
        hooks.processing?.(index);
        const position = hooks.position?.(index);
        const block = await arenaAPI.createBlock(url, channel.id, { position, title: file.name });
        facts.push(connectionFact(block, channel, { id: block.connection?.id ?? null, position }));
        hooks.created?.(index, block, position);
      } catch (error) {
        if (error.cancelled) hooks.cancelled?.(index);
        else fail(index, paneErrorMessage(error, "Upload"));
      }
    }));
  }
  markSlugDirty(channel.slug);
  const result = { added: facts.length, total: files.length, failures };
  if (facts.length) entry.commit({ ...additionSteps(facts), message: message(result) });
  else entry.abort();
  return result;
}

async function uploadFiles(pane, fileList, anchorKey) {
  const store = paneStore(pane);
  if (!canAddToStore(store)) return;
  const files = Array.from(fileList).filter((file) => file.size > 0);
  if (!files.length) return;
  const channel = store.info;
  const entries = files.map((file) => makePendingItem(file.name, "waiting"));
  insertPendingItems(store, entries, anchorKey);
  await uploadFilesToChannel(channel, files, {
    started: (index, cancel) => {
      Object.assign(entries[index], { cancel, status: "uploading" });
      renderStorePanes(store, { bodyOnly: true });
    },
    progress: (index, fraction) => {
      Object.assign(entries[index], { progress: fraction, status: `${Math.round(fraction * 100)}%` });
      updatePendingCard(store, entries[index]);
    },
    processing: (index) => {
      Object.assign(entries[index], { cancel: null, status: "processing", progress: 1 });
      updatePendingCard(store, entries[index]);
    },
    position: (index) => positionParam(store, store.items.indexOf(entries[index])),
    created: (index, block, position) => resolvePendingItem(store, entries[index], block, position),
    failed: (index, text) => failPendingItem(store, entries[index], text),
    cancelled: (index) => dismissPendingItem(entries[index]),
    message: ({ added }) => `Added ${added === 1 ? "1 file" : `${added} files`} to "${channelName(channel)}"`,
  });
  scheduleReconcile(store);
}

// Create a block from text or a URL as one undoable step (File panes and
// the canvas views). Throws, with the entry dropped, if it fails.
async function addBlockToChannel(channel, value, { label = value, position } = {}) {
  const entry = beginHistoryEntry(`added "${label.slice(0, 40)}" to "${channelName(channel)}"`);
  try {
    const block = await arenaAPI.createBlock(value, channel.id, { position });
    markSlugDirty(channel.slug);
    entry.commit({
      ...additionSteps([connectionFact(block, channel, { id: block.connection?.id ?? null, position })]),
      message: `Added to "${channelName(channel)}"`,
    });
    return block;
  } catch (error) {
    entry.abort();
    throw error;
  }
}

async function createBlockFromValue(pane, value, anchorKey, label) {
  const store = paneStore(pane);
  if (!canAddToStore(store)) return;
  const pending = makePendingItem(label || value.slice(0, 80), "adding");
  pending.progress = 0.6;
  insertPendingItems(store, [pending], anchorKey);
  const position = positionParam(store, store.items.indexOf(pending));
  try {
    const block = await addBlockToChannel(store.info, value, { label: label || value, position });
    resolvePendingItem(store, pending, block, position);
    scheduleReconcile(store);
  } catch (error) {
    failPendingItem(store, pending, paneErrorMessage(error, "Add"));
  }
}

function extractDroppedValues(dataTransfer) {
  const uriList = dataTransfer.getData("text/uri-list");
  const urls = uriList
    ? uriList.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith("#"))
    : [];
  if (urls.length) return urls.map((url) => ({ value: url, label: url }));
  const text = dataTransfer.getData("text/plain");
  if (text && text.trim()) return [{ value: text.trim(), label: text.trim().slice(0, 80) }];
  return [];
}

function isExternalDrag(event) {
  const types = Array.from(event.dataTransfer?.types || []);
  return types.includes("Files") || types.includes("text/uri-list") || types.includes("text/plain");
}

function handleExternalDragOver(event) {
  if (!isExternalDrag(event) || PANES.drag) return;
  const paneElement = event.target.closest?.(".pane");
  const pane = paneElement ? getPane(paneElement.dataset.paneId) : null;
  const store = paneStore(pane);
  if (!store?.info || store.readOnly) {
    clearExternalDropVisuals();
    return;
  }
  event.preventDefault();
  event.dataTransfer.dropEffect = "copy";
  const body = paneElement.querySelector(".pane-body");
  if (!PANES.externalIndicator) PANES.externalIndicator = paneEl("div", "pane-insert-indicator");
  const insertion = store.sort === "position"
    ? computeInsertion(pane, body, event.clientX, event.clientY)
    : { anchorKey: undefined, indicator: null };
  PANES.externalTarget = { paneId: pane.id, anchorKey: insertion.anchorKey };
  placeIndicator(PANES.externalIndicator, body, insertion.indicator);
  PANES.paneEls.forEach((element) => element.classList.toggle("drop-target", element === paneElement));
}

function clearExternalDropVisuals() {
  PANES.externalIndicator?.remove();
  PANES.paneEls.forEach((element) => element.classList.remove("drop-target"));
}

function handleExternalDragLeave(event) {
  if (!event.relatedTarget || !PANES.workspace.contains(event.relatedTarget)) clearExternalDropVisuals();
}

function handleExternalDrop(event) {
  if (!isExternalDrag(event)) return;
  event.preventDefault();
  if (IS_EMBED) return;
  clearExternalDropVisuals();
  const target = PANES.externalTarget;
  PANES.externalTarget = null;
  const pane = target ? getPane(target.paneId) : null;
  if (!pane) return;
  setFocusedPane(pane.id);
  const files = event.dataTransfer.files;
  if (files && files.length) {
    uploadFiles(pane, files, target.anchorKey);
    return;
  }
  const values = extractDroppedValues(event.dataTransfer);
  values.slice(0, 20).forEach((entry) => createBlockFromValue(pane, entry.value, target.anchorKey, entry.label));
}

function handlePaste(event) {
  if (IS_EMBED || !PANES.active || isTypingTarget(event.target) || document.querySelector(".modal-dialog.pane-dialog")) return;
  const pane = focusedPane();
  const store = paneStore(pane);
  if (!store?.info || store.readOnly) return;
  const files = event.clipboardData?.files;
  if (files && files.length) {
    event.preventDefault();
    uploadFiles(pane, files, undefined);
    return;
  }
  const text = event.clipboardData?.getData("text/plain");
  if (text && text.trim()) {
    event.preventDefault();
    createBlockFromValue(pane, text.trim(), undefined, text.trim().slice(0, 80));
  }
}

// ---------------------------------------------------------------------------
// Dialogs and menus
// ---------------------------------------------------------------------------

// A small form dialog. Resolves with the values, or null when cancelled.
// `setup(inputs, form)` runs once the dialog is on screen (e.g. to attach
// channel suggestions to a field).
function paneDialog({ title, note, fields = [], submitLabel = "save", danger = false, confirmText = null, setup = null }) {
  return new Promise((resolve) => {
    const overlay = paneEl("div", "modal-dialog pane-dialog");
    const content = paneEl("form", "modal-content pane-dialog-content");
    content.appendChild(paneEl("h3", "", title));
    if (note) content.appendChild(paneEl("p", "pane-dialog-note", note));
    const inputs = {};
    fields.forEach((field) => {
      const label = paneEl("label", "pane-dialog-field");
      label.appendChild(paneEl("span", "pane-dialog-label", field.label));
      let input;
      if (field.type === "textarea") {
        input = paneEl("textarea");
        input.rows = field.rows || 4;
      } else if (field.type === "select") {
        // The app's drawn dropdown (as in the toolbar), with a hidden field
        // carrying the value for the form.
        input = paneEl("input");
        input.type = "hidden";
        const values = field.options.map(([value]) => value);
        const labels = Object.fromEntries(field.options);
        const initial = values.includes(field.value) ? field.value : values[0];
        const dropdown = createFileDropdown({
          value: initial,
          options: values,
          labels,
          title: field.label,
          className: "pane-dialog-dropdown",
          onChange: (value) => { input.value = value; },
        });
        field = { ...field, value: initial };
        label.appendChild(dropdown);
      } else {
        input = paneEl("input");
        input.type = "text";
        input.autocomplete = "off";
      }
      input.name = field.name;
      input.value = field.value ?? "";
      if (field.placeholder) input.placeholder = field.placeholder;
      if (field.required) input.required = true;
      inputs[field.name] = input;
      label.appendChild(input);
      content.appendChild(label);
    });
    let confirmInput = null;
    if (confirmText) {
      const label = paneEl("label", "pane-dialog-field");
      label.appendChild(paneEl("span", "pane-dialog-label", `type "${confirmText}" to confirm`));
      confirmInput = paneEl("input");
      confirmInput.type = "text";
      confirmInput.autocomplete = "off";
      label.appendChild(confirmInput);
      content.appendChild(label);
    }
    const buttons = paneEl("div", "button-group");
    const submit = paneEl("button", danger ? "pane-danger" : "", submitLabel);
    submit.type = "submit";
    const cancel = paneEl("button", "", "cancel");
    cancel.type = "button";
    buttons.append(submit, cancel);
    content.appendChild(buttons);
    overlay.appendChild(content);
    document.body.appendChild(overlay);
    overlay.style.display = "flex";

    const syncConfirm = () => {
      if (confirmInput) submit.disabled = confirmInput.value.trim() !== confirmText;
    };
    confirmInput?.addEventListener("input", syncConfirm);
    syncConfirm();

    const close = (value) => {
      overlay.remove();
      document.removeEventListener("keydown", onKey, true);
      resolve(value);
    };
    const onKey = (event) => {
      // An open dropdown takes Escape for itself.
      if (event.key === "Escape" && openFileDropdown) return;
      if (event.key === "Escape") {
        event.stopPropagation();
        close(null);
      }
    };
    document.addEventListener("keydown", onKey, true);
    cancel.addEventListener("click", () => close(null));
    overlay.addEventListener("mousedown", (event) => {
      if (event.target === overlay) close(null);
    });
    content.addEventListener("submit", (event) => {
      event.preventDefault();
      if (submit.disabled) return;
      const values = {};
      Object.entries(inputs).forEach(([name, input]) => {
        values[name] = input.value;
      });
      close(values);
    });
    content.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) content.requestSubmit();
    });
    setup?.(inputs, content);
    const first = confirmInput || Object.values(inputs).find((input) => input.type !== "hidden") || submit;
    setTimeout(() => first.focus(), 0);
  });
}

function closePaneMenu() {
  document.querySelector(".pane-menu")?.remove();
}

// `align: "right"` puts the menu's right edge at x (menus under a button).
function openMenu(items, x, y, { align = "left" } = {}) {
  closePaneMenu();
  // Every menu here edits or surfs; an embed has neither.
  if (IS_EMBED) return;
  const menu = paneEl("div", "pane-menu");
  menu.setAttribute("role", "menu");
  items.forEach((entry) => {
    if (entry === "-") {
      menu.appendChild(paneEl("div", "pane-menu-separator"));
      return;
    }
    const button = paneButton(entry.label, entry.hint || "", () => {
      closePaneMenu();
      entry.action();
    }, entry.danger ? "pane-danger" : "");
    button.setAttribute("role", "menuitem");
    button.disabled = Boolean(entry.disabled);
    menu.appendChild(button);
  });
  document.body.appendChild(menu);
  const rect = menu.getBoundingClientRect();
  const left = align === "right" ? x - rect.width : x;
  menu.style.left = `${Math.max(4, Math.min(left, window.innerWidth - rect.width - 4))}px`;
  menu.style.top = `${Math.max(4, Math.min(y, window.innerHeight - rect.height - 4))}px`;
  menu.querySelector("button:not(:disabled)")?.focus();
}

function openPaneMenu(pane, anchor) {
  const store = paneStore(pane);
  const info = store?.info;
  const isChannel = info?.kind === "channel";
  const loggedIn = signedIn();
  const rect = anchor.getBoundingClientRect();
  openMenu([
    { label: "add text or link…", disabled: !isChannel, action: () => addBlockFlow(pane) },
    { label: "upload files…", disabled: !isChannel, action: () => pickFilesFlow(pane) },
    "-",
    { label: "new channel…", action: () => createChannelFlow(pane) },
    { label: "edit channel…", disabled: !isChannel || !loggedIn || info.can?.update === false, action: () => editChannelFlow(pane) },
    { label: "delete channel…", danger: true, disabled: !isChannel || !loggedIn || info.can?.destroy === false, action: () => deleteChannelFlow(pane) },
    "-",
    { label: "refresh", disabled: !store, action: () => reloadStore(store) },
    { label: "duplicate in new pane", disabled: !pane.slug, action: () => openInNewPane(pane.slug, { from: pane.id, like: pane }) },
    { label: "open on are.na", disabled: !info, action: () => window.open(isChannel ? info.arenaUrl : `https://www.are.na/${pane.slug.slice(1)}`, "_blank", "noopener") },
    { label: "close pane", disabled: allPanes().length <= 1, action: () => closePane(pane.id) },
  ], rect.right, rect.bottom + 4, { align: "right" });
}

function handleBodyContextMenu(event, paneId) {
  const pane = getPane(paneId);
  const store = paneStore(pane);
  if (!store) return;
  const card = event.target.closest(".pane-card");
  if (!card || card.dataset.kind === "pending") {
    event.preventDefault();
    openMenu([
      { label: "add text or link…", disabled: store.readOnly, action: () => addBlockFlow(pane) },
      { label: "upload files…", disabled: store.readOnly, action: () => pickFilesFlow(pane) },
      { label: "select all", action: () => selectKeys(pane.id, selectableKeys(pane), null) },
      { label: "refresh", action: () => reloadStore(store) },
    ], event.clientX, event.clientY);
    return;
  }
  event.preventDefault();
  const items = paneItemMenu(pane, card);
  if (items) openMenu(items, event.clientX, event.clientY);
}

// The menu for an item card (right-click, long-press, and the detail view's
// action buttons). Acts on the selection, selecting the card first if needed.
function paneItemMenu(pane, card) {
  const store = paneStore(pane);
  if (!store || !card) return null;
  const key = card.dataset.key;
  if (!(PANES.selection.paneId === pane.id && PANES.selection.keys.has(key))) {
    selectKeys(pane.id, [key], key);
  }
  const items = selectedItems(pane);
  const item = items.find((entry) => entry.key === key) || items[0];
  if (!item) return null;
  const single = items.length === 1;
  const source = store.readOnly ? null : store.info;
  return [
    { label: item.kind === "channel" ? "open" : "open details", detail: false, disabled: !single, action: () => openItem(pane, item, card) },
    single && item.kind === "channel"
      ? { label: "open in new pane", detail: false, hint: "⌘/Ctrl-double-click or middle-click", action: () => openItem(pane, item, card, { newPane: true }) }
      : null,
    { label: "edit…", disabled: !single || !canEditItem(item), action: () => editItemFlow(item) },
    "-",
    // Dragging to another pane does this too; these work with one pane and on
    // touch screens, where there is nothing to drag onto.
    ...transferMenuEntries(items, { source, canChange: !store.readOnly, remove: () => removeItems(pane, items) }),
    "-",
    ...linkMenuEntries(single ? item : null),
  ].filter(Boolean);
}

function canEditItem(item) {
  const me = STATE.currentUser?.id;
  if (!me || !item) return false;
  if (item.kind === "channel") return item.can ? Boolean(item.can.update) : String(item.owner?.id) === String(me);
  if (item.can && typeof item.can.manage === "boolean") return item.can.manage;
  return String(item.owner?.id) === String(me);
}

// Save the fields an edit dialog changed (those of `wanted` that differ from
// `current`) as one undoable step; undo saves the old values back. Resolves
// with the saved item, null if it failed, undefined if nothing changed.
async function saveFieldEdit({ label, current, wanted, save, message }) {
  const keys = Object.keys(wanted).filter((key) => wanted[key] !== current[key]);
  if (!keys.length) return undefined;
  const pick = (source) => Object.fromEntries(keys.map((key) => [key, source[key]]));
  const changes = pick(wanted);
  const before = pick(current);
  const entry = beginHistoryEntry(label);
  try {
    const updated = await save(changes);
    entry.commit({ undo: () => save(before), redo: () => save(changes), message });
    return updated;
  } catch (error) {
    entry.abort();
    showToast({ message: paneErrorMessage(error, "Save"), seconds: 6 });
    return null;
  }
}

async function editItemFlow(item) {
  if (!requireWriteAccess()) return;
  if (item.kind === "channel") return editChannelFlow(null, item);
  // What the server holds, not what's shown: an untitled link shows its
  // source's title, and undo must put back "no title", not that.
  const current = {
    title: (item.ownTitle !== undefined ? item.ownTitle : item.title) || "",
    content: item.textMarkdown ?? item.textPlain ?? "",
    description: item.descriptionMarkdown ?? item.descriptionPlain ?? "",
    altText: item.altText || item.imageVersions?.altText || "",
  };
  const fields = [{ name: "title", label: "title", value: current.title }];
  if (item.kind === "text") {
    fields.push({ name: "content", label: "text (markdown)", type: "textarea", rows: 8, value: current.content });
  }
  fields.push({ name: "description", label: "description (markdown)", type: "textarea", value: current.description });
  if (item.kind === "image") {
    fields.push({ name: "altText", label: "alt text", value: current.altText });
  }
  const values = await paneDialog({
    title: "Edit block",
    note: item.kind === "image" || item.kind === "link"
      ? "Are.na doesn't allow changing the image or URL after a block is created."
      : null,
    fields,
    submitLabel: "save",
  });
  if (!values) return;
  const key = item.key || itemKey(item);
  return saveFieldEdit({
    label: `edited "${getFileTitle(item)}"`,
    current,
    wanted: values,
    save: async (changes) => {
      const updated = await arenaAPI.updateBlock(item.id, changes);
      applyBlockEverywhere(key, updated);
      return updated;
    },
    message: "Block saved",
  });
}

// A saved block: update every pane and, in the canvas views, its element.
function applyBlockEverywhere(key, updated) {
  applyItemUpdate(key, updated);
  if (STATE.layoutMode !== "file") {
    const block = STATE.blockById.get(canvasKey(updated));
    if (block && itemKey(block) === key) rerenderViewBlock(block);
  }
}

// Merge fresh block/channel fields into every loaded copy, keeping each
// copy's own connection.
function applyItemUpdate(key, updated) {
  PANES.stores.forEach((store) => {
    let changed = false;
    store.items = store.items.map((item) => {
      if (item.key !== key) return item;
      changed = true;
      return { ...item, ...updated, key: item.key, connection: item.connection };
    });
    if (changed) {
      markSlugDirty(store.slug);
      renderStorePanes(store, { bodyOnly: true });
    }
  });
  const block = STATE.blockById.get(canvasKey(updated));
  if (block && itemKey(block) === key) Object.assign(block, updated);
}

// Shared by File mode and the canvas views: ask for text or a URL to add.
// Resolves with the trimmed value, or "" when cancelled.
async function askBlockValue(channel) {
  const values = await paneDialog({
    title: `Add to "${channel.title}"`,
    note: "A URL becomes an image, link or embed block. Anything else becomes a text block.",
    fields: [{ name: "value", label: "text or url", type: "textarea", rows: 5, required: true }],
    submitLabel: "add",
  });
  return values?.value?.trim() || "";
}

// Shared: open the system file picker and hand over the chosen files.
function pickFiles(onFiles) {
  const input = paneEl("input");
  input.type = "file";
  input.multiple = true;
  input.addEventListener("change", () => {
    if (input.files?.length) onFiles(Array.from(input.files));
  });
  input.click();
}

async function addBlockFlow(pane) {
  const store = paneStore(pane);
  if (!canAddToStore(store)) return;
  const value = await askBlockValue(store.info);
  if (value) createBlockFromValue(pane, value, undefined, value.slice(0, 80));
}

function pickFilesFlow(pane) {
  const store = paneStore(pane);
  if (!canAddToStore(store)) return;
  pickFiles((files) => uploadFiles(pane, files, undefined));
}

const VISIBILITY_OPTIONS = [
  ["closed", "closed: anyone can view, only you and collaborators add"],
  ["public", "open: anyone can view and add"],
  ["private", "private: only you and collaborators"],
];

async function createChannelFlow(pane, { onCreated = null } = {}) {
  if (!requireWriteAccess()) return;
  const target = pane || (PANES.active ? focusedPane() : null);
  // In File mode a pane that already shows something keeps it: the new
  // channel opens beside it by default, ready to drag blocks into.
  const askWhere = Boolean(PANES.active && !onCreated && target?.slug);
  const fields = [
    { name: "title", label: "title", required: true },
    { name: "visibility", label: "visibility", type: "select", options: VISIBILITY_OPTIONS, value: "closed" },
    { name: "description", label: "description (markdown)", type: "textarea", rows: 3 },
  ];
  if (askWhere) {
    fields.push({ name: "openIn", label: "open in", type: "select", options: [["new", "a new pane"], ["this", "this pane"]], value: "new" });
  }
  const values = await paneDialog({
    title: "New channel",
    fields,
    submitLabel: "create",
  });
  if (!values?.title?.trim()) return;
  try {
    const channel = await arenaAPI.createChannel({
      title: values.title.trim(),
      visibility: values.visibility,
      description: values.description.trim(),
    });
    STATE.myChannels = null;
    if (onCreated) onCreated(channel);
    else if (askWhere && values.openIn !== "this") openInNewPane(channel.slug, { from: target.id });
    else if (target) openInPane(target, channel.slug);
    showToast({ message: `Created "${channel.title}"`, seconds: 3 });
  } catch (error) {
    showToast({ message: paneErrorMessage(error, "Create"), seconds: 6 });
  }
}

async function editChannelFlow(pane, channelItem = null) {
  if (!requireWriteAccess()) return;
  const info = channelItem || paneStore(pane)?.info;
  if (!info) return;
  const current = {
    title: info.title,
    visibility: info.visibility,
    description: info.descriptionMarkdown ?? info.descriptionPlain ?? "",
  };
  const values = await paneDialog({
    title: "Edit channel",
    fields: [
      { name: "title", label: "title", value: info.title || "", required: true },
      { name: "visibility", label: "visibility", type: "select", options: VISIBILITY_OPTIONS, value: info.visibility || "closed" },
      { name: "description", label: "description (markdown)", type: "textarea", rows: 4, value: current.description },
    ],
    submitLabel: "save",
  });
  if (!values) return;
  return saveFieldEdit({
    label: `edited channel "${info.title}"`,
    current,
    // A title emptied out keeps the old one.
    wanted: { ...values, title: values.title.trim() || info.title },
    save: async (changes) => {
      const updated = await arenaAPI.updateChannel(info.id, changes);
      applyChannelUpdate(info.id, updated);
      return updated;
    },
    message: "Channel saved",
  });
}

function applyChannelUpdate(channelId, updated) {
  PANES.stores.forEach((store) => {
    if (store.info && String(store.info.id) === String(channelId)) {
      store.info = { ...store.info, ...updated };
      renderStorePanes(store);
    }
  });
  // Also redraws a channel card on the canvas (undo and redo included).
  applyBlockEverywhere(`Channel:${channelId}`, updated);
  STATE.myChannels = null;
  if (String(STATE.currentChannelInfo?.id) === String(channelId)) {
    STATE.currentChannelInfo = { ...STATE.currentChannelInfo, ...updated };
    updateChannelInputDisplay();
  }
  // Outside panes mode the top bar belongs to the other views.
  if (PANES.active) syncHeaderWithFocusedPane();
}

async function deleteChannelFlow(pane) {
  if (!requireWriteAccess()) return;
  const info = paneStore(pane)?.info;
  if (!info || info.kind !== "channel") return;
  const values = await paneDialog({
    title: `Delete "${info.title}"?`,
    note: "This deletes the channel for everyone and cannot be undone. Blocks stay in any other channels they're connected to.",
    confirmText: info.slug,
    submitLabel: "delete forever",
    danger: true,
  });
  if (!values) return;
  try {
    await arenaAPI.deleteChannel(info.id);
  } catch (error) {
    showToast({ message: paneErrorMessage(error, "Delete"), seconds: 6 });
    return;
  }
  markSlugDirty(info.slug);
  STATE.myChannels = null;
  // Remove its card everywhere, then clear panes that showed it.
  dropKeysFromStores(Array.from(PANES.stores.values()), new Set([`Channel:${info.id}`]));
  allPanes().forEach((entry) => {
    const store = paneStore(entry);
    if (store?.info && String(store.info.id) === String(info.id)) {
      entry.slug = null;
      entry.back = entry.back.filter((slug) => slug !== info.slug);
      entry.fwd = entry.fwd.filter((slug) => slug !== info.slug);
      renderPane(entry);
    }
  });
  Array.from(PANES.stores.keys()).forEach((key) => {
    if (key.startsWith(`${info.slug}|`)) PANES.stores.delete(key);
  });
  renderPaneTabs();
  saveLayout();
  showToast({ message: `Deleted "${info.title}"`, seconds: 4 });
}

// ---------------------------------------------------------------------------
// Keyboard
// ---------------------------------------------------------------------------

function handlePanesKeydown(event) {
  // An embed's layout is fixed: no split, close or edit keys.
  if (!PANES.active || IS_EMBED) return;
  if (event.key === "Escape") {
    if (cancelDrag()) {
      event.preventDefault();
      return;
    }
    if (document.querySelector(".pane-menu")) {
      closePaneMenu();
      return;
    }
  }
  if (document.querySelector(".pane-dialog") || isTypingTarget(event.target)) return;
  if (document.getElementById("detail-view")?.style.display === "flex") return;

  const drag = PANES.drag;
  if (drag?.type === "block" && event.key === "Alt" && drag.lastEvent) {
    drag.altKey = true;
    refreshBlockDropTarget(drag);
    return;
  }

  const pane = focusedPane();
  if (event.altKey && !event.metaKey && !event.ctrlKey) {
    const arrows = { ArrowLeft: "left", ArrowRight: "right", ArrowUp: "up", ArrowDown: "down" };
    if (arrows[event.code]) {
      event.preventDefault();
      focusPaneInDirection(arrows[event.code]);
      return;
    }
    if (event.code === "Backslash" && pane) {
      event.preventDefault();
      splitPane(pane.id, "row");
      return;
    }
    if (event.code === "Minus" && pane) {
      event.preventDefault();
      splitPane(pane.id, "column");
      return;
    }
    if (event.code === "KeyW" && pane) {
      event.preventDefault();
      closePane(pane.id);
      return;
    }
    // ⌥1–9 jumps to a pane, in reading order.
    const digit = /^Digit([1-9])$/.exec(event.code);
    if (digit) {
      const target = allPanes()[Number(digit[1]) - 1];
      if (target) {
        event.preventDefault();
        setFocusedPane(target.id);
        flashPane(target.id);
      }
      return;
    }
  }
  if (!pane) return;
  const store = paneStore(pane);

  if ((event.metaKey || event.ctrlKey) && event.code === "KeyA" && store) {
    event.preventDefault();
    selectKeys(pane.id, selectableKeys(pane), null);
    return;
  }
  if (event.key === "Escape" && PANES.selection.keys.size) {
    clearSelection();
    return;
  }
  const items = selectedItems(pane);
  if ((event.key === "Delete" || event.key === "Backspace") && items.length && !store?.readOnly) {
    event.preventDefault();
    removeItems(pane, items);
    return;
  }
  if (event.key === "Enter" && items.length === 1) {
    event.preventDefault();
    openItem(pane, items[0], null, { newPane: event.altKey || event.metaKey });
    return;
  }
  if (event.key.toLowerCase() === "e" && !event.metaKey && !event.ctrlKey && items.length === 1 && canEditItem(items[0])) {
    event.preventDefault();
    editItemFlow(items[0]);
    return;
  }
  if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key) && store) {
    event.preventDefault();
    moveSelectionWithArrow(pane, event);
  }
}

function handlePanesKeyup(event) {
  const drag = PANES.drag;
  if (drag?.type === "block" && event.key === "Alt" && drag.lastEvent) {
    drag.altKey = false;
    refreshBlockDropTarget(drag);
  }
}

// Re-aim a block drag at the last pointer position with Alt as it is now
// (pressed or released since that event, or during auto-scroll).
function refreshBlockDropTarget(drag) {
  const { clientX, clientY } = drag.lastEvent;
  updateBlockDropTarget({ clientX, clientY, altKey: Boolean(drag.altKey) });
}

function moveSelectionWithArrow(pane, event) {
  const element = PANES.paneEls.get(pane.id);
  const cards = Array.from(element.querySelectorAll(".pane-card:not(.is-pending)"));
  if (!cards.length) return;
  const currentKey = PANES.selection.paneId === pane.id ? PANES.selection.anchorKey : null;
  let index = cards.findIndex((card) => card.dataset.key === currentKey);
  if (index < 0) {
    index = 0;
  } else if (pane.view === "list" || event.key === "ArrowLeft" || event.key === "ArrowRight") {
    const step = event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 1;
    index = Math.min(cards.length - 1, Math.max(0, index + step));
  } else {
    const top = cards[index].offsetTop;
    const perRow = cards.filter((card) => card.offsetTop === top).length || 1;
    const step = event.key === "ArrowUp" ? -perRow : perRow;
    index = Math.min(cards.length - 1, Math.max(0, index + step));
  }
  const card = cards[index];
  if (event.shiftKey && PANES.selection.anchorKey) {
    const next = new Set(PANES.selection.keys);
    next.add(card.dataset.key);
    PANES.selection.keys = next;
    PANES.selection.anchorKey = card.dataset.key;
    refreshSelectionClasses(pane.id);
  } else {
    selectKeys(pane.id, [card.dataset.key], card.dataset.key);
  }
  card.scrollIntoView({ block: "nearest" });
}

function maybeLoadMore(paneId) {
  const pane = getPane(paneId);
  const store = paneStore(pane);
  if (!store || store.loading || !hasMorePages(store) || store.error) return;
  const body = PANES.paneEls.get(paneId)?.querySelector(".pane-body");
  // A hidden pane (a background tab on phones) has no height and would
  // otherwise count as "near the bottom" forever and load every page.
  if (!body || body.clientHeight === 0) return;
  // Two screens ahead, so scrolling rarely reaches the end of what's loaded.
  if (body.scrollTop + body.clientHeight > body.scrollHeight - Math.max(400, 2 * body.clientHeight)) loadStorePage(store);
}

// ---------------------------------------------------------------------------
// Sync status (write queue)
// ---------------------------------------------------------------------------

function renderSyncStatus(state) {
  if (!PANES.workspace) return;
  let chip = PANES.workspace.querySelector(".pane-sync");
  if (!chip) {
    chip = paneEl("div", "pane-sync");
    chip.setAttribute("role", "status");
    PANES.workspace.appendChild(chip);
  }
  clearInterval(PANES.syncTimer);
  if (!state.queued && !state.waitingUntil) {
    chip.classList.remove("show");
    return;
  }
  const paint = () => {
    const wait = Math.max(0, Math.ceil((state.waitingUntil - Date.now()) / 1000));
    chip.textContent = wait > 0
      ? `rate limited, ${state.queued} change${state.queued === 1 ? "" : "s"} resume in ${wait}s`
      : `syncing ${state.queued} change${state.queued === 1 ? "" : "s"}…`;
  };
  paint();
  if (state.waitingUntil) PANES.syncTimer = setInterval(paint, 1000);
  chip.classList.add("show");
}

// ---------------------------------------------------------------------------
// Enter / exit
// ---------------------------------------------------------------------------

function updatePanesTop() {
  const header = document.getElementById("header-bar");
  if (PANES.workspace && header) PANES.workspace.style.top = `${header.getBoundingClientRect().bottom}px`;
}

function addPanesListener(target, type, handler, options) {
  target.addEventListener(type, handler, options);
  PANES.listeners.push(() => target.removeEventListener(type, handler, options));
}

function enterPanesMode(initialSlug = null) {
  if (PANES.active) {
    if (initialSlug) openInPane(focusedPane(), initialSlug);
    return;
  }
  stopBlockLoading();
  clearRenderedBlocks();
  PANES.active = true;
  STATE.layoutMode = "file";
  document.body.classList.add("panes-mode");

  const workspace = paneEl("main", "");
  workspace.id = "pane-workspace";
  document.body.appendChild(workspace);
  PANES.workspace = workspace;
  PANES.layoutEl = null;
  PANES.paneEls = new Map();
  PANES.paneCount = 0;

  const linked = STATE.linkedPanes;
  STATE.linkedPanes = null;
  // Stays set across leaving and re-entering File mode until kept or undone.
  if (linked) PANES.linkedLayout = !IS_EMBED;
  if (!loadSavedLayout()) {
    PANES.root = createPaneNode(initialSlug);
    PANES.focusedId = PANES.root.id;
  } else if (!linked && initialSlug && focusedPane() && focusedPane().slug !== initialSlug) {
    // A linked layout names its own panes; otherwise the channel being
    // opened goes into the focused pane.
    const pane = focusedPane();
    rememberPaneSlug(pane);
    pane.slug = initialSlug;
  }

  renderLayout();
  updatePanesTop();
  syncHeaderWithFocusedPane();
  if (linked && PANES.linkedLayout) announceLinkedLayout(linked);

  addPanesListener(window, "resize", updatePanesTop);
  addPanesListener(window, "pointermove", handlePointerMove);
  addPanesListener(window, "pointerup", handlePointerUp);
  addPanesListener(window, "pointercancel", handlePointerUp);
  addPanesListener(window, "blur", cancelDrag);
  addPanesListener(document, "keydown", handlePanesKeydown);
  addPanesListener(document, "keyup", handlePanesKeyup);
  addPanesListener(document, "paste", handlePaste);
  addPanesListener(document, "pointerdown", (event) => {
    if (!event.target.closest(".pane-menu")) closePaneMenu();
  });
  addPanesListener(workspace, "dragover", handleExternalDragOver);
  addPanesListener(workspace, "dragleave", handleExternalDragLeave);
  addPanesListener(workspace, "drop", handleExternalDrop);
  // Dropping a file anywhere else must not navigate the browser away.
  addPanesListener(window, "dragover", (event) => {
    if (isExternalDrag(event)) event.preventDefault();
  });
  addPanesListener(window, "drop", (event) => {
    if (!PANES.workspace.contains(event.target)) event.preventDefault();
  });
  // The layout save is debounced: don't lose a last change to a reload.
  addPanesListener(window, "pagehide", saveLayoutNow);
  addPanesListener(window, "online", () => {
    PANES.stores.forEach((store) => {
      if (store.error && allPanes().some((pane) => paneStore(pane) === store)) {
        if (store.errorWasReset || !store.items.length) reloadStore(store);
        else loadStorePage(store);
      }
    });
  });
  PANES.unsubscribeQueue = arenaAPI.onWriteQueueChange(renderSyncStatus);
  renderSyncStatus(arenaAPI.writeQueueState());
}

// A linked layout is shown, not saved: the visitor keeps it or goes back to
// their own panes.
function announceLinkedLayout(linked) {
  const count = linked?.count || allPanes().length;
  const extra = linked?.dropped ? ` (${linked.dropped} more left out)` : "";
  showToast({
    message: `Opened a shared layout with ${count} pane${count === 1 ? "" : "s"}${extra}. Your own layout is kept.`,
    seconds: 12,
    actions: [
      { label: "keep this layout", onAction: keepLinkedLayout },
      { label: "restore mine", onAction: restoreOwnLayout },
    ],
  });
}

function keepLinkedLayout() {
  PANES.linkedLayout = false;
  VIEW_SESSION.delete(PANES_LAYOUT_KEY);
  saveLayoutNow();
}

function restoreOwnLayout() {
  if (!PANES.active) return;
  exitPanesMode();
  PANES.linkedLayout = false;
  VIEW_SESSION.delete(PANES_LAYOUT_KEY);
  enterPanesMode(null);
}

function exitPanesMode() {
  closeFileDropdown();
  closeChannelSuggest();
  if (!PANES.active) return;
  cancelDrag();
  closePaneMenu();
  PANES.listeners.forEach((remove) => remove());
  PANES.listeners = [];
  PANES.unsubscribeQueue?.();
  PANES.unsubscribeQueue = null;
  clearInterval(PANES.syncTimer);
  saveLayoutNow();
  PANES.workspace?.remove();
  PANES.workspace = null;
  PANES.layoutEl = null;
  PANES.paneEls = new Map();
  PANES.selection = { paneId: null, keys: new Set(), anchorKey: null };
  // Other modes can change channels meanwhile: start fresh on return.
  PANES.stores = new Map();
  PANES.active = false;
  document.body.classList.remove("panes-mode", "pane-dragging", "pane-moving", "pane-resizing");
}

// Called by the router when navigating while File mode is the saved mode.
function openSlugInPanes(slug, forceRefresh = false) {
  if (!PANES.active) {
    enterPanesMode(slug);
    setLayoutButtonText("file");
    return;
  }
  const pane = focusedPane();
  if (!pane) return;
  openInPane(pane, slug, { force: forceRefresh });
}

// The slug the canvas modes should load when leaving File mode.
function panesCurrentSlug() {
  return focusedPane()?.slug || null;
}
