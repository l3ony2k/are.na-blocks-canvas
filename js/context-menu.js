// Right-click menu for the canvas views (mix, tile, flow). File mode has its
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
  return { dataset: { blockId: String(block.id) }, style: { display: "" } };
}

function findViewBlock(event) {
  if (STATE.layoutMode === "flow" && event.target.id === "flow-canvas") {
    const block = typeof getFlowCanvasBlockAt === "function"
      ? getFlowCanvasBlockAt(event.clientX, event.clientY)
      : null;
    return block ? { block, element: detailTargetFor(block) } : null;
  }
  const element = event.target.closest("[data-block-id]");
  if (!element) return null;
  const block = STATE.blockById.get(String(element.dataset.blockId));
  return block ? { block, element } : null;
}

function isViewBackground(target) {
  return target === document.body
    || target === document.documentElement
    || target.id === "flow-canvas"
    || target.id === "flow-surface";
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
      ? { label: "open channel", action: () => router.navigate(block.slug, true) }
      : { label: "open details", action: () => showDetailView({ currentTarget: element }) },
    { label: "edit…", disabled: !canEditItem(block), action: () => editViewBlock(block) },
    "-",
    { label: "connect to channel…", action: () => connectViewBlockFlow(block, { move: false }) },
    { label: "move to channel…", disabled: !inChannel, action: () => connectViewBlockFlow(block, { move: true }) },
    { label: "remove from channel", danger: true, disabled: !inChannel, action: () => removeViewBlock(block) },
    "-",
    { label: "view on are.na", disabled: !block.arenaUrl, action: () => window.open(block.arenaUrl, "_blank", "noopener") },
    {
      label: "copy link",
      disabled: !block.arenaUrl,
      action: () => navigator.clipboard?.writeText(block.arenaUrl).then(() => showToast({ message: "Link copied", seconds: 2 })),
    },
  ];
}

function viewBackgroundMenu() {
  const channel = viewChannel();
  const loggedIn = typeof isLoggedIn === "function" && isLoggedIn();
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
    document.querySelectorAll(`.block[data-block-id="${CSS.escape(String(block.id))}"]:not([data-flow-instance])`)
      .forEach((element) => bindBlockElement(element, block));
  }
}

function dropBlockFromView(block) {
  const id = String(block.id);
  STATE.allFetchedBlocks = STATE.allFetchedBlocks.filter((entry) => String(entry.id) !== id);
  const channel = viewChannel();
  if (Number.isFinite(channel?.counts?.contents)) channel.counts.contents -= 1;
  if (typeof updateChannelInputDisplay === "function") updateChannelInputDisplay();
  if (STATE.layoutMode === "flow") {
    rebuildFlowView();
  } else {
    document.querySelectorAll(`.block[data-block-id="${CSS.escape(id)}"]:not([data-flow-instance])`).forEach((element) => {
      element._imageObserver?.disconnect();
      element.remove();
    });
    STATE.visibleBlockIds?.delete(id);
  }
}

// Flow lays blocks out as one pattern, so a removal re-runs the layout.
function rebuildFlowView() {
  if (STATE.layoutMode !== "flow" || !STATE.flow) return;
  exitFlowMode(false);
  enterFlowMode();
}

// --- Actions -------------------------------------------------------------------

async function editViewBlock(block) {
  if (block.kind === "channel") {
    const updated = await editChannelFlow(null, block);
    if (updated) {
      Object.assign(block, updated);
      rerenderViewBlock(block);
    }
    return;
  }
  // editItemFlow merges the saved fields into STATE.blockById's object, which
  // is the one every view renders from.
  const updated = await editItemFlow(block);
  if (updated) rerenderViewBlock(block);
}

async function editViewChannel(channel) {
  const updated = await editChannelFlow(null, channel);
  if (!updated) return;
  STATE.currentChannelInfo = { ...channel, ...updated };
  if (typeof updateChannelInputDisplay === "function") updateChannelInputDisplay();
}

