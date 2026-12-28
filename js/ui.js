// UI Utility Functions
function outputLog(message) {
  console.log(message);
  const logOutputElement = document.getElementById("log-output");
  if (logOutputElement && logOutputElement.style.display !== "none") {
    // Text only: messages carry Are.na titles and names (user content).
    logOutputElement.append(document.createTextNode(String(message)), document.createElement("br"));
  }
}

// Are.na's pre-rendered HTML fields (block text, descriptions, bios,
// comments) are user content. They are sanitized server-side, but parse them
// in an inert document and strip anything active before they reach the page.
const API_HTML_BLOCKED = "script, style, iframe, object, embed, link, meta, base, form, input, button, textarea, select, frame, frameset, svg, math, template";

function sanitizeApiHtml(html) {
  const doc = new DOMParser().parseFromString(String(html || ""), "text/html");
  doc.body.querySelectorAll(API_HTML_BLOCKED).forEach((element) => element.remove());
  // Comments show nothing, and one at the start would move out of <body> on
  // the next parse (so sanitizing twice wouldn't give the same result).
  const comments = doc.createTreeWalker(doc.body, NodeFilter.SHOW_COMMENT);
  const found = [];
  while (comments.nextNode()) found.push(comments.currentNode);
  found.forEach((comment) => comment.remove());
  // A link inside a link only comes from the parser's table repair, and the
  // next parse would split them apart: keep the inner link's text only.
  doc.body.querySelectorAll("a a").forEach((inner) => inner.replaceWith(...inner.childNodes));
  doc.body.querySelectorAll("*").forEach((element) => {
    [...element.attributes].forEach((attribute) => {
      const name = attribute.name.toLowerCase();
      const value = attribute.value.trim().toLowerCase().replace(/[\s\u0000-\u001f]/g, "");
      // id/name/class/data-* could clobber globals (<img name=getElementById>)
      // or pass for the app's own elements (class="block").
      if (name.startsWith("on") || name.startsWith("data-") || ["style", "srcdoc", "formaction", "id", "name", "class", "form"].includes(name)) {
        element.removeAttribute(attribute.name);
      } else if (["href", "src", "xlink:href", "action"].includes(name) && /^(javascript|vbscript|data):/.test(value)
        && !(name === "src" && element.tagName === "IMG" && /^data:image\//.test(value))) {
        element.removeAttribute(attribute.name);
      }
    });
    if (element.tagName === "A" && element.hasAttribute("href")) {
      element.setAttribute("target", "_blank");
      element.setAttribute("rel", "noopener noreferrer");
    }
  });
  return doc.body;
}

// Re-renders (File pages, leaving flow, detail views) show the same HTML
// again: keep the sanitized result and clone it, which skips the parse.
const SANITIZED_HTML = new Map();

function setApiHtml(element, html) {
  const key = String(html || "");
  let clean = SANITIZED_HTML.get(key);
  if (!clean) {
    clean = document.importNode(sanitizeApiHtml(key), true);
    if (SANITIZED_HTML.size >= 2000) SANITIZED_HTML.delete(SANITIZED_HTML.keys().next().value);
    SANITIZED_HTML.set(key, clean);
  }
  element.replaceChildren(...clean.cloneNode(true).childNodes);
}

// decodeURIComponent that leaves a malformed escape as it is.
function safeDecodeURIComponent(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

// Plain text of an HTML field, without rendering it.
function apiHtmlToText(html) {
  return new DOMParser().parseFromString(String(html || ""), "text/html").body.textContent || "";
}

function throttle(func, delay) {
  let timeoutId,
    lastExecTime = 0;
  return function (...args) {
    const now = Date.now();
    if (now - lastExecTime >= delay) {
      func.apply(this, args);
      lastExecTime = now;
    } else {
      clearTimeout(timeoutId);
      timeoutId = setTimeout(
        () => {
          func.apply(this, args);
          lastExecTime = Date.now();
        },
        delay - (now - lastExecTime),
      );
    }
  };
}

function getTranslate(element) {
  const matrix = new DOMMatrix(window.getComputedStyle(element).transform);
  return { x: matrix.m41, y: matrix.m42 };
}

// Stop an image's load and free its pixels.
function unloadImage(image) {
  image.onload = null;
  image.onerror = null;
  image.removeAttribute("src");
}

function updateThemeToggleText(theme) {
  const text = theme === "system" ? "sys" : theme.toLowerCase();
  ["theme-toggle", "more-theme-button"].forEach((id) => {
    document.getElementById(id)?.replaceChildren(lokIcon(theme), text);
  });
}

// --- Detail panel stack -----------------------------------------------------
// Opening a channel from a connections list spawns a NEW panel element on
// top of the current one. The covered panel stays fully rendered (no content
// shift), frozen behind a click-catcher; clicking it pops back to it. Only
// the top panel owns the detail-view-* ids, so all id-based rendering code
// keeps working untouched.

const DETAIL_PANEL_IDS = [
  "detail-view",
  "detail-view-header",
  "detail-view-title",
  "detail-view-arena-link",
  "detail-view-close-wrapper",
  "detail-view-close",
  "detail-view-content-wrapper",
  "detail-view-content",
  "detail-view-meta",
];

const ARENA_GLYPH_PATH =
  "M12.8745 5.60598L11.0723 4.13301C10.962 4.04311 10.962 3.89549 11.0723 3.80532L12.8745 2.33271C12.9852 2.24262 13.0314 2.09042 12.9774 1.99467C12.9233 1.8992 12.7722 1.86521 12.642 1.91915L10.499 2.80685C10.3687 2.86134 10.246 2.78708 10.2265 2.64233L9.90419 0.263056C9.88431 0.118402 9.77971 0 9.67139 0C9.56359 0 9.45908 0.118402 9.43972 0.262966L9.11728 2.64242C9.09757 2.78717 8.97499 2.86125 8.84454 2.80694L6.737 1.93399C6.6063 1.87987 6.39338 1.87987 6.26302 1.93399L4.15514 2.80694C4.02478 2.86125 3.90203 2.78717 3.88249 2.64242L3.56048 0.262966C3.5406 0.118402 3.43617 0 3.32829 0C3.22006 0 3.11538 0.118402 3.09593 0.262966L2.77348 2.64242C2.75395 2.78717 2.63128 2.86125 2.50092 2.80694L0.358028 1.91942C0.227755 1.86521 0.076908 1.89938 0.0227932 1.99476C-0.0312351 2.0906 0.0148402 2.24289 0.125145 2.3328L1.92753 3.80541C2.03792 3.89558 2.03792 4.0432 1.92753 4.13319L0.125145 5.60598C0.0144945 5.69606 -0.0313216 5.85735 0.0226203 5.96415C0.0768216 6.07114 0.227669 6.11411 0.357769 6.05981L2.48147 5.17283C2.612 5.11862 2.73337 5.19243 2.75161 5.33717L3.05798 7.73721C3.07648 7.88169 3.19784 8 3.32769 8C3.45735 8 3.57881 7.88178 3.5974 7.73721L3.90428 5.33717C3.92243 5.19243 4.04432 5.1187 4.17416 5.17283L6.26302 6.0447C6.39321 6.09918 6.60621 6.09918 6.73649 6.0447L8.82501 5.17283C8.95502 5.11862 9.07656 5.19243 9.09515 5.33717L9.40203 7.73721C9.42035 7.88169 9.54181 8 9.67131 8C9.80115 8 9.9226 7.88178 9.94102 7.73721L10.2479 5.33717C10.2666 5.19243 10.3879 5.1187 10.518 5.17283L12.6419 6.05981C12.7716 6.11411 12.9229 6.07105 12.977 5.96424C13.0312 5.85762 12.9851 5.69633 12.8745 5.60625L12.8745 5.60598ZM8.28939 4.15171L6.70225 5.42249C6.59117 5.51149 6.40894 5.51149 6.29821 5.42249L4.71055 4.15171C4.59956 4.06271 4.59869 3.91617 4.70882 3.82581L6.29942 2.52285C6.40955 2.4325 6.59013 2.4325 6.70035 2.52285L8.29095 3.82581C8.40134 3.91608 8.40047 4.06262 8.28922 4.1518L8.28939 4.15171Z";

// Fresh detail panel with the standard structure, ids, and close/arena
// listeners. Caller must have stripped the ids off the previous panel first.
function createDetailPanelElement() {
  const panel = document.createElement("div");
  panel.id = "detail-view";
  panel.className = "detail-view";
  panel.innerHTML = `
    <div id="detail-view-header" class="detail-view-header">
      <h2 id="detail-view-title" class="detail-view-title"></h2>
      <div>
        <a id="detail-view-arena-link" class="detail-view-arena-link" href="#" target="_blank">
          <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 13 8" fill="none"><path d="${ARENA_GLYPH_PATH}"/></svg>
        </a>
        <div id="detail-view-close-wrapper" class="detail-view-close-wrapper">
          <div id="detail-view-close" class="detail-view-close">
            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 30 30"><path d="M7 7L23 23M23 7L7 23" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>
          </div>
        </div>
      </div>
    </div>
    <div id="detail-view-content-wrapper" class="detail-view-content-wrapper">
      <div id="detail-view-content" class="detail-view-content"></div>
    </div>
    <div id="detail-view-meta" class="detail-view-meta"></div>
  `;

  wireDetailPanel(panel);
  document.body.appendChild(panel);
  return panel;
}

// Click only: browsers fire click on tap too, and an extra touchend handler
// made one tap close two stacked panels or open the are.na link twice.
function wireDetailPanel(panel) {
  panel.querySelector(".detail-view-close-wrapper").addEventListener("click", closeDetailView);
}

// The first panel, where index.html's markup would put it.
document.getElementById("block-limit-warning").before(createDetailPanelElement());

function pushDetailView() {
  const current = document.getElementById("detail-view");
  if (!current) {
    return;
  }

  // Demote the current panel: park its ids in data attributes so the fresh
  // panel can own them, but leave its DOM and listeners completely alone.
  DETAIL_PANEL_IDS.forEach((id) => {
    const element = id === "detail-view" ? current : current.querySelector(`#${id}`);
    if (element) {
      element.dataset.detailId = id;
      element.removeAttribute("id");
    }
  });
  current.classList.add("detail-stacked");

  // Click-catcher: freezes the covered panel and pops back to it on click.
  const overlay = document.createElement("div");
  overlay.className = "detail-stacked-overlay";
  overlay.addEventListener("click", () => popToDetailPanel(current));
  current.appendChild(overlay);

  STATE.detailStack.push({
    element: current,
    overlay,
    token: STATE.activeDetailToken,
  });

  const fresh = createDetailPanelElement();
  fresh.style.display = "flex";
  updateDetailStackOffsets();
}

function popDetailView() {
  const entry = STATE.detailStack.pop();
  if (!entry) {
    return;
  }

  const top = document.getElementById("detail-view");
  if (top && top !== entry.element) {
    top.remove();
  }

  entry.overlay.remove();
  entry.element.classList.remove("detail-stacked");
  if (entry.element.dataset.detailId) {
    entry.element.id = entry.element.dataset.detailId;
    delete entry.element.dataset.detailId;
  }
  entry.element.querySelectorAll("[data-detail-id]").forEach((element) => {
    element.id = element.dataset.detailId;
    delete element.dataset.detailId;
  });

  STATE.activeDetailToken = entry.token;
  updateDetailStackOffsets();
}

// Pop everything above (and including the panels covering) the given panel.
function popToDetailPanel(element) {
  while (STATE.detailStack.some((entry) => entry.element === element)) {
    popDetailView();
  }
}

// Cascade: the bottom panel stays centered, each layer above shifts
// down-right so the whole stack stays readable.
function updateDetailStackOffsets() {
  const step = 16;
  STATE.detailStack.forEach((entry, index) => {
    const offset = Math.min(index, 4) * step;
    entry.element.style.transform = `translate(calc(-50% + ${offset}px), calc(-50% + ${offset}px))`;
  });

  const top = document.getElementById("detail-view");
  if (top) {
    if (STATE.detailStack.length > 0) {
      const offset = Math.min(STATE.detailStack.length, 4) * step;
      top.style.transform = `translate(calc(-50% + ${offset}px), calc(-50% + ${offset}px))`;
    } else {
      top.style.transform = "";
    }
  }
}

function closeDetailView() {
  if (STATE.detailStack.length > 0) {
    popDetailView();
    return;
  }

  STATE.activeDetailToken = null;
  document.getElementById("detail-view").style.display = "none";
  updateDetailStackOffsets();
  if (STATE.openDetailKey) {
    STATE.openDetailKey = null;
    syncViewUrl();
  }

  // Show the previously hidden block
  if (STATE.lastViewedBlockElement) {
    STATE.lastViewedBlockElement.style.display = "";
    STATE.lastViewedBlockElement = null;
  }
}

// Discard the whole stack (channel switch, opening a fresh detail, etc.)
function closeAllDetailViews() {
  while (STATE.detailStack.length > 0) {
    popDetailView();
  }
  closeDetailView();
}

function formatRelativeTime(timestamp) {
  const time = typeof timestamp === "number" ? timestamp : new Date(timestamp).getTime();
  if (!Number.isFinite(time)) {
    return "";
  }

  const seconds = Math.round((Date.now() - time) / 1000);
  if (seconds < 60) return "now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  if (seconds < 30 * 86400) return `${Math.floor(seconds / 86400)}d ago`;
  return new Date(time).toLocaleDateString();
}

function addMetaItem(label, value, linkHref, isHTML = false, valueClassName = "", options = {}) {
  const metaContainer = document.getElementById("detail-view-meta");
  if (!value) return null;
  let item = document.createElement("div");
  item.className = "meta-item";
  if (isHTML) {
    item.classList.add("meta-wide");
  }
  item.innerHTML = `<strong>${label}:</strong> `;
  if (isHTML) {
    let contentDiv = document.createElement("div");
    setApiHtml(contentDiv, value);
    item.appendChild(contentDiv);
  } else {
    if (typeof options.onSelect === "function") {
      const link = document.createElement("a");
      link.href = options.previewHref || "#";
      link.textContent = value;
      if (valueClassName) {
        link.classList.add(valueClassName);
      }
      link.addEventListener("click", (event) => {
        event.preventDefault();
        options.onSelect();
      });
      item.appendChild(link);
    } else if (linkHref) {
      let a = document.createElement("a");
      a.href = linkHref;
      a.target = "_blank";
      a.textContent = value;
      if (valueClassName) {
        a.classList.add(valueClassName);
      }
      item.appendChild(a);
    } else if (valueClassName) {
      const span = document.createElement("span");
      span.className = valueClassName;
      span.textContent = value;
      item.appendChild(span);
    } else {
      item.appendChild(document.createTextNode(value));
    }
  }
  metaContainer.appendChild(item);
  return item;
}

// Leave the detail views for a channel or @user: in place, or beside the
// focused pane on ⌘/Ctrl-click in File mode.
function openSlugFromDetail(slug, event, forceRefresh = false) {
  closeAllDetailViews();
  if (opensInNewPane(event)) {
    openInNewPane(slug);
    return;
  }
  router.navigate(slug, true, forceRefresh);
}

function navigateToChannel(slug, forceRefresh = false, event = null) {
  if (slug) openSlugFromDetail(String(slug), event, forceRefresh);
}

function navigateToUser(userSlug, event = null) {
  if (userSlug) openSlugFromDetail(`@${userSlug}`, event);
}

function paneEl(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

// Facts about one thing side by side ("288 blocks", "closed", "by lok"):
// each is its own element, set apart by space (.meta-list in CSS) rather
// than by a separator character. Strings become spans; nodes go in as is.
function fillMetaList(element, parts) {
  element.classList.add("meta-list");
  element.replaceChildren(...parts.filter(Boolean)
    .map((part) => (part instanceof Node ? part : paneEl("span", "", part))));
  return element;
}

// A channel's visibility as a small outlined tag ("open", "closed", "private").
function visibilityTag(visibility) {
  const status = getChannelVisibilityStatus(visibility);
  return status ? paneEl("span", "meta-tag", status.toLowerCase()) : null;
}

// ⌘/Ctrl-click or middle-click opens beside, as a browser opens a new tab.
function wantsNewPane(event) {
  return Boolean(PANES.active && event && (event.metaKey || event.ctrlKey || event.button === 1));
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

// A channel list row: the title (coloured by visibility), its size, and
// when it was visited or updated (`when`: "visitedAt" or "updatedAt"), for
// the suggestions and the empty pane's lists.
const CHANNEL_ROW_TIMES = { visitedAt: "visited", updatedAt: "updated" };

function appendChannelRow(row, channel, when, [titleClass, countClass]) {
  const title = paneEl("span", titleClass, channel.title || channel.slug || "Untitled Channel");
  const visibilityClass = getVisibilityClass(channel.visibility);
  if (visibilityClass) title.classList.add(visibilityClass);
  const count = Number.isFinite(channel.counts?.contents) ? `${channel.counts.contents} blocks` : null;
  const ago = when ? formatRelativeTime(channel[when]) : "";
  const time = ago && CHANNEL_ROW_TIMES[when] ? `${CHANNEL_ROW_TIMES[when]} ${ago}` : ago;
  row.append(title, fillMetaList(paneEl("span", countClass), [count, time]));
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
    appendChannelRow(row, channel, label === "recent" ? "visitedAt" : null, ["channel-dropdown-title", "channel-dropdown-count"]);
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

// A target showDetailView() accepts for a block that has no DOM element
// (flow mode draws on a canvas).
function detailTargetFor(block) {
  return { dataset: { blockId: canvasKey(block) }, style: { display: "" } };
}

// The block a detail view was opened from, for its action buttons.
function recordDetailSource(element, blockId) {
  STATE.detailSource = { element, blockId: String(blockId) };
}

// Skipped: opening (you're already in the details), connect (the detail view
// has its own "+ Connect..."), and the are.na link (the ✶✶ logo).
// Menu entries say for themselves whether they belong in the detail view
// (detail: false) and whether it stays open after (keepsDetail), so renaming
// a label can't change which buttons appear.
function appendDetailActions(container, item) {
  if (IS_EMBED) return;
  // The menus are in the deferred code (config.js): add the buttons once it's in.
  if (!lazyCodeLoaded) {
    loadLazyCode().then(() => appendDetailActions(container, item), () => {});
    return;
  }
  const entries = (detailMenuFor(item) || [])
    .filter((entry) => entry && entry !== "-" && !entry.disabled && entry.detail !== false);
  entries.forEach((entry) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `detail-action-button detail-action-secondary${entry.danger ? " detail-action-danger" : ""}`;
    button.textContent = entry.label;
    button.addEventListener("click", () => {
      // Edits and moves change what the details show; close them first.
      if (!entry.keepsDetail) closeAllDetailViews();
      entry.action();
    });
    container.appendChild(button);
  });
}

// File mode is open, so channels can open beside the current one.
function canOpenPanes() {
  return PANES.active;
}

// The event asks for a new pane (⌘/Ctrl, middle click) and File mode can.
function opensInNewPane(event) {
  return canOpenPanes() && wantsNewPane(event);
}

// "Open in new pane" button (File mode only): a labelled detail action
// button, or with `announce` the compact icon button of a connection row.
function makeNewPaneButton(slug, announce = null) {
  const button = document.createElement("button");
  button.type = "button";
  if (announce) {
    button.className = "connection-new-pane";
    button.title = `Open "${announce}" in a new pane`;
    button.setAttribute("aria-label", button.title);
  } else {
    button.className = "detail-action-button detail-action-secondary detail-action-new-pane";
    button.title = "Open beside the current pane (⌘/Ctrl-click or middle-click anywhere does the same)";
  }
  button.appendChild(paneIcon("split-right"));
  if (!announce) {
    button.appendChild(document.createTextNode("Open in New Pane"));
  }
  button.addEventListener("click", () => {
    // The row button keeps the list open so several can be popped out.
    if (!announce) closeAllDetailViews();
    openInNewPane(slug, { announce });
  });
  return button;
}

function previewUser(userSlug, options = {}) {
  if (!userSlug) {
    return Promise.resolve();
  }
  if (options.stacked) {
    pushDetailView();
  }
  return showUserDetail(userSlug);
}

function previewChannel(slug, options = {}) {
  if (!slug) {
    return Promise.resolve();
  }

  const { stacked = false, ...detailOptions } = options;
  if (stacked) {
    pushDetailView();
  }

  const normalizedSlug = String(slug);
  const isCurrentChannel = STATE.channelSlugs[0] === normalizedSlug;
  if (!isCurrentChannel) {
    detailOptions.primaryActionLabel = "→ Go to Channel";
    detailOptions.primaryAction = (event) => navigateToChannel(normalizedSlug, false, event);
  }
  if (canOpenPanes()) {
    // Also for the channel already open: a second view of it (another sort).
    detailOptions.extraActions = [() => makeNewPaneButton(normalizedSlug)];
  }

  return showChannelDetailBySlug(normalizedSlug, detailOptions);
}

function resetDetailPanels() {
  ["content", "meta"].forEach((part) => {
    document.getElementById(`detail-view-${part}`).innerHTML = "";
  });
}

function setDetailHeader(title, arenaHref) {
  const titleElement = document.getElementById("detail-view-title");
  titleElement.textContent = title;
  titleElement.title = title;
  document.getElementById("detail-view-arena-link").href = arenaHref;
}

// Common start of a detail view: a fresh request token, empty panels, the
// title and are.na link (when given), and the panel shown.
function openDetail({ title = null, arenaHref = "#" } = {}) {
  const token = beginDetailRequest();
  resetDetailPanels();
  if (title != null) {
    setDetailHeader(title, arenaHref);
  }
  document.getElementById("detail-view").style.display = "flex";
  return {
    token,
    content: document.getElementById("detail-view-content"),
    meta: document.getElementById("detail-view-meta"),
  };
}

// Everything that depends on a channel's visibility: its label, the header
// status word, the text color class, the address bar class and the card
// border class (shared with the canvas channel blocks).
const CHANNEL_VISIBILITY = {
  __proto__: null, // lookups take API values
  public: { label: "Public", status: "Open", textClass: "vis-public", inputClass: "channel-status-public", cardClass: "channel-vis-public" },
  private: { label: "Private", status: "Private", textClass: "vis-private", inputClass: "channel-status-private", cardClass: "channel-vis-private" },
  closed: { label: "Closed", status: "Closed", textClass: "vis-closed", inputClass: "channel-status-closed", cardClass: "channel-vis-closed" },
};
const CHANNEL_INPUT_STATUS_CLASSES = Object.values(CHANNEL_VISIBILITY).map((entry) => entry.inputClass);

function getChannelVisibilityLabel(visibility) {
  return CHANNEL_VISIBILITY[visibility]?.label || "Unknown";
}

// "Open" / "Private" / "Closed", or null when unknown.
function getChannelVisibilityStatus(visibility) {
  return CHANNEL_VISIBILITY[visibility]?.status || null;
}

function getVisibilityClass(visibility) {
  return CHANNEL_VISIBILITY[visibility]?.textClass || "";
}

function addVisibilityClass(element, visibility) {
  const className = getVisibilityClass(visibility);
  if (className) {
    element.classList.add(className);
  }
}

function getChannelInputStatusClass(visibility) {
  return CHANNEL_VISIBILITY[visibility]?.inputClass || "";
}

// Unknown visibility borders like a closed channel.
function getChannelCardClass(visibility) {
  return (CHANNEL_VISIBILITY[visibility] || CHANNEL_VISIBILITY.closed).cardClass;
}

function setChannelInputStatus(group, visibility) {
  group.classList.remove(...CHANNEL_INPUT_STATUS_CLASSES);
  const statusClass = getChannelInputStatusClass(visibility);
  if (statusClass) {
    group.classList.add(statusClass);
  }
}

function updateChannelInputDisplay() {
  const group = document.getElementById("channel-input-group");
  const input = document.getElementById("channel-slug-input");
  const title = document.getElementById("channel-title-name");
  const meta = document.getElementById("channel-title-meta");
  if (!group || !input || !title || !meta) {
    return;
  }

  if (fileModeEmptyPane()) {
    input.value = "";
    title.textContent = "open a channel";
    meta.textContent = "empty pane";
    setChannelInputStatus(group, null);
    return;
  }

  const slug = STATE.channelSlugs[0] || CONFIG.defaultChannel;
  const info = STATE.currentChannelInfo;
  input.value = slug;
  title.textContent = info?.title || slug;

  let metaParts = [];
  if (slug.startsWith("@")) {
    const channelCount = STATE.layoutMode === "file" ? info?.counts?.contents : STATE.allFetchedBlocks.length;
    metaParts = [Number.isFinite(channelCount) ? `${channelCount} channels` : null, slug];
  } else if (slug.startsWith("!")) {
    const itemCount = STATE.layoutMode === "file" ? info?.counts?.contents : STATE.allFetchedBlocks.length;
    metaParts = [Number.isFinite(itemCount) ? `${itemCount} items` : null, "personal feed"];
  } else if (info) {
    if (info.counts?.contents != null) {
      metaParts.push(`${info.counts.contents} blocks`);
    }
    metaParts.push(visibilityTag(info.visibility));
    if (info.owner?.name) {
      metaParts.push(`by ${info.owner.name}`);
    }
  } else {
    metaParts = [slug, "loading..."];
  }
  fillMetaList(meta, metaParts);
  setChannelInputStatus(group, info?.visibility);
}

function activateChannelInput() {
  // An embed shows one channel: the title isn't an address field.
  if (IS_EMBED) return;
  const group = document.getElementById("channel-input-group");
  const input = document.getElementById("channel-slug-input");
  group.classList.add("is-active");
  input.value = fileModeEmptyPane() ? "" : STATE.channelSlugs[0] || "";
  input.focus();
  input.select();
}

// File mode with an empty pane focused: the address bar has nothing to show.
function fileModeEmptyPane() {
  return STATE.layoutMode === "file" && PANES.active && !focusedPane()?.slug;
}

function deactivateChannelInput() {
  document
    .getElementById("channel-input-group")
    ?.classList.remove("is-active");
  updateChannelInputDisplay();
}

// Each detail render gets a unique token object; async fetches bail out when
// the active token no longer matches, so a stale response can never write
// into a newer view. Panel-stack restores reinstate the saved token, which
// keeps interactive continuations (load more, lazy comments) working.
function beginDetailRequest() {
  const token = {};
  STATE.activeDetailToken = token;
  return token;
}

function isDetailTokenActive(token) {
  return STATE.activeDetailToken === token;
}

// --- Paged meta lists ---------------------------------------------------------
// Connections and Comments share one component: "<label>: N things ▸" toggles
// a list paged with a "Load more (shown/total)" button. Without a known
// `total` the first page loads right away (the row shows "loading..." until
// the count arrives, and "none" for zero); with one, the list only loads on
// first expand.
function createPagedMetaList({ label, noun, total = null, slotClass, listClass = "", itemSelector, fetchPage, renderItem, requestToken }) {
  const slot = document.createElement("div");
  slot.className = `meta-item meta-wide ${slotClass}`;
  const strong = document.createElement("strong");
  strong.textContent = `${label}: `;
  slot.appendChild(strong);
  document.getElementById("detail-view-meta").appendChild(slot);

  const list = document.createElement("div");
  list.className = `connections-list ${listClass}`.trim();
  const toggle = document.createElement("a");
  toggle.href = "#";
  toggle.className = "connections-toggle";
  const pager = { page: 0, loading: false };
  let loadMoreButton = null;

  const countText = () => `${total} ${total === 1 ? noun : `${noun}s`}`;
  // The first automatic load drops a late response once the detail moved
  // on. Loads the user started only need the slot still on the page, so
  // they survive a panel stacked on top (which changes the token).
  const initialIsStale = () => !isDetailTokenActive(requestToken) || !slot.isConnected;
  const userIsStale = () => !slot.isConnected;

  function appendItems(items) {
    items.forEach((item) => {
      const row = renderItem(item);
      if (loadMoreButton && loadMoreButton.parentElement === list) {
        list.insertBefore(row, loadMoreButton);
      } else {
        list.appendChild(row);
      }
    });
  }

  function syncLoadMore(hasMore) {
    if (!hasMore) {
      loadMoreButton?.remove();
      loadMoreButton = null;
      return;
    }
    if (!loadMoreButton) {
      loadMoreButton = document.createElement("button");
      loadMoreButton.type = "button";
      loadMoreButton.className = "connections-load-more";
      loadMoreButton.addEventListener("click", () => loadNextPage(userIsStale).catch(() => {}));
      list.appendChild(loadMoreButton);
    }
    loadMoreButton.textContent = `Load more (${list.querySelectorAll(itemSelector).length}/${total})`;
  }

  // Resolves with the page, or null when it was skipped or arrived stale.
  async function loadNextPage(isStale) {
    if (pager.loading) {
      return null;
    }
    pager.loading = true;
    if (loadMoreButton) {
      loadMoreButton.textContent = "Loading...";
    }
    try {
      const result = await fetchPage(pager.page + 1);
      if (isStale()) {
        return null;
      }
      pager.page += 1;
      if (total == null) {
        total = result.meta?.total_count ?? result.data.length;
      }
      appendItems(result.data);
      syncLoadMore(result.meta?.has_more_pages);
      return result;
    } catch (error) {
      console.error(`Error fetching ${label.toLowerCase()}:`, error);
      if (loadMoreButton) {
        loadMoreButton.textContent = "Load more (failed, click to retry)";
      }
      throw error;
    } finally {
      pager.loading = false;
    }
  }

  toggle.addEventListener("click", (event) => {
    event.preventDefault();
    const open = list.classList.toggle("show");
    toggle.textContent = `${countText()} ${open ? "▾" : "▸"}`;
    if (open && pager.page === 0) {
      loadNextPage(userIsStale).catch(() => {});
    }
  });

  if (total != null) {
    toggle.textContent = `${countText()} ▸`;
    slot.append(toggle, list);
    return;
  }

  const status = document.createElement("span");
  status.className = "connections-status";
  status.textContent = "loading...";
  slot.appendChild(status);
  loadNextPage(initialIsStale).then(
    (result) => {
      if (!result) {
        return;
      }
      if (!total) {
        status.textContent = "none";
        return;
      }
      toggle.textContent = `${countText()} ▸`;
      status.replaceWith(toggle);
      slot.appendChild(list);
    },
    () => {
      if (!initialIsStale()) {
        status.textContent = "failed to load";
      }
    },
  );
}

// "Connections" meta section: the channels an item appears in. Rows open the
// channel as a panel stacked on this one; in File mode they also open in a
// new pane (⌘/Ctrl-click, middle-click or the row's own button).
function setupConnectionsSection(item, requestToken) {
  const per = CONFIG.connectionsPerPage;
  const isChannel = item.kind === "channel";
  createPagedMetaList({
    label: "Connections",
    noun: "channel",
    slotClass: "connections-slot",
    itemSelector: ".connection-item",
    requestToken,
    fetchPage: (page) => (isChannel ? arenaAPI.getChannelConnectionsPage(item.slug || item.id, page, per) : arenaAPI.getBlockConnectionsPage(item.id, page, per)),
    renderItem: buildConnectionRow,
  });
}

function buildConnectionRow(channel) {
  const channelSlug = String(channel.slug || channel.id);
  const channelTitle = channel.title || "Untitled Channel";
  const row = document.createElement("button");
  row.type = "button";
  row.className = "connection-item";
  // Random surf highlights rows by this slug.
  row.dataset.slug = channelSlug;

  const title = document.createElement("span");
  title.className = "connection-title";
  addVisibilityClass(title, channel.visibility);
  title.textContent = channelTitle;

  const info = document.createElement("span");
  info.className = "connection-info";
  fillMetaList(info, [
    channel.owner?.name ? `by ${channel.owner.name}` : null,
    channel.counts?.contents != null ? `${channel.counts.contents} blocks` : null,
  ]);

  row.append(title, info);
  row.addEventListener("click", (event) => {
    // ⌘/Ctrl-click opens beside and keeps this list open, like a
    // browser's new tab, so several can be popped out in a row.
    if (opensInNewPane(event)) {
      openInNewPane(channelSlug, { announce: channelTitle });
      return;
    }
    // Stack the new channel panel on top of the current detail instead
    // of replacing it, closing it comes right back here.
    previewChannel(channel.slug || channel.id, {
      stacked: true,
      title: channel.title || "Channel",
      contextItem: channel,
      arenaUrl: channel.arenaUrl,
    });
  });

  if (!canOpenPanes()) {
    return row;
  }
  bindMiddleClickNewPane(row, channelSlug, { announce: channelTitle });
  const entry = document.createElement("div");
  entry.className = "connection-row";
  entry.append(row, makeNewPaneButton(channelSlug, channelTitle));
  return entry;
}

// "Comments" meta section. The count comes free with the block data, so the
// row renders instantly and the list is only fetched on first expand.
function setupCommentsSection(block, requestToken) {
  const total = block.commentCount;
  if (!total || total < 1) {
    return;
  }
  createPagedMetaList({
    label: "Comments",
    noun: "comment",
    total,
    slotClass: "comments-slot",
    listClass: "comments-list",
    itemSelector: ".comment-item",
    requestToken,
    fetchPage: (page) => arenaAPI.getBlockCommentsPage(block.id, page, CONFIG.commentsPerPage),
    renderItem: buildCommentRow,
  });
}

// @mentions in a comment point at are.na profiles; open them in the app.
function bindCommentMentionLinks(body) {
  body.querySelectorAll("a[href]").forEach((link) => {
    if (!link.textContent.trim().startsWith("@")) {
      return;
    }

    let url;
    try {
      url = new URL(link.getAttribute("href"), window.location.origin);
    } catch (error) {
      return;
    }

    if (url.origin !== window.location.origin && !["are.na", "www.are.na"].includes(url.hostname)) {
      return;
    }

    const match = url.pathname.match(/^\/([^/]+)\/?$/);
    if (!match) {
      return;
    }

    const userSlug = safeDecodeURIComponent(match[1]);
    link.href = `#@${userSlug}`;
    link.addEventListener("click", (event) => {
      event.preventDefault();
      previewUser(userSlug, { stacked: true });
    });
  });
}

function buildCommentRow(comment) {
  const row = document.createElement("div");
  row.className = "comment-item";

  const header = document.createElement("div");
  header.className = "comment-header";

  const userSlug = comment.user?.slug;
  const author = document.createElement(userSlug ? "a" : "span");
  if (userSlug) {
    author.href = `#@${userSlug}`;
    author.addEventListener("click", (event) => {
      event.preventDefault();
      previewUser(userSlug, { stacked: true });
    });
  }
  author.className = "comment-author";
  author.textContent = comment.user?.name || "Unknown";

  const time = document.createElement("span");
  time.className = "comment-time";
  time.textContent = comment.createdAt ? formatRelativeTime(comment.createdAt) : "";

  header.append(author, time);
  row.appendChild(header);

  const body = document.createElement("div");
  body.className = "comment-body";
  if (comment.bodyHtml) {
    setApiHtml(body, comment.bodyHtml);
    bindCommentMentionLinks(body);
  } else {
    body.textContent = comment.bodyPlain;
  }
  row.appendChild(body);
  return row;
}

// "Connect" action: a button in the block or channel detail that opens a
// searchable picker of your channels as a stacked panel. Requires login
// with a write-scope token; read-only tokens get a clear explanation.
function setupConnectSection(item, requestToken, options = {}) {
  // Scoped to the top panel: a covered (stacked) channel panel keeps its own
  // #channel-detail-actions, which getElementById would find first.
  const channelActionRow = document.getElementById("detail-view")?.querySelector("#channel-detail-actions");
  const sourceUrl = options.sourceUrl || null;

  const sourceButton = sourceUrl ? document.createElement("a") : null;
  if (sourceButton) {
    sourceButton.className =
      "detail-action-button detail-action-primary detail-source-button";
    sourceButton.href = sourceUrl;
    sourceButton.target = "_blank";
    sourceButton.rel = "noopener noreferrer";
    sourceButton.textContent = "↗ View Source";
  }

  const button = document.createElement("button");
  button.type = "button";
  button.className = "detail-action-button detail-action-secondary detail-connect-button";
  button.textContent = "+ Connect...";
  button.addEventListener("click", () => {
    if (!isLoggedIn()) {
      openLoginDialog();
      return;
    }
    showConnectPickerPanel(item);
  });

  // Channels put their actions next to "Go to Channel"; blocks get a row in
  // the meta strip.
  let actionRow = channelActionRow;
  if (!actionRow) {
    actionRow = document.createElement("div");
    actionRow.className = "meta-item meta-wide connect-slot detail-actions-slot";
    document.getElementById("detail-view-meta").appendChild(actionRow);
  }
  if (sourceButton) {
    actionRow.appendChild(sourceButton);
  }
  actionRow.appendChild(button);
  // Edit, move, remove and copy link for the block these details came from.
  appendDetailActions(actionRow, item);
}

// --- Searchable list --------------------------------------------------------
// Reusable list-with-search component (connect picker, full history view).
// Table-styled: flush rows, hairline separators, sticky search on top.
// Items: { label, labelClassName?, info?, keywords?, onSelect(row) }.

function createSearchableList(options = {}) {
  const element = document.createElement("div");
  element.className = "searchable-list";

  const search = document.createElement("input");
  search.type = "text";
  search.className = "searchable-list-input";
  search.placeholder = options.placeholder || "search...";
  search.autocomplete = "off";
  search.spellcheck = false;

  const rowsContainer = document.createElement("div");
  rowsContainer.className = "searchable-list-rows";

  element.appendChild(search);
  element.appendChild(rowsContainer);

  let items = [];

  function showHint(text) {
    rowsContainer.replaceChildren();
    const hint = document.createElement("div");
    hint.className = "searchable-list-hint";
    hint.textContent = text;
    rowsContainer.appendChild(hint);
  }

  function render() {
    const filter = search.value.trim().toLowerCase();
    const filtered = filter ? items.filter((item) => (item.keywords || item.label || "").toLowerCase().includes(filter)) : items;

    rowsContainer.replaceChildren();

    if (filtered.length === 0) {
      showHint(filter ? "no matches" : options.emptyText || "nothing here yet");
      return;
    }

    filtered.forEach((item) => {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "list-row";

      const label = document.createElement("span");
      label.className = "list-row-label";
      if (item.labelClassName) {
        label.classList.add(item.labelClassName);
      }
      label.textContent = item.label;

      const info = document.createElement("span");
      info.className = "list-row-info";
      info.textContent = item.info || "";

      row.appendChild(label);
      row.appendChild(info);
      row.addEventListener("click", (event) => item.onSelect(row, event));
      if (item.newPaneSlug && canOpenPanes()) {
        bindMiddleClickNewPane(row, item.newPaneSlug, { announce: item.label });
      }
      rowsContainer.appendChild(row);
    });
  }

  search.addEventListener("input", render);

  return {
    element,
    focus: () => search.focus(),
    setHint: showHint,
    setItems(next) {
      items = next;
      render();
    },
  };
}

// Stacked panel listing your channels; selecting one connects the block.
function showConnectPickerPanel(item) {
  const isChannel = item.kind === "channel";
  const connectableType = isChannel ? "Channel" : "Block";
  pushDetailView();
  const { token: requestToken, content } = openDetail({
    title: "Connect to Channel",
    arenaHref: item.arenaUrl || (isChannel ? `https://www.are.na/channel/${item.slug}` : `https://www.are.na/block/${item.id}`),
  });

  const list = createSearchableList({
    placeholder: "search your channels...",
    emptyText: "no channels yet, create one on are.na first",
  });
  content.appendChild(list.element);
  list.setHint("loading your channels...");
  list.focus();

  loadMyChannels()
    .then((cache) => {
      if (!isDetailTokenActive(requestToken)) {
        return;
      }
      const channels = (cache?.items || []).filter((ch) => !(isChannel && (ch.slug === item.slug || ch.id === item.id)));
      if (channels.length === 0) {
        list.setHint("no channels available");
        return;
      }
      list.setItems(
        channels.map((channel) => ({
          label: channel.title || "Untitled Channel",
          labelClassName: getVisibilityClass(channel.visibility),
          info: channel.counts?.contents != null ? `${channel.counts.contents} blocks` : "",
          keywords: `${channel.title || ""} ${channel.slug || ""}`,
          onSelect: (row) => connectItemToChannel(item, connectableType, channel, row),
        })),
      );
    })
    .catch((error) => {
      if (isDetailTokenActive(requestToken)) {
        list.setHint(`failed to load channels: ${error.message}`);
      }
    });
}

async function connectItemToChannel(item, connectableType, channel, row) {
  if (row.disabled) {
    return;
  }
  row.disabled = true;
  const info = row.querySelector(".list-row-info");
  const originalInfo = info.textContent;
  info.textContent = "connecting...";
  // Undo and File mode's bookkeeping are in the deferred code.
  await loadLazyCode();

  // Same undo history as every other change (toast, ⌘Z / ⌘⇧Z).
  const entry = beginHistoryEntry(`connected "${getFileTitle(item)}" to "${channel.title || "channel"}"`);
  try {
    const connection = await arenaAPI.createConnection(item.id, channel.id, connectableType);
    // Close the picker only if it's still the top panel: the user may have
    // closed it or moved on while the request ran.
    if (row.isConnected && row.closest("#detail-view")) closeDetailView();
    const facts = [{
      blockId: item.id,
      type: connectableType,
      channelId: channel.id,
      slug: channel.slug,
      connectionId: connection.id ?? null,
      position: null,
    }];
    markSlugDirty(channel.slug);
    entry.commit({
      ...additionSteps(facts),
      message: `Connected to "${channel.title || "channel"}"`,
      actions: revealActions(channel),
    });
  } catch (error) {
    entry.abort();
    row.disabled = false;
    info.textContent = originalInfo;
    if (error.status === 403) {
      showToast({
        message: "Your token is read-only, create one with write scope to connect",
        seconds: 6,
      });
    } else {
      showToast({ message: `Connect failed: ${error.message}`, seconds: 5 });
    }
  }
}

// --- Toast ------------------------------------------------------------------
// Small self-dismissing notice with a countdown and an optional action
// (e.g. "Connected to X, [undo]  dismiss (3)").

function showToast(options = {}) {
  const existing = document.getElementById("app-toast");
  if (existing) {
    clearInterval(existing._countdownId);
    existing.remove();
  }

  const toast = document.createElement("div");
  toast.id = "app-toast";

  const message = document.createElement("span");
  message.className = "toast-message";
  message.textContent = options.message || "";
  toast.appendChild(message);

  // One action (actionLabel/onAction) or several ({ label, onAction } list).
  const actions = [];
  if (options.actionLabel && typeof options.onAction === "function") {
    actions.push({ label: options.actionLabel, onAction: options.onAction });
  }
  (options.actions || []).forEach((entry) => {
    if (entry?.label && typeof entry.onAction === "function") actions.push(entry);
  });
  actions.forEach((entry) => {
    const action = document.createElement("button");
    action.type = "button";
    action.className = "toast-action";
    action.textContent = entry.label;
    action.addEventListener("click", () => {
      clearInterval(toast._countdownId);
      toast.remove();
      entry.onAction();
    });
    toast.appendChild(action);
  });

  const dismiss = document.createElement("button");
  dismiss.type = "button";
  dismiss.className = "toast-dismiss";
  let remaining = Math.max(1, Math.round(options.seconds || 3));
  dismiss.textContent = `dismiss (${remaining})`;
  dismiss.addEventListener("click", () => {
    clearInterval(toast._countdownId);
    toast.remove();
  });
  toast.appendChild(dismiss);

  toast._countdownId = setInterval(() => {
    remaining -= 1;
    if (remaining <= 0) {
      clearInterval(toast._countdownId);
      toast.remove();
    } else {
      dismiss.textContent = `dismiss (${remaining})`;
    }
  }, 1000);

  document.body.appendChild(toast);
  return toast;
}

function renderChannelDetailContent(channelData, followerCount, options = {}) {
  const detailContent = document.getElementById("detail-view-content");
  resetDetailPanels();
  setDetailHeader(options.title || channelData.title || "Channel", options.arenaUrl || channelData.arenaUrl || `https://www.are.na/channel/${channelData.slug}`);

  const contentWrapper = document.createElement("div");
  contentWrapper.id = "channel-detail-container";

  const basicInfo = document.createElement("div");
  basicInfo.id = "channel-basic-info";

  const textInfo = document.createElement("div");
  textInfo.id = "channel-text-info";

  const actionRow = document.createElement("div");
  actionRow.id = "channel-detail-actions";

  if (channelData.descriptionHtml) {
    const description = document.createElement("div");
    description.id = "channel-description";
    setApiHtml(description, channelData.descriptionHtml);
    textInfo.appendChild(description);
  }

  if (options.primaryActionLabel && typeof options.primaryAction === "function") {
    const actionButton = document.createElement("button");
    actionButton.className = "detail-action-button detail-action-primary";
    actionButton.textContent = options.primaryActionLabel;
    actionButton.addEventListener("click", options.primaryAction);
    actionRow.appendChild(actionButton);
  }
  (options.extraActions || []).forEach((build) => {
    const button = build();
    if (button) actionRow.appendChild(button);
  });

  textInfo.appendChild(actionRow);

  const coverVersion = channelData.coverImageVersions?.display || channelData.coverImageVersions?.large;
  if (coverVersion?.url) {
    const coverWrapper = document.createElement("div");
    coverWrapper.id = "channel-cover-wrapper";

    const cover = document.createElement("img");
    cover.id = "channel-cover-image";
    cover.src = coverVersion.url;
    cover.alt = `${channelData.title} channel cover`;

    coverWrapper.appendChild(cover);
    basicInfo.appendChild(coverWrapper);
  }

  basicInfo.insertBefore(textInfo, basicInfo.firstChild);
  contentWrapper.appendChild(basicInfo);
  detailContent.appendChild(contentWrapper);

  // Channel facts live in the meta strip at the bottom, consistent with
  // block detail views. The author link browses that user inside the app.
  if (channelData.owner?.name) {
    if (channelData.owner.type === "User" && channelData.owner.slug) {
      addMetaItem("Author", channelData.owner.name, null, false, "", {
        previewHref: `#@${channelData.owner.slug}`,
        onSelect: () => previewUser(channelData.owner.slug, { stacked: true }),
      });
    } else {
      const ownerUrl = channelData.owner.slug ? `https://www.are.na/${channelData.owner.slug}` : null;
      addMetaItem("Author", channelData.owner.name, ownerUrl);
    }
  }
  addMetaItem("Blocks", String(channelData.counts?.contents ?? 0));
  addMetaItem("Followers", String(followerCount ?? 0));
  if (channelData.createdAt) {
    addMetaItem("Created", new Date(channelData.createdAt).toLocaleDateString());
  }
  if (channelData.updatedAt) {
    addMetaItem("Updated", new Date(channelData.updatedAt).toLocaleDateString());
  }
  addMetaItem("Visibility", getChannelVisibilityLabel(channelData.visibility), null, false, getVisibilityClass(channelData.visibility));
  if (channelData.state) {
    addMetaItem("State", channelData.state);
  }

  if (options.contextItem?.connection?.connectedAt) {
    addMetaItem("Connected At", new Date(options.contextItem.connection.connectedAt).toLocaleString(), null);
  }

  if (options.contextItem?.connection?.connectedBy?.name) {
    const connectedBy = options.contextItem.connection.connectedBy;
    addMetaItem("Connected By", connectedBy.name, null, false, "", {
      previewHref: connectedBy.slug ? `#@${connectedBy.slug}` : null,
      onSelect: connectedBy.slug ? () => previewUser(connectedBy.slug, { stacked: true }) : null,
    });
  }
}

async function showChannelDetailBySlug(slug, options = {}) {
  if (!slug) {
    return;
  }

  // The title stays as the caller set it while loading.
  const { token: requestToken, content: detailContent } = openDetail();
  detailContent.innerHTML = '<div style="padding: 20px;">Loading channel details...</div>';

  try {
    const [channelResult, followerResult] = await Promise.allSettled([arenaAPI.getChannel(slug), arenaAPI.getChannelFollowerCount(slug)]);

    if (!isDetailTokenActive(requestToken)) {
      return;
    }

    if (channelResult.status !== "fulfilled") {
      throw channelResult.reason;
    }

    const followerCount = followerResult.status === "fulfilled" ? followerResult.value : 0;
    renderChannelDetailContent(channelResult.value, followerCount, options);
    setupConnectionsSection(channelResult.value, requestToken);
    setupConnectSection(channelResult.value, requestToken);
  } catch (error) {
    console.error("Error fetching channel details:", error);
    if (isDetailTokenActive(requestToken)) {
      detailContent.innerHTML = '<div style="padding: 20px;">Failed to load channel details</div>';
    }
  }
}

function showAboutView() {
  closeAllDetailViews();
  const { content: detailContent, meta: detailMeta } = openDetail({
    title: "About Are.na Blocks Canvas",
    arenaHref: "https://www.are.na/lok",
  });

  // An embed has no help entry and can't surf: point to the full app instead.
  const embedNote = IS_EMBED
    ? `<p class="about-embed-note">You're looking at a read-only embed of one channel. <a data-about-link="full" target="_blank" rel="noopener">Open the full view ↗</a> to drag blocks, switch modes, surf between channels and log in.</p>`
    : "";
  const helpPointer = IS_EMBED
    ? `<p>Want to explore on your own? Visit <a data-about-link="home" target="_blank" rel="noopener"></a> and enter any channel.</p>`
    : `<p>Looking for instructions? Open <i>help</i> from the ✶✶ menu.</p>`;

  detailContent.innerHTML = `
    <div class="detail-prose">
      ${embedNote}
      <p><i>Are.na Blocks Canvas</i> is a tool for visually browsing Are.na content. It provides a unique, interactive interface to explore, wander, and surf between channels.</p>
      <h2>What is Are.na?</h2>
      <p>Are.na is an interest-based social network where users can create and join various channels to share and discover content.</p>
      <p>Visit <a href="https://are.na" target="_blank">are.na</a> to create an account.</p>
      <h2>Philosophy</h2>
      <p>Built with 0 productivity in mind: Are.na feels like a park to me, where you can wander around without much purpose but discover interesting content. Therefore, this project is also meant for casual exploration.</p>
      <h2>Sharing</h2>
      <p>Every view has its own link: the channel, the mode, where you are in flow, the open block and File mode's panes. Send it to someone and they see what you see, in their own theme. <i>share this view</i> in the ✶✶ menu copies the link, or an iframe code to embed a read-only copy of the channel on your own site.</p>
      ${helpPointer}
      <p>This project is <a href="https://github.com/l3ony2k/are.na-blocks-canvas" target="_blank">open source</a>. Contributions and feedback are welcome.</p>
    </div>
  `;

  const fullLink = detailContent.querySelector('[data-about-link="full"]');
  if (fullLink) fullLink.href = fullAppLink();
  const homeLink = detailContent.querySelector('[data-about-link="home"]');
  if (homeLink) {
    homeLink.href = location.origin + location.pathname;
    homeLink.textContent = location.host;
  }

  detailMeta.innerHTML = `
    <div class="meta-item">
      <strong>Version:</strong> ${CONFIG.version}
    </div>
    <div class="meta-item">
      <strong>Created by</strong> <a href="#@lok" data-app-user="lok">lok ✶</a> with love
    </div>
  `;

  const creditLink = detailMeta.querySelector('[data-app-user="lok"]');
  if (IS_EMBED) {
    // No surfing inside an embed: the credit goes to are.na in a new tab.
    Object.assign(creditLink, { href: "https://www.are.na/lok", target: "_blank", rel: "noopener" });
  } else {
    creditLink.addEventListener("click", (event) => {
      event.preventDefault();
      previewUser("lok", { stacked: true });
    });
  }
}

function showHelpView() {
  closeAllDetailViews();
  const { content: detailContent, meta: detailMeta } = openDetail({
    title: "Help",
    arenaHref: "https://www.are.na/developers",
  });

  detailContent.innerHTML = `
    <div class="detail-prose">
      <h2>Getting around</h2>
      <ul>
        <li>Enter a channel slug and hit GO to load a channel</li>
        <li>Enter <b>@username</b> to browse someone's channels as blocks</li>
        <li>The ✶✶ menu (top left) holds channel info, your history, login and more</li>
      </ul>
      <h2>Blocks</h2>
      <ul>
        <li>Click a block to bring it to the top, drag it to move it, and scroll on it to rotate it</li>
        <li>Double click a block to open its details</li>
        <li>Use → Go to Channel in a channel detail to jump into it</li>
      </ul>
      <h2>Layout modes</h2>
      <ul>
        <li>Click the current mode to choose between <b>canvas</b>, <b>flow</b>, and <b>file</b></li>
        <li><b>canvas</b> lets you drag, stack and rotate blocks; right click empty space (or use the mode menu) to <b>tidy up</b> into a grid or <b>shuffle</b> them; each channel remembers its layout</li>
        <li><b>flow</b> is an endless canvas: drag or scroll to pan, pinch or ctrl/cmd + scroll to zoom</li>
        <li><b>file</b> is a file manager for your channels that can tile several side by side (see below)</li>
        <li>Right click a block in any mode to open, edit, connect, move or remove it, or empty space to add and upload</li>
        <li>On touch screens, press and hold instead of right clicking; the same actions are also in a block's details and in the ·· menu</li>
      </ul>
      <h2>File mode</h2>
      <ul>
        <li>Each pane shows a channel, an <b>@user</b> or your feed (<b>!feed</b>) in grid or list view, in channel order or by date added; more loads as you scroll</li>
        <li>Split a pane right or down from its header, drag a header onto another pane to dock or swap it, and drag the gaps to resize</li>
        <li>Click a pane title to open another channel or <b>@user</b> in it; double click a channel to step into it</li>
        <li><b>Open in a new pane</b>: ⌘/Ctrl-click or middle-click any channel, user or feed link (the address bar list, ⌘/Ctrl + Enter in the address bar, block connections, history, the ✶✶ menu), ⌘/Ctrl-double-click a channel card, or use the <b>new pane</b> buttons. An empty pane is filled first; otherwise the pane splits along its longer side</li>
        <li>Drag blocks to another pane or onto a channel card to <b>connect</b> them, hold <b>⌥/Alt</b> to <b>move</b> them instead, or drag within a pane to reorder (in position order)</li>
        <li>Drop files, links or text from your computer onto a pane to add them, or paste with ⌘/Ctrl + V</li>
        <li>Right click for edit, remove and more; the ··· menu creates, edits and deletes channels</li>
        <li>Keys: ⌘/Ctrl + A select all, Delete removes from the channel, E edits, Enter opens, ⌥ + arrows or ⌥ + 1–9 switch panes, ⌥ + \\ / ⌥ + - split, ⌥ + W closes</li>
        <li>Changes need a login with a <b>write</b> scope token. Removing blocks and moving them out of a channel ask first</li>
        <li>Every change can be undone from the notice that follows, or with <b>⌘/Ctrl + Z</b>; redo with <b>⌘/Ctrl + Shift + Z</b> (or Ctrl + Y). The last 20 changes are kept until you reload</li>
      </ul>
      <h2>Surfing</h2>
      <ul>
        <li>In block details, <b>Connections</b> lists every channel the block lives in, open one to peek at it</li>
        <li>The ✶✶ logo in any detail panel links to that content on are.na</li>
        <li><b>random surf</b> in the ✶✶ menu picks a random block and follows a random connection</li>
        <li><b>recently surfed</b> in the ✶✶ menu takes you back to where you have been</li>
      </ul>
      <h2>Sharing and embedding</h2>
      <ul>
        <li>The address bar always holds the view you're looking at: the channel, the mode, tidy, where you are in flow and how far you've zoomed, the open block, and File mode's panes. Copy it to share exactly that view</li>
        <li>Block positions you dragged by hand and your theme stay yours; a shared canvas link opens the channel in canvas mode with the visitor's own arrangement</li>
        <li><b>share this view</b> in the ✶✶ menu has <b>copy link</b>, <b>copy iframe embed code</b> and <b>preview embed</b></li>
        <li>Opening a shared link shows its view in that tab only and doesn't change your saved mode or layout. A shared File layout opens at most 4 panes; <b>keep this layout</b> in the notice makes it yours, <b>restore mine</b> brings yours back</li>
        <li>An embed (a link with <b>&amp;embed</b>) is read only and shows one channel: no login, address field, surfing or editing, and nothing is saved. Its ↗ button and the ✶✶ menu open the full view in a new tab, and so does clicking another channel</li>
        <li>An embed is built to load fast: it shows a big channel's latest 100 blocks (300 in flow), and the <b>see all ↗</b> button in the corner opens the rest</li>
      </ul>
      <h2>Logging in</h2>
      <ul>
        <li>Log in with an Are.na personal access token to see your own channels when you click the search box</li>
        <li>Choose <b>write</b> scope when creating the token to connect blocks to your channels right from their details</li>
      </ul>
    </div>
  `;

  detailMeta.innerHTML = `
    <div class="meta-item">
      <strong>Tip:</strong> just wander freely and have fun.
    </div>
  `;
}

// Detail panel for a user (used as "channel info" of a @user view).
async function showUserDetail(userSlug) {
  const arenaHref = `https://www.are.na/${userSlug}`;
  const { token: requestToken, content: detailContent } = openDetail({ title: `@${userSlug}`, arenaHref });
  detailContent.innerHTML = '<div style="padding: 20px;">Loading user...</div>';

  try {
    const profile = await arenaAPI.getUserProfile(userSlug);
    if (!isDetailTokenActive(requestToken)) {
      return;
    }

    resetDetailPanels();
    setDetailHeader(profile.name || `@${userSlug}`, arenaHref);

    const wrapper = document.createElement("div");
    wrapper.id = "user-detail-container";

    if (profile.avatar) {
      const avatar = document.createElement("img");
      avatar.id = "user-detail-avatar";
      avatar.src = profile.avatar;
      avatar.alt = profile.name || userSlug;
      wrapper.appendChild(avatar);
    }

    const info = document.createElement("div");
    info.id = "user-detail-info";
    if (profile.bioHtml) {
      const bio = document.createElement("div");
      setApiHtml(bio, profile.bioHtml);
      info.appendChild(bio);
    }

    const resolvedSlug = profile.slug || userSlug;
    // A flex row like the channel preview's, so buttons line up by their
    // boxes, not by text baseline (the icon shifts the baseline).
    const actions = document.createElement("div");
    actions.className = "detail-action-row";
    if (STATE.channelSlugs[0] !== `@${resolvedSlug}`) {
      const browseButton = document.createElement("button");
      browseButton.type = "button";
      browseButton.className = "detail-action-button detail-action-primary";
      browseButton.textContent = "→ Browse Channels";
      browseButton.addEventListener("click", (event) => navigateToUser(resolvedSlug, event));
      actions.appendChild(browseButton);
    }
    if (canOpenPanes()) {
      actions.appendChild(makeNewPaneButton(`@${resolvedSlug}`));
    }
    if (actions.childElementCount) {
      info.appendChild(actions);
    }
    wrapper.appendChild(info);
    detailContent.appendChild(wrapper);

    if (profile.counts.channels != null) {
      addMetaItem("Channels", String(profile.counts.channels));
    }
    if (profile.counts.followers != null) {
      addMetaItem("Followers", String(profile.counts.followers));
    }
    if (profile.counts.following != null) {
      addMetaItem("Following", String(profile.counts.following));
    }
    if (profile.createdAt) {
      addMetaItem("Joined", new Date(profile.createdAt).toLocaleDateString());
    }
  } catch (error) {
    console.error("Error fetching user details:", error);
    if (isDetailTokenActive(requestToken)) {
      detailContent.innerHTML = '<div style="padding: 20px;">Failed to load user details</div>';
    }
  }
}

// Full surf history as a detail panel (the menu shows only the tail).
async function showHistoryView() {
  closeAllDetailViews();
  const { token: requestToken, content } = openDetail({ title: "Recently Surfed", arenaHref: "https://www.are.na" });

  const list = createSearchableList({
    placeholder: "search history...",
    emptyText: "no history yet, go surf something",
  });
  content.appendChild(list.element);
  list.setHint("loading...");

  let entries = [];
  try {
    entries = await arenaDB.getHistory(200);
  } catch (error) {
    console.error("Failed to load history:", error);
  }
  if (!isDetailTokenActive(requestToken)) {
    return;
  }

  list.setItems(
    entries.map((entry) => ({
      label: entry.title || entry.slug,
      labelClassName: getVisibilityClass(entry.visibility),
      info: formatRelativeTime(entry.timestamp),
      keywords: `${entry.title || ""} ${entry.slug}`,
      newPaneSlug: entry.slug,
      onSelect: (row, event) => {
        if (opensInNewPane(event)) {
          openInNewPane(entry.slug, { announce: entry.title || entry.slug });
          return;
        }
        closeAllDetailViews();
        router.navigate(entry.slug);
      },
    })),
  );
}

function initHeaderBar() {
  const slugInput = document.getElementById("channel-slug-input");
  const titleDisplay = document.getElementById("channel-title-display");
  updateChannelInputDisplay();
  titleDisplay.addEventListener("click", activateChannelInput);
  document.getElementById("goto-button").addEventListener("click", handleGoButtonClick);
  slugInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      // An arrow-key-highlighted dropdown row wins over the typed text.
      const activeChannel = getActiveDropdownChannel();
      if (activeChannel) {
        hideChannelDropdown();
        slugInput.blur();
        if (opensInNewPane(event)) openInNewPane(activeChannel);
        else router.navigate(activeChannel, true, false);
        return;
      }
      handleGoButtonClick(event);
    }
  });

  // Initialize layout mode picker (label always shows the current mode).
  const tileButton = document.getElementById("tile-button");
  setLayoutButtonText(getSavedLayoutMode());
  tileButton.addEventListener("click", (event) => toggleLayoutModeMenu(event.currentTarget));
  initLayoutModeMenu();

  const themeToggle = document.getElementById("theme-toggle");
  // js/head.js has already set the saved theme and colours on <html>.
  updateThemeToggleText(document.documentElement.dataset.theme);
  initThemeMenu();
  themeToggle.addEventListener("click", () => togglePickMenu("theme-menu", themeToggle));
}

function handleGoButtonClick(event = null) {
  const input = document.getElementById("channel-slug-input");
  const typed = input.value.trim();
  if (!typed) return;
  // Slugs, @users and pasted are.na channel or profile links.
  const slug = parseSlugInput(typed);
  if (!slug) {
    showToast({ message: "Paste a channel or profile link, or type a channel slug", seconds: 4 });
    return;
  }
  hideChannelDropdown();
  input.blur();
  // ⌘/Ctrl+Enter or ⌘/Ctrl-click GO opens beside the focused pane.
  if (opensInNewPane(event)) {
    openInNewPane(slug);
    return;
  }
  router.navigate(slug, true, true);
}

// Drawn like the other lok icons: a 16-unit grid, 1.5 lines, square ends.
const LOK_ICONS = {
  canvas: "M2.5 2.5h7v6h-7z M12 6h1.5v7.5h-8V11", // blocks lying over each other
  flow: "M2.5 2.5h4v6h-4z M2.5 11.5h4v2h-4z M9.5 2.5h4v2h-4z M9.5 7.5h4v6h-4z", // columns of blocks
  file: "M2 13V3h4.5L8 5h6v8z", // a folder
  tidy: "M2.5 2.5h4v4h-4z M9.5 2.5h4v4h-4z M2.5 9.5h4v4h-4z M9.5 9.5h4v4h-4z",
  shuffle: "M2 4.5h2.5l6 7H14 M2 11.5h2.5l1.7-2 M8.8 6.5l1.7-2H14 M12 2.5l2 2-2 2 M12 9.5l2 2-2 2",
  system: "M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11 M8 2.5v11 M10 4v8 M12 5v6", // ex.st's theme button
  light: "M5.5 5.5h5v5h-5z M8 1.5V2 M8 14v.5 M1.5 8H2 M14 8h.5 M3.4 3.4l.2.2 M12.4 12.4l.2.2 M12.6 3.4l-.2.2 M3.6 12.4l-.2.2",
  dark: "M13 9.5A5.5 5.5 0 1 1 6.5 3 4.5 4.5 0 0 0 13 9.5z",
  more: "M3.5 8h.01 M8 8h.01 M12.5 8h.01",
  info: "M2.5 2.5h11v11h-11z M8 7.5V11 M8 5h.01",
  share: "M8 10V2.5 M5 5l3-3 3 3 M3 8.5v5h10v-5",
  history: "M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11z M8 5.5V8l2 1.5",
  random: "M2.5 2.5h11v11h-11z M5.5 5.5h.01 M10.5 5.5h.01 M8 8h.01 M5.5 10.5h.01 M10.5 10.5h.01",
  feed: "M3 4h10 M3 8h10 M3 12h6",
  user: "M5.5 5a2.5 2.5 0 1 0 5 0 2.5 2.5 0 1 0-5 0z M2.5 13.5c0-3 2-4 5.5-4s5.5 1 5.5 4",
  login: "M9 2.5h4.5v11H9 M2 8h7.5 M6.5 5l3 3-3 3",
  logout: "M7 2.5H2.5v11H7 M6.5 8H14 M11 5l3 3-3 3",
  help: "M5.5 5.5A2.5 2.5 0 1 1 9 7.8c-.7.3-1 .8-1 1.7 M8 12.5h.01",
  about: "M8 2.5v11 M3.2 5.2l9.6 5.6 M12.8 5.2l-9.6 5.6", // the app's star
  link: "M6.5 9.5l3-3 M7.5 4.5L9 3a2.8 2.8 0 0 1 4 4l-1.5 1.5 M8.5 11.5L7 13a2.8 2.8 0 0 1-4-4l1.5-1.5",
  code: "M5 4.5L1.5 8 5 11.5 M11 4.5L14.5 8 11 11.5 M9 3.5l-2 9",
  external: "M9 2.5h4.5V7 M13 3L7.5 8.5 M6.5 3.5h-4v10h10v-4",
  channels: "M2.5 2.5h11V6h-11z M2.5 10h11v3.5h-11z",
};

function lokIcon(name) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add("lok-icon");
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", LOK_ICONS[name] || "");
  svg.appendChild(path);
  return svg;
}

