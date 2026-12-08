// The canvas model. Blocks and channels have separate id ranges, so a
// channel's key carries its kind. STATE.cachedBlockOrder lists every loaded
// item's key once, bottom of the stack first; the blocks on screen are always
// its first STATE.currentlyDisplayedBlocks entries, in DOM order. Every change
// to the order goes through the helpers below, which keep that true.
function canvasKey(item) {
  return item.kind === "channel" ? `channel:${item.id}` : String(item.id);
}

// Give new blocks a spot and a place at the end of the order; drop keys of
// blocks that are gone (a cached order can be older than the data).
function ensureBlockLayout(blocks) {
  // Random spots fully inside the window (none when it's smaller than a block).
  const maxX = Math.max(0, window.innerWidth - CANVAS_BLOCK_WIDTH);
  const maxY = Math.max(0, window.innerHeight - CANVAS_BLOCK_HEIGHT);
  const keys = new Set();
  blocks.forEach((block) => {
    const key = canvasKey(block);
    keys.add(key);
    if (!STATE.cachedBlockPositions[key]) {
      STATE.cachedBlockPositions[key] = {
        x: Math.random() * maxX,
        y: Math.random() * maxY,
        rotation: Math.random() * 20 - 10,
      };
    }
  });

  const seen = new Set();
  const order = [];
  STATE.cachedBlockOrder.forEach((value) => {
    const key = String(value);
    if (keys.has(key) && !seen.has(key)) {
      seen.add(key);
      order.push(key);
    }
  });
  blocks.forEach((block) => {
    const key = canvasKey(block);
    if (!seen.has(key)) {
      seen.add(key);
      order.push(key);
    }
  });
  STATE.cachedBlockOrder = order;
}

// Put a shown block on top of the shown ones (the ones still to stream in
// keep their place after it).
function raiseInOrder(key) {
  const order = STATE.cachedBlockOrder;
  const index = order.indexOf(key);
  if (index < 0 || index >= STATE.currentlyDisplayedBlocks) return;
  order.splice(index, 1);
  order.splice(STATE.currentlyDisplayedBlocks - 1, 0, key);
}

// Forget a block that left the channel.
function forgetInOrder(key) {
  const index = STATE.cachedBlockOrder.indexOf(key);
  if (index < 0) return;
  STATE.cachedBlockOrder.splice(index, 1);
  if (index < STATE.currentlyDisplayedBlocks) STATE.currentlyDisplayedBlocks -= 1;
}

function clearRenderedBlocks() {
  document.querySelectorAll(".block").forEach((block) => {
    if (block._imageObserver) {
      block._imageObserver.disconnect();
    }
    block.remove();
  });
}

// Render one block at its cached spot on the canvas.
function placeBlock(block) {
  const blockElement = renderBlock(block);
  const position = STATE.cachedBlockPositions[canvasKey(block)];

  if (position) {
    blockElement.style.transform = `translate(${position.x}px, ${position.y}px) rotate(${position.rotation}deg)`;
  }
}

// Canvas blocks stream in a frame at a time, as many per frame as fit in a
// few milliseconds: a big channel appears within a few frames and the page
// stays responsive while it does. STATE.loadFrameId holds the frame.
const BLOCK_FRAME_BUDGET_MS = 8;

function startBlockLoading() {
  if (STATE.loadFrameId !== null) return;
  const frame = () => {
    const start = performance.now();
    const shown = STATE.currentlyDisplayedBlocks;
    while (STATE.loadFrameId !== null && performance.now() - start < BLOCK_FRAME_BUDGET_MS) {
      loadMoreBlocks();
    }
    // Keep the grid coherent while blocks stream in (once per frame).
    if (STATE.currentlyDisplayedBlocks > shown && STATE.layoutMode === "canvas" && isCanvasTidy()) {
      tileBlocks();
    }
    if (STATE.loadFrameId !== null) STATE.loadFrameId = requestAnimationFrame(frame);
  };
  STATE.loadFrameId = requestAnimationFrame(frame);
}

