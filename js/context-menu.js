// Right-click menu for the canvas and flow views. File mode has its
// own pane-aware menu in panes.js; both use the same menu element (openMenu),
// dialogs (paneDialog) and edit/channel flows from there.

const VIEW_MENU_IGNORE =
  "#header-bar, .detail-view, .modal-dialog, #app-toast, #pane-workspace, .pane-menu, " +
  ".file-dropdown-menu, #layout-mode-menu, input, textarea, select, a[href], [contenteditable='true']";

function viewSlug() {
  return STATE.channelSlugs?.[0] || null;
}

// The open channel, when the view shows one (not a user page or the feed).
function viewChannel() {
  const info = STATE.currentChannelInfo;
  return info?.kind === "channel" && info.id != null ? info : null;
}

function reloadView() {
  const slug = viewSlug();
  if (slug) router.navigate(slug, false, true);
}

// A target showDetailView() accepts for a block that has no DOM element
// (flow mode draws on a canvas).
function detailTargetFor(block) {
  return { dataset: { blockId: canvasKey(block) }, style: { display: "" } };
}

function findViewBlock(event) {
  if (STATE.layoutMode === "flow" && event.target.id === "flow-canvas") {
    const block = getFlowCanvasBlockAt(event.clientX, event.clientY);
    return block ? { block, element: detailTargetFor(block) } : null;
  }
  const element = event.target.closest("[data-block-id]");
  if (!element) return null;
  const block = STATE.blockById.get(element.dataset.blockId);
  return block ? { block, element } : null;
}

function isViewBackground(target) {
  return target === document.body
    || target === document.documentElement
    || target.id === "flow-canvas";
}

function handleViewContextMenu(event) {
  if (STATE.layoutMode === "file" || event.defaultPrevented) return;
  if (event.target.closest(VIEW_MENU_IGNORE)) return;
  if (!viewSlug()) return;

  const hit = findViewBlock(event);
  if (hit) {
    event.preventDefault();
    openMenu(viewBlockMenu(hit.block, hit.element), event.clientX, event.clientY);
    return;
  }
  if (isViewBackground(event.target)) {
    event.preventDefault();
    openMenu(viewBackgroundMenu(), event.clientX, event.clientY);
  }
}

function viewBlockMenu(block, element) {
  const channel = viewChannel();
  const isChannel = block.kind === "channel";
  const inChannel = Boolean(channel && block.connection?.id != null);
  return [
    isChannel
      ? { label: "open channel", detail: false, action: () => router.navigate(block.slug, true) }
      : { label: "open details", detail: false, action: () => showDetailView({ currentTarget: element }) },
    { label: "edit…", disabled: !canEditItem(block), action: () => editViewBlock(block) },
    "-",
    // The writes are File mode's (panes.js); they drop a moved or removed
    // block from this view and reload it after a failure.
    ...transferMenuEntries([block], { source: channel, canChange: inChannel, remove: () => removeFromChannel([block], channel) }),
    "-",
    ...linkMenuEntries(block),
  ];
}

// Shared by the canvas and File mode item menus. The detail view has its
// own "+ Connect..." button.
function transferMenuEntries(items, { source, canChange, remove }) {
  const count = items.length === 1 ? "" : `${items.length} `;
  return [
    { label: `connect ${count}to channel…`, detail: false, action: () => pickAndTransfer(items, { source, move: false }) },
    { label: `move ${count}to channel…`, disabled: !canChange, action: () => pickAndTransfer(items, { source, move: true }) },
    { label: `remove ${count}from channel`, danger: true, disabled: !canChange, action: remove },
  ];
}

// `item` is null when several are selected.
function linkMenuEntries(item) {
  const url = item?.arenaUrl;
  return [
    { label: "view on are.na", detail: false, disabled: !url, action: () => window.open(url, "_blank", "noopener") },
    { label: "copy link", keepsDetail: true, disabled: !url, action: () => navigator.clipboard?.writeText(url).then(() => showToast({ message: "Link copied", seconds: 2 })) },
  ];
}

function viewBackgroundMenu() {
  const channel = viewChannel();
  const loggedIn = signedIn();
  const canAdd = Boolean(channel) && channel.can?.add_to !== false;
  const arrange = STATE.layoutMode === "canvas"
    ? [{ label: "tidy up", action: tidyUpCanvas }, { label: "shuffle", action: shuffleCanvas }, "-"]
    : [];
  return [
    ...arrange,
    { label: "add text or link…", disabled: !canAdd, action: () => addToViewFlow(channel) },
    { label: "upload files…", disabled: !canAdd, action: () => uploadToViewFlow(channel) },
    "-",
    { label: "new channel…", action: () => createChannelFlow(null, { onCreated: (created) => router.navigate(created.slug, true) }) },
    {
      label: "edit channel…",
      disabled: !channel || !loggedIn || channel.can?.update === false,
      action: () => editViewChannel(channel),
    },
    "-",
    { label: "refresh", action: reloadView },
    {
      label: "open on are.na",
      disabled: !channel?.arenaUrl,
      action: () => window.open(channel.arenaUrl, "_blank", "noopener"),
    },
    { label: "open in file view", action: () => setLayoutMode("file") },
  ];
}