function setLayoutButtonText(text) {
  const tileButton = document.getElementById("tile-button");
  const moreTileButton = document.getElementById("more-tile-button");

  [tileButton, moreTileButton].forEach((button) => button?.replaceChildren(lokIcon(text), text));
  updateLayoutModeMenu(text);
}

const LAYOUT_MODES = ["canvas", "flow", "file"];
const LEGACY_LAYOUT_MODES = { og: "file", panes: "file", mix: "canvas", tile: "canvas" };

// Old names: "og" and "panes" became File mode; "mix" and "tile" became the
// canvas (tile lives on as each channel's "tidy" arrangement).
function getSavedLayoutMode() {
  const stored = prefGet("layoutMode");
  const saved = LEGACY_LAYOUT_MODES[stored] || stored;
  if (saved !== stored) {
    if (stored === "tile") prefSet("canvasArrangementDefault", "tidy");
    prefSet("layoutMode", saved);
  }
  return LAYOUT_MODES.includes(saved) ? saved : "canvas";
}

// --- Canvas arrangement -------------------------------------------------------
// The canvas is one mode; "tidy up" (grid) and "shuffle" (scatter) are actions.
// Each channel remembers whether it is tidied, so blocks that stream in later
// keep joining the grid; dragging a block hands the layout back to you.

