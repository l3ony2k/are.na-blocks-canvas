// File mode building blocks: the cards, list rows, table columns, toolbar
// buttons and drawn dropdown that File mode (js/panes.js) renders with. The
// canvas views' right-click menu uses the title helpers too.

function getFileTitle(block) {
  return block.title || block.textPlain?.trim() || block.source?.title || `Untitled ${block.kind || "block"}`;
}

function getFileListTitle(block) {
  const title = getFileTitle(block).replace(/\s+/g, " ").trim();
  return title.length > 180 ? `${title.slice(0, 179)}…` : title;
}

function getFileAuthor(block) {
  return block.connection?.connectedBy?.name || block.owner?.name || "—";
}

function getFileAddedDate(block) {
  return block.connection?.connectedAt || block.createdAt || null;
}

function formatFileDate(value, dateOnly = false) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  const pad = (number) => String(number).padStart(2, "0");
  const day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  return dateOnly ? day : `${day} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function getFileThumbnailVersion(block) {
  const versions = block.coverImageVersions || block.imageVersions;
  return versions?.square || versions?.thumb || versions?.preview || versions?.display || versions?.large || versions?.original || null;
}

function createFileListThumbnail(block) {
  const thumbnail = document.createElement("div");
  thumbnail.className = "file-list-thumbnail";
  const version = getFileThumbnailVersion(block);
  if (version?.url) {
    const image = document.createElement("img");
    image.src = version.url;
    image.alt = block.imageVersions?.altText || getFileTitle(block);
    image.loading = "lazy";
    image.decoding = "async";
    thumbnail.appendChild(image);
  } else {
    const label = document.createElement("span");
    label.textContent = { text: "TXT", link: "URL", attachment: "FILE", embed: "EMB", channel: "CH" }[block.kind] || "—";
    if (block.kind === "channel") {
      const visibilityClass = getVisibilityClass(block.visibility);
      if (visibilityClass) label.classList.add(visibilityClass);
    }
    thumbnail.appendChild(label);
  }
  return thumbnail;
}

function createFileGridPreview(block) {
  const preview = document.createElement("div");
  bindBlockElement(preview, block);
  preview.classList.add("file-grid-preview");
  preview.removeAttribute("tabindex");
  return preview;
}

function createFileButton(label, title, onClick) {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = label;
  button.title = title;
  button.addEventListener("click", onClick);
  return button;
}

// A drawn replacement for <select>: the toolbar button shows the value and a
// chevron, and opens a menu styled like the app's other menus.
let openFileDropdown = null;

function closeFileDropdown() {
  openFileDropdown?.close();
}

// `labels` maps option values to display text (defaults to the value).
function createFileDropdown({ value, options, labels = null, title, className = "", onChange }) {
  let current = value;
  const textFor = (option) => (labels && labels[option] != null ? labels[option] : option);
  const button = document.createElement("button");
  button.type = "button";
  button.className = `file-dropdown ${className}`.trim();
  button.title = title;
  button.setAttribute("aria-label", title);
  button.setAttribute("aria-haspopup", "listbox");
  button.setAttribute("aria-expanded", "false");
  const label = document.createElement("span");
  label.className = "file-dropdown-label";
  label.textContent = textFor(value);
  const ns = "http://www.w3.org/2000/svg";
  const chevron = document.createElementNS(ns, "svg");
  chevron.setAttribute("viewBox", "0 0 10 10");
  chevron.setAttribute("aria-hidden", "true");
  chevron.classList.add("file-dropdown-chevron");
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", "M2 3.75L5 6.75 8 3.75");
  chevron.appendChild(path);
  button.append(label, chevron);

  const open = () => {
    closeFileDropdown();
    const menu = document.createElement("div");
    menu.className = "file-dropdown-menu";
    menu.setAttribute("role", "listbox");
    const items = options.map((option) => {
      const item = document.createElement("button");
      item.type = "button";
      item.className = "file-dropdown-option";
      item.setAttribute("role", "option");
      item.setAttribute("aria-selected", String(option === current));
      item.textContent = textFor(option);
      item.addEventListener("click", (event) => {
        event.stopPropagation();
        close(true);
        if (option === current) return;
        current = option;
        label.textContent = textFor(option);
        onChange(option);
      });
      menu.appendChild(item);
      return item;
    });

    const onPointerDown = (event) => {
      if (!menu.contains(event.target) && !button.contains(event.target)) close(false);
    };
    const onScroll = (event) => {
      if (!menu.contains(event.target)) close(false);
    };
    menu.addEventListener("keydown", (event) => {
      // Keep arrows and Escape away from the page's own shortcuts.
      event.stopPropagation();
      const index = items.indexOf(document.activeElement);
      if (event.key === "Escape" || event.key === "Tab") {
        event.preventDefault();
        close(true);
      } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const step = event.key === "ArrowDown" ? 1 : -1;
        items[(index + step + items.length) % items.length].focus();
      } else if (event.key === "Home" || event.key === "End") {
        event.preventDefault();
        items[event.key === "Home" ? 0 : items.length - 1].focus();
      }
    });

    function close(restoreFocus) {
      menu.remove();
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
      button.setAttribute("aria-expanded", "false");
      button.classList.remove("open");
      if (openFileDropdown?.button === button) openFileDropdown = null;
      if (restoreFocus) button.focus();
    }
    const onResize = () => close(false);

    document.body.appendChild(menu);
    const rect = button.getBoundingClientRect();
    menu.style.minWidth = `${rect.width}px`;
    const left = Math.min(rect.left, window.innerWidth - menu.offsetWidth - 4);
    const below = rect.bottom + 4 + menu.offsetHeight <= window.innerHeight;
    menu.style.left = `${Math.max(4, left)}px`;
    menu.style.top = `${below ? rect.bottom + 4 : rect.top - 4 - menu.offsetHeight}px`;
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    button.setAttribute("aria-expanded", "true");
    button.classList.add("open");
    openFileDropdown = { button, close };
    (items.find((item) => item.getAttribute("aria-selected") === "true") || items[0])?.focus();
  };

  button.addEventListener("click", (event) => {
    event.stopPropagation();
    if (openFileDropdown?.button === button) closeFileDropdown();
    else open();
  });
  button.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      event.stopPropagation();
      open();
    }
  });
  return button;
}

function createFileButtonGroup(className) {
  const group = document.createElement("div");
  group.className = `file-button-group ${className}`;
  return group;
}

// A grid card. `preview` replaces the block preview (pending uploads use it).
function buildFileGridCard(block, size, preview = null) {
  const card = document.createElement("article");
  card.className = `file-card file-card-${size}`;
  if (block.kind === "channel") {
    card.classList.add("file-channel-card", `channel-vis-${block.visibility || "closed"}`);
  }
  const previewWrap = document.createElement("div");
  previewWrap.className = "file-grid-preview-wrap";
  previewWrap.appendChild(preview || createFileGridPreview(block));
  card.appendChild(previewWrap);

  const text = document.createElement("div");
  text.className = "file-card-text";
  const title = document.createElement("div");
  title.className = "file-item-title";
  title.textContent = getFileTitle(block);
  title.title = getFileTitle(block);
  const basicMeta = document.createElement("div");
  basicMeta.className = "file-item-meta file-basic-meta";
  basicMeta.textContent = `${block.kind || "unknown"} · ${getFileAuthor(block)}`;

  const details = [];
  if (Number.isFinite(block.counts?.channels)) details.push(`${block.counts.channels} channels`);
  const comments = block.commentCount ?? block.counts?.comments;
  if (Number.isFinite(comments)) details.push(`${comments} comments`);
  if (details.length) {
    const stats = document.createElement("span");
    stats.className = "file-grid-stats";
    stats.textContent = ` · ${details.join(" · ")}`;
    basicMeta.appendChild(stats);
  }
  text.append(title, basicMeta);
  const dates = document.createElement("div");
  dates.className = "file-item-meta file-grid-details";
  dates.textContent = `A ${formatFileDate(getFileAddedDate(block), true)} · U ${formatFileDate(block.updatedAt, true)}`;
  text.appendChild(dates);
  card.appendChild(text);
  return card;
}

function createFileListCell(text, className = "", title = text) {
  const cell = document.createElement("td");
  cell.className = className;
  cell.textContent = text;
  cell.title = title;
  return cell;
}

// A list (table) row.
function buildFileListRow(block) {
  const row = document.createElement("tr");
  row.className = "file-row";
  const thumbnailCell = document.createElement("td");
  thumbnailCell.className = "file-thumbnail-cell";
  thumbnailCell.appendChild(createFileListThumbnail(block));
  const titleCell = createFileListCell(getFileListTitle(block), "file-list-title", getFileTitle(block));
  if (block.kind === "channel") {
    const visibilityClass = getVisibilityClass(block.visibility);
    if (visibilityClass) titleCell.classList.add(visibilityClass);
  }
  row.append(
    thumbnailCell,
    titleCell,
    createFileListCell(block.kind || "unknown"),
    createFileListCell(formatFileDate(getFileAddedDate(block))),
    createFileListCell(formatFileDate(block.updatedAt)),
    createFileListCell(getFileAuthor(block)),
    createFileListCell(String(block.commentCount ?? block.counts?.comments ?? "—")),
  );
  return row;
}

function createFileTableColumns() {
  const columns = document.createElement("colgroup");
  ["thumbnail", "title", "type", "added", "updated", "author", "comments"].forEach((name) => {
    const column = document.createElement("col");
    column.className = `file-column-${name}`;
    columns.appendChild(column);
  });
  return columns;
}
