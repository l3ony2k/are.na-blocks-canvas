# Are.na Blocks Canvas

A visual tool for exploring Are.na blocks in a canvas interface. This project allows users to interact with Are.na content in a more spatial and intuitive way.

The app uses public browser-side requests against the Are.na API v3 by default. Logging in with an Are.na personal access token unlocks your own (including private) channels.

## Features

- Interactive canvas interface for Are.na blocks
- Drag and drop functionality
- Visual organization of blocks
- Real-time updates with Are.na API v3
- Browse recently surfed channels from the search box; log in to add your own and followed channels (all color-coded by visibility)
- The channel bar shows the channel title, block count, owner, and open / closed / private status until activated for slug entry
- Open a block's original source directly from its detail view
- Block connections and comments: see every channel a block appears in and surf onward opened channels stack like windows so you never lose your place
- Connect blocks to your own channels (write-scope token)
- Undo / redo for every change (connect, move, remove, reorder, edit, add, upload) from the notice or with ⌘/Ctrl + Z and ⌘/Ctrl + Shift + Z; removing and moving blocks out of a channel ask first
- Browse any user's channels as a canvas (`@username`), your feed, and random surf
- Flow mode: endless canvas with pinch / ctrl+scroll zoom
- File mode: a file manager for Are.na that tiles like a window manager. Each pane is a channel, user or your feed in grid or list view, loaded as you scroll, in channel order or by date added. Split, resize, dock and swap panes; ⌘/Ctrl-click or middle-click any channel link to open it in a new pane, which fills an empty pane or splits along the longer side; drag blocks between panes to connect (⌥ to move), drag within a pane to reorder, drop or paste local files, links and text to upload, edit blocks, and create, edit or delete channels. Writes are optimistic and run through a rate-limit-aware queue (write-scope token required)
- Canvas mode: drag, stack and rotate blocks; tidy them into a grid or shuffle them from the right-click or mode menu, and each channel remembers its layout
- Right-click menus in every mode (press and hold on touch screens): open, edit, connect or move to another channel, remove, add or upload. The same block actions appear as buttons in a block's details
- Light, dark or system theme, each in four color sets (default, soft, cold, warm)
- Recently surfed history in the app menu (top-left logo)
- Responsive design for different screen sizes

## Technology Stack

- **Frontend**: Vanilla JavaScript (ES6+)
- **Styling**: CSS3 with custom variables for theming
- **API**: Are.na API v3 integration
- **Storage**: Browser IndexedDB for persistence
- **Dependencies**: No external dependencies, built with native web technologies

## Getting Started

### Installation

1. Clone the repository:
```bash
git clone https://github.com/l3ony2k/are.na-blocks-canvas.git
```

2. Navigate to the project directory:
```bash
cd are.na-blocks-canvas
```

3. Open `index.html` in your web browser or serve it using a local server:
```bash
# Using Python 3
python -m http.server 8000

# Using Node.js
npx serve
```

## Project Structure

```
are.na-blocks-canvas/
├── css/
│   ├── main.css        # Main styles
│   ├── theme.css       # Fonts, colors and sizes, from lok-design-system
│   ├── components.css  # Component-specific styles
│   ├── file.css        # File mode cards, list table, toolbar and menus
│   └── panes.css       # File mode panes, drag and drop, load states
├── fonts/              # Ioskeley Mono, split so most pages load two small files
├── images/             # Favicon and app icons
│   ├── favicon.svg
│   ├── favicon.ico
│   └── ...
├── js/
│   ├── head.js         # Sets the saved theme before the first paint
│   ├── scroll.js       # Drawn scrollbars, only where classic ones take up room
│   ├── main.js         # Application entry point
│   ├── blocks.js       # Block management
│   ├── account.js      # Login, app menu, my-channels dropdown
│   ├── config.js       # Configuration
│   ├── db.js           # Local storage handling
│   ├── router.js       # Routing logic
│   ├── ui.js           # UI components
│   ├── file.js         # File mode cards, rows, toolbar buttons, dropdown
│   ├── panes.js        # File mode: tiling panes, drag and drop, uploads, edits
│   ├── context-menu.js # Right-click / long-press menu, block actions in details
│   └── history.js      # Undo / redo history and confirmations
├── index.html          # Main HTML file
└── CHANGELOG.md        # Release notes
```

## License

This project is licensed under the MIT License - see the [LICENSE](LICENSE) file for details.
