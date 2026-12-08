// Undo / redo for every change the app makes to Are.na, in all modes.
//
// An action opens a history entry when it starts (so ⌘Z pressed mid-action
// waits for it instead of undoing the one before), then commits the steps
// that reverse and repeat it. Connection changes (connect, move, remove, add)
// are recorded as plain facts — block, channel, connection, position — so
// undo and redo are just "connect these" / "disconnect these" and work the
// same whichever view started them. Undo and redo run one at a time through
// the rate-limited write queue, and the affected views reload from Are.na
// afterwards so the screen matches the server even after a partial failure.

const HISTORY_LIMIT = 20;
// `epoch` counts new actions: an undo that finishes after a newer action
// started must not land on the redo stack that action cleared.
const HISTORY = { undo: [], redo: [], queue: Promise.resolve(), epoch: 0 };
const IS_MAC = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
const UNDO_KEY_LABEL = IS_MAC ? "⌘Z" : "Ctrl+Z";
// The shortcut is only worth mentioning where there's a keyboard.
const UNDO_HINT = window.matchMedia("(hover: hover) and (pointer: fine)").matches ? ` (${UNDO_KEY_LABEL})` : "";

// --- Entries -----------------------------------------------------------------------

function beginHistoryEntry(label) {
  let settle;
  const entry = {
    label,
    state: "pending",
    settled: new Promise((resolve) => { settle = resolve; }),
  };
  // Finish the action: record how to reverse/repeat it and show the toast.
  // `actions` adds buttons after "undo" (e.g. showing the target channel).
  entry.commit = ({ undo, redo, refresh = null, message = label, actions = [] }) => {
    if (entry.state !== "pending") return;
    Object.assign(entry, { undo, redo, refresh, state: "done" });
    // Capped here rather than when the entry opens: an action that ends up
    // aborted mustn't push the oldest undo off the stack.
    if (HISTORY.undo.length > HISTORY_LIMIT) HISTORY.undo.splice(0, HISTORY.undo.length - HISTORY_LIMIT);
    settle();
    showToast({
      message,
      actionLabel: "undo",
      actions,
      seconds: actions.length ? 8 : 6,
      onAction: () => undoHistory(entry),
    });
  };
  // The action didn't happen (cancelled or failed before changing anything):
  // hand back the redo stack it set aside, unless something newer started.
  entry.abort = () => {
    if (entry.state !== "pending") return;
    entry.state = "aborted";
    dropHistoryEntry(entry);
    if (HISTORY.epoch === entry.epoch && !HISTORY.redo.length) HISTORY.redo = entry.setAsideRedo;
    settle();
  };
  HISTORY.undo.push(entry);
  HISTORY.epoch += 1;
  entry.epoch = HISTORY.epoch;
  entry.setAsideRedo = HISTORY.redo;
  HISTORY.redo = [];
  return entry;
}

// Forget everything (logout / account switch: the steps use the token).
function clearHistory() {
  HISTORY.undo = [];
  HISTORY.redo = [];
  HISTORY.epoch += 1;
}

function dropHistoryEntry(entry) {
  HISTORY.undo = HISTORY.undo.filter((item) => item !== entry);
  HISTORY.redo = HISTORY.redo.filter((item) => item !== entry);
}

// Serialize undo/redo so quick repeated presses run in order.
function enqueueHistory(task) {
  const run = HISTORY.queue.then(task, task);
  HISTORY.queue = run.catch(() => {});
  return run;
}

// Undo of an action still running waits for it; say so, since uploads and
// rate-limited writes can take a while.
function noteWaiting(entry) {
  if (entry.state === "pending") showToast({ message: `Waiting for "${entry.label}" to finish…`, seconds: 600 });
}

// The newest entry of HISTORY[name] that actually happened (waits for one
// still running). The stack is read afresh each time: dropping an entry
// replaces the array.
async function takeEntry(name, preferred) {
  if (preferred) {
    noteWaiting(preferred);
    await preferred.settled;
    return preferred.state === "done" && HISTORY[name].includes(preferred) ? preferred : null;
  }
  while (HISTORY[name].length) {
    const entry = HISTORY[name][HISTORY[name].length - 1];
    noteWaiting(entry);
    await entry.settled;
    if (entry.state === "done" && HISTORY[name].includes(entry)) return entry;
    dropHistoryEntry(entry);
  }
  return null;
}

function stepHistory(direction, preferred) {
  return enqueueHistory(async () => {
    const entry = await takeEntry(direction, preferred);
    if (!entry) {
      showToast({ message: `Nothing to ${direction}`, seconds: 2 });
      return;
    }
    HISTORY[direction] = HISTORY[direction].filter((item) => item !== entry);
    await runHistoryStep(entry, direction);
  });
}

const undoHistory = (preferred = null) => stepHistory("undo", preferred);
const redoHistory = (preferred = null) => stepHistory("redo", preferred);