function stopBlockLoading() {
  if (STATE.loadFrameId !== null) cancelAnimationFrame(STATE.loadFrameId);
  STATE.loadFrameId = null;
}

// The loading overlay (progress bar + log) belongs to a canvas load in
// updateChannel(): shown when it starts, hidden when it ends however it ends
// (success, error, cache hit). The loaders below only move the bar.
async function withLoadingUI(task) {
  const loadingContainer = document.getElementById("loading-container");
  const logOutput = document.getElementById("log-output");

  loadingContainer.style.display = "block";
  logOutput.style.display = "block";
  logOutput.innerHTML = "";
  setLoadingProgress(0, 1);

  try {
    return await task();
  } finally {
    loadingContainer.style.display = "none";
    logOutput.style.display = "none";
  }
}

function setLoadingProgress(loaded, total) {
  if (total > 0) {
    document.getElementById("loading-bar").style.width =
      `${Math.min(100, (loaded / total) * 100)}%`;
  }
}

// `onPrefix(blocks)` sees the channel's blocks so far, in order, each time
// more of them have arrived (pages can land out of order).
async function fetchChannelBlocks(slug, onPrefix = null) {
  outputLog(
    `[fetchChannelBlocks] Start fetching blocks for channel "${slug}"...`,
  );

  // Asked for together: the contents don't need the channel's info first.
  const contents = arenaAPI.getAllChannelContents(slug, {
    per: 100,
    sort: "position_asc",
    onPageLoaded: (info) => {
      outputLog(
        `[fetchChannelBlocks] Page ${info.page} data received, ${info.pageCount} blocks.`,
      );
      setLoadingProgress(info.loaded, info.total);
      if (info.prefix && onPrefix) onPrefix(info.prefix);
    },
  });
  contents.catch(() => {});

  const channelInfo = await fetchChannelInfo(slug);
  if (!channelInfo) {
    throw new Error("it doesn't exist, is private, or Are.na can't be reached");
  }

  STATE.currentChannelInfo = channelInfo;

  const totalBlocks = channelInfo.counts?.contents || 0;
  outputLog(
    `[fetchChannelBlocks] Channel "${slug}" has ${totalBlocks} blocks in total.`,
  );

  const result = await contents;

  result.pageErrors.forEach((error, index) => {
    outputLog(
      `[fetchChannelBlocks] Error fetching page ${index + 2}: ${error.message}`,
    );
  });
  // Pages that failed after retries leave gaps: don't cache this copy.
  if (result.pageErrors.length) result.data.incomplete = true;

  outputLog(
    `[fetchChannelBlocks] Blocks for channel "${slug}" fetched, ${result.data.length} blocks in total.`,
  );
  return result.data;
}

// Browse a user: their channels rendered as canvas blocks, oldest first so
// the most recently updated channel lands on top of the pile (canvas) and
// at the center of flow.
async function fetchUserChannelBlocks(username) {
  outputLog(`[UserView] Fetching channels of @${username}...`);

  const profile = await arenaAPI.getUserProfile(username);
  STATE.currentChannelInfo = {
    title: profile.name ? `${profile.name} (@${username})` : `@${username}`,
  };

  const channels = [];
  let page = 1;
  let capped = false;

  while (page <= CONFIG.userViewMaxPages) {
    const result = await arenaAPI.getUserChannelsPage(username, page, 100);
    channels.push(...result.data.filter((item) => item.kind === "channel"));
    outputLog(
      `[UserView] Page ${page}: ${result.data.length} channels (${channels.length} total)`,
    );
    setLoadingProgress(channels.length, result.meta?.total_count || channels.length);

    if (!result.meta?.has_more_pages) {
      break;
    }
    if (page === CONFIG.userViewMaxPages) {
      capped = true;
    }
    page += 1;
  }

  if (capped) {
    outputLog(`[UserView] Showing the first ${channels.length} channels`);
  }

  channels.sort((left, right) =>
    String(left.updatedAt || "").localeCompare(String(right.updatedAt || "")),
  );
  channels.forEach((channel) => {
    channel.displayVariant = "user-channel";
  });

  outputLog(
    `[UserView] @${username} has ${channels.length} visible channels`,
  );
  return channels;
}