async function removeViewBlock(block) {
  if (!requireWriteAccess()) return;
  const channel = viewChannel();
  if (!channel || block.connection?.id == null) return;
  if (!(await confirmRemoval([block], channel))) return;
  const entry = beginHistoryEntry(`removed "${getFileTitle(block)}" from "${channel.title || "channel"}"`);
  const facts = [connectionFact(block, channel)];
  dropBlockFromView(block);
  markSlugDirty(channel.slug);
  try {
    await disconnectFacts(facts);
  } catch (error) {
    entry.abort();
    showToast({ message: paneErrorMessage(error, "Remove"), seconds: 6 });
    reloadView();
    return;
  }
  entry.commit({ ...removalSteps(facts), message: `Removed from "${channel.title || "channel"}"` });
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
  if (slug.startsWith("@") || slug.startsWith("!")) {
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

// Connect (copy) a block to another channel, or move it there (connect, then
// disconnect from the open channel).
async function connectViewBlockFlow(block, { move }) {
  if (!requireWriteAccess()) return;
  const source = viewChannel();
  const target = await pickChannelDialog({
    title: move ? "Move to channel" : "Connect to channel",
    note: move
      ? `Adds "${getFileTitle(block)}" to the channel you pick and removes it from "${source?.title || "this channel"}".`
      : `Adds "${getFileTitle(block)}" to the channel you pick. It stays here too.`,
    submitLabel: move ? "move" : "connect",
  });
  if (!target) return;
  if (source && String(target.id) === String(source.id)) {
    showToast({ message: "It's already in this channel", seconds: 3 });
    return;
  }

  // The channel picker named the block and both channels, so it is the
  // confirmation for a move too.
  const verb = move ? "moved" : "connected";
  const entry = beginHistoryEntry(`${verb} "${getFileTitle(block)}" to "${target.title}"`);
  const targetFacts = [];
  const sourceFacts = move && source ? [connectionFact(block, source)] : [];
  try {
    const created = await arenaAPI.createConnection(block.id, target.id, connectableType(block));
    targetFacts.push(connectionFact(block, target, { id: created.id, position: null }));
    markSlugDirty(target.slug);
  } catch (error) {
    entry.abort();
    showToast({ message: paneErrorMessage(error, move ? "Move" : "Connect"), seconds: 6 });
    return;
  }

  if (!sourceFacts.length) {
    entry.commit({ ...additionSteps(targetFacts), message: `Connected to "${target.title}"` });
    return;
  }

  try {
    await disconnectFacts(sourceFacts);
  } catch (error) {
    // It got connected; that part stays undoable.
    entry.commit({ ...additionSteps(targetFacts), message: entry.label });
    showToast({ message: `Added to "${target.title}" but couldn't remove it here. ${paneErrorMessage(error, "Remove")}`, seconds: 8 });
    return;
  }
  dropBlockFromView(block);
  markSlugDirty(source.slug);
  entry.commit({ ...moveSteps(sourceFacts, targetFacts), message: `Moved to "${target.title}"` });
}

function addToViewFlow(channel) {
  if (!channel || !requireWriteAccess()) return;
  paneDialog({
    title: `Add to "${channel.title}"`,
    note: "A URL becomes an image, link or embed block. Anything else becomes a text block.",
    fields: [{ name: "value", label: "text or url", type: "textarea", rows: 5, required: true }],
    submitLabel: "add",
  }).then(async (values) => {
    const value = values?.value?.trim();
    if (!value) return;
    const entry = beginHistoryEntry(`added "${value.slice(0, 40)}" to "${channel.title}"`);
    try {
      const block = await arenaAPI.createBlock(value, channel.id);
      markSlugDirty(channel.slug);
      entry.commit({ ...additionSteps([connectionFact(block, channel, { id: null })]), message: `Added to "${channel.title}"` });
      reloadView();
    } catch (error) {
      entry.abort();
      showToast({ message: paneErrorMessage(error, "Add"), seconds: 6 });
    }
  });
}

function uploadToViewFlow(channel) {
  if (!channel || !requireWriteAccess()) return;
  const input = document.createElement("input");
  input.type = "file";
  input.multiple = true;
  input.addEventListener("change", () => {
    if (input.files?.length) uploadFilesToView(channel, Array.from(input.files));
  });
  input.click();
}

// Same presign → S3 → create-block steps as File mode, with progress in a
// toast instead of placeholder cards; the view reloads once at the end.
async function uploadFilesToView(channel, fileList) {
  const files = fileList.filter((file) => file.size > 0);
  if (!files.length) return;
  const entry = beginHistoryEntry(`added ${files.length === 1 ? `"${files[0].name}"` : `${files.length} files`} to "${channel.title}"`);
  const createdFacts = [];
  const progress = new Array(files.length).fill(0);
  const report = () => {
    const percent = Math.round((progress.reduce((sum, value) => sum + value, 0) / files.length) * 100);
    showToast({ message: `Uploading ${files.length === 1 ? files[0].name : `${files.length} files`}… ${percent}%`, seconds: 600 });
  };
  report();
  let added = 0;
  const failures = [];
  for (let start = 0; start < files.length; start += 50) {
    const chunk = files.slice(start, start + 50);
    let presigned;
    try {
      presigned = await arenaAPI.presignUploads(chunk);
    } catch (error) {
      failures.push(paneErrorMessage(error, "Upload"));
      continue;
    }
    await Promise.all(chunk.map(async (file, index) => {
      const slot = start + index;
      try {
        if (!presigned[index]) throw new Error("No upload URL");
        const url = await arenaAPI.uploadToPresignedUrl(presigned[index], file, (value) => {
          progress[slot] = value * 0.9;
          report();
        });
        const block = await arenaAPI.createBlock(url, channel.id, { title: file.name });
        createdFacts.push(connectionFact(block, channel, { id: null }));
        progress[slot] = 1;
        added += 1;
        report();
      } catch (error) {
        progress[slot] = 1;
        failures.push(`${file.name}: ${paneErrorMessage(error, "Upload")}`);
      }
    }));
  }
  markSlugDirty(channel.slug);
  const summary = failures.length
    ? `Added ${added} of ${files.length}. ${failures[0]}`
    : `Added ${added} ${added === 1 ? "file" : "files"}`;
  if (createdFacts.length) entry.commit({ ...additionSteps(createdFacts), message: summary });
  else {
    entry.abort();
    showToast({ message: summary, seconds: 8 });
  }
  if (added) reloadView();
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
    if (typeof endDomDrag === "function") endDomDrag();
    if (typeof cancelDrag === "function" && STATE.layoutMode === "file") cancelDrag();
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
  if (!source || source.blockId !== String(item.id)) return null;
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
const DETAIL_SKIP = /^(open|open details|open channel|connect to channel…|view on are\.na)$/;

function appendDetailActions(container, item) {
  const entries = (detailMenuFor(item) || [])
    .filter((entry) => entry !== "-" && !entry.disabled && !DETAIL_SKIP.test(entry.label));
  entries.forEach((entry) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `detail-action-button detail-action-secondary${entry.danger ? " detail-action-danger" : ""}`;
    button.textContent = entry.label;
    button.addEventListener("click", () => {
      // Edits and moves change what the details show; close them first.
      if (entry.label !== "copy link") closeAllDetailViews();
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
