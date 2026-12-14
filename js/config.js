// Global configuration
const CONFIG = {
  defaultChannel: 'ephemeral-visions',
  accessToken: localStorage.getItem('arenaAccessToken') || '',
  blocksPerLoad: isMobileDevice() ? 10 : 20,     // Reduce batch size on mobile
  doubleClickDelay: 300,
  dbName: 'ArenaBlocksDB',
  dbVersion: 5,
  cacheSchemaVersion: 'arena-v4-comments',
  cacheMaxAge: 24 * 60 * 60 * 1000, // 1 day
  historyMaxAge: 30 * 24 * 60 * 60 * 1000, // Keep surf history around for a month
  flowMeasurementMaxAge: 30 * 24 * 60 * 60 * 1000, // Natural image dimensions are stable; prune after a month
  maxBlocks: isMobileDevice() ? 150 : 1000, // Maximum blocks to render at once on mobile
  userOverrideBlockLimit: false,     // Whether the user has chosen to override the block limit
  maxBlocksAfterOverride: isMobileDevice() ? 1000 : 5000, // Maximum blocks after user override
  flowGapRem: 1,
  flowBlockWidth: 200,
  flowBlockMaxHeight: 300,
  flowRenderBuffer: isMobileDevice() ? 500 : 800,
  flowCanvasRenderBuffer: 64,
  flowMediaPreloadBuffer: isMobileDevice() ? 240 : 480,
  flowImagePreloadMax: isMobileDevice() ? 72 : 144,
  flowGifPreloadMax: isMobileDevice() ? 8 : 16,
  flowImageCacheMax: isMobileDevice() ? 160 : 320,
  flowBlockPadding: 5,
  flowBorderWidth: 2,
  flowTextFontSize: 16,
  flowTextLineHeight: 20,
  flowChannelFontSize: 24,
  flowChannelLineHeight: 29,
  flowZoomMin: 0.5,
  flowZoomMax: 2,
  connectionsPerPage: 24,
  commentsPerPage: 24,
  myChannelsPerPage: 100,
  recentChannelsLimit: 100,
  myChannelsCacheAge: 5 * 60 * 1000,
  userViewMaxPages: 10,
  // An embed fetches only the newest blocks: one page fills a canvas, and
  // flow draws after the first of its pages.
  embedMaxBlocks: { canvas: 100, flow: 300 },
  version: '5.0.0' // Canvas mode, tiling File manager, editing and undo history
};

// An embed (#slug?…&embed) is read only, and stays one for the page's life.
const IS_EMBED = (() => {
  const hash = window.location.hash;
  const at = hash.indexOf("?");
  return at >= 0 && new URLSearchParams(hash.slice(at + 1)).has("embed");
})();

// --- Deferred code ------------------------------------------------------------
// File mode, the right-click menus and undo aren't needed to show a channel,
// so index.html doesn't load them: the app loads them once it has started,
// and an embed only if it opens File mode. Scripts run in this order.
const LAZY_SCRIPTS = ["js/file.js", "js/panes.js", "js/context-menu.js", "js/history.js"];
const LAZY_STYLES = ["css/file.css", "css/panes.css"];
const lazyFiles = new Map();
let lazyCodeLoaded = false;
let lazyCodePromise = null;

function loadLazyFile(tag, attributes) {
  const url = attributes.src || attributes.href;
  if (!lazyFiles.has(url)) {
    const loaded = new Promise((resolve, reject) => {
      const element = Object.assign(document.createElement(tag), attributes);
      element.onload = resolve;
      element.onerror = () => {
        element.remove();
        lazyFiles.delete(url); // a later call tries again
        reject(new Error(`Couldn't load ${url}`));
      };
      document.head.appendChild(element);
    });
    lazyFiles.set(url, loaded);
  }
  return lazyFiles.get(url);
}

// Resolves once all of it has run; safe to call any number of times.
function loadLazyCode() {
  if (lazyCodeLoaded) return Promise.resolve();
  if (!lazyCodePromise) {
    lazyCodePromise = Promise.all([
      ...LAZY_STYLES.map((href) => loadLazyFile("link", { rel: "stylesheet", href })),
      // async = false: added scripts still run in the order they're added.
      ...LAZY_SCRIPTS.map((src) => loadLazyFile("script", { src, async: false })),
    ]).then(() => {
      lazyCodeLoaded = true;
    }, (error) => {
      lazyCodePromise = null;
      throw error;
    });
  }
  return lazyCodePromise;
}

// Helper function to detect mobile devices
function isMobileDevice() {
  return /iPhone|iPad|iPod|Android/i.test(navigator.userAgent);
}

// Global state
const STATE = {
  channelSlugs: [CONFIG.defaultChannel],
  allFetchedBlocks: [],
  blockById: new Map(),
  currentChannelInfo: null,
  currentlyDisplayedBlocks: 0,
  loadFrameId: null,
  cachedBlockPositions: {},
  cachedBlockOrder: [],
  lastTouchEnd: 0,
  layoutMode: 'canvas',
  flow: null,
  flowImageMeasurements: {},
  currentUser: null,
  myChannels: null,
  followingChannels: null,
  recentChannels: null,
  activeDetailToken: null,
  detailStack: []
};