// The logged-in user's feed as canvas blocks, oldest activity first so the
// newest lands on top.
async function fetchFeedBlocks() {
  if (!CONFIG.accessToken) {
    throw new Error("Log in to view your feed");
  }

  outputLog("[Feed] Fetching your feed...");
  const items = await arenaAPI.getFeedItems(100);
  STATE.currentChannelInfo = { title: "Your Feed" };
  outputLog(`[Feed] ${items.length} fresh items`);

  if (items.length === 0) {
    throw new Error(
      "Your feed is empty, follow some people and channels on are.na",
    );
  }

  return items.reverse();
}

// Special hash views: @username browses a user, !feed shows the login feed.
function fetchBlocksForSlug(slug, onPrefix) {
  if (slug.startsWith("@")) {
    return fetchUserChannelBlocks(slug.slice(1));
  }
  if (slug === "!feed") {
    return fetchFeedBlocks();
  }
  return fetchChannelBlocks(slug, onPrefix);
}

// Make `blocks` the canvas's data set (positions/order already chosen).
function useBlocks(blocks) {
  STATE.allFetchedBlocks = blocks;
  STATE.blockById = new Map(blocks.map((block) => [canvasKey(block), block]));
  ensureBlockLayout(blocks);
}

async function setFetchedBlocks(blocks) {
  useBlocks(blocks);
  await hydrateFlowImageMeasurements(blocks);
}

async function updateChannel(newSlug, forceRefresh = false) {
  closeAllDetailViews();

  // File mode loads channels per pane; navigation opens the slug in the
  // focused pane instead of reloading the canvas.
  if (getSavedLayoutMode() === "file") {
    openSlugInPanes(newSlug, forceRefresh);
    return;
  }

  flushPositionCacheSave();
  resetTileButton();
  clearRenderedBlocks();
  stopBlockLoading();

  STATE.channelSlugs = [newSlug];
  STATE.loadToken = (STATE.loadToken || 0) + 1;
  STATE.currentChannelInfo = null;
  STATE.allFetchedBlocks = [];
  STATE.blockById = new Map();
  STATE.currentlyDisplayedBlocks = 0;
  STATE.cachedBlockPositions = {};
  STATE.cachedBlockOrder = [];

  // The feed is personal and changes constantly, never serve it from cache.
  const cacheable = !newSlug.startsWith("!");

  // Resolves false when the channel couldn't be shown.
  return withLoadingUI(async () => {
    outputLog(`[Channel] Switching to: ${newSlug}`);
    if (!forceRefresh && cacheable && (await loadCachedChannel(newSlug))) {
      return true;
    }
    // The contents expired or were never cached: the layout may still be
    // there, so blocks reopen where they were left.
    const layout = cacheable ? await arenaDB.getLayout(newSlug).catch(() => null) : null;
    if (layout) {
      STATE.cachedBlockPositions = layout.positions || {};
      STATE.cachedBlockOrder = Array.isArray(layout.order) ? layout.order : [];
    }
    return loadChannelFromApi(newSlug, cacheable);
  });
}

// Serve a fresh cached copy of `slug`; false when there is none (or it
// can't be shown), so the caller loads from the API.
async function loadCachedChannel(slug) {
  try {
    const cachedData = await arenaDB.getChannel(slug);
    if (
      !cachedData ||
      !Array.isArray(cachedData.data) ||
      !cachedData.timestamp ||
      Date.now() - cachedData.timestamp >= CONFIG.cacheMaxAge
    ) {
      return false;
    }

    outputLog(`[Cache] Loading data for ${slug}`);

    STATE.cachedBlockPositions = cachedData.positions || {};
    STATE.cachedBlockOrder = Array.isArray(cachedData.order) ? cachedData.order : [];
    await setFetchedBlocks(cachedData.data);

    // Flow and File draw from the data: no canvas blocks to build first.
    if (getSavedLayoutMode() === "canvas") renderInitialBlocksForCurrentChannel();
    outputLog(`[Cache] Loaded ${cachedData.data.length} blocks`);
    applySavedLayoutMode();
    return true;
  } catch (error) {
    console.error("Error loading from cache:", error);
    outputLog(`[Cache] Load failed: ${error.message}, falling back to API`);
    return false;
  }
}

