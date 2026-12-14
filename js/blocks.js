// Prioritized image loader for canvas mode's DOM blocks. Instead of firing
// hundreds of requests at once, loads run through a small concurrent queue
// ordered by distance from the viewport center, so what the user is looking
// at fills in first. High-res upgrades are deprioritized behind thumbnails.
const IMAGE_LOAD_QUEUE = {
  pending: [],
  active: 0,
  maxConcurrent: 24,
  dirty: false,
  scheduled: false
};

let IMAGE_NEAR_SCREEN_OBSERVER = null;

function getImageNearScreenObserver() {
  if (!('IntersectionObserver' in window)) {
    return null;
  }
  if (IMAGE_NEAR_SCREEN_OBSERVER) {
    return IMAGE_NEAR_SCREEN_OBSERVER;
  }

  IMAGE_NEAR_SCREEN_OBSERVER = new IntersectionObserver((entries, observer) => {
    entries.forEach(entry => {
      if (!entry.isIntersecting) {
        return;
      }

      const element = entry.target;
      observer.unobserve(element);
      const loadImages = element._loadImages;
      element._loadImages = null;
      element._imageObserver = null;
      loadImages?.();
    });
  }, {
    // Start a little ahead, so a scrolled grid doesn't show empty frames.
    rootMargin: '300px',
    threshold: 0
  });

  return IMAGE_NEAR_SCREEN_OBSERVER;
}

function queueImageLoad(entry) {
  IMAGE_LOAD_QUEUE.pending.push(entry);
  IMAGE_LOAD_QUEUE.dirty = true;
  scheduleImageQueuePump();
}

// Call when block positions change (tile/shuffle) so pending loads re-sort.
function reprioritizeImageQueue() {
  if (IMAGE_LOAD_QUEUE.pending.length === 0) {
    return;
  }
  IMAGE_LOAD_QUEUE.dirty = true;
  scheduleImageQueuePump();
}

function scheduleImageQueuePump() {
  if (IMAGE_LOAD_QUEUE.scheduled) {
    return;
  }
  IMAGE_LOAD_QUEUE.scheduled = true;
  requestAnimationFrame(() => {
    IMAGE_LOAD_QUEUE.scheduled = false;
    pumpImageQueue();
  });
}

function imageLoadPriority(entry) {
  const rect = entry.element.getBoundingClientRect();
  const dx = rect.left + rect.width / 2 - window.innerWidth / 2;
  const dy = rect.top + rect.height / 2 - window.innerHeight / 2;
  const offscreen = rect.bottom < 0 || rect.right < 0 ||
    rect.top > window.innerHeight || rect.left > window.innerWidth;
  return Math.hypot(dx, dy) + (entry.upgrade ? 500000 : 0) + (offscreen ? 1000000 : 0);
}

function pumpImageQueue() {
  const queue = IMAGE_LOAD_QUEUE;
  if (queue.active >= queue.maxConcurrent || queue.pending.length === 0) {
    return;
  }

  if (queue.dirty) {
    queue.pending = queue.pending.filter(entry => entry.element.isConnected && entry.img.isConnected);
    queue.pending.forEach(entry => {
      entry.priority = imageLoadPriority(entry);
    });
    // Sorted descending so pop() takes the closest-to-center entry.
    queue.pending.sort((a, b) => b.priority - a.priority);
    queue.dirty = false;
  }

  while (queue.active < queue.maxConcurrent && queue.pending.length > 0) {
    const entry = queue.pending.pop();
    if (!entry.element.isConnected || !entry.img.isConnected) {
      continue;
    }

    queue.active += 1;
    const finish = () => {
      queue.active -= 1;
      pumpImageQueue();
    };

    if (entry.upgrade) {
      const loader = new Image();
      loader.onload = () => {
        if (entry.img.isConnected && (!entry.validate || entry.validate())) {
          entry.img.src = loader.src;
        }
        finish();
      };
      loader.onerror = () => {
        console.warn(`Failed to load image: ${entry.url}`);
        finish();
      };
      loader.src = entry.url;
    } else {
      entry.img.addEventListener('load', finish, { once: true });
      entry.img.addEventListener('error', finish, { once: true });
      entry.img.src = entry.url;
    }
  }
}

function temporaryRaiseBlock(element) {
  if (!element._tempRaised) {
    element.style.zIndex = '2';
    element._tempRaised = true;
    element._raiseTimer = setTimeout(() => {
      commitRaiseBlock(element);
    }, CONFIG.doubleClickDelay);
  }
}

function commitRaiseBlock(element) {
  if (element._raiseTimer) {
    clearTimeout(element._raiseTimer);
    element._raiseTimer = null;
  }
  element.style.zIndex = '';
  element._tempRaised = false;

  // Only the canvas has a stacking order to keep.
  if (STATE.layoutMode === 'flow' || STATE.layoutMode === 'file') {
    return;
  }

  element.parentElement.appendChild(element);
  raiseInOrder(element.dataset.blockId);
  schedulePositionCacheSave();
}