function canvasArrangementKey(slug = STATE.channelSlugs[0]) {
  return `canvasArrangement:${slug}`;
}

function isCanvasTidy() {
  const saved = prefGet(canvasArrangementKey());
  return (saved || prefGet("canvasArrangementDefault")) === "tidy";
}

function setCanvasArrangement(arrangement) {
  prefSet(canvasArrangementKey(), arrangement);
  syncViewUrl();
}

function tidyUpCanvas() {
  if (STATE.layoutMode !== "canvas") return;
  setCanvasArrangement("tidy");
  tileBlocks();
}

function shuffleCanvas() {
  if (STATE.layoutMode !== "canvas") return;
  setCanvasArrangement("free");
  shuffleBlocks();
}

// A dragged or rotated block means the layout is the user's again.
function releaseCanvasTidy() {
  if (STATE.layoutMode === "canvas" && isCanvasTidy()) setCanvasArrangement("free");
}

// --- Bar menus: the layout mode and the theme (.pick-menu) ---------------------

// Which buttons open each menu: the top bar's, or on phones a ·· menu row, and
// then it hangs from the ·· button.
const PICK_MENUS = {
  "layout-mode-menu": ["tile-button", "more-tile-button", "more-button"],
  "theme-menu": ["theme-toggle", "more-theme-button", "more-button"],
};