async function loadChannelFromApi(slug, cacheable) {
  // On the canvas, blocks show as soon as the first pages arrive. A newer
  // load (STATE.loadToken) makes this one's late pages harmless.
  const token = STATE.loadToken;
  const streamBlocks = getSavedLayoutMode() === "canvas"
    ? (prefix) => {
      if (token !== STATE.loadToken) return;
      useBlocks(prefix);
      startBlockLoading();
    }
    : null;
  try {
    const blocks = await fetchBlocksForSlug(slug, streamBlocks);
    if (token !== STATE.loadToken) return false;
    if (!blocks || blocks.length === 0) {
      throw new Error(`No blocks found in channel: ${slug}`);
    }

    await setFetchedBlocks(blocks);

    if (blocks.incomplete) {
      showToast({ message: "Some of this channel didn't load. Refresh to try again.", seconds: 6 });
    } else if (cacheable) {
      // Saved in the background: the first paint needn't wait for IndexedDB.
      arenaDB.saveLayout(slug, STATE.cachedBlockPositions, STATE.cachedBlockOrder).catch(() => {});
      arenaDB.saveChannel(slug, blocks).catch((error) => {
        console.error("Failed to save to cache:", error);
        outputLog(
          "[Warning] Failed to save to cache, but blocks loaded successfully",
        );
      });
    }

    startBlockLoading();
    applySavedLayoutMode();
    outputLog(`[API] Successfully loaded ${blocks.length} blocks`);
    return true;
  } catch (error) {
    console.error("Error fetching blocks:", error);
    outputLog(`[Error] ${error.message}`);
    // The log is hidden next: say it where it's seen.
    showToast({ message: `Couldn't load "${slug}": ${error.message}`, seconds: 6 });
    return false;
  }
}

function initBlockLimitWarningListeners() {
  const warningDialog = document.getElementById("block-limit-warning");
  const loadMoreButton = document.getElementById("load-more-blocks-btn");
  const cancelButton = document.getElementById("cancel-load-more-btn");

  if (!warningDialog || !loadMoreButton || !cancelButton) {
    return;
  }

  warningDialog.addEventListener("click", (event) => {
    event.stopPropagation();
  });

  const modalContent = warningDialog.querySelector(".modal-content");
  if (modalContent) {
    modalContent.addEventListener("click", (event) => {
      event.stopPropagation();
    });
  }

  warningDialog.addEventListener("mousedown", (event) => {
    if (event.target === warningDialog) {
      event.preventDefault();
      event.stopPropagation();
    }
  });

  loadMoreButton.onclick = () => {
    CONFIG.userOverrideBlockLimit = true;
    warningDialog.style.display = "none";

    startBlockLoading();
  };

  const flowModeButton = document.getElementById("use-flow-mode-btn");
  if (flowModeButton) {
    flowModeButton.onclick = () => {
      warningDialog.style.display = "none";
      setLayoutMode("flow");
    };
  }

  cancelButton.onclick = () => {
    warningDialog.style.display = "none";
    CONFIG.userOverrideBlockLimit = false;
  };
}

function showBlockLimitWarning() {
  // The dialog's markup lives in index.html.
  const warningDialog = document.getElementById("block-limit-warning");
  if (!warningDialog) {
    return;
  }

  const blockLimitCount = document.getElementById("block-limit-count");
  if (blockLimitCount) {
    blockLimitCount.textContent = CONFIG.maxBlocks;
  }

  warningDialog.classList.add("show");
  warningDialog.style.display = "flex";
}