async function runHistoryStep(entry, direction) {
  const undoing = direction === "undo";
  const epoch = HISTORY.epoch;
  showToast({ message: `${undoing ? "Undoing" : "Redoing"}: ${entry.label}…`, seconds: 600 });
  try {
    await entry[direction]();
    // A newer action (or a logout) started meanwhile: it cleared redo, so
    // this undo can't be redone on top of it, and a redo from before a
    // logout doesn't belong to the next account.
    if (HISTORY.epoch === epoch) HISTORY[undoing ? "redo" : "undo"].push(entry);
    showToast({
      message: `${undoing ? "Undid" : "Redid"}: ${entry.label}`,
      actionLabel: undoing ? "redo" : "undo",
      seconds: 6,
      onAction: () => (undoing ? redoHistory(entry) : undoHistory(entry)),
    });
  } catch (error) {
    // The entry can't be trusted any more; drop it and show the server state.
    dropHistoryEntry(entry);
    const reason = error.status === 401 || error.status === 403
      ? paneErrorMessage(error, undoing ? "Undo" : "Redo")
      : error.message;
    showToast({
      message: `Couldn't ${direction}: ${entry.label}. ${error.partial ? `${error.partial} ` : ""}${reason}`,
      seconds: 8,
    });
  } finally {
    try {
      entry.refresh?.();
    } catch (error) {
      console.error("History refresh failed:", error);
    }
  }
}

// --- Connection facts ------------------------------------------------------------
// { blockId, type: "Block" | "Channel", channelId, slug, connectionId, position }

function connectionFact(item, channel, connection = item.connection) {
  return {
    blockId: item.id,
    type: item.kind === "channel" ? "Channel" : "Block",
    channelId: channel.id,
    slug: channel.slug,
    connectionId: connection?.id ?? null,
    position: connection?.position ?? null,
  };
}

function factKey(fact) {
  return `${fact.type}:${fact.blockId}`;
}

// Connect each fact back, lowest position first so each lands where it was.
// A fact's position is the one the original request asked for: null means
// "Are.na's default (top)", and redo repeats that rather than pinning the
// number the server happened to report.
async function connectFacts(facts) {
  const ordered = facts.slice().sort((a, b) => (a.position || 0) - (b.position || 0));
  let done = 0;
  try {
    for (const fact of ordered) {
      const connection = await arenaAPI.createConnection(fact.blockId, fact.channelId, fact.type, {
        position: fact.position || undefined,
      });
      fact.connectionId = connection.id;
      fact.removed = false;
      done += 1;
    }
  } catch (error) {
    if (done) error.partial = `${done} of ${facts.length} were restored.`;
    throw error;
  }
}

// Disconnect each fact. A connection that is already gone counts as done.
async function disconnectFacts(facts) {
  let done = 0;
  try {
    for (const fact of facts) {
      if (fact.connectionId == null) fact.connectionId = await findConnectionId(fact);
      if (fact.connectionId != null) {
        try {
          await arenaAPI.deleteConnection(fact.connectionId);
        } catch (error) {
          if (error.status !== 404) throw error;
        }
      }
      fact.connectionId = null;
      fact.removed = true;
      done += 1;
    }
  } catch (error) {
    if (done) error.partial = `${done} of ${facts.length} were removed.`;
    throw error;
  }
}

// A connection made outside the history (e.g. a new upload) has no id yet:
// look in what's loaded, then in the channel's newest contents.
async function findConnectionId(fact) {
  const matches = (item) => String(item.id) === String(fact.blockId)
    && (item.kind === "channel") === (fact.type === "Channel")
    && item.connection?.id != null;
  for (const store of PANES.stores.values()) {
    if (store.info && String(store.info.id) === String(fact.channelId)) {
      const item = store.items.find(matches);
      if (item) return item.connection.id;
    }
  }
  if (String(STATE.currentChannelInfo?.id) === String(fact.channelId)) {
    const item = STATE.allFetchedBlocks.find(matches);
    if (item) return item.connection.id;
  }
  // Ask Are.na: near the top (where new connections go), and around the
  // position it was added at, however deep that is in the channel.
  const channel = fact.slug || fact.channelId;
  const searched = new Set();
  const search = async (page) => {
    if (page < 1 || searched.has(page)) return { item: null, meta: null };
    searched.add(page);
    const result = await arenaAPI.getChannelContentsPage(channel, page, 100, "position_desc");
    return { item: result.data.find(matches), meta: result.meta };
  };
  const first = await search(1);
  if (first.item) return first.item.connection.id;
  const total = first.meta?.total_count ?? 0;
  const pages = Math.ceil(total / 100);
  const near = Number.isFinite(fact.position) && fact.position > 0
    ? Math.floor((total - fact.position) / 100) + 1
    : 1;
  for (const page of [near, near - 1, near + 1, 2, 3]) {
    if (page > pages) continue;
    const { item } = await search(page);
    if (item) return item.connection.id;
  }
  return null;
}