// Long-press state: context-menu.js (deferred) starts and ends the press;
// taps here only need to know whether a lift ended one.
const longPress = { timer: null, pointerId: null, x: 0, y: 0, target: null, firedAt: 0, released: false, swallowClick: false };

// For tap handlers: true once for the lift that ended a long-press.
function consumeLongPressRelease() {
  if (Date.now() - longPress.firedAt < 1500 && !longPress.released) {
    longPress.released = true;
    return true;
  }
  return false;
}

function handleTouchEnd(event) {
  const now = Date.now();
  // The finger lift that ends a long-press isn't a tap.
  if (consumeLongPressRelease()) {
    STATE.lastTouchEnd = 0;
    return;
  }
  if (now - STATE.lastTouchEnd < CONFIG.doubleClickDelay) {
    commitRaiseBlock(event.currentTarget);
    showDetailView(event);
  } else {
    temporaryRaiseBlock(event.currentTarget);
  }
  STATE.lastTouchEnd = now;
}

function handleWheelRotation(event) {
  if (STATE.layoutMode === 'flow' || STATE.layoutMode === 'file') {
    return;
  }

  const block = event.currentTarget;
  let currentRotation = 0;
  const transform = block.style.transform;
  const match = transform.match(/rotate\(([^)]+)\)/);

  if (match) {
    currentRotation = parseFloat(match[1]);
  }

  const delta = Math.sign(event.deltaY);
  const rotationStep = 5;
  const newRotation = currentRotation + delta * rotationStep;
  const { x, y } = getTranslate(block);

  block.style.transform = `translate(${x}px, ${y}px) rotate(${newRotation}deg)`;
  if (DOM_DRAG.element === block) {
    DOM_DRAG.rotation = newRotation;
  }
  updateBlockPosition(block, x, y, newRotation);
  event.preventDefault();
}

const DOM_DRAG = {
  element: null,
  offsetX: 0,
  offsetY: 0,
  startX: 0,
  startY: 0,
  width: 0,
  height: 0,
  rotation: 0,
  isDragging: false,
  lastMoveTime: 0
};

function beginDomDrag(element, pageX, pageY) {
  const rotationMatch = element.style.transform.match(/rotate\(([^)]+)\)/);
  DOM_DRAG.element = element;
  const start = getTranslate(element);
  DOM_DRAG.offsetX = pageX - start.x;
  DOM_DRAG.offsetY = pageY - start.y;
  DOM_DRAG.startX = pageX;
  DOM_DRAG.startY = pageY;
  DOM_DRAG.width = element.offsetWidth;
  DOM_DRAG.height = element.offsetHeight;
  DOM_DRAG.rotation = rotationMatch ? parseFloat(rotationMatch[1]) : 0;
  DOM_DRAG.isDragging = false;
  DOM_DRAG.lastMoveTime = 0;
  temporaryRaiseBlock(element);
}

function moveDomDrag(pageX, pageY) {
  const element = DOM_DRAG.element;
  if (!element?.isConnected) {
    return;
  }

  const dx = pageX - DOM_DRAG.startX;
  const dy = pageY - DOM_DRAG.startY;
  if (!DOM_DRAG.isDragging && Math.hypot(dx, dy) > 5) {
    DOM_DRAG.isDragging = true;
    element.classList.add('dragging');
    commitRaiseBlock(element);
  }
  if (!DOM_DRAG.isDragging) {
    return;
  }

  const now = Date.now();
  if (now - DOM_DRAG.lastMoveTime < 25) {
    return;
  }
  DOM_DRAG.lastMoveTime = now;

  let x = pageX - DOM_DRAG.offsetX;
  let y = pageY - DOM_DRAG.offsetY;
  x = Math.min(Math.max(x, -DOM_DRAG.width / 2), window.innerWidth - DOM_DRAG.width / 2);
  y = Math.min(Math.max(y, -DOM_DRAG.height / 2), window.innerHeight - DOM_DRAG.height / 2 - 30);
  element.style.transform = `translate(${x}px, ${y}px) rotate(${DOM_DRAG.rotation}deg)`;
}

function endDomDrag() {
  const element = DOM_DRAG.element;
  if (!element) {
    return;
  }

  if (DOM_DRAG.isDragging && element.isConnected) {
    const { x, y } = getTranslate(element);
    const blockId = element.dataset.blockId;
    STATE.cachedBlockPositions[blockId] = { x, y, rotation: DOM_DRAG.rotation };
    releaseCanvasTidy();

    raiseInOrder(blockId);
    schedulePositionCacheSave();
  }

  element.classList.remove('dragging');
  DOM_DRAG.element = null;
  DOM_DRAG.isDragging = false;
}

