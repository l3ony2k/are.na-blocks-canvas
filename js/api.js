const arenaAPI = (() => {
  const BASE_URL = 'https://api.are.na/v3';

  function buildHeaders(extraHeaders = {}) {
    const headers = { ...extraHeaders };

    if (CONFIG.accessToken && CONFIG.accessToken.trim()) {
      headers.Authorization = `Bearer ${CONFIG.accessToken.trim()}`;
    }

    return headers;
  }

  // Reads (GET) time out and retry: network errors, timeouts, 429 and
  // 502/503/504 are tried up to READ_RETRIES more times with backoff (a 429
  // waits as long as Retry-After says, capped). Errors carry `status`, or
  // `network` / `timeout`, so views can explain what went wrong.
  const READ_TIMEOUT_MS = 20000;
  const READ_RETRIES = 3;
  const RETRYABLE_STATUS = new Set([429, 502, 503, 504]);

  async function requestJson(path, options = {}) {
    const method = (options.method || 'GET').toUpperCase();
    const retryable = method === 'GET';
    for (let attempt = 0; ; attempt += 1) {
      const backoff = 800 * 2 ** attempt;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), READ_TIMEOUT_MS);
      let response;
      try {
        response = await fetch(`${BASE_URL}${path}`, {
          ...options,
          signal: options.signal || controller.signal,
          headers: buildHeaders(options.headers)
        });
      } catch (cause) {
        clearTimeout(timer);
        if (options.signal?.aborted) throw cause;
        const timedOut = controller.signal.aborted;
        if (retryable && attempt < READ_RETRIES && navigator.onLine !== false) {
          await delay(backoff);
          continue;
        }
        const error = new Error(timedOut ? 'Are.na took too long to answer' : 'Could not reach Are.na');
        error.network = !timedOut;
        error.timeout = timedOut;
        error.cause = cause;
        throw error;
      }
      clearTimeout(timer);

      if (!response.ok && retryable && attempt < READ_RETRIES && RETRYABLE_STATUS.has(response.status)) {
        const retryAfter = Number(response.headers.get('Retry-After'));
        await delay(Number.isFinite(retryAfter) && retryAfter > 0 ? Math.min(retryAfter * 1000, 30000) : backoff);
        continue;
      }

      if (!response.ok) {
        let details = '';

        try {
          const errorBody = await response.json();
          details = errorBody.error || errorBody.message || JSON.stringify(errorBody);
        } catch (error) {
          details = response.statusText;
        }

        const detailSuffix = details ? `: ${details}` : '';
        const error = new Error(`Are.na API ${response.status}${detailSuffix}`);
        error.status = response.status;
        throw error;
      }

      return response.json();
    }
  }

  // --- Write queue -----------------------------------------------------------
  // Every mutating request goes through one serial queue so bulk actions
  // (moving 20 blocks = 40 writes) stay inside Are.na's write budget
  // (free tier: 30/min, 300/hour). The queue spaces requests, pauses when the
  // rate-limit headers say the write bucket is nearly empty, and waits out a
  // 429 before retrying.
  const WRITE_SPACING_MS = 120;
  const WRITE_MAX_RETRIES = 4;
  // A write that never answers would hold up every later write (and undo).
  // It isn't retried: it may have gone through.
  const WRITE_TIMEOUT_MS = 30000;
  const writeQueue = {
    pending: [],
    running: false,
    pausedUntil: 0,
    listeners: new Set()
  };

  function writeQueueState() {
    return {
      queued: writeQueue.pending.length + (writeQueue.running ? 1 : 0),
      waitingUntil: writeQueue.pausedUntil > Date.now() ? writeQueue.pausedUntil : 0
    };
  }

  function notifyWriteQueue() {
    const state = writeQueueState();
    writeQueue.listeners.forEach(listener => {
      try {
        listener(state);
      } catch (error) {
        console.error('Write queue listener failed:', error);
      }
    });
  }

  function onWriteQueueChange(listener) {
    writeQueue.listeners.add(listener);
    return () => writeQueue.listeners.delete(listener);
  }

  const delay = ms => new Promise(resolve => setTimeout(resolve, Math.max(0, ms)));

  function readRateLimit(response) {
    const bucket = response.headers.get('X-RateLimit-Bucket') || '';
    const remaining = Number(response.headers.get('X-RateLimit-Remaining'));
    const reset = Number(response.headers.get('X-RateLimit-Reset'));
    const retryAfter = Number(response.headers.get('Retry-After'));
    return { bucket, remaining, reset, retryAfter };
  }

  function pauseUntilFromLimit(limit, fallbackMs) {
    if (Number.isFinite(limit.retryAfter) && limit.retryAfter > 0) {
      return Date.now() + limit.retryAfter * 1000;
    }
    if (Number.isFinite(limit.reset) && limit.reset > 0) {
      return Math.max(Date.now() + 1000, limit.reset * 1000 + 250);
    }
    return Date.now() + fallbackMs;
  }

  async function runWriteQueue() {
    if (writeQueue.running) return;
    writeQueue.running = true;
    while (writeQueue.pending.length) {
      const job = writeQueue.pending.shift();
      notifyWriteQueue();
      let attempt = 0;
      for (;;) {
        await delay(writeQueue.pausedUntil - Date.now());
        writeQueue.pausedUntil = 0;
        let response;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), WRITE_TIMEOUT_MS);
        try {
          response = await fetch(`${BASE_URL}${job.path}`, {
            ...job.options,
            headers: buildHeaders(job.options.headers),
            signal: controller.signal
          });
        } catch (error) {
          job.reject(error.name === 'AbortError'
            ? Object.assign(new Error("Are.na didn't answer in time, so this change may or may not have been saved"), { timeout: true })
            : error);
          break;
        } finally {
          clearTimeout(timer);
        }
        const limit = readRateLimit(response);
        if (response.status === 429 && attempt < WRITE_MAX_RETRIES) {
          attempt += 1;
          writeQueue.pausedUntil = pauseUntilFromLimit(limit, 15000 * attempt);
          notifyWriteQueue();
          continue;
        }
        if (response.status === 429) {
          // Out of retries: the bucket is still empty, so hold the next job.
          writeQueue.pausedUntil = pauseUntilFromLimit(limit, 30000);
        } else if (limit.bucket.startsWith('write') && Number.isFinite(limit.remaining) && limit.remaining <= 1) {
          writeQueue.pausedUntil = pauseUntilFromLimit(limit, 30000);
        }
        job.resolve(response);
        break;
      }
      notifyWriteQueue();
      await delay(WRITE_SPACING_MS);
    }
    writeQueue.running = false;
    notifyWriteQueue();
  }

  // Queue a mutating request; resolves with parsed JSON (or null for 204).
  function writeJson(path, options = {}) {
    return new Promise((resolve, reject) => {
      writeQueue.pending.push({ path, options, resolve, reject });
      notifyWriteQueue();
      runWriteQueue();
    }).then(async response => {
      if (!response.ok) {
        let details = '';
        try {
          const errorBody = await response.json();
          details = errorBody.details?.message || errorBody.error || errorBody.message || JSON.stringify(errorBody);
        } catch (error) {
          details = response.statusText;
        }
        const error = new Error(`Are.na API ${response.status}${details ? `: ${details}` : ''}`);
        error.status = response.status;
        throw error;
      }
      if (response.status === 204) return null;
      const text = await response.text();
      return text ? JSON.parse(text) : null;
    });
  }

  function jsonBody(method, body) {
    return {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    };
  }

  function normalizeRichContent(value) {
    if (!value || typeof value !== 'object') {
      return null;
    }

    return {
      markdown: value.markdown || '',
      html: value.html || '',
      plain: value.plain || ''
    };
  }

  function normalizeEntity(value) {
    if (!value || typeof value !== 'object') {
      return null;
    }

    return {
      id: value.id ?? null,
      type: value.type || null,
      name: value.name || value.full_name || value.title || null,
      slug: value.slug || null,
      avatar: value.avatar || null,
      initials: value.initials || null
    };
  }

  function normalizeSource(value) {
    if (!value || typeof value !== 'object' || !value.url) {
      return null;
    }

    return {
      url: value.url,
      title: value.title || value.url,
      provider: value.provider?.name || value.provider?.title || null
    };
  }

  function normalizeImageVersion(value) {
    if (!value || typeof value !== 'object') {
      return null;
    }

    const url = value.src || value.url || null;
    if (!url) {
      return null;
    }

    return {
      url,
      url2x: value.src_2x || null,
      width: value.width ?? null,
      height: value.height ?? null
    };
  }

  function normalizeImageSet(value) {
    if (!value || typeof value !== 'object') {
      return null;
    }

    const original = value.src ? {
      url: value.src,
      url2x: null,
      width: value.width ?? null,
      height: value.height ?? null
    } : null;

    const small = normalizeImageVersion(value.small);
    const medium = normalizeImageVersion(value.medium);
    const large = normalizeImageVersion(value.large);
    const square = normalizeImageVersion(value.square);
    const preview = small || medium || large || square || original;
    const display = medium || large || small || square || original;

    return {
      original,
      preview,
      thumb: small || square || medium || large || original,
      small,
      medium,
      display,
      large: large || medium || small || original,
      square,
      altText: value.alt_text || null,
      width: value.width ?? display?.width ?? original?.width ?? null,
      height: value.height ?? display?.height ?? original?.height ?? null,
      aspectRatio: value.aspect_ratio ?? null
    };
  }

  function normalizeConnection(value) {
    if (!value || typeof value !== 'object') {
      return null;
    }

    return {
      id: value.id ?? null,
      position: value.position ?? null,
      pinned: Boolean(value.pinned),
      can: value.can || null,
      connectedAt: value.connected_at || null,
      connectedBy: normalizeEntity(value.connected_by)
    };
  }

  function normalizeCounts(value) {
    if (!value || typeof value !== 'object') {
      return null;
    }

    return {
      blocks: value.blocks ?? null,
      channels: value.channels ?? null,
      contents: value.contents ?? null,
      collaborators: value.collaborators ?? null,
      followers: value.followers ?? null,
      following: value.following ?? null
    };
  }

  function normalizeKind(type) {
    switch (type) {
      case 'Channel':
        return 'channel';
      case 'Text':
        return 'text';
      case 'Image':
        return 'image';
      case 'Link':
        return 'link';
      case 'Attachment':
        return 'attachment';
      case 'Embed':
        return 'embed';
      default:
        return 'unknown';
    }
  }

  function normalizeArenaItem(value) {
    const description = normalizeRichContent(value.description);
    const content = normalizeRichContent(value.content);
    const kind = normalizeKind(value.type);
    const imageVersions = normalizeImageSet(value.image);

    return {
      id: value.id,
      kind,
      rawType: value.type || null,
      title: value.title || value.source?.title || null,
      slug: value.slug || null,
      descriptionHtml: description?.html || null,
      descriptionPlain: description?.plain || null,
      descriptionMarkdown: description?.markdown || null,
      textHtml: content?.html || null,
      textPlain: content?.plain || null,
      textMarkdown: content?.markdown || null,
      altText: value.image?.alt_text || null,
      can: value.can || null,
      visibility: value.visibility || null,
      state: value.state || null,
      createdAt: value.created_at || null,
      updatedAt: value.updated_at || null,
      owner: normalizeEntity(value.owner || value.user),
      source: normalizeSource(value.source),
      connection: normalizeConnection(value.connection),
      counts: normalizeCounts(value.counts),
      commentCount: value.comment_count ?? null,
      imageVersions,
      coverImageVersions: kind === 'channel' ? imageVersions : null,
      attachment: value.attachment || null,
      embed: value.embed || null,
      arenaUrl: kind === 'channel'
        ? `https://www.are.na/channel/${value.slug}`
        : `https://www.are.na/block/${value.id}`
    };
  }

  async function getChannel(id) {
    const data = await requestJson(`/channels/${encodeURIComponent(id)}`);
    return normalizeArenaItem(data);
  }

  async function getChannelContentsPage(id, page = 1, per = 100, sort = 'position_asc') {
    const params = new URLSearchParams({
      page: String(page),
      per: String(per),
      sort
    });

    const response = await requestJson(`/channels/${encodeURIComponent(id)}/contents?${params.toString()}`);

    return {
      data: Array.isArray(response.data) ? response.data.map(normalizeArenaItem) : [],
      meta: response.meta || {
        current_page: page,
        per_page: per,
        total_pages: 1,
        total_count: 0,
        has_more_pages: false
      }
    };
  }

  async function getAllChannelContents(id, options = {}) {
    const per = options.per || 100;
    const sort = options.sort || 'position_asc';
    const onPageLoaded = options.onPageLoaded;

    const firstPage = await getChannelContentsPage(id, 1, per, sort);
    const pages = [firstPage];
    let loaded = firstPage.data.length;

    if (onPageLoaded) {
      onPageLoaded({
        page: 1,
        loaded,
        pageCount: firstPage.data.length,
        total: firstPage.meta.total_count
      });
    }

    // At most a few pages at a time: firing them all at once (20 for a
    // 2,000-block channel) runs into the rate limit and leaves gaps.
    const PAGE_CONCURRENCY = 4;
    const remaining = [];
    for (let page = 2; page <= (firstPage.meta.total_pages || 1); page += 1) remaining.push(page);
    const pageErrors = [];
    let cursor = 0;
    const worker = async () => {
      while (cursor < remaining.length) {
        const page = remaining[cursor++];
        try {
          const result = await getChannelContentsPage(id, page, per, sort);
          pages[page - 1] = result;
          loaded += result.data.length;
          if (onPageLoaded) {
            onPageLoaded({ page, loaded, pageCount: result.data.length, total: firstPage.meta.total_count });
          }
        } catch (error) {
          pageErrors.push(error);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(PAGE_CONCURRENCY, remaining.length) }, worker));

    const orderedPages = pages.filter(Boolean).sort((left, right) => {
      return left.meta.current_page - right.meta.current_page;
    });

    return {
      data: orderedPages.flatMap(page => page.data),
      meta: firstPage.meta,
      pageErrors
    };
  }

  async function getChannelFollowerCount(id) {
    const response = await Promise.race([
      requestJson(`/channels/${encodeURIComponent(id)}/followers?per=1&page=1`),
      new Promise((_, reject) => {
        setTimeout(() => reject(new Error('Follower request timed out')), 6000);
      })
    ]);
    return response.meta?.total_count ?? 0;
  }

  async function getMe() {
    const data = await requestJson('/me');
    return {
      id: data.id ?? null,
      slug: data.slug || null,
      name: data.name || null,
      avatar: data.avatar || null,
      initials: data.initials || null
    };
  }

  function normalizePagedList(response, page, per) {
    return {
      data: Array.isArray(response.data) ? response.data.map(normalizeArenaItem) : [],
      meta: response.meta || {
        current_page: page,
        per_page: per,
        total_pages: 1,
        total_count: 0,
        has_more_pages: false
      }
    };
  }

  // Channels created by a user; when authenticated as that user this
  // includes private channels. Asks for the most recently updated first
  // (updated_at_desc), so the first page holds the channels in use now.
  async function getUserChannelsPage(userId, page = 1, per = 100) {
    const params = new URLSearchParams({
      page: String(page),
      per: String(per),
      type: 'Channel',
      // Newest first, so page 1 holds the most recently updated channels.
      sort: 'updated_at_desc'
    });
    const response = await requestJson(`/users/${encodeURIComponent(userId)}/contents?${params.toString()}`);
    const result = normalizePagedList(response, page, per);
    result.data.sort((left, right) => String(right.updatedAt || '').localeCompare(String(left.updatedAt || '')));
    return result;
  }

  // Channels a user follows. The API can only sort by follow date, so
  // callers re-sort by channel update time client-side.
  async function getUserFollowingChannelsPage(userId, page = 1, per = 100) {
    const params = new URLSearchParams({
      page: String(page),
      per: String(per),
      type: 'Channel'
    });
    const response = await requestJson(`/users/${encodeURIComponent(userId)}/following?${params.toString()}`);
    return normalizePagedList(response, page, per);
  }

  async function getUserProfile(userId) {
    const data = await requestJson(`/users/${encodeURIComponent(userId)}`);
    return {
      id: data.id ?? null,
      slug: data.slug || null,
      name: data.name || null,
      avatar: data.avatar || null,
      initials: data.initials || null,
      bioHtml: data.bio?.html || null,
      createdAt: data.created_at || null,
      counts: {
        channels: data.counts?.channels ?? null,
        followers: data.counts?.followers ?? null,
        following: data.counts?.following ?? null
      }
    };
  }

  // The authenticated user's activity feed; returns canvas-renderable
  // items extracted from feed activities, newest first.
  async function getFeedItems(limit = 100) {
    const response = await requestJson(`/me/feed?limit=${Math.min(100, limit)}`);
    const activities = Array.isArray(response.data) ? response.data : [];
    const renderable = new Set(['Text', 'Image', 'Link', 'Attachment', 'Embed', 'Channel']);
    const seen = new Set();
    const items = [];

    activities.forEach(activity => {
      const subject = activity?.item;
      if (!subject || !renderable.has(subject.type)) {
        return;
      }
      const key = `${subject.type}:${subject.id}`;
      if (seen.has(key)) {
        return;
      }
      seen.add(key);
      items.push(normalizeArenaItem(subject));
    });

    return items;
  }

  // Channels a block appears in (its connections).
  async function getBlockConnectionsPage(blockId, page = 1, per = 24) {
    const params = new URLSearchParams({
      page: String(page),
      per: String(per),
      sort: 'created_at_desc'
    });
    const response = await requestJson(`/blocks/${encodeURIComponent(blockId)}/connections?${params.toString()}`);
    return normalizePagedList(response, page, per);
  }

  // Channels a channel appears in.
  async function getChannelConnectionsPage(id, page = 1, per = 24) {
    const params = new URLSearchParams({
      page: String(page),
      per: String(per),
      sort: 'created_at_desc'
    });
    const response = await requestJson(`/channels/${encodeURIComponent(id)}/connections?${params.toString()}`);
    return normalizePagedList(response, page, per);
  }

  async function getBlockCommentsPage(blockId, page = 1, per = 24) {
    const params = new URLSearchParams({
      page: String(page),
      per: String(per)
    });
    const response = await requestJson(`/blocks/${encodeURIComponent(blockId)}/comments?${params.toString()}`);
    return {
      data: (Array.isArray(response.data) ? response.data : []).map(comment => ({
        id: comment.id,
        bodyHtml: comment.body?.html || null,
        bodyPlain: comment.body?.plain || '',
        createdAt: comment.created_at || null,
        user: normalizeEntity(comment.user)
      })),
      meta: response.meta || { total_count: 0, has_more_pages: false, current_page: page }
    };
  }

  // Connect a block or channel to a target channel. Requires a write-scope token.
  // `position` (1-indexed, higher = nearer the top) inserts at an exact spot.
  async function createConnection(connectableId, channelId, connectableType = 'Block', options = {}) {
    const target = { id: channelId };
    if (Number.isInteger(options.position) && options.position > 0) {
      target.position = options.position;
    }
    const response = await writeJson('/connections', jsonBody('POST', {
      connectable_type: connectableType,
      connectable_id: connectableId,
      channels: [target]
    }));
    const connection = Array.isArray(response?.data) ? response.data[0] : response?.data || response;
    return {
      id: connection?.id ?? null,
      position: connection?.position ?? null,
      connectedAt: connection?.connected_at || null,
      connectedBy: normalizeEntity(connection?.connected_by)
    };
  }

  async function deleteConnection(connectionId) {
    await writeJson(`/connections/${encodeURIComponent(connectionId)}`, { method: 'DELETE' });
  }

  // Reorder within a channel. movement: insert_at | move_to_top |
  // move_to_bottom | move_up | move_down.
  async function moveConnection(connectionId, movement, position) {
    const body = { movement };
    if (movement === 'insert_at') body.position = position;
    const response = await writeJson(`/connections/${encodeURIComponent(connectionId)}/move`, jsonBody('POST', body));
    return { id: response?.id ?? connectionId, position: response?.position ?? null };
  }

  // Create a block from a URL or text and connect it to one channel.
  async function createBlock(value, channelId, options = {}) {
    const target = { id: channelId };
    if (Number.isInteger(options.position) && options.position > 0) {
      target.position = options.position;
    }
    const body = { value, channels: [target] };
    ['title', 'description'].forEach(key => {
      if (options[key]) body[key] = options[key];
    });
    if (options.altText) body.alt_text = options.altText;
    const response = await writeJson('/blocks', jsonBody('POST', body));
    return normalizeArenaItem(response?.data || response);
  }

  async function updateBlock(blockId, fields) {
    const body = {};
    if (fields.title !== undefined) body.title = fields.title;
    if (fields.description !== undefined) body.description = fields.description;
    if (fields.content !== undefined) body.content = fields.content;
    if (fields.altText !== undefined) body.alt_text = fields.altText;
    const response = await writeJson(`/blocks/${encodeURIComponent(blockId)}`, jsonBody('PUT', body));
    return normalizeArenaItem(response?.data || response);
  }

  async function createChannel(fields) {
    const body = { title: fields.title };
    if (fields.visibility) body.visibility = fields.visibility;
    if (fields.description) body.description = fields.description;
    const response = await writeJson('/channels', jsonBody('POST', body));
    return normalizeArenaItem(response?.data || response);
  }

  async function updateChannel(channelId, fields) {
    const body = {};
    if (fields.title !== undefined) body.title = fields.title;
    if (fields.visibility !== undefined) body.visibility = fields.visibility;
    if (fields.description !== undefined) body.description = fields.description || null;
    const response = await writeJson(`/channels/${encodeURIComponent(channelId)}`, jsonBody('PUT', body));
    return normalizeArenaItem(response?.data || response);
  }

  async function deleteChannel(channelId) {
    await writeJson(`/channels/${encodeURIComponent(channelId)}`, { method: 'DELETE' });
  }

  // Step 1 of an upload: presigned S3 PUT URLs (max 50 files per call).
  async function presignUploads(files) {
    const response = await writeJson('/uploads/presign', jsonBody('POST', {
      files: files.map(file => ({
        filename: file.name || 'upload',
        content_type: file.type || 'application/octet-stream'
      }))
    }));
    return Array.isArray(response?.files) ? response.files : [];
  }

  // Step 2: PUT the bytes straight to S3, with progress. Returns the URL that
  // step 3 (createBlock) takes as its value.
  function uploadToPresignedUrl(presigned, file, onProgress, signal) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('PUT', presigned.upload_url);
      xhr.setRequestHeader('Content-Type', presigned.content_type || file.type || 'application/octet-stream');
      xhr.upload.onprogress = event => {
        if (event.lengthComputable && onProgress) onProgress(event.loaded / event.total);
      };
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          resolve(`https://s3.amazonaws.com/arena_images-temp/${presigned.key}`);
        } else {
          reject(new Error(`Upload failed (${xhr.status})`));
        }
      };
      xhr.onerror = () => reject(new Error('Upload blocked by the network or by S3 (CORS)'));
      // Without a limit a stalled upload would hold its history entry (and
      // with it undo) forever.
      xhr.timeout = 10 * 60 * 1000;
      xhr.ontimeout = () => reject(Object.assign(new Error('Upload timed out'), { timeout: true }));
      xhr.onabort = () => reject(Object.assign(new Error('Upload cancelled'), { cancelled: true }));
      if (signal) {
        if (signal.aborted) {
          xhr.abort();
          return;
        }
        signal.addEventListener('abort', () => xhr.abort(), { once: true });
      }
      xhr.send(file);
    });
  }

  return {
    getChannel,
    getChannelContentsPage,
    getAllChannelContents,
    getChannelFollowerCount,
    getMe,
    getUserChannelsPage,
    getUserFollowingChannelsPage,
    getUserProfile,
    getFeedItems,
    getBlockConnectionsPage,
    getChannelConnectionsPage,
    getBlockCommentsPage,
    createConnection,
    deleteConnection,
    moveConnection,
    createBlock,
    updateBlock,
    createChannel,
    updateChannel,
    deleteChannel,
    presignUploads,
    uploadToPresignedUrl,
    onWriteQueueChange,
    writeQueueState,
    normalizeArenaItem
  };
})();

async function fetchChannelInfo(slug) {
  outputLog(`[fetchChannelInfo] Fetching channel "${slug}" info...`);

  try {
    const channel = await arenaAPI.getChannel(slug);
    outputLog(`[fetchChannelInfo] Channel "${slug}" info: ${channel.title}`);
    return channel;
  } catch (error) {
    outputLog(`[fetchChannelInfo] Error fetching channel info: ${error.message}`);
    return null;
  }
}
