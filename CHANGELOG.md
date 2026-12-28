# Changelog

## 5.1.0 — 2026-12-28

- The theme button opens a menu: system, light or dark, and four color sets (default, soft, cold, warm).
- Icons in the app, mode and theme menus and on their buttons.
- One look with the other lok sites: Ioskeley Mono, a softer dot grid, slim window title bars, lighter shadows and backdrops, one button height per bar, ticks in menus.
- Quiet text is readable now: it was faded with transparency, down to a contrast of 2.1 in light mode.
- Dialogs put the main action last, with cancel before it.
- Phones: the top bar no longer covers the first pixels of flow mode; larger buttons.
- Scrollbars are the system's own; classic ones (Windows, many Linux desktops) are drawn thin over the content.

## 5.0.0 — 2026-11-28

### Modes
- **Canvas** replaces Mix and Tile. Tidy up and shuffle are now actions (right-click on empty canvas, or the mode menu), and each channel remembers its layout. Saved Mix/Tile settings open as Canvas.
- **File** is now a tiling file manager. Each pane holds a channel, a user page or your feed, in grid or list view, loaded as you scroll and sorted by position or date added.
  - Split, resize, dock and swap panes. With one pane it looks like a plain file browser.
  - The top bar is the only address bar and follows the focused pane, which has a white (light theme: black) border.
  - ⌘/Ctrl-click or middle-click any channel link to open it in a new pane: connection rows, channel and user details, the address bar, the app menu, channel cards. New channels and connect/move notices offer this too. New panes fill an empty pane or split along the longer side.
  - ⌥1–9 jumps to a pane; closing a pane focuses the one that takes its space.
  - Saved Panes layouts carry over.

### Editing Are.na (write-scope token)
- Drag blocks between panes to connect them, hold ⌥ to move, drag within a pane to reorder.
- Drop or paste files, links and text to upload, with progress and cancel.
- Edit blocks; create, edit and delete channels.
- Right-click menus in every mode, press and hold on touch screens. Block details have the same actions as buttons.
- Undo/redo for connect, move, remove, reorder, edit, add and upload, from the notice or with ⌘/Ctrl+Z and ⌘/Ctrl+Shift+Z. Removing and moving ask first.
- Writes are optimistic and go through a queue that respects Are.na's rate limits.

### Fixes
- Channel titles and Are.na's HTML fields can no longer run script. The site now sends a content security policy.
- "Load more" no longer skips blocks after a removal; moving a block onto its own channel is refused.
- Reads and writes time out and retry instead of hanging; a second quick navigation is no longer dropped.
- Your channels list now shows the most recently updated channels, not the oldest.
- Dark theme: transparent images sit on a dark background instead of light grey, and quote borders are visible.

### Under the hood
- One implementation per write shared by all modes; shared detail views, API helpers and CSS theme tokens. About 690 fewer lines.
- Refined internal border colours.
- Deployed as a Cloudflare Worker, built from `master` on every push.

## Earlier versions

- **4.5.4** (2026-08-03) — File list header sorting resets on the third click.
- **4.5.3** (2026-07-16) — Responsive File browsing mode; File grid metadata and inset list refinements.
- **4.4.0** (2026-07-15) — Source actions, recent-channel search and the channel title bar.
- **4.3.0** (2026-07-15) — Stacked user previews and unified channel detail actions.
- **4.2.1** (2026-07-05) — Login, user browsing; channel blocks coloured by visibility everywhere.
- **3.6.0** (2026-07-05) — Layout mode persistence, Flow canvas polish, prioritized image loading.
- **3.5.0** (2025-03-03) — Block limit warning.