// Drop disconnected items from what's on screen right away; the refresh that
// follows brings back anything reconnected. File mode takes them out of its
// loaded panes; a canvas view drops the blocks if it shows that channel.
function hideFactsLocally(facts) {
  const byChannel = new Map();
  facts.forEach((fact) => {
    if (!byChannel.has(fact.channelId)) byChannel.set(fact.channelId, new Set());
    byChannel.get(fact.channelId).add(factKey(fact));
  });
  byChannel.forEach((keys, channelId) => removeKeysLocally(channelId, keys));
  if (STATE.layoutMode === "file") return;
  facts.forEach((fact) => {
    if (String(viewChannel()?.id) !== String(fact.channelId)) return;
    const key = fact.type === "Channel" ? `channel:${fact.blockId}` : String(fact.blockId);
    const shown = STATE.blockById.get(key);
    if (shown) dropBlockFromView(shown);
  });
}

// Reload every view of these channels ({ id, slug }), and forget caches.
function reloadChannels(channels) {
  const slugs = new Map();
  channels.forEach((channel) => slugs.set(String(channel.id), channel.slug));
  slugs.forEach((slug, channelId) => {
    if (slug) markSlugDirty(slug);
    if (STATE.layoutMode === "file") {
      reloadChannelStores(channelId);
    } else if (String(STATE.currentChannelInfo?.id) === channelId) {
      reloadView();
    }
  });
}

function refreshFactChannels(facts) {
  reloadChannels(facts.map((fact) => ({ id: fact.channelId, slug: fact.slug })));
}

// Entry steps for "these connections were removed" (remove, and the source
// half of a move) and "these were added" (connect, add, upload).
function removalSteps(facts) {
  return {
    undo: () => connectFacts(facts),
    redo: async () => {
      hideFactsLocally(facts);
      await disconnectFacts(facts);
    },
    refresh: () => refreshFactChannels(facts),
  };
}

function additionSteps(facts) {
  return {
    undo: async () => {
      hideFactsLocally(facts);
      await disconnectFacts(facts);
    },
    redo: () => connectFacts(facts),
    refresh: () => refreshFactChannels(facts),
  };
}

// A move: undo puts the source back before taking the copy away, so a
// failure half way never leaves the block in neither channel.
function moveSteps(sourceFacts, targetFacts) {
  return {
    undo: async () => {
      await connectFacts(sourceFacts);
      hideFactsLocally(targetFacts);
      await disconnectFacts(targetFacts);
    },
    redo: async () => {
      await connectFacts(targetFacts);
      hideFactsLocally(sourceFacts);
      await disconnectFacts(sourceFacts);
    },
    refresh: () => refreshFactChannels(sourceFacts.concat(targetFacts)),
  };
}

// --- Confirmation ------------------------------------------------------------------

// Ask before a destructive action. Enter confirms, Esc cancels.
async function confirmAction({ title, note, confirmLabel }) {
  const values = await paneDialog({ title, note, fields: [], submitLabel: confirmLabel, danger: true });
  return values !== null;
}

function describeItems(items) {
  return items.length === 1 ? `"${getFileTitle(items[0])}"` : `${items.length} items`;
}

function confirmRemoval(items, channel) {
  const one = items.length === 1;
  return confirmAction({
    title: `Remove ${describeItems(items)}?`,
    note: `${one ? "It" : "They"} will be removed from "${channel.title || "this channel"}". ${one ? "The block stays" : "The blocks stay"} on Are.na and in any other channels. You can undo this${UNDO_HINT}.`,
    confirmLabel: "remove",
  });
}

function confirmMove(items, source, target) {
  return confirmAction({
    title: `Move ${describeItems(items)} to "${channelName(target)}"?`,
    note: `${items.length === 1 ? "It" : "They"} will be removed from "${source.title || "this channel"}". You can undo this${UNDO_HINT}.`,
    confirmLabel: "move",
  });
}

// --- Keyboard ------------------------------------------------------------------------

document.addEventListener("keydown", (event) => {
  if (!(event.metaKey || event.ctrlKey) || event.altKey) return;
  const key = event.key.toLowerCase();
  const isUndo = key === "z" && !event.shiftKey;
  const isRedo = (key === "z" && event.shiftKey) || (key === "y" && event.ctrlKey && !event.metaKey);
  if (!isUndo && !isRedo) return;
  // Text fields keep their own undo; dialogs are mid-decision.
  if (isTypingTarget(event.target) || document.querySelector(".modal-dialog.pane-dialog")) return;
  event.preventDefault();
  if (isUndo) undoHistory();
  else redoHistory();
});