function loadMoreBlocks() {
  if (STATE.isLoading) {
    return;
  }

  // Flow and File render from allFetchedBlocks; DOM batch loading must not run underneath them.
  if (STATE.layoutMode === "flow" || STATE.layoutMode === "file") {
    stopBlockLoading();
    return;
  }

  STATE.isLoading = true;

  const currentBlockCount = STATE.currentlyDisplayedBlocks;
  const maxAllowedBlocks = CONFIG.userOverrideBlockLimit
    ? CONFIG.maxBlocksAfterOverride
    : CONFIG.maxBlocks;

  if (!CONFIG.userOverrideBlockLimit && currentBlockCount >= CONFIG.maxBlocks) {
    outputLog(
      `[loadMoreBlocks] Initial block limit reached (${CONFIG.maxBlocks}), showing warning`,
    );
    showBlockLimitWarning();
    stopBlockLoading();
    STATE.isLoading = false;
    return;
  }

  if (currentBlockCount >= maxAllowedBlocks) {
    outputLog(
      `[loadMoreBlocks] Block limit reached (${maxAllowedBlocks}), stopping auto-load`,
    );
    stopBlockLoading();
    STATE.isLoading = false;
    return;
  }

  const blocksToRender = STATE.cachedBlockOrder
    .slice(STATE.currentlyDisplayedBlocks, STATE.currentlyDisplayedBlocks + CONFIG.blocksPerLoad)
    .map((key) => STATE.blockById.get(key));

  if (blocksToRender.length === 0) {
    outputLog("[loadMoreBlocks] No more blocks to load.");
    STATE.isLoading = false;
    stopBlockLoading();
    return;
  }

  blocksToRender.forEach(placeBlock);
  STATE.currentlyDisplayedBlocks += blocksToRender.length;

  if (STATE.currentlyDisplayedBlocks >= STATE.allFetchedBlocks.length) {
    outputLog(
      `[loadMoreBlocks] All blocks loaded: ${STATE.currentlyDisplayedBlocks}`,
    );
    stopBlockLoading();
  }

  STATE.isLoading = false;
}

function getBlockDisplayTitle(block) {
  if (block.title) {
    return block.title;
  }

  if (block.kind === "link") {
    return "Link";
  }

  if (block.kind === "channel") {
    return "Channel";
  }

  return "Block Details";
}

function appendDetailImage(container, block) {
  if (!block.imageVersions) {
    return;
  }

  const isMobile = isMobileDevice();
  const img = document.createElement("img");
  const initialVersion =
    block.imageVersions.display ||
    block.imageVersions.large ||
    block.imageVersions.original;
  const intrinsicVersion = block.imageVersions.original || initialVersion;

  if (!initialVersion?.url) {
    return;
  }

  img.src = initialVersion.url;
  if (intrinsicVersion?.width) {
    img.width = intrinsicVersion.width;
  }
  if (intrinsicVersion?.height) {
    img.height = intrinsicVersion.height;
  }
  if (intrinsicVersion?.width && intrinsicVersion?.height) {
    img.style.aspectRatio = `${intrinsicVersion.width} / ${intrinsicVersion.height}`;
  }

  if (isMobile) {
    img.style.maxWidth = "100%";
    img.style.height = "auto";
  }

  img.alt = block.title || block.imageVersions.altText || "Image";
  container.appendChild(img);

  if (
    !isMobile &&
    block.imageVersions.original?.url &&
    block.imageVersions.original.url !== img.src
  ) {
    const originalImg = new Image();
    originalImg.onload = () => {
      if (img.isConnected) {
        img.src = originalImg.src;
      }
    };
    originalImg.onerror = () => {
      console.warn("Failed to load original image, keeping display version");
    };
    originalImg.src = block.imageVersions.original.url;
  }
}

