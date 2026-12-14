class ArenaDB {
  constructor() {
    this.dbName = CONFIG.dbName;
    this.dbVersion = CONFIG.dbVersion;
    this.db = null;
    this.ready = this.initDB();
  }

  async initDB() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(this.dbName, this.dbVersion);
      // Another tab holding an older version blocks the upgrade; don't hang
      // the app on it (callers fall back to the network).
      const timer = setTimeout(() => reject(new Error('IndexedDB did not open in time')), 5000);
      request.onblocked = () => console.warn('IndexedDB upgrade blocked by another open tab');

      request.onerror = () => {
        clearTimeout(timer);
        reject(request.error);
      };
      // Even after the timeout: an open that finishes late still counts.
      request.onsuccess = () => {
        clearTimeout(timer);
        this.db = request.result;
        // A newer version opening in another tab: let it upgrade (the next
        // call here opens the database again).
        this.db.onversionchange = () => {
          this.db.close();
          this.db = null;
          this.ready = null;
        };
        resolve();
      };

      request.onupgradeneeded = (event) => {
        const db = event.target.result;
        const tx = event.target.transaction;

        if (!db.objectStoreNames.contains('channels')) {
          const channelStore = db.createObjectStore('channels', { keyPath: 'slug' });
          channelStore.createIndex('timestamp', 'timestamp', { unique: false });
        }

        if (!db.objectStoreNames.contains('history')) {
          const historyStore = db.createObjectStore('history', { keyPath: 'id', autoIncrement: true });
          historyStore.createIndex('timestamp', 'timestamp', { unique: false });
          historyStore.createIndex('slug', 'slug', { unique: false });
        }

        // A channel's canvas layout (positions, stacking order) lives apart
        // from its cached contents: moving a block rewrites a few KB, not
        // the whole channel, and doesn't make the contents look fresh.
        if (!db.objectStoreNames.contains('layouts')) {
          const layoutStore = db.createObjectStore('layouts', { keyPath: 'slug' });
          layoutStore.createIndex('timestamp', 'timestamp', { unique: false });
        }

        if (!db.objectStoreNames.contains('flowMeasurements')) {
          const measurementStore = db.createObjectStore('flowMeasurements', { keyPath: 'blockId' });
          measurementStore.createIndex('timestamp', 'timestamp', { unique: false });
        }

        // Cached channels from before version 3 use an old shape.
        if (event.oldVersion < 3 && tx && db.objectStoreNames.contains('channels')) {
          tx.objectStore('channels').clear();
        }
      };
    });
  }

  // Run `work(tx)` in one transaction and resolve once it commits, with what
  // `work` returned (a function is called then, to read request results).
  async run(stores, mode, work) {
    if (!this.db) {
      if (!this.ready) this.ready = this.initDB();
      const ready = this.ready;
      try {
        await ready;
      } catch (error) {
        // A failed or slow open isn't final: the next call tries again.
        if (this.ready === ready) this.ready = null;
        throw error;
      }
    }
    return new Promise((resolve, reject) => {
      const tx = this.db.transaction(stores, mode);
      const result = work(tx);
      tx.oncomplete = () => resolve(typeof result === 'function' ? result() : result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }

  saveChannel(slug, data) {
    return this.run('channels', 'readwrite', (tx) => {
      tx.objectStore('channels').put({
        slug,
        data,
        cacheVersion: CONFIG.cacheSchemaVersion,
        timestamp: Date.now()
      });
    });
  }

  saveLayout(slug, positions, order) {
    return this.run('layouts', 'readwrite', (tx) => {
      tx.objectStore('layouts').put({ slug, positions, order, timestamp: Date.now() });
    });
  }

  getLayout(slug) {
    return this.run('layouts', 'readonly', (tx) => {
      const request = tx.objectStore('layouts').get(slug);
      return () => request.result || null;
    });
  }

  // The cached contents, with the layout as `positions` and `order` (older
  // records kept them inside the channel record).
  getChannel(slug) {
    return this.run(['channels', 'layouts'], 'readonly', (tx) => {
      const channel = tx.objectStore('channels').get(slug);
      const layout = tx.objectStore('layouts').get(slug);
      return () => {
        const result = channel.result;
        if (!result || result.cacheVersion !== CONFIG.cacheSchemaVersion) return null;
        return layout.result ? { ...result, positions: layout.result.positions, order: layout.result.order } : result;
      };
    });
  }

  async saveFlowImageMeasurement(blockId, sourceUrl, width, height) {
    if (!sourceUrl || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      return;
    }

    return this.run('flowMeasurements', 'readwrite', (tx) => {
      tx.objectStore('flowMeasurements').put({
        blockId: String(blockId),
        sourceUrl,
        width,
        height,
        timestamp: Date.now()
      });
    });
  }

  async getFlowImageMeasurements(blockIds, maxAge = CONFIG.flowMeasurementMaxAge) {
    const ids = [...new Set((blockIds || []).map((id) => String(id)))];
    if (ids.length === 0) {
      return {};
    }

    return this.run('flowMeasurements', 'readonly', (tx) => {
      const store = tx.objectStore('flowMeasurements');
      const measurements = {};
      const cutoff = Date.now() - maxAge;

      ids.forEach((id) => {
        const request = store.get(id);
        request.onsuccess = () => {
          const value = request.result;
          if (value && value.timestamp >= cutoff) {
            measurements[id] = value;
          }
        };
      });
      return measurements;
    });
  }

  // One entry per slug: drop the slug's older visits, so the store (and the
  // newest-first walk in getHistory) stays as small as the set of channels.
  addToHistory(slug, title, channel = null) {
    return this.run('history', 'readwrite', (tx) => {
      const store = tx.objectStore('history');
      const entry = {
        slug,
        title,
        visibility: channel?.visibility || null,
        counts: channel?.counts || null,
        owner: channel?.owner || null,
        updatedAt: channel?.updatedAt || null,
        timestamp: Date.now()
      };
      // Add only once the old entries are gone: the cursor would otherwise
      // walk on into the new one and delete it too.
      const older = store.index('slug').openKeyCursor(IDBKeyRange.only(slug));
      older.onsuccess = () => {
        const cursor = older.result;
        if (cursor) {
          store.delete(cursor.primaryKey);
          cursor.continue();
        } else {
          store.add(entry);
        }
      };
    });
  }

  // Newest first, one entry per slug.
  getHistory(limit = 50) {
    return this.run('history', 'readonly', (tx) => {
      const request = tx.objectStore('history').index('timestamp').openCursor(null, 'prev');
      const history = [];
      const seenSlugs = new Set();

      request.onsuccess = (event) => {
        const cursor = event.target.result;
        if (cursor && history.length < limit) {
          if (!seenSlugs.has(cursor.value.slug)) {
            seenSlugs.add(cursor.value.slug);
            history.push(cursor.value);
          }
          cursor.continue();
        }
      };
      return history;
    });
  }

  // Drop one channel's cached contents (after it was edited elsewhere).
  deleteChannel(slug) {
    return this.run('channels', 'readwrite', (tx) => {
      tx.objectStore('channels').delete(slug);
    });
  }

  clearChannels() {
    const stores = ['channels', 'layouts', 'flowMeasurements'];
    return this.run(stores, 'readwrite', (tx) => {
      stores.forEach((name) => tx.objectStore(name).clear());
    });
  }

  clearOldCache(maxAge = CONFIG.cacheMaxAge) {
    const now = Date.now();
    const maxAges = {
      channels: maxAge,
      // Surf history powers "recently surfed", so it outlives block caches.
      history: CONFIG.historyMaxAge || maxAge,
      // A layout outlives its cached contents: it's what you arranged.
      layouts: CONFIG.historyMaxAge || maxAge,
      flowMeasurements: CONFIG.flowMeasurementMaxAge || maxAge
    };
    const stores = Object.keys(maxAges);

    return this.run(stores, 'readwrite', (tx) => {
      stores.forEach((name) => {
        // Only walk the expired entries, by key: a value cursor would read
        // (and deserialize) every expired channel record just to drop it.
        const store = tx.objectStore(name);
        const expired = IDBKeyRange.upperBound(now - maxAges[name], true);
        const request = store.index('timestamp').openKeyCursor(expired);
        request.onsuccess = (event) => {
          const cursor = event.target.result;
          if (cursor) {
            store.delete(cursor.primaryKey);
            cursor.continue();
          }
        };
      });
    });
  }
}

// Global database instance
// An embed keeps nothing on the visitor's device. Inside another site's page
// the browser gives it a separate store per site, so a cache would rarely be
// reused, and opening one costs time on every cold load. Reads find nothing;
// writes are dropped.
const NO_STORAGE_DB = {
  ready: Promise.resolve(),
  getLayout: async () => null,
  getChannel: async () => null,
  getFlowImageMeasurements: async () => ({}),
  getHistory: async () => [],
  saveChannel: async () => {},
  saveLayout: async () => {},
  saveFlowImageMeasurement: async () => {},
  addToHistory: async () => {},
  deleteChannel: async () => {},
  clearChannels: async () => {},
  clearOldCache: async () => {},
};

const arenaDB = IS_EMBED ? NO_STORAGE_DB : new ArenaDB();