function addPickMenuItem(menu, label, data, action) {
  const button = document.createElement("button");
  button.type = "button";
  Object.assign(button.dataset, data);
  button.setAttribute("role", "menuitem");
  button.textContent = label;
  button.addEventListener("click", action);
  menu.appendChild(button);
  return button;
}

function addPickMenuDiv(menu, className, text = "") {
  const element = document.createElement("div");
  element.className = className;
  element.textContent = text;
  menu.appendChild(element);
  return element;
}

// Ticks the item whose data-<key> is the value, among those that have the key.
function checkPickMenuItem(menuId, key, value) {
  document.querySelectorAll(`#${menuId} [data-${key}]`).forEach((button) => {
    button.setAttribute("role", "menuitemradio");
    button.setAttribute("aria-checked", String(button.getAttribute(`data-${key}`) === value));
  });
}

function togglePickMenu(menuId, anchor) {
  const menu = document.getElementById(menuId);
  if (!menu) return;
  const willOpen = !menu.classList.contains("show");
  closePickMenus();
  if (!willOpen) return;

  const rect = anchor.getBoundingClientRect();
  menu.style.top = `${rect.bottom + 5}px`;
  menu.style.right = `${Math.max(5, window.innerWidth - rect.right)}px`;
  menu.classList.add("show");
  anchor.setAttribute("aria-expanded", "true");
}