document.addEventListener('mousemove', event => {
  moveDomDrag(event.pageX, event.pageY);
});
document.addEventListener('mouseup', endDomDrag);

function makeDraggable(element) {
  element.addEventListener('mousedown', event => {
    // Right-click opens the context menu; it must not pick the block up.
    if (event.button !== 0) {
      return;
    }
    beginDomDrag(element, event.pageX, event.pageY);
  });

  element.addEventListener('touchstart', event => {
    const touch = event.touches[0];
    beginDomDrag(element, touch.pageX, touch.pageY);
  });

  element.addEventListener('touchmove', event => {
    if (DOM_DRAG.element !== element) {
      return;
    }
    const touch = event.touches[0];
    moveDomDrag(touch.pageX, touch.pageY);
    event.preventDefault();
  });

  element.addEventListener('touchend', event => {
    if (DOM_DRAG.element === element) {
      endDomDrag();
    }
    if (event.cancelable) {
      event.preventDefault();
    }
  });

  element.addEventListener('touchcancel', () => {
    if (DOM_DRAG.element === element) {
      endDomDrag();
    }
  });
}

// A canvas block: appended to the page, draggable, rotatable by wheel.
function renderBlock(block) {
  const blockElement = document.createElement('div');

  if (!('ontouchstart' in window)) {
    blockElement.addEventListener('click', event => temporaryRaiseBlock(event.currentTarget));
    blockElement.addEventListener('dblclick', event => {
      commitRaiseBlock(event.currentTarget);
      showDetailView(event);
    });
  } else {
    blockElement.addEventListener('touchend', handleTouchEnd);
  }

  blockElement.addEventListener('wheel', handleWheelRotation);
  bindBlockElement(blockElement, block);
  document.body.appendChild(blockElement);
  makeDraggable(blockElement);
  return blockElement;
}

// Take a block off the page, stopping its image-quality watcher.
function removeBlockElement(element) {
  element._imageObserver?.disconnect();
  element.remove();
}

function bindBlockElement(element, block) {
  if (element._imageObserver) {
    element._imageObserver.disconnect();
    element._imageObserver = null;
  }

  element.replaceChildren();
  element.className = 'block';
  element.dataset.blockId = canvasKey(block);
  element.dataset.blockKind = block.kind;

  (BLOCK_RENDERERS[block.kind] || renderFallbackBlock)(element, block);
}

function renderChannelBlock(element, block) {
  element.classList.add('channel-block');

  // All channel blocks are colored by visibility (green open / red private /
  // plain closed) — the layout itself already says "this is a channel".
  // User-view channels additionally spell the visibility out in the header.
  element.classList.add(getChannelCardClass(block.visibility));

  let headerText = 'Connected Channel';
  if (block.displayVariant === 'user-channel') {
    headerText = {
      public: 'Open Channel',
      private: 'Private Channel',
      closed: 'Closed Channel'
    }[block.visibility] || 'Channel';
  }

  const header = document.createElement('div');
  header.className = 'channel-header';
  header.innerHTML = `
    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 13 8" fill="none">
      <path d="${ARENA_GLYPH_PATH}"/>
    </svg>
    ${headerText}
  `;
  element.appendChild(header);

  const titleElement = document.createElement('h2');
  titleElement.textContent = block.title || 'Untitled Channel';
  element.appendChild(titleElement);
}

function appendPreviewImage(element, block) {
  const versions = block.imageVersions;
  if (!versions) {
    return null;
  }

  element.classList.add('preview-image-block');
  const imageToken = `${block.id}:${Date.now()}:${Math.random()}`;
  element._imageToken = imageToken;

  const initialVersion = versions.thumb || versions.preview || versions.display || versions.large || versions.original;
  const ratioSource = versions.original || versions.large || versions.display || initialVersion;
  const ratioWidth = versions.width || ratioSource?.width || initialVersion?.width;
  const ratioHeight = versions.height || ratioSource?.height || initialVersion?.height;

  const placeholder = document.createElement('div');
  placeholder.className = 'image-placeholder';
  if (ratioWidth && ratioHeight) {
    placeholder.style.aspectRatio = `${ratioWidth} / ${ratioHeight}`;
    placeholder.style.height = 'auto';
  }
  element.appendChild(placeholder);

  const img = document.createElement('img');
  img.style.display = 'none';
  img.draggable = false;

  if (initialVersion?.url) {
    if (ratioWidth) {
      img.width = ratioWidth;
    }
    if (ratioHeight) {
      img.height = ratioHeight;
    }
    if (ratioWidth && ratioHeight) {
      img.style.aspectRatio = `${ratioWidth} / ${ratioHeight}`;
    }
  }

  img.onload = () => {
    if (element._imageToken !== imageToken) {
      return;
    }
    img.style.display = 'block';
    placeholder.style.display = 'none';
  };

  element.appendChild(img);

  // Nothing loads until the block is near the screen (a tidy grid scrolls).
  // Blocks are 200px wide and `small` is 400px: sharp up to 2x, so the
  // 1200px `display` only loads on denser screens. The detail view loads
  // the large and original files.
  function loadImages() {
    if (initialVersion?.url) {
      queueImageLoad({ element, img, url: initialVersion.url, upgrade: false });
    }
    const targetVersion = versions.display || versions.large;
    const neededWidth = (element.offsetWidth || CANVAS_BLOCK_WIDTH) * (window.devicePixelRatio || 1);
    if (!targetVersion?.url || targetVersion.url === initialVersion?.url ||
      (initialVersion?.width && initialVersion.width >= neededWidth)) {
      return;
    }
    queueImageLoad({
      element,
      img,
      url: targetVersion.url,
      upgrade: true,
      validate: () => element._imageToken === imageToken
    });
  }

  const observer = getImageNearScreenObserver();
  if (observer) {
    element._loadImages = loadImages;
    observer.observe(element);
    element._imageObserver = {
      disconnect() {
        observer.unobserve(element);
        element._loadImages = null;
        element._imageObserver = null;
      }
    };
  } else {
    loadImages();
  }

  return img;
}

