function ensureBlockLayout(blocks) {
  const viewport = {
    width: window.innerWidth,
    height: window.innerHeight,
  };

  const blockDimensions = {
    width: 200,
    height: 300,
  };

  const bounds = {
    minX: 0,
    minY: 0,
    maxX: viewport.width - blockDimensions.width,
    maxY: viewport.height - blockDimensions.height,
  };

  const orderedIds = new Set(STATE.cachedBlockOrder.map((id) => String(id)));
  blocks.forEach((block) => {
    if (!STATE.cachedBlockPositions[block.id]) {
      STATE.cachedBlockPositions[block.id] = {
        x: bounds.minX + Math.random() * (bounds.maxX - bounds.minX),
        y: bounds.minY + Math.random() * (bounds.maxY - bounds.minY),
        rotation: Math.random() * 20 - 10,
      };
    }

    const id = String(block.id);
    if (!orderedIds.has(id)) {
      STATE.cachedBlockOrder.push(id);
      orderedIds.add(id);
    }
  });

  if (STATE.cachedBlockOrder.length === 0) {
    STATE.cachedBlockOrder = blocks.map((block) => String(block.id));
  } else {
    STATE.cachedBlockOrder = STATE.cachedBlockOrder.map((id) => String(id));
  }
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
  const position = STATE.cachedBlockPositions[block.id];

  if (position) {
    blockElement.style.transform = `translate(${position.x}px, ${position.y}px) rotate(${position.rotation}deg)`;
  }

  STATE.visibleBlockIds.add(String(block.id));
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

function renderBlockBatch(blockIds) {
  blockIds.forEach((blockId) => {
    try {
      const block = STATE.blockById.get(String(blockId));
      if (block) {
        placeBlock(block);
      }
    } catch (error) {
      console.error("Error rendering block:", error);
    }
  });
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
  STATE.blockById = new Map(blocks.map((block) => [String(block.id), block]));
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

  resetTileButton();

  if (STATE.memoryMonitorId) {
    clearInterval(STATE.memoryMonitorId);
    STATE.memoryMonitorId = null;
  }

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
  STATE.visibleBlockIds = new Set();

  // The feed is personal and changes constantly, never serve it from cache.
  const cacheable = !newSlug.startsWith("!");

  await withLoadingUI(async () => {
    outputLog(`[Channel] Switching to: ${newSlug}`);
    if (!forceRefresh && cacheable && (await loadCachedChannel(newSlug))) {
      return;
    }
    await loadChannelFromApi(newSlug, cacheable);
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
    STATE.cachedBlockOrder = Array.isArray(cachedData.order)
      ? cachedData.order.map((id) => String(id))
      : [];
    await setFetchedBlocks(cachedData.data);

    if (getSavedLayoutMode() !== "canvas") {
      // Flow draws from the data; no canvas blocks to build first.
      outputLog(`[Cache] Loaded ${cachedData.data.length} blocks`);
      applySavedLayoutMode();
      return true;
    } else if (isMobileDevice()) {
      const initialBlocks = Math.min(
        CONFIG.blocksPerLoad,
        STATE.cachedBlockOrder.length,
      );
      renderBlockBatch(STATE.cachedBlockOrder.slice(0, initialBlocks));
      STATE.currentlyDisplayedBlocks = initialBlocks;
      startBlockLoading();
    } else {
      const maxBlocks = CONFIG.maxBlocks || STATE.cachedBlockOrder.length;
      const blocksToRender = STATE.cachedBlockOrder.slice(0, maxBlocks);
      renderBlockBatch(blocksToRender);

      if (document.querySelectorAll(".block").length === 0) {
        throw new Error("No blocks rendered from cache");
      }

      STATE.currentlyDisplayedBlocks = blocksToRender.length;
    }

    startMemoryMonitoring();
    outputLog(
      `[Cache] Successfully loaded ${STATE.currentlyDisplayedBlocks} blocks`,
    );
    applySavedLayoutMode();
    return true;
  } catch (error) {
    console.error("Error loading from cache:", error);
    outputLog(`[Cache] Load failed: ${error.message}, falling back to API`);
    // The API load lays the blocks out afresh.
    STATE.cachedBlockPositions = {};
    STATE.cachedBlockOrder = [];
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
    if (token !== STATE.loadToken) return;
    if (!blocks || blocks.length === 0) {
      throw new Error(`No blocks found in channel: ${slug}`);
    }

    await setFetchedBlocks(blocks);

    if (blocks.incomplete) {
      showToast({ message: "Some of this channel didn't load. Refresh to try again.", seconds: 6 });
    } else if (cacheable) {
      // Saved in the background: the first paint needn't wait for IndexedDB.
      arenaDB.saveChannel(slug, blocks).catch((error) => {
        console.error("Failed to save to cache:", error);
        outputLog(
          "[Warning] Failed to save to cache, but blocks loaded successfully",
        );
      });
    }

    startMemoryMonitoring();
    startBlockLoading();
    applySavedLayoutMode();
    outputLog(`[API] Successfully loaded ${blocks.length} blocks`);
  } catch (error) {
    console.error("Error fetching blocks:", error);
    outputLog(`[Error] ${error.message}`);
    // The log is hidden next: say it where it's seen.
    showToast({ message: `Couldn't load "${slug}": ${error.message}`, seconds: 6 });
  }
}

function startMemoryMonitoring() {
  if (!isMobileDevice() || !window.performance || !window.performance.memory) {
    return;
  }

  STATE.memoryMonitorId = setInterval(() => {
    try {
      if (
        window.performance.memory &&
        window.performance.memory.usedJSHeapSize >
          window.performance.memory.jsHeapSizeLimit * 0.8
      ) {
        outputLog(
          "[Memory Warning] High memory usage detected, cleaning up offscreen blocks",
        );
        cleanupOffscreenBlocks();
      }
    } catch (error) {
      console.error("Error monitoring memory:", error);
    }
  }, CONFIG.memoryCheckInterval);
}

function cleanupOffscreenBlocks() {
  // File mode previews live in scrolling lists, not on the canvas.
  if (!isMobileDevice() || STATE.layoutMode === "file") {
    return;
  }

  const viewport = {
    left: window.scrollX,
    top: window.scrollY,
    right: window.scrollX + window.innerWidth,
    bottom: window.scrollY + window.innerHeight,
  };

  const margin = 200;
  const extendedViewport = {
    left: viewport.left - margin,
    top: viewport.top - margin,
    right: viewport.right + margin,
    bottom: viewport.bottom + margin,
  };

  const blocks = document.querySelectorAll(".block");
  const blocksToRemove = [];

  blocks.forEach((block) => {
    const rect = block.getBoundingClientRect();
    const blockCenter = {
      x: rect.left + rect.width / 2,
      y: rect.top + rect.height / 2,
    };

    if (
      blockCenter.x < extendedViewport.left ||
      blockCenter.x > extendedViewport.right ||
      blockCenter.y < extendedViewport.top ||
      blockCenter.y > extendedViewport.bottom
    ) {
      blocksToRemove.push({ element: block, id: block.dataset.blockId });
    }
  });

  const maxToRemove = Math.min(blocksToRemove.length, 10);
  if (maxToRemove > 0) {
    outputLog(`[Memory Cleanup] Removing ${maxToRemove} offscreen blocks`);

    for (let index = 0; index < maxToRemove; index += 1) {
      const { element, id } = blocksToRemove[index];

      if (element._imageObserver) {
        element._imageObserver.disconnect();
      }

      element.remove();
      if (id) {
        STATE.visibleBlockIds.delete(String(id));
      }
    }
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

  const isMobile = isMobileDevice();
  const currentBlockCount = document.querySelectorAll(".block").length;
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

  const nextBatch = STATE.allFetchedBlocks.slice(
    STATE.currentlyDisplayedBlocks,
    STATE.currentlyDisplayedBlocks + CONFIG.blocksPerLoad,
  );

  if (nextBatch.length === 0) {
    outputLog("[loadMoreBlocks] No more blocks to load.");
    STATE.isLoading = false;
    stopBlockLoading();
    return;
  }

  let blocksToRender = nextBatch;
  if (STATE.cachedBlockOrder.length > 0) {
    const startIndex = STATE.currentlyDisplayedBlocks;
    const endIndex = STATE.currentlyDisplayedBlocks + CONFIG.blocksPerLoad;

    blocksToRender = STATE.cachedBlockOrder
      .slice(startIndex, endIndex)
      .filter((blockId) => !STATE.visibleBlockIds.has(String(blockId)))
      .map((blockId) => STATE.blockById.get(String(blockId)))
      .filter(Boolean);
  }

  blocksToRender.forEach(placeBlock);

  STATE.currentlyDisplayedBlocks += blocksToRender.length;

  if (isMobile && STATE.currentlyDisplayedBlocks > CONFIG.maxBlocks / 2) {
    cleanupOffscreenBlocks();
  }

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

  const block = STATE.blockById.get(String(blockId));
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

  window.addEventListener("beforeunload", () => {
    if (STATE.memoryMonitorId) {
      clearInterval(STATE.memoryMonitorId);
    }
    stopBlockLoading();

    document.querySelectorAll(".block").forEach((block) => {
      if (block._imageObserver) {
        block._imageObserver.disconnect();
      }
    });
  });
}

main();