function closePickMenus() {
  Object.entries(PICK_MENUS).forEach(([menuId, buttonIds]) => {
    document.getElementById(menuId)?.classList.remove("show");
    buttonIds.forEach((id) => document.getElementById(id)?.setAttribute("aria-expanded", "false"));
  });
}

document.addEventListener("click", (event) => {
  const own = Object.values(PICK_MENUS).flat().map((id) => `#${id}`);
  if (!event.target.closest?.([".pick-menu", ...own].join(", "))) closePickMenus();
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") closePickMenus();
});

function initLayoutModeMenu() {
  const menu = document.getElementById("layout-mode-menu");
  if (!menu || menu.dataset.initialized) {
    return;
  }

  menu.dataset.initialized = "true";
  const pick = (action) => () => {
    action();
    closePickMenus();
  };
  // setLayoutMode ignores the mode already active.
  LAYOUT_MODES.forEach((mode) => {
    addPickMenuItem(menu, mode, { mode }, pick(() => setLayoutMode(mode))).prepend(lokIcon(mode));
  });

  // Canvas actions, shown while the canvas is the mode (also on right-click).
  addPickMenuDiv(menu, "pick-menu-separator").dataset.canvasAction = "true";
  addPickMenuItem(menu, "tidy up", { canvasAction: "true" }, pick(tidyUpCanvas)).prepend(lokIcon("tidy"));
  addPickMenuItem(menu, "shuffle", { canvasAction: "true" }, pick(shuffleCanvas)).prepend(lokIcon("shuffle"));
  updateLayoutModeMenu(getSavedLayoutMode());
}

function toggleLayoutModeMenu(anchor) {
  // setLayoutButtonText keeps the tick with the button's label.
  togglePickMenu("layout-mode-menu", anchor);
}

function updateLayoutModeMenu(currentMode) {
  checkPickMenuItem("layout-mode-menu", "mode", currentMode);
  document.querySelectorAll("#layout-mode-menu [data-canvas-action]").forEach((element) => {
    element.hidden = currentMode !== "canvas";
  });
}

// Light or dark, and the colour set. The menu stays open: one may want to
// look at a few.
function initThemeMenu() {
  const menu = document.getElementById("theme-menu");
  if (!menu || menu.dataset.initialized) return;
  menu.dataset.initialized = "true";

  ["system", "light", "dark"].forEach((theme) => {
    addPickMenuItem(menu, theme, { setTheme: theme }, () => applyTheme(theme)).prepend(lokIcon(theme));
  });
  addPickMenuDiv(menu, "pick-menu-separator");
  addPickMenuDiv(menu, "pick-menu-head", "colors");
  ["default", "soft", "cold", "warm"].forEach((color) => {
    const swatch = document.createElement("i");
    swatch.dataset.color = color;
    addPickMenuItem(menu, color, { setColor: color }, () => applyColor(color)).prepend(swatch);
  });
  updateThemeMenu();
}

function updateThemeMenu() {
  const { theme, color } = document.documentElement.dataset;
  checkPickMenuItem("theme-menu", "set-theme", theme || "system");
  checkPickMenuItem("theme-menu", "set-color", color || "default");
}

function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  localStorage.setItem("theme", theme);
  updateThemeToggleText(theme);
  onThemeChanged();
}

// Only a choice other than the default is kept.
function applyColor(color) {
  if (color === "default") {
    delete document.documentElement.dataset.color;
    localStorage.removeItem("color");
  } else {
    document.documentElement.dataset.color = color;
    localStorage.setItem("color", color);
  }
  onThemeChanged();
}

function onThemeChanged() {
  updateThemeMenu();
  updatePWAThemeColors(document.documentElement.dataset.theme);
  redrawFlowTheme();
}

// Flow draws on a canvas, so it has to pick up new colours itself.
function redrawFlowTheme() {
  if (STATE.layoutMode === "flow" && STATE.flow) {
    STATE.flow.theme = null;
    requestFlowRender();
  }
}

function setLayoutMode(mode) {
  if (!LAYOUT_MODES.includes(mode) || mode === STATE.layoutMode) {
    return;
  }

  prefSet("layoutMode", mode);
  syncViewUrl();
  updateEmbedShownNote();

  const previousMode = STATE.layoutMode;

  // File mode's panes load their own channels, so the canvas modes reload the
  // focused pane's channel when leaving it (the persisted mode is applied after).
  if (previousMode === "file") {
    const slug = panesCurrentSlug() || STATE.channelSlugs[0] || CONFIG.defaultChannel;
    exitPanesMode();
    STATE.layoutMode = "canvas";
    setLayoutButtonText(mode);
    updateChannel(slug, false).then(async () => {
      // updateChannel() skips the router, which is what normally fetches the
      // channel info (a cached load doesn't); fill it so the top bar and the
      // right-click menu know which channel is open.
      if (!STATE.currentChannelInfo && slugKind(slug) === "channel") {
        const info = await fetchChannelInfo(slug);
        if (info && STATE.channelSlugs[0] === slug) STATE.currentChannelInfo = info;
      }
      updateChannelInputDisplay();
    });
    return;
  }

  const needsDomRestore = previousMode === "flow";
  if (previousMode === "flow") {
    exitFlowMode(false);
  }

  STATE.layoutMode = mode;
  setLayoutButtonText(mode);

  if (mode === "file") {
    enterFileMode();
  } else if (mode === "flow") {
    enterFlowMode();
  } else {
    // Back to the canvas: blocks return to their saved spots, or to the
    // grid if this channel is tidied.
    if (needsDomRestore) {
      renderInitialBlocksForCurrentChannel();
    }
    if (isCanvasTidy()) {
      tileBlocks();
    }
  }
}

// File mode's code is deferred (config.js): open it once that's loaded, if
// File mode is still what's asked for by then.
function enterFileMode() {
  const slug = STATE.channelSlugs[0] || null;
  loadLazyCode().then(() => {
    if (getSavedLayoutMode() === "file" && !PANES.active) enterPanesMode(slug);
  }, () => showToast({ message: "File mode couldn't load. Check your connection and try again.", seconds: 5 }));
}

// Re-apply the persisted layout mode after a channel's blocks have been
// loaded and rendered (they always render as canvas DOM blocks first).
function applySavedLayoutMode() {
  const mode = getSavedLayoutMode();
  setLayoutButtonText(mode);

  // Flow chosen while the channel was still loading has no flow state yet
  // (enterFlowMode needs blocks): that counts as not applied.
  if (mode === STATE.layoutMode && !(mode === "flow" && !STATE.flow)) {
    if (mode === "canvas" && isCanvasTidy()) tileBlocks();
    return;
  }

  if (mode === "file") {
    enterFileMode();
  } else if (mode === "flow") {
    STATE.layoutMode = "flow";
    enterFlowMode();
  } else {
    STATE.layoutMode = "canvas";
    if (isCanvasTidy()) tileBlocks();
  }
}

// Debounced save of the canvas layout (positions and stacking order).
function schedulePositionCacheSave(delay = 800) {
  clearTimeout(STATE._positionSaveTimeout);
  STATE._positionSaveTimeout = setTimeout(flushPositionCacheSave, delay);
}

// Save a pending layout now (before the canvas switches channel, so it lands
// under the channel it belongs to).
function flushPositionCacheSave() {
  if (STATE._positionSaveTimeout == null) return;
  clearTimeout(STATE._positionSaveTimeout);
  STATE._positionSaveTimeout = null;
  const slug = STATE.channelSlugs[0];
  // An embed's drags are for the moment: the visitor's saved layout stays.
  if (IS_EMBED || !slug || slug.startsWith("!") || !STATE.cachedBlockOrder.length) return;
  arenaDB.saveLayout(slug, STATE.cachedBlockPositions, STATE.cachedBlockOrder).catch((error) => {
    console.error("Error saving the canvas layout:", error);
  });
}

// Initialize UI event listeners
document.addEventListener("DOMContentLoaded", () => {
  const headerBar = document.getElementById("header-bar");

  headerBar.addEventListener(
    "touchmove",
    (e) => {
      if (!e.target.matches("button, input")) {
        e.preventDefault();
      }
    },
    { passive: false },
  );
});

// Canvas arrangements: tidy up (grid) and shuffle (scatter). Both place every
// DOM block and remember the spots, so the channel reopens the same way.
const CANVAS_BLOCK_WIDTH = 200;
const CANVAS_BLOCK_HEIGHT = 300;

// `place(blocks)` returns one { x, y, rotation } per block.
function arrangeCanvasBlocks(place) {
  if (STATE.layoutMode === "flow") {
    return;
  }

  const blocks = Array.from(document.querySelectorAll(".block"));
  const positions = place(blocks);
  blocks.forEach((block, index) => {
    const { x, y, rotation } = positions[index];
    block.style.transform = `translate(${x}px, ${y}px) rotate(${rotation}deg)`;
    const blockId = block.dataset.blockId;
    if (blockId) {
      STATE.cachedBlockPositions[blockId] = { x, y, rotation };
    }
  });

  schedulePositionCacheSave();
  reprioritizeImageQueue();
}

function tileBlocks() {
  arrangeCanvasBlocks((blocks) => {
    const availableWidth = Math.max(0, window.innerWidth - CANVAS_BLOCK_WIDTH);
    const availableHeight = Math.max(0, window.innerHeight - CANVAS_BLOCK_HEIGHT);

    // A grid shaped like the screen; cells may overlap when blocks are many.
    // A window smaller than a block still gets a grid (a 1px area, not NaN).
    const columnsCount = Math.max(1, Math.ceil(Math.sqrt(blocks.length * (Math.max(1, availableWidth) / Math.max(1, availableHeight)))));
    const rowsCount = Math.ceil(blocks.length / columnsCount);
    const xSpacing = availableWidth / (columnsCount - 1 || 1);
    const ySpacing = availableHeight / (rowsCount - 1 || 1);
    const maxOffset = Math.min(xSpacing, ySpacing) * 0.2;

    return blocks.map((block, index) => {
      // A little jitter around each cell, kept inside the screen.
      const x = (index % columnsCount) * xSpacing + (Math.random() - 0.5) * maxOffset;
      const y = Math.floor(index / columnsCount) * ySpacing + (Math.random() - 0.5) * maxOffset;
      return {
        x: Math.max(0, Math.min(availableWidth, x)),
        y: Math.max(0, Math.min(availableHeight, y)),
        rotation: 0,
      };
    });
  });
}

function shuffleBlocks() {
  arrangeCanvasBlocks((blocks) =>
    blocks.map(() => ({
      x: Math.random() * Math.max(0, window.innerWidth - CANVAS_BLOCK_WIDTH),
      y: Math.random() * Math.max(0, window.innerHeight - CANVAS_BLOCK_HEIGHT),
      rotation: Math.random() * 20 - 10,
    })),
  );
}

function getFlowGapPixels() {
  const rootFontSize = parseFloat(window.getComputedStyle(document.documentElement).fontSize) || 16;
  return CONFIG.flowGapRem * rootFontSize;
}

function getOrderedFlowBlocks() {
  const orderedBlocks = STATE.cachedBlockOrder.map((key) => STATE.blockById.get(key)).filter(Boolean);

  if (orderedBlocks.length > 0) {
    return orderedBlocks;
  }

  return STATE.allFetchedBlocks.slice();
}

function getFlowImageVersion(block) {
  const versions = block?.imageVersions;
  return versions?.preview || versions?.thumb || versions?.display || versions?.large || versions?.original || null;
}