// --- Keeping the open view in step with a change ------------------------------

function rerenderViewBlock(block) {
  if (STATE.layoutMode === "flow") {
    rebuildFlowView();
  } else {
    document.querySelectorAll(`.block[data-block-id="${CSS.escape(canvasKey(block))}"]`)
      .forEach((element) => bindBlockElement(element, block));
  }
}

function dropBlockFromView(block) {
  const id = canvasKey(block);
  STATE.allFetchedBlocks = STATE.allFetchedBlocks.filter((entry) => canvasKey(entry) !== id);
  STATE.blockById.delete(id);
  forgetInOrder(id);
  const channel = viewChannel();
  if (Number.isFinite(channel?.counts?.contents)) channel.counts.contents -= 1;
  updateChannelInputDisplay();
  if (STATE.layoutMode === "flow") {
    rebuildFlowView();
  } else {
    document.querySelectorAll(`.block[data-block-id="${CSS.escape(id)}"]`).forEach(removeBlockElement);
  }
}

// Flow lays blocks out as one pattern, so a removal re-runs the layout.
function rebuildFlowView() {
  if (STATE.layoutMode !== "flow" || !STATE.flow) return;
  exitFlowMode(false);
  enterFlowMode();
}

// --- Actions -------------------------------------------------------------------

// The edit flows save through applyBlockEverywhere / applyChannelUpdate,
// which merge the fields into STATE and redraw the card (and do the same on
// undo and redo), so there's nothing left to do here.
function editViewBlock(block) {
  return block.kind === "channel" ? editChannelFlow(null, block) : editItemFlow(block);
}

function editViewChannel(channel) {
  return editChannelFlow(null, channel);
}

async function addToViewFlow(channel) {
  if (!channel || !requireWriteAccess() || refuseIfCantAddTo(channel)) return;
  const value = await askBlockValue(channel);
  if (!value) return;
  try {
    await addBlockToChannel(channel, value);
    reloadView();
  } catch (error) {
    showToast({ message: paneErrorMessage(error, "Add"), seconds: 6 });
  }
}

function uploadToViewFlow(channel) {
  if (!channel || !requireWriteAccess() || refuseIfCantAddTo(channel)) return;
  pickFiles((files) => uploadFilesToView(channel, files));
}

// Progress shows in a toast instead of placeholder cards; the view reloads
// once at the end.
async function uploadFilesToView(channel, fileList) {
  const files = fileList.filter((file) => file.size > 0);
  if (!files.length) return;
  const name = files.length === 1 ? files[0].name : `${files.length} files`;
  const progress = new Array(files.length).fill(0);
  const report = () => {
    const percent = Math.round((progress.reduce((sum, value) => sum + value, 0) / files.length) * 100);
    showToast({ message: `Uploading ${name}… ${percent}%`, seconds: 600 });
  };
  const summary = ({ added, total, failures }) => (failures.length
    ? `Added ${added} of ${total}. ${failures[0]}`
    : `Added ${added} ${added === 1 ? "file" : "files"}`);
  report();
  const result = await uploadFilesToChannel(channel, files, {
    progress: (index, fraction) => {
      progress[index] = fraction * 0.9;
      report();
    },
    created: (index) => {
      progress[index] = 1;
      report();
    },
    failed: (index) => {
      progress[index] = 1;
    },
    message: summary,
  });
  if (result.added) reloadView();
  else showToast({ message: summary(result), seconds: 8 });
}

document.addEventListener("contextmenu", handleViewContextMenu);
document.addEventListener("pointerdown", (event) => {
  if (STATE.layoutMode !== "file" && !event.target.closest(".pane-menu")) closePaneMenu();
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && document.querySelector(".pane-menu") && STATE.layoutMode !== "file") {
    closePaneMenu();
  }
});

// --- Touch: press and hold = right-click ----------------------------------------
// Android Chrome already turns a long-press into a contextmenu event; iOS
// Safari doesn't, so a held, still finger fires one here. Moving the finger
// (dragging, scrolling) cancels it, and the lift that ends it isn't a tap.