function getBlockSourceActionUrl(block) {
  if (block.kind === "image" && block.imageVersions?.original?.url) {
    return block.imageVersions.original.url;
  }

  if (block.kind === "attachment") {
    const attachmentUrl =
      block.attachment?.url ||
      block.attachment?.src ||
      block.attachment?.file?.url;
    if (attachmentUrl) {
      return attachmentUrl;
    }
  }

  return block.source?.url || null;
}

function renderNonChannelDetail(block) {
  const detailContent = document.getElementById("detail-view-content");
  const arenaLinkElement = document.getElementById("detail-view-arena-link");
  const arenaUrl = block.arenaUrl || `https://www.are.na/block/${block.id}`;

  const requestToken = beginDetailRequest();
  resetDetailPanels();
  arenaLinkElement.href = arenaUrl;

  if (block.imageVersions) {
    appendDetailImage(detailContent, block);
  }

  // Text as on the canvas; other blocks without an image show their title.
  if ((block.kind === "text" && block.textHtml) || (!block.imageVersions && block.title)) {
    renderTextBlock(detailContent, block);
  }

  if (block.descriptionHtml) {
    addMetaItem("Description", block.descriptionHtml, null, true);
  }

  addMetaItem("Block ID", String(block.id), arenaUrl);

  // A user's name opens a preview of their profile.
  const userLink = (slug) => ({
    previewHref: `#@${slug}`,
    onSelect: () => previewUser(slug, { stacked: true }),
  });

  if (block.owner?.name && block.owner.type === "User" && block.owner.slug) {
    addMetaItem("By", block.owner.name, null, false, "", userLink(block.owner.slug));
  }

  if (block.connection?.connectedAt) {
    addMetaItem(
      "Connected At",
      new Date(block.connection.connectedAt).toLocaleString(),
      null,
    );
  }

  const connectedBy = block.connection?.connectedBy;
  if (connectedBy?.name) {
    addMetaItem(
      "Connected By",
      connectedBy.name,
      null,
      false,
      "",
      connectedBy.slug ? userLink(connectedBy.slug) : {},
    );
  }

  if (block.source?.url) {
    addMetaItem(
      "Source",
      block.source.title || block.source.url,
      block.source.url === arenaUrl ? null : block.source.url,
      false,
    );
  }

  setupConnectionsSection(block, requestToken);
  setupCommentsSection(block, requestToken);
  setupConnectSection(block, requestToken, {
    sourceUrl: getBlockSourceActionUrl(block),
  });
}

async function showDetailView(event) {
  if (document.getElementById("detail-view").style.display === "flex") {
    closeAllDetailViews();
  }

  const blockElement = event.currentTarget;
  const blockId = blockElement.dataset.blockId;
  if (typeof recordDetailSource === "function") recordDetailSource(blockElement, blockId);

  if (!blockElement.closest?.("#file-browser, #pane-workspace")) {
    STATE.lastViewedBlockElement = blockElement;
    blockElement.style.display = "none";
  }

  document.querySelectorAll("#detail-view-content img").forEach((img) => {
    if (img.observer) {
      img.observer.disconnect();
    }
  });

  const block = STATE.blockById.get(blockId);
  if (!block) {
    console.error("Could not find block data:", blockId);
    return;
  }

  const displayTitle = getBlockDisplayTitle(block);
  const titleElement = document.getElementById("detail-view-title");
  titleElement.textContent = displayTitle;
  titleElement.title = displayTitle;

  document.getElementById("detail-view").style.display = "flex";

  if (block.kind === "channel") {
    await previewChannel(block.slug, {
      title: displayTitle,
      contextItem: block,
      arenaUrl: block.arenaUrl,
    });
    return;
  }

  renderNonChannelDetail(block);
}

function initBlockLimitWarning() {
  const warningDialog = document.getElementById("block-limit-warning");
  if (!warningDialog) {
    return;
  }

  initBlockLimitWarningListeners();
}

async function main() {
  initHeaderBar();
  initAccount();
  router.init();
  initBlockLimitWarning();

  try {
    await arenaDB.clearOldCache();
  } catch (error) {
    console.error("Error clearing old cache:", error);
  }
}

main();