function isGifUrl(url) {
  return typeof url === "string" && /\.gif(?:$|[?#])/i.test(url);
}

function getFlowGifVersion(block) {
  const versions = block?.imageVersions;
  if (!versions) {
    return null;
  }

  return [versions.preview, versions.thumb, versions.display, versions.large, versions.original].find((version) => isGifUrl(version?.url)) || null;
}

function getFlowApiImageDimensions(block) {
  const versions = block?.imageVersions;
  const imageVersion = versions?.original || versions?.large || versions?.display || versions?.preview || versions?.thumb;
  return {
    width: versions?.width || imageVersion?.width || null,
    height: versions?.height || imageVersion?.height || null,
  };
}

async function hydrateFlowImageMeasurements(blocks) {
  const candidates = (blocks || []).filter((block) => {
    if (!block.imageVersions) {
      return false;
    }
    const dimensions = getFlowApiImageDimensions(block);
    return !dimensions.width || !dimensions.height;
  });

  if (candidates.length === 0) {
    return;
  }

  try {
    const records = await arenaDB.getFlowImageMeasurements(candidates.map((block) => block.id));
    candidates.forEach((block) => {
      const id = String(block.id);
      const record = records[id];
      const sourceUrl = getFlowImageVersion(block)?.url;
      if (record?.sourceUrl === sourceUrl && record.width > 0 && record.height > 0) {
        STATE.flowImageMeasurements[id] = {
          sourceUrl,
          width: record.width,
          height: record.height,
        };
      }
    });
  } catch (error) {
    console.warn("Failed to restore Flow image measurements:", error);
  }
}

function estimateFlowBlockHeight(block) {
  const maxHeight = CONFIG.flowBlockMaxHeight;
  const width = CONFIG.flowBlockWidth;
  const padding = CONFIG.flowBlockPadding;
  const borderWidth = CONFIG.flowBorderWidth;
  const contentWidth = width - padding * 2 - borderWidth * 2;

  // Channel blocks always render as centered text, even when the channel
  // has a cover image, so give them a fixed card height.
  if (block.kind === "channel") {
    return 150;
  }

  const versions = block.imageVersions;
  const measured = STATE.flowImageMeasurements[String(block.id)];
  const sourceUrl = getFlowImageVersion(block)?.url;
  const apiDimensions = getFlowApiImageDimensions(block);
  const measuredDimensions = measured?.sourceUrl === sourceUrl ? measured : null;
  const sourceWidth = measuredDimensions?.width || apiDimensions.width;
  const sourceHeight = measuredDimensions?.height || apiDimensions.height;

  if (sourceWidth && sourceHeight) {
    return Math.min(maxHeight, Math.max(80, (sourceHeight / sourceWidth) * contentWidth + padding * 2 + borderWidth * 2));
  }

  if (versions) {
    // When Are.na omits intrinsic dimensions, use a neutral square card. The
    // pattern is locked for the current Flow session, so a later image load
    // cannot rearrange the masonry layout.
    return Math.min(maxHeight, Math.max(120, contentWidth + padding * 2 + borderWidth * 2));
  }

  const text = block.textPlain || block.title || block.descriptionPlain || "";
  if (block.kind === "text" || text) {
    // ~19 monospace chars fit per 186px content line; CJK-heavy text gets
    // fewer, but overly tall blocks just show more before the ellipsis.
    const approxLines = Math.ceil(String(text).replace(/<[^>]+>/g, "").length / 19);
    return Math.min(maxHeight, Math.max(90, approxLines * CONFIG.flowTextLineHeight + padding * 2 + borderWidth * 2));
  }

  return 180;
}

function updateFlowImageMeasurement(block, width, height) {
  if (!block || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return;
  }

  const id = String(block.id);
  const sourceUrl = getFlowImageVersion(block)?.url || null;
  const previous = STATE.flowImageMeasurements[id];

  if (previous?.sourceUrl === sourceUrl && previous?.width === width && previous?.height === height) {
    return;
  }

  STATE.flowImageMeasurements[id] = { sourceUrl, width, height };

  const apiDimensions = getFlowApiImageDimensions(block);
  if ((!apiDimensions.width || !apiDimensions.height) && sourceUrl) {
    arenaDB.saveFlowImageMeasurement(id, sourceUrl, width, height).catch((error) => {
      console.warn(`Failed to cache Flow image measurement for block ${id}:`, error);
    });
  }
}

// Blocks are placed newest first, each in the shortest column. With the
// column count fixed (from the channel's size, STATE.flowColumnBasis, while
// it's still arriving) and each block's height fixed for the session
// (`heights`), placing more older blocks never moves the ones placed before:
// flow can draw the newest page and fill in the rest around it.
function buildFlowPattern(heights = new Map()) {
  const blocks = getOrderedFlowBlocks();
  const gap = getFlowGapPixels();
  const blockWidth = CONFIG.flowBlockWidth;
  const columnPitch = blockWidth + gap;
  // Size the repeating organism from its content instead of the viewport.
  // A square-root column count keeps the number of columns and the average
  // number of blocks per column near one another.
  const count = Math.max(blocks.length, STATE.flowColumnBasis || 0);
  const columnCount = Math.max(1, Math.ceil(Math.sqrt(count)));
  const columns = Array.from({ length: columnCount }, (_, index) => ({
    index,
    x: index * columnPitch,
    height: 0,
    items: [],
  }));

  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const block = blocks[index];
    let column = 0;
    for (let current = 1; current < columns.length; current += 1) {
      if (columns[current].height < columns[column].height) {
        column = current;
      }
    }

    const key = canvasKey(block);
    if (!heights.has(key)) heights.set(key, estimateFlowBlockHeight(block));
    const height = heights.get(key);
    const y = columns[column].height;

    columns[column].items.push({
      block,
      key,
      blockIndex: index,
      y,
      width: blockWidth,
      height,
    });

    columns[column].height += height + gap;
  }

  // Each item already contributes a trailing gap above (height + gap), so the
  // last item's trailing gap is exactly the seam between one vertical cycle and
  // the next. Adding another gap here would double the gap at that seam.

  return {
    gap,
    blockWidth,
    columnPitch,
    columns,
    width: columnCount * columnPitch,
    hasItems: columns.some((column) => column.items.length > 0),
    heights,
  };
}

// More of the channel arrived: place it around what's already drawn.
function refreshFlowPattern() {
  const flow = STATE.flow;
  if (!flow) return;
  flow.pattern = buildFlowPattern(flow.pattern.heights);
  renderFlowViewport();
}

// The header bar's height (--header-height in theme.css: 35px, 43px on touch).
// Flow mode's canvas sits below it, so screen y and canvas y differ by it.
let headerHeightPx = null;

function getHeaderHeight() {
  if (headerHeightPx == null) {
    const value = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--header-height"));
    headerHeightPx = Number.isFinite(value) ? value : 35;
  }
  return headerHeightPx;
}

window.addEventListener("resize", () => { headerHeightPx = null; });

function getFlowViewportHeight() {
  return Math.max(1, window.innerHeight - getHeaderHeight());
}

// Flow mode's full-screen layers (the canvas and the GIF overlay).
function ensureFlowLayer(tagName, id) {
  let layer = document.getElementById(id);
  if (!layer) {
    layer = document.createElement(tagName);
    layer.id = id;
    document.body.appendChild(layer);
  }
  return layer;
}

function clearFlowGifInstances() {
  if (!STATE.flow) {
    return;
  }

  const images = [...Array.from(STATE.flow.gifVisible?.values() || []), ...(STATE.flow.gifPool || [])];
  images.forEach((image) => {
    image._flowGifToken = null;
    unloadImage(image);
    image.remove();
  });
  STATE.flow.gifVisible?.clear();
  STATE.flow.gifPool = [];
}


// Same order as --lok-mono in css/theme.css.
const FLOW_FONT_STACK =
  '"Ioskeley Mono", "IBM Plex Mono", ui-monospace, Menlo, Consolas, "IBM Plex Sans SC", "PingFang SC", "Microsoft YaHei", monospace';

// A canvas doesn't redraw by itself once a web font arrives. Line breaks were
// measured in the fallback font, so they go too.
document.fonts?.addEventListener?.("loadingdone", () => {
  if (STATE.layoutMode !== "flow" || !STATE.flow) return;
  STATE.flow.lineCache.clear();
  requestFlowRender();
});

// Sample theme colors once per render pass instead of per block per frame.
function getFlowCanvasTheme() {
  if (STATE.flow?.theme) {
    return STATE.flow.theme;
  }

  // The tokens hold light-dark(), which a canvas can't read: an element's
  // colour property gives the resolved value.
  const probe = document.createElement("i");
  probe.hidden = true;
  document.body.appendChild(probe);
  const pick = (name, fallback) => {
    probe.style.color = `var(${name})`;
    return getComputedStyle(probe).color || fallback;
  };

  const theme = {
    blockBg: pick("--lok-surface", "#fff"),
    blockBorder: pick("--lok-line-outer", "#333"),
    textColor: pick("--lok-text", "#333"),
    mutedColor: pick("--lok-muted", "#666"),
    visPublic: pick("--lok-ok", "#117f0c"),
    visPublicBorder: pick("--lok-ok-mark", "#17ac10"),
    visPrivate: pick("--lok-danger", "#b91f1f"),
    shadow: pick("--lok-shade-1", "rgba(0, 0, 0, 0.2)"),
  };
  probe.remove();
  if (STATE.flow) {
    STATE.flow.theme = theme;
  }
  return theme;
}

// Color + header label for a channel block drawn on the flow canvas.
// All channel blocks are colored by visibility, matching the DOM variant:
// green open / red private / plain closed. Only the header label differs
// between in-channel ("Connected Channel") and user-view blocks.
function getChannelBlockCanvasStyle(block, theme) {
  const status = getChannelVisibilityStatus(block.visibility);
  const label = block.displayVariant === "user-channel" ? (status ? `${status} Channel` : "Channel") : "Connected Channel";

  switch (block.visibility) {
    case "public":
      return { text: theme.visPublic, border: theme.visPublicBorder, label };
    case "private":
      return { text: theme.visPrivate, border: theme.visPrivate, label };
    default:
      return { text: theme.textColor, border: theme.blockBorder, label };
  }
}

// Cached Path2D of the are.na glyph (13x8 viewBox) for canvas headers.
let arenaGlyphPath2D = null;

function getArenaGlyphPath2D() {
  if (!arenaGlyphPath2D && typeof Path2D !== "undefined") {
    arenaGlyphPath2D = new Path2D(ARENA_GLYPH_PATH);
  }
  return arenaGlyphPath2D;
}

function resizeFlowCanvas() {
  if (!STATE.flow?.canvas) {
    return;
  }

  const canvas = STATE.flow.canvas;
  const dpr = window.devicePixelRatio || 1;
  const width = window.innerWidth;
  const height = getFlowViewportHeight();
  const deviceWidth = Math.floor(width * dpr);
  const deviceHeight = Math.floor(height * dpr);

  // Reallocating the backing store clears the canvas and is expensive,
  // so only do it when the size actually changed.
  if (canvas.width !== deviceWidth || canvas.height !== deviceHeight) {
    canvas.width = deviceWidth;
    canvas.height = deviceHeight;
    canvas.style.width = `${width}px`;
    canvas.style.height = `${height}px`;
  }

  STATE.flow.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}

function getCanvasText(block) {
  const cache = STATE.flow?.textCache;
  const key = String(block.id);
  if (cache?.has(key)) {
    return cache.get(key);
  }

  let text = (block.textPlain || block.descriptionPlain || "").trim();
  if (!text) {
    const html = block.textHtml || block.descriptionHtml || "";
    if (html) {
      text = apiHtmlToText(html).trim();
    } else {
      text = block.title || block.source?.title || block.attachment?.filename || block.embed?.title || block.rawType || "Block";
    }
  }

  cache?.set(key, text);
  return text;
}

function getFlowImage(block, isDrawn = true) {
  if (!block.imageVersions) {
    return null;
  }

  const versions = block.imageVersions;
  // Flow blocks render at ~200 CSS px wide; a small/medium version covers
  // the whole 0.5-2x zoom range. Swapping to sharper versions mid-zoom
  // caused visible reload jank, so we deliberately don't.
  const version = getFlowImageVersion(block);
  if (!version?.url) {
    return null;
  }

  let entry = STATE.flow.imageCache.get(version.url);
  if (entry) {
    STATE.flow.imageCache.delete(version.url);
    STATE.flow.imageCache.set(version.url, entry);
    STATE.flow.activeImageUrls.add(version.url);
    if (isDrawn) {
      STATE.flow.drawImageUrls.add(version.url);
      entry.image.fetchPriority = "high";
    }
    return entry;
  }

  const image = new Image();
  image.decoding = "async";
  image.fetchPriority = isDrawn ? "high" : "low";
  image.onload = () => {
    entry.loaded = true;
    if (image.naturalWidth && image.naturalHeight) {
      updateFlowImageMeasurement(block, image.naturalWidth, image.naturalHeight);
    }
    if (STATE.flow?.drawImageUrls.has(version.url)) {
      requestFlowRender();
    }
  };
  image.onerror = () => {
    entry.failed = true;
    if (STATE.flow?.drawImageUrls.has(version.url)) {
      requestFlowRender();
    }
  };

  entry = {
    image,
    loaded: false,
    failed: false,
  };
  STATE.flow.imageCache.set(version.url, entry);
  STATE.flow.activeImageUrls.add(version.url);
  if (isDrawn) {
    STATE.flow.drawImageUrls.add(version.url);
  }
  image.src = version.url;
  return entry;
}

function preloadFlowImages(placements) {
  placements.forEach((placement) => {
    const block = placement.item.block;
    if (block.imageVersions && !getFlowGifVersion(block)) {
      getFlowImage(block, false);
    }
  });
}

function flowPlacementDistanceSquared(placement, zoom) {
  const left = placement.x * zoom;
  const top = placement.y * zoom;
  const right = left + placement.item.width * zoom;
  const bottom = top + placement.item.height * zoom;
  const viewportWidth = window.innerWidth;
  const viewportHeight = getFlowViewportHeight();
  const deltaX = right < 0 ? -right : left > viewportWidth ? left - viewportWidth : 0;
  const deltaY = bottom < 0 ? -bottom : top > viewportHeight ? top - viewportHeight : 0;
  return deltaX * deltaX + deltaY * deltaY;
}

function selectFlowMediaPlacements(drawPlacements, mediaPlacements, zoom) {
  const drawKeys = new Set(drawPlacements.map((placement) => placement.key));
  const imagePlacements = [];
  const gifPlacements = [];
  const imageUrls = new Set();
  const gifKeys = new Set();

  function addPlacement(placement) {
    const block = placement.item.block;
    const gifVersion = getFlowGifVersion(block);
    if (gifVersion) {
      if (!gifKeys.has(placement.key)) {
        gifKeys.add(placement.key);
        gifPlacements.push(placement);
      }
      return;
    }

    const imageUrl = getFlowImageVersion(block)?.url;
    if (imageUrl && !imageUrls.has(imageUrl)) {
      imageUrls.add(imageUrl);
      imagePlacements.push(placement);
    }
  }

  drawPlacements.forEach(addPlacement);
  // Keep a real grace budget beyond what the viewport already needs. A fixed
  // total cap gets consumed by drawn media at low zoom and leaves no overscan.
  const imageLimit = imageUrls.size + (CONFIG.flowImagePreloadMax || 0);
  const gifLimit = gifKeys.size + (CONFIG.flowGifPreloadMax || 0);
  const gracePlacements = mediaPlacements
    .filter((placement) => !drawKeys.has(placement.key))
    .sort((first, second) => flowPlacementDistanceSquared(first, zoom) - flowPlacementDistanceSquared(second, zoom));

  for (const placement of gracePlacements) {
    const isGif = Boolean(getFlowGifVersion(placement.item.block));
    if (isGif ? gifKeys.size < gifLimit : imageUrls.size < imageLimit) {
      addPlacement(placement);
    }
    if (imageUrls.size >= imageLimit && gifKeys.size >= gifLimit) {
      break;
    }
  }

  return { drawKeys, imagePlacements, gifPlacements };
}

function trimFlowImageCache() {
  const flow = STATE.flow;
  const maxEntries = CONFIG.flowImageCacheMax;
  if (!flow || !maxEntries || flow.imageCache.size <= maxEntries) {
    return;
  }

  for (const [url, entry] of flow.imageCache) {
    if (flow.imageCache.size <= maxEntries) {
      break;
    }
    if (flow.activeImageUrls.has(url) || (!entry.loaded && !entry.failed)) {
      continue;
    }

    unloadImage(entry.image);
    flow.imageCache.delete(url);
  }
}

// Wrap text into at most maxLines lines fitting maxWidth with the current
// ctx.font. CJK characters break per glyph; overlong tokens are hard-broken.
// The last line gets an ellipsis when the text is truncated.
function wrapCanvasText(ctx, text, maxWidth, maxLines) {
  const source = String(text || "")
    .replace(/\s+/g, " ")
    .trim();
  if (!source || maxLines < 1 || maxWidth <= 0) {
    return [];
  }

  const tokens = source.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]|[^\s\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]+|\s/g) || [];
  const lines = [];
  let line = "";
  let truncated = false;

  function breakLongToken(token) {
    let rest = token;
    while (rest && ctx.measureText(rest).width > maxWidth) {
      if (lines.length >= maxLines) {
        truncated = true;
        return "";
      }
      let chunk = "";
      for (const char of rest) {
        if (chunk && ctx.measureText(chunk + char).width > maxWidth) {
          break;
        }
        chunk += char;
      }
      lines.push(chunk);
      rest = rest.slice(chunk.length);
    }
    return rest;
  }

  for (const token of tokens) {
    if (lines.length >= maxLines) {
      truncated = true;
      break;
    }

    const candidate = line + token;
    if (ctx.measureText(candidate).width <= maxWidth) {
      line = candidate;
      continue;
    }

    if (line.trim()) {
      lines.push(line.trimEnd());
    }
    line = breakLongToken(token.trimStart());
  }

  if (line.trim()) {
    if (lines.length < maxLines && !truncated) {
      lines.push(line.trimEnd());
    } else {
      truncated = true;
    }
  }

  if (truncated && lines.length > 0) {
    lines.length = Math.min(lines.length, maxLines);
    let last = lines[lines.length - 1];
    while (last && ctx.measureText(`${last}\u2026`).width > maxWidth) {
      last = last.slice(0, -1);
    }
    lines[lines.length - 1] = `${last}\u2026`;
  }

  return lines;
}

