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
    if (!this.ready) this.ready = this.initDB();
    await this.ready;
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
      // DOM order captures the current stacking order, but is empty or
      // partial in flow mode / during progressive loads. Fall back to the
      // in-memory order for any blocks not currently rendered so the saved
      // order never loses entries.
      const domOrder = Array.from(document.querySelectorAll('.block')).map(el => el.dataset.blockId);
      const seen = new Set(domOrder.map(String));
      const rest = (STATE.cachedBlockOrder || [])
        .map(String)
        .filter(id => !seen.has(id));

      tx.objectStore('channels').put({
        slug,
        data,
        cacheVersion: CONFIG.cacheSchemaVersion,
        positions: STATE.cachedBlockPositions,
        order: [...domOrder, ...rest],
        timestamp: Date.now()
      });
    });
  }

  getChannel(slug) {
    return this.run('channels', 'readonly', (tx) => {
      const request = tx.objectStore('channels').get(slug);
      return () => {
        const result = request.result;
        return result && result.cacheVersion !== CONFIG.cacheSchemaVersion ? null : result;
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

  addToHistory(slug, title, channel = null) {
    return this.run('history', 'readwrite', (tx) => {
      tx.objectStore('history').add({
        slug,
        title,
        visibility: channel?.visibility || null,
        counts: channel?.counts || null,
        owner: channel?.owner || null,
        updatedAt: channel?.updatedAt || null,
        timestamp: Date.now()
      });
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
    const stores = ['channels', 'flowMeasurements'];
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
      flowMeasurements: CONFIG.flowMeasurementMaxAge || maxAge
    };
    const stores = Object.keys(maxAges);

    return this.run(stores, 'readwrite', (tx) => {
      stores.forEach((name) => {
        // Only walk the expired entries.
        const expired = IDBKeyRange.upperBound(now - maxAges[name], true);
        const request = tx.objectStore(name).index('timestamp').openCursor(expired);
        request.onsuccess = (event) => {
          const cursor = event.target.result;
          if (cursor) {
            cursor.delete();
            cursor.continue();
          }
        };
      });
    });
  }
}

// Global database instance
const arenaDB = new ArenaDB();
