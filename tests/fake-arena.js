// An in-memory Are.na API v3, enough of it for the app: channels, their
// ordered connections, blocks, users, comments, the feed and every write the
// app makes. Shared by the Node tests (as a fetch stub) and Playwright (as a
// route handler), so both talk to the same model.
//
// Positions follow what js/panes.js assumes: a channel's connections are
// numbered 1..N with N at the top (sort=position_desc lists top first). A new
// connection without a position goes on top; with one, it takes that number
// and everything at or above it moves up one.

export function createFakeArena({ me = null, token = null } = {}) {
  let nextId = 1000;
  const blocks = new Map();      // id -> raw block
  const channels = new Map();    // id -> { raw, list: [connection] } (list top first)
  const users = new Map();       // slug -> raw user
  const connections = new Map(); // connection id -> { channelId, type, itemId, connected_at }
  const comments = new Map();    // block id -> [raw comment]
  const log = [];                // every request, for assertions
  const state = { me, token, failNext: [], feed: [] };

  const now = () => new Date(Date.UTC(2026, 0, 1) + nextId * 1000).toISOString();

  function addUser(slug, extra = {}) {
    const user = { id: nextId++, type: 'User', slug, name: extra.name || slug, initials: slug.slice(0, 2).toUpperCase(), avatar: null, ...extra };
    users.set(slug, user);
    return user;
  }

  function addChannel({ slug, title = slug, owner = null, visibility = 'public', id = nextId++, can = null } = {}) {
    const raw = {
      id, type: 'Channel', slug, title, visibility, state: 'available',
      created_at: now(), updated_at: now(),
      owner: owner ? users.get(owner) || addUser(owner) : null,
      description: null, can,
    };
    channels.set(id, { raw, list: [] });
    return raw;
  }

  function addBlock(type = 'Text', extra = {}) {
    const id = extra.id ?? nextId++;
    const raw = {
      id, type, title: extra.title ?? `Block ${id}`, state: 'available', visibility: 'public',
      created_at: now(), updated_at: now(), comment_count: 0,
      content: type === 'Text' ? { markdown: `text ${id}`, html: `<p>text ${id}</p>`, plain: `text ${id}` } : null,
      description: null, source: null, image: null, ...extra,
    };
    if (type === 'Image' && !extra.image) {
      const w = 400 + (id % 7) * 50, h = 300 + (id % 5) * 60;
      raw.image = { src: `https://images.test/${id}.png`, width: w, height: h, alt_text: null,
        small: { src: `https://images.test/${id}-s.png`, width: 200, height: Math.round(200 * h / w) },
        medium: { src: `https://images.test/${id}-m.png`, width: 400, height: Math.round(400 * h / w) },
        large: { src: `https://images.test/${id}-l.png`, width: 800, height: Math.round(800 * h / w) } };
    }
    blocks.set(id, raw);
    return raw;
  }

  function channelBySlugOrId(key) {
    for (const entry of channels.values()) {
      if (entry.raw.slug === String(key) || String(entry.raw.id) === String(key)) return entry;
    }
    return null;
  }

  function itemRaw(conn) {
    return conn.type === 'Channel' ? channels.get(conn.itemId)?.raw : blocks.get(conn.itemId);
  }

  // Connect into `channel` at `position` (1..N+1, N+1 = top) or on top.
  function connect(channelKey, itemId, type = 'Block', position = undefined) {
    const entry = channelBySlugOrId(channelKey);
    const n = entry.list.length;
    const p = Number.isInteger(position) && position >= 1 && position <= n ? position : n + 1;
    const conn = { id: nextId++, channelId: entry.raw.id, type, itemId, connected_at: now() };
    connections.set(conn.id, conn);
    entry.list.splice((n + 1) - p, 0, conn);
    entry.raw.updated_at = now();
    return conn;
  }

  function positionOf(entry, conn) {
    return entry.list.length - entry.list.indexOf(conn);
  }

  function serializeItem(entry, conn) {
    const raw = itemRaw(conn);
    const counts = conn.type === 'Channel' ? { contents: channels.get(conn.itemId).list.length } : undefined;
    return {
      ...raw,
      ...(counts ? { counts } : {}),
      connection: { id: conn.id, position: positionOf(entry, conn), pinned: false, connected_at: conn.connected_at, connected_by: state.me ? users.get(state.me) : null },
    };
  }

  function channelJson(entry) {
    return { ...entry.raw, counts: { contents: entry.list.length, blocks: entry.list.filter(c => c.type === 'Block').length, channels: entry.list.filter(c => c.type === 'Channel').length, collaborators: 0, followers: 0 } };
  }

  function paged(items, page, per) {
    const total = items.length;
    const totalPages = Math.max(1, Math.ceil(total / per));
    return {
      data: items.slice((page - 1) * per, page * per),
      meta: { current_page: page, per_page: per, total_pages: totalPages, total_count: total, has_more_pages: page < totalPages },
    };
  }

  const json = (status, body, headers = {}) => ({ status, headers: { 'content-type': 'application/json', ...headers }, body: body === null ? '' : JSON.stringify(body) });
  const notFound = () => json(404, { error: 'Not Found' });

  function sortConnections(entry, sort) {
    const list = entry.list.slice();
    switch (sort) {
      case 'position_asc': return list.reverse();
      case 'created_at_desc': return list.sort((a, b) => b.connected_at.localeCompare(a.connected_at) || b.id - a.id);
      case 'created_at_asc': return list.sort((a, b) => a.connected_at.localeCompare(b.connected_at) || a.id - b.id);
      default: return list; // position_desc
    }
  }

  function handle(method, urlString, bodyText, headers = {}) {
    const url = new URL(urlString);
    const path = url.pathname.replace(/^\/v3/, '');
    const q = url.searchParams;
    const page = Number(q.get('page') || 1);
    const per = Number(q.get('per') || 24);
    const body = bodyText ? JSON.parse(bodyText) : null;
    log.push({ method, path, query: Object.fromEntries(q), body });

    const injected = state.failNext.findIndex(f => (!f.method || f.method === method) && (!f.path || f.path.test(path)));
    if (injected >= 0) {
      const [fail] = state.failNext.splice(injected, 1);
      return json(fail.status, { error: fail.error || 'injected' }, fail.headers || {});
    }

    const auth = headers.authorization || headers.Authorization;
    const authed = state.token && auth === `Bearer ${state.token}`;
    const seg = path.split('/').filter(Boolean).map(decodeURIComponent);

    if (method === 'GET') {
      if (seg[0] === 'me' && seg.length === 1) return authed ? json(200, users.get(state.me)) : json(401, { error: 'Unauthorized' });
      if (seg[0] === 'me' && seg[1] === 'feed') return json(200, { data: state.feed.map(item => ({ item })) });
      if (seg[0] === 'channels') {
        const entry = channelBySlugOrId(seg[1]);
        if (!entry) return notFound();
        if (entry.raw.visibility === 'private' && !authed) return notFound();
        if (seg.length === 2) return json(200, channelJson(entry));
        if (seg[2] === 'contents') {
          const list = sortConnections(entry, q.get('sort') || 'position_desc').map(c => serializeItem(entry, c));
          return json(200, paged(list, page, per));
        }
        if (seg[2] === 'followers') return json(200, paged([], page, per));
        if (seg[2] === 'connections') return json(200, paged(channelsContaining('Channel', entry.raw.id), page, per));
      }
      if (seg[0] === 'blocks') {
        const block = blocks.get(Number(seg[1]));
        if (!block) return notFound();
        if (seg.length === 2) return json(200, block);
        if (seg[2] === 'connections') return json(200, paged(channelsContaining('Block', block.id), page, per));
        if (seg[2] === 'comments') return json(200, paged(comments.get(block.id) || [], page, per));
      }
      if (seg[0] === 'users') {
        const user = users.get(seg[1]);
        if (!user) return notFound();
        if (seg.length === 2) return json(200, { ...user, counts: { channels: 0, followers: 0, following: 0 } });
        if (seg[2] === 'contents') {
          const owned = [...channels.values()].filter(e => e.raw.owner?.slug === user.slug && (e.raw.visibility !== 'private' || authed)).map(channelJson);
          return json(200, paged(owned, page, per));
        }
        if (seg[2] === 'following') return json(200, paged([], page, per));
      }
      return notFound();
    }

    if (!authed) return json(401, { error: 'Unauthorized' });

    if (method === 'POST' && path === '/connections') {
      const target = body.channels[0];
      const entry = channelBySlugOrId(target.id);
      if (!entry) return notFound();
      const conn = connect(entry.raw.id, body.connectable_id, body.connectable_type, target.position);
      return json(201, { data: [{ id: conn.id, position: positionOf(entry, conn), connected_at: conn.connected_at, connected_by: users.get(state.me) }] });
    }
    if (seg[0] === 'connections' && method === 'DELETE') {
      const conn = connections.get(Number(seg[1]));
      if (!conn) return notFound();
      const entry = channels.get(conn.channelId);
      entry.list.splice(entry.list.indexOf(conn), 1);
      connections.delete(conn.id);
      return json(204, null);
    }
    if (seg[0] === 'connections' && seg[2] === 'move') {
      const conn = connections.get(Number(seg[1]));
      if (!conn) return notFound();
      const entry = channels.get(conn.channelId);
      const list = entry.list;
      const from = list.indexOf(conn);
      list.splice(from, 1);
      const n = list.length + 1;
      let index;
      switch (body.movement) {
        case 'move_to_top': index = 0; break;
        case 'move_to_bottom': index = list.length; break;
        case 'move_up': index = Math.max(0, from - 1); break;
        case 'move_down': index = Math.min(list.length, from + 1); break;
        case 'insert_at': index = Math.min(list.length, Math.max(0, n - body.position)); break;
        default: return json(422, { error: 'bad movement' });
      }
      list.splice(index, 0, conn);
      return json(200, { id: conn.id, position: positionOf(entry, conn) });
    }
    if (method === 'POST' && path === '/blocks') {
      const isUrl = /^https?:\/\//.test(body.value);
      const block = addBlock(isUrl ? 'Link' : 'Text', {
        title: body.title || null,
        ...(isUrl ? { source: { url: body.value, title: body.value } } : { content: { markdown: body.value, html: `<p>${body.value}</p>`, plain: body.value } }),
      });
      const target = body.channels[0];
      const conn = connect(target.id, block.id, 'Block', target.position);
      return json(201, { ...block, connection: { id: conn.id } });
    }
    if (seg[0] === 'blocks' && method === 'PUT') {
      const block = blocks.get(Number(seg[1]));
      if (!block) return notFound();
      if (body.title !== undefined) block.title = body.title;
      if (body.description !== undefined) block.description = body.description ? { markdown: body.description, html: `<p>${body.description}</p>`, plain: body.description } : null;
      if (body.content !== undefined) block.content = { markdown: body.content, html: `<p>${body.content}</p>`, plain: body.content };
      return json(200, block);
    }
    if (method === 'POST' && path === '/channels') {
      const raw = addChannel({ slug: `${String(body.title).toLowerCase().replace(/\W+/g, '-')}-${nextId}`, title: body.title, visibility: body.visibility || 'closed', owner: state.me });
      return json(201, channelJson(channels.get(raw.id)));
    }
    if (seg[0] === 'channels' && (method === 'PUT' || method === 'DELETE')) {
      const entry = channelBySlugOrId(seg[1]);
      if (!entry) return notFound();
      if (method === 'DELETE') { channels.delete(entry.raw.id); return json(204, null); }
      Object.assign(entry.raw, body.title !== undefined ? { title: body.title } : {}, body.visibility !== undefined ? { visibility: body.visibility } : {});
      return json(200, channelJson(entry));
    }
    return notFound();
  }

  function channelsContaining(type, itemId) {
    return [...channels.values()].filter(e => e.list.some(c => c.type === type && c.itemId === itemId)).map(channelJson);
  }

  // Top-first ids of a channel's contents (for assertions).
  function order(channelKey) {
    return channelBySlugOrId(channelKey).list.map(c => c.itemId);
  }

  // A Fetch-API compatible function (for Node).
  async function fetchImpl(input, init = {}) {
    const url = typeof input === 'string' ? input : input.url;
    const res = handle((init.method || 'GET').toUpperCase(), url, init.body, init.headers || {});
    if (init.signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    return new Response(res.status === 204 ? null : res.body, { status: res.status, headers: res.headers });
  }

  // Seed a channel with `count` blocks (mixed kinds), top first = newest.
  function seedChannel(slug, count, { kinds = ['Text', 'Image', 'Link'], ...opts } = {}) {
    const raw = addChannel({ slug, ...opts });
    for (let i = 0; i < count; i += 1) {
      const type = kinds[i % kinds.length];
      const block = addBlock(type, type === 'Link' ? { source: { url: `https://example.test/${i}`, title: `Link ${i}` } } : {});
      connect(raw.id, block.id, 'Block');
    }
    return raw;
  }

  return { handle, fetch: fetchImpl, addUser, addChannel, addBlock, connect, order, seedChannel, blocks, channels, users, connections, comments, log, state };
}