function getCachedFlowLines(block, kind, ctx, text, maxWidth, maxLines) {
  const cache = STATE.flow?.lineCache;
  const key = `${kind}:${block.id}:${maxWidth}:${maxLines}`;
  if (cache?.has(key)) {
    return cache.get(key);
  }

  const lines = wrapCanvasText(ctx, text, maxWidth, maxLines);
  cache?.set(key, lines);
  return lines;
}

// Mirrors the DOM channel-block style: small header label with a large,
// centered, wrapped title below it.
function drawFlowChannelBlock(ctx, block, theme, contentX, contentY, contentWidth, contentHeight) {
  const headerFontSize = 12;
  const headerLineHeight = headerFontSize + 4;
  const titleFontSize = CONFIG.flowChannelFontSize;
  const titleLineHeight = CONFIG.flowChannelLineHeight;
  const groupGap = 5;
  const centerX = contentX + contentWidth / 2;
  const style = getChannelBlockCanvasStyle(block, theme);

  ctx.fillStyle = style.text;
  ctx.textAlign = "center";

  ctx.font = `${titleFontSize}px ${FLOW_FONT_STACK}`;
  const maxTitleLines = Math.max(1, Math.floor((contentHeight - headerLineHeight - groupGap) / titleLineHeight));
  const titleLines = getCachedFlowLines(block, "channel", ctx, block.title || "Untitled Channel", contentWidth, maxTitleLines);

  const groupHeight = headerLineHeight + groupGap + titleLines.length * titleLineHeight;
  let cursorY = contentY + Math.max(0, (contentHeight - groupHeight) / 2);

  // Header: are.na glyph (13x8 like the DOM variant) + label, centered as
  // a group.
  ctx.font = `${headerFontSize}px ${FLOW_FONT_STACK}`;
  const glyph = getArenaGlyphPath2D();
  const glyphWidth = 13;
  const glyphHeight = 8;
  const glyphGap = 5;
  const labelWidth = ctx.measureText(style.label).width;

  if (glyph) {
    const groupStartX = centerX - (glyphWidth + glyphGap + labelWidth) / 2;
    ctx.save();
    ctx.translate(groupStartX, cursorY + (headerFontSize - glyphHeight) / 2);
    ctx.fill(glyph);
    ctx.restore();
    ctx.textAlign = "left";
    ctx.fillText(style.label, groupStartX + glyphWidth + glyphGap, cursorY);
    ctx.textAlign = "center";
  } else {
    ctx.fillText(style.label, centerX, cursorY);
  }
  cursorY += headerLineHeight + groupGap;

  ctx.font = `${titleFontSize}px ${FLOW_FONT_STACK}`;
  const titleOffset = (titleLineHeight - titleFontSize) / 2;
  titleLines.forEach((titleLine, index) => {
    ctx.fillText(titleLine, centerX, cursorY + index * titleLineHeight + titleOffset);
  });
}

// Placeholder while a block's image (or GIF overlay) is still loading.
function drawFlowLoadingLabel(ctx, theme, contentX, contentY, contentWidth, contentHeight) {
  ctx.fillStyle = theme.mutedColor;
  ctx.font = `${CONFIG.flowTextFontSize}px ${FLOW_FONT_STACK}`;
  ctx.textAlign = "center";
  ctx.fillText("Loading image...", contentX + contentWidth / 2, contentY + Math.max(0, contentHeight / 2 - CONFIG.flowTextFontSize / 2));
}

function drawFlowCanvasBlock(ctx, placement, theme, shadow) {
  const { item, x, y } = placement;
  const block = item.block;
  const width = item.width;
  const height = item.height;
  const padding = CONFIG.flowBlockPadding;
  const borderWidth = CONFIG.flowBorderWidth;
  const contentX = padding + borderWidth;
  const contentY = padding + borderWidth;
  const contentWidth = width - (padding + borderWidth) * 2;
  const contentHeight = height - (padding + borderWidth) * 2;

  ctx.save();
  ctx.translate(Math.round(x), Math.round(y));
  ctx.fillStyle = theme.blockBg;
  if (block.kind === "channel") {
    ctx.strokeStyle = getChannelBlockCanvasStyle(block, theme).border;
  } else {
    ctx.strokeStyle = theme.blockBorder;
  }
  ctx.lineWidth = borderWidth;
  ctx.beginPath();
  ctx.rect(borderWidth / 2, borderWidth / 2, width - borderWidth, height - borderWidth);
  // Same drop shadow as DOM blocks (--lok-shadow-card); shadow
  // params are device-space, so they arrive pre-scaled per render pass.
  // Only the card fill casts it, contents draw shadow-free.
  ctx.shadowColor = theme.shadow;
  ctx.shadowOffsetX = shadow.offset;
  ctx.shadowOffsetY = shadow.offset;
  ctx.shadowBlur = shadow.blur;
  ctx.fill();
  ctx.shadowColor = "transparent";
  ctx.shadowOffsetX = 0;
  ctx.shadowOffsetY = 0;
  ctx.shadowBlur = 0;
  ctx.stroke();

  // Everything inside the border is clipped so content can never bleed out.
  ctx.beginPath();
  ctx.rect(contentX, contentY, contentWidth, contentHeight);
  ctx.clip();
  ctx.textBaseline = "top";

  if (block.kind === "channel") {
    drawFlowChannelBlock(ctx, block, theme, contentX, contentY, contentWidth, contentHeight);
    ctx.restore();
    return;
  }

  const gifVersion = getFlowGifVersion(block);
  if (gifVersion) {
    const gifImage = STATE.flow?.gifVisible?.get(placement.key);
    if (!gifImage?._flowGifFailed) {
      if (!gifImage?._flowGifLoaded) {
        drawFlowLoadingLabel(ctx, theme, contentX, contentY, contentWidth, contentHeight);
      }
      ctx.restore();
      return;
    }
  }

  const imageEntry = gifVersion ? null : getFlowImage(block);
  if (imageEntry && !imageEntry.failed) {
    if (imageEntry.loaded) {
      const image = imageEntry.image;
      const scale = Math.min(contentWidth / image.naturalWidth, contentHeight / image.naturalHeight);
      const drawWidth = image.naturalWidth * scale;
      const drawHeight = image.naturalHeight * scale;
      ctx.drawImage(image, contentX + (contentWidth - drawWidth) / 2, contentY + (contentHeight - drawHeight) / 2, drawWidth, drawHeight);
    } else {
      drawFlowLoadingLabel(ctx, theme, contentX, contentY, contentWidth, contentHeight);
    }
    ctx.restore();
    return;
  }

  ctx.fillStyle = theme.textColor;
  ctx.font = `${CONFIG.flowTextFontSize}px ${FLOW_FONT_STACK}`;
  ctx.textAlign = "left";
  const lineHeight = CONFIG.flowTextLineHeight;
  const maxLines = Math.max(1, Math.floor(contentHeight / lineHeight));
  const lines = getCachedFlowLines(block, "text", ctx, getCanvasText(block), contentWidth, maxLines);
  const lineOffset = (lineHeight - CONFIG.flowTextFontSize) / 2;
  lines.forEach((textLine, index) => {
    ctx.fillText(textLine, contentX, contentY + index * lineHeight + lineOffset);
  });

  ctx.restore();
}

// The first index whose item fails `before` (items are sorted by y).
function lowerBound(items, before) {
  let low = 0;
  let high = items.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (before(items[mid])) low = mid + 1;
    else high = mid;
  }
  return low;
}

function getVisibleFlowPlacements(buffer) {
  const flow = STATE.flow;
  const { pattern } = flow;
  if (!pattern.hasItems) return [];

  // Placements are computed in world units; the canvas render pass scales
  // them by the zoom factor, so the visible world region grows as the
  // user zooms out.
  const zoom = flow.zoom || 1;
  const worldWidth = window.innerWidth / zoom;
  const worldHeight = getFlowViewportHeight() / zoom;
  const viewport = {
    left: -buffer,
    top: -buffer,
    right: worldWidth + buffer,
    bottom: worldHeight + buffer,
  };

  const minTileX = Math.floor((-flow.offsetX - buffer) / pattern.width) - 1;
  const maxTileX = Math.ceil((-flow.offsetX + worldWidth + buffer) / pattern.width) + 1;
  const placements = [];

  for (let tileX = minTileX; tileX <= maxTileX; tileX += 1) {
    pattern.columns.forEach((column) => {
      if (!column.items.length) {
        return;
      }

      const screenX = column.x + tileX * pattern.width + flow.offsetX;
      if (screenX + pattern.blockWidth < viewport.left || screenX > viewport.right) {
        return;
      }

      const minCycleY = Math.floor((-flow.offsetY - buffer) / column.height) - 1;
      const maxCycleY = Math.ceil((-flow.offsetY + worldHeight + buffer) / column.height) + 1;

      for (let cycleY = minCycleY; cycleY <= maxCycleY; cycleY += 1) {
        const localTop = viewport.top - flow.offsetY - cycleY * column.height;
        const localBottom = viewport.bottom - flow.offsetY - cycleY * column.height;
        const startIndex = lowerBound(column.items, (item) => item.y + item.height < localTop);
        const endIndex = lowerBound(column.items, (item) => item.y <= localBottom);

        for (let itemIndex = startIndex; itemIndex < endIndex; itemIndex += 1) {
          const item = column.items[itemIndex];
          const screenY = item.y + cycleY * column.height + flow.offsetY;

          if (screenY + item.height < viewport.top || screenY > viewport.bottom) {
            continue;
          }

          placements.push({ key: `${tileX}:${column.index}:${cycleY}:${item.key}`, item, x: screenX, y: screenY });
        }
      }
    });
  }

  return placements;
}

function renderFlowViewport() {
  const flow = STATE.flow;
  if (STATE.layoutMode !== "flow" || !flow?.ctx) return;

  resizeFlowCanvas();
  const zoom = flow.zoom || 1;
  const renderBuffer = (CONFIG.flowCanvasRenderBuffer || 0) / zoom;
  const placements = getVisibleFlowPlacements(renderBuffer);
  const mediaBuffer = Math.max(CONFIG.flowCanvasRenderBuffer || 0, CONFIG.flowMediaPreloadBuffer || 0) / zoom;
  const mediaPlacements = getVisibleFlowPlacements(mediaBuffer);
  const selectedMedia = selectFlowMediaPlacements(placements, mediaPlacements, zoom);
  const ctx = flow.ctx;
  const width = window.innerWidth;
  const height = getFlowViewportHeight();
  const theme = getFlowCanvasTheme();
  const dpr = window.devicePixelRatio || 1;
  // Canvas shadow params live in device space (unaffected by the transform),
  // so scale them once per pass to match the CSS 3px/5px block shadow.
  const shadow = { offset: 3 * dpr * zoom, blur: 5 * dpr * zoom };

  ctx.clearRect(0, 0, width, height);
  ctx.save();
  ctx.scale(zoom, zoom);
  flow.hitRegions = [];
  flow.activeImageUrls.clear();
  flow.drawImageUrls.clear();
  preloadFlowImages(selectedMedia.imagePlacements);
  syncFlowGifOverlays(selectedMedia.gifPlacements, selectedMedia.drawKeys);

  placements.forEach((placement) => {
    drawFlowCanvasBlock(ctx, placement, theme, shadow);
    flow.hitRegions.push({
      x: placement.x,
      y: placement.y,
      width: placement.item.width,
      height: placement.item.height,
      block: placement.item.block,
    });
  });

  ctx.restore();
  trimFlowImageCache();
}

function bindFlowGifImage(image, placement, version) {
  const block = placement.item.block;
  const token = `${placement.key}:${version.url}`;
  image._flowGifToken = token;
  image._flowGifSource = version.url;
  image._flowGifLoaded = false;
  image._flowGifFailed = false;
  image.style.visibility = "hidden";
  image.alt = block.imageVersions?.altText || block.title || "";

  image.onload = () => {
    if (image._flowGifToken !== token || !STATE.flow) {
      return;
    }
    image._flowGifLoaded = true;
    image.style.visibility = "visible";
    if (image.naturalWidth && image.naturalHeight) {
      updateFlowImageMeasurement(block, image.naturalWidth, image.naturalHeight);
    }
    if (image._flowGifDrawn) {
      requestFlowRender();
    }
  };
  image.onerror = () => {
    if (image._flowGifToken !== token || !STATE.flow) {
      return;
    }
    image._flowGifFailed = true;
    image.style.visibility = "hidden";
    if (image._flowGifDrawn) {
      requestFlowRender();
    }
  };
  image.src = version.url;
}

function acquireFlowGifImage(placement, version) {
  const flow = STATE.flow;
  const image = flow.gifPool.pop() || document.createElement("img");
  image.className = "flow-gif-image";
  image.draggable = false;
  bindFlowGifImage(image, placement, version);
  flow.gifLayer.appendChild(image);
  flow.gifVisible.set(placement.key, image);
  return image;
}

function releaseFlowGifImage(key, image) {
  const flow = STATE.flow;
  flow.gifVisible.delete(key);
  image._flowGifToken = null;
  image._flowGifDrawn = false;
  unloadImage(image);
  image.style.visibility = "hidden";
  image.style.transform = "translate3d(-10000px, -10000px, 0)";
  image.remove();
  flow.gifPool.push(image);
}

function positionFlowGifImage(image, placement, zoom) {
  const inset = CONFIG.flowBlockPadding + CONFIG.flowBorderWidth;
  const contentWidth = placement.item.width - inset * 2;
  const contentHeight = placement.item.height - inset * 2;
  const width = contentWidth * zoom;
  const height = contentHeight * zoom;
  if (image._flowGifWidth !== width || image._flowGifHeight !== height) {
    image._flowGifWidth = width;
    image._flowGifHeight = height;
    image.style.width = `${width}px`;
    image.style.height = `${height}px`;
  }
  image.style.transform = `translate3d(${(placement.x + inset) * zoom}px, ${(placement.y + inset) * zoom}px, 0)`;
}

function syncFlowGifOverlays(placements, drawKeys = new Set()) {
  const flow = STATE.flow;
  if (!flow?.gifLayer) {
    return;
  }

  const desiredKeys = new Set();
  const gifPlacements = [];
  placements.forEach((placement) => {
    const version = getFlowGifVersion(placement.item.block);
    if (version) {
      desiredKeys.add(placement.key);
      gifPlacements.push({ placement, version });
    }
  });

  flow.gifVisible.forEach((image, key) => {
    if (!desiredKeys.has(key)) {
      releaseFlowGifImage(key, image);
    }
  });

  gifPlacements.forEach(({ placement, version }) => {
    let image = flow.gifVisible.get(placement.key);
    if (!image) {
      image = acquireFlowGifImage(placement, version);
    } else if (image._flowGifSource !== version.url) {
      bindFlowGifImage(image, placement, version);
    }
    image._flowGifDrawn = drawKeys.has(placement.key);
    positionFlowGifImage(image, placement, flow.zoom || 1);
  });
}

function requestFlowRender() {
  if (!STATE.flow || STATE.flow.renderFrame) {
    return;
  }

  STATE.flow.renderFrame = requestAnimationFrame(() => {
    if (!STATE.flow) {
      return;
    }
    STATE.flow.renderFrame = null;
    renderFlowViewport();
  });
}

