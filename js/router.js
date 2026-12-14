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

// "@user" pages and the "!feed" are read-only lists, everything else is a channel.
function slugKind(slug) {
  return slug.startsWith("@") ? "user" : slug.startsWith("!") ? "feed" : "channel";
}

class Router {
  constructor() {
    this.currentSlug = null;
    this.isNavigating = false;
    // The newest navigation asked for while one was loading; it runs next
    // instead of being dropped.
    this.queued = null;
    
    window.addEventListener('popstate', (event) => {
      if (event.state && event.state.slug) {
        this.openLinkedView(false);
      }
    });

    // A pasted link: a new channel, or the same one with another view.
    window.addEventListener('hashchange', () => {
      const view = parseViewHash(window.location.hash);
      if (!view.slug) return;
      if (view.slug !== this.currentSlug) {
        this.openLinkedView(false);
      } else if (formatViewHash({ ...currentView(), embed: IS_EMBED }) !== window.location.hash) {
        this.openLinkedView(true);
      }
    });
  }

  getSlugFromHash() {
    return splitViewHash(window.location.hash).slug;
  }

  // Shows the view the address bar's link describes (mode, flow position,
  // panes, open block) on top of the visitor's own settings.
  openLinkedView(forceRefresh) {
    const view = parseViewHash(window.location.hash);
    const slug = view.slug || STATE.channelSlugs[0] || CONFIG.defaultChannel;
    applyLinkedView({ ...view, slug });
    // File mode keeps its panes across navigations: a linked layout replaces them.
    if (view.mode === 'file' && view.panes && PANES.active) exitPanesMode();
    this.navigate(slug, false, forceRefresh);
  }

  async navigate(slug, addToHistory = true, forceRefresh = false) {
    // An embed shows one channel; anything else opens in the full app.
    if (IS_EMBED && this.currentSlug && slug !== this.currentSlug) {
      openInFullApp(slug);
      return;
    }
    if (this.isNavigating) {
      this.queued = { slug, addToHistory, forceRefresh };
      return;
    }
    if (slug === this.currentSlug && !forceRefresh) return;
    
    this.isNavigating = true;
    this.currentSlug = slug;

    document.title = `${slug} | are.na blocks canvas`;

    if (addToHistory) {
      history.pushState({ slug }, '', `#${slug}`);
    }

    const refreshInputDisplay = () => {
      updateChannelInputDisplay();
    };
    // History is a nicety: a failing IndexedDB write mustn't fail a load.
    const remember = (title, info) => IS_EMBED ? Promise.resolve() : arenaDB.addToHistory(slug, title, info)
      .catch((error) => console.warn('Failed to save history:', error));

    try {
      document.getElementById('channel-slug-input').value = slug;

      // updateChannel() owns the loading overlay: it shows it for a canvas
      // load and always hides it again (File mode panes show their own).
      const shown = await updateChannel(slug, forceRefresh);
      // A failed load isn't "current": asking for it again must retry.
      if (shown === false && this.currentSlug === slug) this.currentSlug = null;
      refreshInputDisplay();

      // Special views (@user, !feed) have no channel behind them; the view
      // loader fills STATE.currentChannelInfo itself.
      if (slugKind(slug) !== 'channel') {
        if (slug.startsWith('@') && STATE.currentChannelInfo) {
          await remember(STATE.currentChannelInfo.title);
        }
      } else {
        // The canvas load already fetched the channel; File mode's pane
        // fetches its own, so only ask again when nothing matches.
        const known = STATE.currentChannelInfo;
        const channelInfo = known?.id && known.slug === slug ? known : await fetchChannelInfo(slug);
        if (channelInfo) {
          STATE.currentChannelInfo = channelInfo;
          document.title = `${channelInfo.title || slug} | are.na blocks canvas`;
          refreshInputDisplay();
          await remember(channelInfo.title, channelInfo);
          STATE.recentChannels = null;
          loadRecentChannels(true).catch(() => {});
        }
        // No info: the canvas shows its own error toast and a pane its own
        // error state.
      }
    } catch (error) {
      console.error('Navigation error:', error);
      showToast({ message: `Couldn't open "${slug}": ${error.message}`, seconds: 6 });
    } finally {
      this.isNavigating = false;
      const next = this.queued;
      this.queued = null;
      if (next && (next.slug !== this.currentSlug || next.forceRefresh)) {
        this.navigate(next.slug, next.addToHistory, next.forceRefresh);
      } else {
        openLinkedBlock();
        syncViewUrl();
      }
    }
  }

  init() {
    const view = parseViewHash(window.location.hash);
    const initialSlug = view.slug || STATE.channelSlugs[0];
    applyLinkedView({ ...view, slug: initialSlug });
    history.replaceState({ slug: initialSlug }, '', view.slug ? window.location.hash : `#${initialSlug}`);
    this.navigate(initialSlug, false);
  }
}

// Global routing instance
const router = new Router();
