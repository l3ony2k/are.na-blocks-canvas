class Router {
  constructor() {
    this.currentSlug = null;
    this.isNavigating = false;
    // The newest navigation asked for while one was loading; it runs next
    // instead of being dropped.
    this.queued = null;
    
    window.addEventListener('popstate', (event) => {
      if (event.state && event.state.slug) {
        this.navigate(event.state.slug, false);
      }
    });

    window.addEventListener('hashchange', () => {
      const slug = this.getSlugFromHash();
      if (slug && slug !== this.currentSlug) {
        this.navigate(slug, false);
      }
    });
  }

  getSlugFromHash() {
    return window.location.hash.slice(1) || null;
  }

  async navigate(slug, addToHistory = true, forceRefresh = false) {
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
      if (typeof updateChannelInputDisplay === 'function') updateChannelInputDisplay();
    };
    // History is a nicety: a failing IndexedDB write mustn't fail a load.
    const remember = (title, info) => arenaDB.addToHistory(slug, title, info)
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
      if (slug.startsWith('@') || slug.startsWith('!')) {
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
          if (typeof loadRecentChannels === 'function') {
            loadRecentChannels(true).catch(() => {});
          }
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
      }
    }
  }

  init() {
    const initialSlug = this.getSlugFromHash() || STATE.channelSlugs[0];
    history.replaceState({ slug: initialSlug }, '', `#${initialSlug}`);
    this.navigate(initialSlug, false);
  }
}

// Global routing instance
const router = new Router();