function flowOffsetStorageKey() {
  return `flowOffset:${STATE.channelSlugs[0]}`;
}

// Returns null when nothing was saved so callers can pick a smarter default.
function loadSavedFlowOffset() {
  try {
    const raw = prefGet(flowOffsetStorageKey());
    const parsed = raw ? JSON.parse(raw) : null;
    if (parsed && Number.isFinite(parsed.x) && Number.isFinite(parsed.y)) {
      const zoom = Number.isFinite(parsed.zoom) ? Math.min(CONFIG.flowZoomMax, Math.max(CONFIG.flowZoomMin, parsed.zoom)) : 1;
      return { x: parsed.x, y: parsed.y, zoom };
    }
  } catch (error) {
    // Ignore malformed storage entries
  }
  return null;
}

function scheduleFlowOffsetSave() {
  clearTimeout(STATE._flowOffsetSaveTimeout);
  STATE._flowOffsetSaveTimeout = setTimeout(() => {
    if (!STATE.flow) {
      return;
    }
    prefSet(
      flowOffsetStorageKey(),
      JSON.stringify({
        x: STATE.flow.offsetX,
        y: STATE.flow.offsetY,
        zoom: STATE.flow.zoom,
      }),
    );
    syncViewUrl();
  }, 300);
}

function moveFlowViewport(deltaX, deltaY) {
  if (!STATE.flow) {
    return;
  }

  // Pointer deltas are screen pixels; offsets live in world units.
  const zoom = STATE.flow.zoom || 1;
  STATE.flow.offsetX -= deltaX / zoom;
  STATE.flow.offsetY -= deltaY / zoom;
  scheduleFlowOffsetSave();
  requestFlowRender();
}

// Zoom around a screen point, keeping the world point under it fixed.
function setFlowZoom(newZoom, clientX, clientY) {
  const flow = STATE.flow;
  if (!flow) {
    return;
  }

  const zoom = Math.min(CONFIG.flowZoomMax, Math.max(CONFIG.flowZoomMin, newZoom));
  if (zoom === flow.zoom) {
    return;
  }

  const screenX = clientX;
  const screenY = clientY - getHeaderHeight();
  flow.offsetX += screenX / zoom - screenX / flow.zoom;
  flow.offsetY += screenY / zoom - screenY / flow.zoom;
  flow.zoom = zoom;
  scheduleFlowOffsetSave();
  requestFlowRender();
}

function handleFlowWheel(event) {
  if (STATE.layoutMode !== "flow") {
    return;
  }

  event.preventDefault();

  let dx = event.deltaX;
  let dy = event.deltaY;

  // Trackpad pinches arrive as ctrl+wheel; cmd/ctrl/alt+scroll zooms too.
  if (event.ctrlKey || event.metaKey || event.altKey) {
    const factor = Math.exp(-dy * 0.002);
    setFlowZoom((STATE.flow?.zoom || 1) * factor, event.clientX, event.clientY);
    return;
  }

  if (event.shiftKey) {
    // Swap deltaX and deltaY if the scrolling is primarily vertical
    if (Math.abs(dy) > Math.abs(dx)) {
      dx = dy;
      dy = 0;
    }
  }

  moveFlowViewport(dx, dy);
}

function handleFlowPointerDown(event) {
  if (STATE.layoutMode !== "flow") {
    return;
  }

  const ignoredSelectors = "#header-bar, .detail-view, .modal-dialog, #app-toast";
  if (event.target.closest(ignoredSelectors)) {
    return;
  }

  const flow = STATE.flow;

  // Track touch pointers for two-finger pinch zoom.
  if (event.pointerType === "touch") {
    flow.activePointers.set(event.pointerId, {
      x: event.clientX,
      y: event.clientY,
    });
    if (flow.activePointers.size === 2) {
      const points = Array.from(flow.activePointers.values());
      flow.pinch = {
        startDistance: Math.hypot(points[0].x - points[1].x, points[0].y - points[1].y),
        startZoom: flow.zoom,
        lastMidX: (points[0].x + points[1].x) / 2,
        lastMidY: (points[0].y + points[1].y) / 2,
      };
      flow.isDragging = false;
      flow.dragPointerId = null;
      document.body.classList.remove("flow-dragging");
      return;
    }
  }

  // Accept touch, left click (button 0), and middle click (button 1)
  if (event.pointerType !== "touch" && event.button !== 0 && event.button !== 1) {
    return;
  }

  // Prevent default middle-click scroll behavior
  if (event.button === 1) {
    event.preventDefault();
  }

  flow.isDragging = true;
  flow.dragPointerId = event.pointerId;
  flow.dragMoved = 0;
  flow.lastPointerX = event.clientX;
  flow.lastPointerY = event.clientY;
  document.body.classList.add("flow-dragging");

  if (event.target.setPointerCapture) {
    event.target.setPointerCapture(event.pointerId);
  }
}

function handleFlowPointerMove(event) {
  const flow = STATE.flow;
  if (!flow) {
    return;
  }

  // Two-finger pinch: zoom around the midpoint and pan with it.
  if (flow.pinch && flow.activePointers.has(event.pointerId)) {
    flow.activePointers.set(event.pointerId, {
      x: event.clientX,
      y: event.clientY,
    });
    if (flow.activePointers.size >= 2) {
      const points = Array.from(flow.activePointers.values());
      const distance = Math.hypot(points[0].x - points[1].x, points[0].y - points[1].y);
      const midX = (points[0].x + points[1].x) / 2;
      const midY = (points[0].y + points[1].y) / 2;

      if (flow.pinch.startDistance > 0) {
        setFlowZoom(flow.pinch.startZoom * (distance / flow.pinch.startDistance), midX, midY);
      }
      moveFlowViewport(flow.pinch.lastMidX - midX, flow.pinch.lastMidY - midY);
      flow.pinch.lastMidX = midX;
      flow.pinch.lastMidY = midY;
      return;
    }
  }

  if (!flow.isDragging || flow.dragPointerId !== event.pointerId) {
    return;
  }

  const deltaX = event.clientX - flow.lastPointerX;
  const deltaY = event.clientY - flow.lastPointerY;
  flow.lastPointerX = event.clientX;
  flow.lastPointerY = event.clientY;
  flow.dragMoved += Math.abs(deltaX) + Math.abs(deltaY);
  moveFlowViewport(-deltaX, -deltaY);
}

function endFlowPointerDrag(event) {
  const flow = STATE.flow;
  if (!flow) {
    return;
  }

  if (flow.activePointers.has(event.pointerId)) {
    flow.activePointers.delete(event.pointerId);
    if (flow.activePointers.size < 2 && flow.pinch) {
      flow.pinch = null;
      flow.lastTapTime = 0; // a pinch is never a tap
    }
  }

  if (!flow.isDragging || flow.dragPointerId !== event.pointerId) {
    return;
  }

  flow.isDragging = false;
  flow.dragPointerId = null;
  document.body.classList.remove("flow-dragging");
}

function getFlowCanvasBlockAt(clientX, clientY) {
  if (!STATE.flow?.hitRegions) {
    return null;
  }

  // Hit regions live in world units; convert the screen point.
  const zoom = STATE.flow.zoom || 1;
  const x = clientX / zoom;
  const y = (clientY - getHeaderHeight()) / zoom;
  for (let index = STATE.flow.hitRegions.length - 1; index >= 0; index -= 1) {
    const region = STATE.flow.hitRegions[index];
    if (x >= region.x && x <= region.x + region.width && y >= region.y && y <= region.y + region.height) {
      return region.block;
    }
  }

  return null;
}

function handleFlowCanvasDoubleClick(event) {
  const block = getFlowCanvasBlockAt(event.clientX, event.clientY);
  if (!block) {
    return;
  }

  showDetailView({ currentTarget: detailTargetFor(block) });
}

// Browsers don't reliably synthesize dblclick on a touch-action:none canvas,
// so detect double-taps manually for touch pointers.
function handleFlowCanvasPointerUp(event) {
  if (event.pointerType !== "touch" || !STATE.flow) {
    return;
  }

  const flow = STATE.flow;
  if (flow.dragMoved > 10) {
    flow.lastTapTime = 0;
    return;
  }

  const now = Date.now();
  const isDoubleTap = now - (flow.lastTapTime || 0) < CONFIG.doubleClickDelay && Math.hypot(event.clientX - flow.lastTapX, event.clientY - flow.lastTapY) < 30;

  if (isDoubleTap) {
    flow.lastTapTime = 0;
    handleFlowCanvasDoubleClick(event);
  } else {
    flow.lastTapTime = now;
    flow.lastTapX = event.clientX;
    flow.lastTapY = event.clientY;
  }
}

// With no saved viewport, start centered on the newest block (the last one
// in position order), consistent with canvas mode, where the newest block sits
// on top of the pile.
function centerFlowOnNewestBlock(flow) {
  let newest = null;
  let newestColumn = null;

  flow.pattern.columns.forEach((column) => {
    column.items.forEach((item) => {
      if (!newest || item.blockIndex > newest.blockIndex) {
        newest = item;
        newestColumn = column;
      }
    });
  });

  if (!newest) {
    return;
  }

  const zoom = flow.zoom || 1;
  const worldWidth = window.innerWidth / zoom;
  const worldHeight = getFlowViewportHeight() / zoom;
  flow.offsetX = worldWidth / 2 - (newestColumn.x + newest.width / 2);
  flow.offsetY = worldHeight / 2 - (newest.y + newest.height / 2);
}

function enterFlowMode() {
  if (!STATE.allFetchedBlocks.length) {
    return;
  }

  stopBlockLoading();
  clearRenderedBlocks();

  document.body.classList.add("flow-mode");

  const canvas = ensureFlowLayer("canvas", "flow-canvas");
  const gifLayer = ensureFlowLayer("div", "flow-gif-layer");
  const savedOffset = loadSavedFlowOffset();

  STATE.flow = {
    offsetX: savedOffset?.x ?? 0,
    offsetY: savedOffset?.y ?? 0,
    zoom: savedOffset?.zoom ?? 1,
    pattern: buildFlowPattern(),
    canvas,
    ctx: canvas.getContext("2d", { alpha: true }),
    gifLayer,
    gifVisible: new Map(),
    gifPool: [],
    imageCache: new Map(),
    activeImageUrls: new Set(),
    drawImageUrls: new Set(),
    textCache: new Map(),
    lineCache: new Map(),
    theme: null,
    hitRegions: [],
    isDragging: false,
    dragPointerId: null,
    dragMoved: 0,
    lastPointerX: 0,
    lastPointerY: 0,
    lastTapTime: 0,
    lastTapX: 0,
    lastTapY: 0,
    activePointers: new Map(),
    pinch: null,
    renderFrame: null,
  };

  if (!savedOffset) {
    centerFlowOnNewestBlock(STATE.flow);
  }

  resizeFlowCanvas();
  canvas.addEventListener("wheel", handleFlowWheel, { passive: false });
  canvas.addEventListener("dblclick", handleFlowCanvasDoubleClick);
  canvas.addEventListener("pointerup", handleFlowCanvasPointerUp);
  document.addEventListener("pointerdown", handleFlowPointerDown);
  document.addEventListener("pointermove", handleFlowPointerMove);
  document.addEventListener("pointerup", endFlowPointerDrag);
  document.addEventListener("pointercancel", endFlowPointerDrag);

  renderFlowViewport();
}

function exitFlowMode(renderBlocksAfter = true) {
  if (!STATE.flow) {
    document.body.classList.remove("flow-mode", "flow-dragging");
    return;
  }

  if (STATE.flow.renderFrame) {
    cancelAnimationFrame(STATE.flow.renderFrame);
  }

  if (STATE.flow.canvas) {
    STATE.flow.canvas.removeEventListener("wheel", handleFlowWheel);
    STATE.flow.canvas.removeEventListener("dblclick", handleFlowCanvasDoubleClick);
    STATE.flow.canvas.removeEventListener("pointerup", handleFlowCanvasPointerUp);
  }
  document.removeEventListener("pointerdown", handleFlowPointerDown);
  document.removeEventListener("pointermove", handleFlowPointerMove);
  document.removeEventListener("pointerup", endFlowPointerDrag);
  document.removeEventListener("pointercancel", endFlowPointerDrag);
  clearFlowGifInstances();
  document.getElementById("flow-gif-layer")?.remove();
  document.getElementById("flow-canvas")?.remove();
  STATE.flow = null;
  document.body.classList.remove("flow-mode", "flow-dragging");

  if (renderBlocksAfter) {
    renderInitialBlocksForCurrentChannel();
  }
}

// Put the loaded channel back on the canvas (cache hit, leaving flow): up
// to the block limit at once on desktop, streamed on phones.
function renderInitialBlocksForCurrentChannel() {
  clearRenderedBlocks();
  stopBlockLoading();
  const count = isMobileDevice() ? CONFIG.blocksPerLoad : CONFIG.maxBlocks;
  const keys = STATE.cachedBlockOrder.slice(0, count);
  keys.forEach((key) => placeBlock(STATE.blockById.get(key)));
  STATE.currentlyDisplayedBlocks = keys.length;
  if (keys.length < STATE.cachedBlockOrder.length && isMobileDevice()) startBlockLoading();
}

// Reset the transient layout state when switching channels. The persisted
// mode is re-applied by applySavedLayoutMode() once the new channel renders,
// so skip re-rendering the old channel's blocks here.
function resetTileButton() {
  if (STATE.layoutMode === "file") {
    exitPanesMode();
  } else if (STATE.layoutMode === "flow") {
    exitFlowMode(false);
  }
  STATE.layoutMode = "canvas";
  setLayoutButtonText(getSavedLayoutMode());
}

async function showCurrentChannelDetail() {
  const slug = STATE.channelSlugs[0];
  if (!slug) return;

  if (slug.startsWith("@")) {
    closeAllDetailViews();
    await showUserDetail(slug.slice(1));
    return;
  }

  if (slug.startsWith("!")) {
    // Special views (feed) have no channel behind them.
    showToast({
      message: "This is your feed, no channel info here",
      seconds: 3,
    });
    return;
  }

  closeAllDetailViews();

  await showChannelDetailBySlug(slug, {
    arenaUrl: `https://www.are.na/channel/${slug}`,
  });
}

// More button functionality
const moreButton = document.getElementById("more-button");
const moreMenu = document.getElementById("more-menu");
const moreTileButton = document.getElementById("more-tile-button");
const moreThemeButton = document.getElementById("more-theme-button");
document.getElementById("more-actions-button")?.prepend(lokIcon("more"));

// Toggle more menu only when clicking the more button
moreButton.addEventListener("click", (e) => {
  e.stopPropagation();
  closePickMenus();
  moreMenu.classList.toggle("show");
});

// Link more menu buttons to original buttons' functionality
moreTileButton.addEventListener("click", () => {
  toggleLayoutModeMenu(moreButton);
  moreMenu.classList.remove("show");
});

moreThemeButton.addEventListener("click", () => {
  togglePickMenu("theme-menu", moreButton);
  moreMenu.classList.remove("show");
});

// Function to update theme colors for browsers and PWAs status bars and title bars
function updatePWAThemeColors(theme) {
  const isDark = theme === "dark" || (theme === "system" && window.matchMedia("(prefers-color-scheme: dark)").matches);

  // Header color in the theme-color meta tag (Chrome, Firefox, and others)
  document.getElementById("theme-color-meta")?.setAttribute("content", getComputedStyle(document.getElementById("header-bar")).backgroundColor);

  // iOS status bar style (Safari and PWA mode)
  document.getElementById("ios-status-bar-meta")?.setAttribute("content", isDark ? "black-translucent" : "default");

  // Force a refresh for Safari on iOS in some cases
  // This helps ensure the color changes apply immediately in regular browser mode
  if (navigator.userAgent.match(/iPhone|iPad|iPod/i)) {
    // Create a small style update to force a repaint
    const dummyStyle = document.createElement("style");
    dummyStyle.textContent = "/* */";
    document.head.appendChild(dummyStyle);
    setTimeout(() => {
      document.head.removeChild(dummyStyle);
    }, 10);
  }
}

// Initialize theme colors when page loads
document.addEventListener("DOMContentLoaded", () => {
  const savedTheme = localStorage.getItem("theme") || "system";
  updatePWAThemeColors(savedTheme);

  // Also listen for system color scheme changes
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
    const currentTheme = document.documentElement.getAttribute("data-theme");
    if (currentTheme === "system") {
      updatePWAThemeColors("system");
      redrawFlowTheme();
    }
  });
});