function renderImageBlock(element, block) {
  element.classList.add('image-block');
  appendPreviewImage(element, block);
}

// A plain-text line inside a block (API text never goes through innerHTML).
function appendBlockLabel(element, text) {
  const label = document.createElement('div');
  label.textContent = text;
  element.appendChild(label);
  return label;
}

// Link, attachment and embed blocks show their preview image, or a label.
function renderPreviewOrLabel(element, label) {
  return appendPreviewImage(element, label.block) ? null : appendBlockLabel(element, label.text);
}

function renderFallbackBlock(element, block) {
  appendBlockLabel(element, block.title || block.rawType || 'Block');
}

// Text blocks show their (sanitized) HTML, else their title as plain text.
// The detail view uses this too.
function renderTextBlock(element, block) {
  if (block.kind === 'text' && block.textHtml) {
    const text = document.createElement('div');
    setApiHtml(text, block.textHtml);
    element.appendChild(text);
  } else if (block.title) {
    appendBlockLabel(element, block.title);
  }
}

const BLOCK_RENDERERS = {
  __proto__: null,
  channel: renderChannelBlock,
  image: renderImageBlock,
  text: renderTextBlock,
  link: (element, block) => {
    const label = renderPreviewOrLabel(element, { block, text: block.title || block.source?.title || 'Link' });
    if (label) label.style.color = 'var(--link-color)';
  },
  attachment: (element, block) => renderPreviewOrLabel(element, { block, text: block.title || block.attachment?.filename || 'Attachment' }),
  embed: (element, block) => renderPreviewOrLabel(element, { block, text: block.title || block.embed?.title || 'Embed' }),
};

function updateBlockPosition(block, x, y, rotation) {
  const blockId = block.dataset.blockId;
  STATE.cachedBlockPositions[blockId] = { x, y, rotation };
  releaseCanvasTidy();
  schedulePositionCacheSave(1000);
}

const handleResize = throttle(() => {
  if (STATE.layoutMode === 'file') {
    return;
  }

  if (STATE.layoutMode === 'flow') {
    if (STATE.flow) {
      // The Flow organism is content-sized and locked for this session.
      // Resizing only changes the canvas viewport, not block placement.
      renderFlowViewport();
    }
    return;
  }

  const viewport = {
    minX: 0,
    minY: 0,
    maxX: window.innerWidth,
    maxY: window.innerHeight - 30
  };

  // Read every size and position first, then write: interleaving them
  // forces a style and layout pass per block.
  const reads = Array.from(document.querySelectorAll('.block'), (block) => ({
    block,
    width: block.offsetWidth,
    height: block.offsetHeight,
    ...getTranslate(block),
  }));
  reads.forEach(({ block, width, height, x: oldX, y: oldY }) => {
    const x = Math.min(Math.max(oldX, -width / 2), viewport.maxX - width / 2);
    const y = Math.min(Math.max(oldY, -height / 2), viewport.maxY - height / 2);
    if (x === oldX && y === oldY) return;
    const currentRotation = (block.style.transform.match(/rotate\(([^)]+)\)/) || ['', '0deg'])[1];
    block.style.transform = `translate(${x}px, ${y}px) rotate(${currentRotation})`;
    const cached = STATE.cachedBlockPositions[block.dataset.blockId];
    if (cached) {
      cached.x = x;
      cached.y = y;
    }
  });

  reprioritizeImageQueue();
  schedulePositionCacheSave(1000);
}, 100);

window.addEventListener('resize', handleResize);