const LONG_PRESS_MS = 500;
// Like the right-click ignore list, but File panes count, except their
// headers (holding the move handle starts a pane drag).
const LONG_PRESS_IGNORE = `${VIEW_MENU_IGNORE.replace("#pane-workspace, ", "")}, .pane-header, #more-menu`;
const LONG_PRESS_SLOP = 10;
const longPress = { timer: null, pointerId: null, x: 0, y: 0, target: null, firedAt: 0, released: false, swallowClick: false };

function cancelLongPress() {
  clearTimeout(longPress.timer);
  longPress.timer = null;
  longPress.pointerId = null;
}

// For tap handlers: true once for the lift that ended a long-press.
function consumeLongPressRelease() {
  if (Date.now() - longPress.firedAt < 1500 && !longPress.released) {
    longPress.released = true;
    return true;
  }
  return false;
}

document.addEventListener("pointerdown", (event) => {
  // A new touch: the click that ended an earlier long-press is gone by now.
  longPress.swallowClick = false;
  if (event.pointerType === "mouse" || !event.isPrimary) return;
  cancelLongPress();
  if (event.target.closest(LONG_PRESS_IGNORE)) return;
  longPress.pointerId = event.pointerId;
  longPress.x = event.clientX;
  longPress.y = event.clientY;
  longPress.target = event.target;
  longPress.timer = setTimeout(() => {
    longPress.timer = null;
    longPress.firedAt = Date.now();
    longPress.released = false;
    longPress.swallowClick = true;
    // A drag or pan that started with this press must not carry on.
    endDomDrag();
    if (STATE.layoutMode === "file") cancelDrag();
    navigator.vibrate?.(8);
    longPress.target.dispatchEvent(new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      view: window,
      clientX: longPress.x,
      clientY: longPress.y,
    }));
  }, LONG_PRESS_MS);
}, true);

document.addEventListener("pointermove", (event) => {
  if (event.pointerId !== longPress.pointerId || !longPress.timer) return;
  if (Math.hypot(event.clientX - longPress.x, event.clientY - longPress.y) > LONG_PRESS_SLOP) cancelLongPress();
}, true);
["pointerup", "pointercancel"].forEach((type) => {
  document.addEventListener(type, (event) => {
    if (event.pointerId === longPress.pointerId) cancelLongPress();
  }, true);
});
window.addEventListener("scroll", cancelLongPress, true);

// The browser's own long-press menu (Android) arrives as a trusted event while
// our timer runs: let it through and drop ours.
document.addEventListener("contextmenu", (event) => {
  if (event.isTrusted && longPress.timer) {
    cancelLongPress();
    longPress.firedAt = Date.now();
    longPress.released = false;
    longPress.swallowClick = true;
  }
}, true);

// The lift that ends a long-press can arrive as a click at the same spot,
// which is now on the menu that just opened under the finger. Swallow that
// one click, wherever it lands; the next real tap clears the flag first.
document.addEventListener("click", (event) => {
  if (!longPress.swallowClick) return;
  longPress.swallowClick = false;
  event.preventDefault();
  event.stopPropagation();
}, true);

// --- The same actions as buttons in a block's details ----------------------------
// Right-click and long-press are hidden gestures; the detail view shows the
// actions for the block it was opened from (canvas, flow or a File pane).

function recordDetailSource(element, blockId) {
  STATE.detailSource = { element, blockId: String(blockId) };
}

function detailMenuFor(item) {
  const source = STATE.detailSource;
  if (!source || source.blockId !== canvasKey(item)) return null;
  const block = STATE.blockById.get(source.blockId) || item;
  const paneElement = source.element?.closest?.(".pane");
  if (paneElement && STATE.layoutMode === "file") {
    const pane = getPane(paneElement.dataset.paneId);
    return pane ? paneItemMenu(pane, source.element) : null;
  }
  return viewBlockMenu(block, source.element);
}

// Skipped: opening (you're already in the details), connect (the detail view
// has its own "+ Connect..."), and the are.na link (the ✶✶ logo).
// Menu entries say for themselves whether they belong in the detail view
// (detail: false) and whether it stays open after (keepsDetail), so renaming
// a label can't change which buttons appear.
function appendDetailActions(container, item) {
  if (IS_EMBED) return;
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

// --- Mobile ·· menu: the empty-space actions ------------------------------------

// The menu drops down from the ·· button (the "actions" row itself is gone
// once the ·· menu closes), right-aligned like the ·· menu.
document.getElementById("more-actions-button")?.addEventListener("click", (event) => {
  event.stopPropagation();
  document.getElementById("more-menu")?.classList.remove("show");
  const anchor = document.getElementById("more-button");
  if (STATE.layoutMode === "file") {
    const pane = focusedPane();
    if (pane) openPaneMenu(pane, anchor);
    return;
  }
  if (!viewSlug()) return;
  openMenu(viewBackgroundMenu(), window.innerWidth, anchor.getBoundingClientRect().bottom + 4);
});
