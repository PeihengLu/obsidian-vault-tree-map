# Vault Tree Map (Obsidian Plugin)

> This was designed for my personal workflow, but I found it to be a super nice view of the vault and want to make it usable for more people. Feel free to leave issues if you have ideas that can make it suitable to more people, I aim to respond within 2 working days. Pull requests are always welcomed!

An interactive, expandable mind map of your Obsidian vault's note hierarchy (`parent` / sub-notes) with automatic topological ordering by `prerequisites`.

![Vault Tree Map overview](assets/vault-tree-map-overview.png)

Unlike single-note Markdown mind mappers that only parse headings inside one file, **Vault Tree Map** visualizes the tree structure *across your entire vault* (or any folder/subtree) directly from YAML frontmatter. It gives you a Notion-style notes-and-subnotes hierarchy while leaving inline `[[wikilinks]]` completely free to cross-link across disciplines.

## Key Features

- **Configurable hierarchy & dependency fields:** choose which frontmatter properties act as **parent** (single or multi-parent YAML lists) and which act as **prerequisites**, plus an optional numeric tie-breaker (`order`).
- **Topological ordering with LCA projection:** siblings under every node are automatically ordered top-to-bottom by their prerequisite graph, including cycle-safe projection of dependencies between descendants.
- **Drag-and-drop reparenting (desktop & mobile):** drag any note card onto another node to update its `parent` frontmatter in place (with cycle prevention, multi-parent preservation, and auto-expand on drop), or use **`Move under…`** from the context menu to pick collapsed or off-screen parents via fuzzy search.
- **Categorize unfiled notes:** click **`Categorize (N)`** (or run **Vault Tree Map: Categorize unfiled notes**) to open a side drawer of notes without a parent yet — drag them directly onto any node in the map or click **`↗`** to assign a parent.
- **Status-based node boxes:** visually distinguish **`done`** (solid border + `✓`), **`to-review`** (dashed border + `◐`), and **`to-start`** (dotted border + `○`), with custom mapping from your own status values.
- **Native full-pane tab (`ItemView`) & fullscreen inline embeds:** opens as a dedicated Obsidian tab that keeps your tabs, split panes, and sidebars intact, and inline `vault-tree-map` code blocks include a pane-scoped **`⛶ Fullscreen`** toggle.
- **Desktop & mobile ready:** full pan & zoom on desktop (mouse drag + scroll wheel) and isolated multi-touch 1-finger pan, 2-finger pinch-to-zoom, and hold-to-drag reparenting on iOS/mobile (no accidental sidebar swipes or pull-down command triggers).

## Important Operations

| Action | Desktop | Mobile (iOS / Android) |
| :--- | :--- | :--- |
| **Open full vault map** | Ribbon icon or command **Vault Tree Map: Open map** (bind a hotkey such as `Cmd+Shift+M`) | Ribbon icon or Command Palette |
| **Open subtree for current note** | Command **Vault Tree Map: Open map for current note** | Command Palette |
| **Reveal current note in the full map** | Command **Vault Tree Map: Reveal current note in map**, toolbar **Current note**, or right-click a note → **Reveal in tree map** | Command Palette, toolbar **Current note**, or note menu → **Reveal in tree map** |
| **Expand / collapse a branch** | Click the **`+N` / `−`** pill on the right edge of a node | Tap **`+N` / `−`** |
| **Open a note** | Click a node (`Cmd`/`Ctrl`-click for a new tab) | Tap a node |
| **Preview & highlight prerequisites** | Hover over a node | — |
| **Reparent a note (drag & drop)** | Drag a node card onto another node (`Esc` to cancel), or right-click → **Move under…** | Hold in place (`400ms`) then drag onto another node, or hold & release → **Move under…** |
| **Categorize unfiled notes** | Click **Categorize (N)** (or command **Categorize unfiled notes**), drag cards onto any node, or click **`↗`** | Tap **Categorize (N)**, pull a card sideways (or hold `250ms`) and drag onto a node, or tap **`↗`** |
| **Context menu (Expand all / Collapse all / Move under… / Open)** | Right-click any node or empty canvas | Hold in place (`400ms`) and release without moving; tap anywhere outside to dismiss |
| **Pan & zoom** | Drag canvas / scroll wheel / `+`, `−`, `Fit` | 1-finger drag / 2-finger pinch-to-zoom |
| **Search & jump** | Type a keyword in **Find note...**, then press **Return** or **Find**. Only branches needed to reach matching notes expand. Use **Previous** / **Next** (or **Return** / **Shift+Return**) to cycle through matches | Type a keyword, then tap **Find**. Use **Previous** / **Next** to cycle through matches |
| **Prerequisite arrows** | Toggle **Prerequisite arrows** in the toolbar | Toggle **Prerequisite arrows** |
| **Inline fullscreen** | Click **`⛶ Fullscreen`** on an embedded map (`Esc` to exit) | Tap **`⛶ Fullscreen`** |

### Demos

#### Basic navigation (expand, collapse, pan & zoom)

![Basic navigation demo](assets/demo-basic-navigation.gif)

#### Drag and drop uncategorized notes

![Drag and drop uncategorized notes demo](assets/demo-categorize-drag-drop.gif)

#### Right-click context menu & subtree view

![Right-click to open and view subtree demo](assets/demo-context-menu-subtree.gif)

## Frontmatter Example

```yaml
---
parent: "[[Calculus and Real Analysis]]"
prerequisites:
  - "[[limit]]"
status:
  - to-review
---
```

Multi-parent notes are supported with a YAML list:

```yaml
---
parent:
  - "[[Calculus and Real Analysis]]"
  - "[[Linear Algebra Foundations]]"
---
```

## Inline Code Block

You can also embed an interactive tree map inside any note:

````markdown
```vault-tree-map
root: Math
expandDepth: 2
height: 65vh
```
````

`height` accepts any CSS length (`65vh`, `500px`) or a bare pixel number (`500`). Embedded maps also include a pane-scoped **`⛶ Fullscreen`** button (`Esc` to exit).

## Settings Reference

Open **Settings → Community plugins → Vault Tree Map**:

### Hierarchy and ordering
- **Parent fields:** comma-separated frontmatter keys defining a note's parent (default: `parent`; e.g. `parent, up`).
- **Prerequisite fields:** comma-separated frontmatter keys used to topologically order siblings (default: `prerequisites`; e.g. `prerequisites, requires`).
- **Tie-breaker order field:** optional numeric property to break ties when siblings have no prerequisite relationship (default: `order`).

### Scope
- **Default root note:** note name or path used as the root. Leave blank to automatically group top-level branch notes under a virtual vault root.
- **Include folders:** restrict the map to specific folders (comma-separated; leave blank for the entire vault).
- **Exclude folders:** folders to skip (comma-separated, e.g. `notes/-archive, templates`).

### Display
- **Default expand depth:** how many tree levels start expanded (`1`–`6`, default: `2`).
- **Line wrap width:** approximate character width before wrapping long note titles across multiple lines (`16`–`60`, default: `30`).
- **Show prerequisite arrows by default:** automatically draw dashed cross-branch prerequisite arrows when opening the map.

### Status boxes
- **Style boxes by note status:** toggle distinct border styles and badges for `done`, `to-review`, and `to-start`.
- **Status property:** frontmatter key holding the note status (default: `status`, supports string or list).
- **Done / To-review / To-start status values:** comma-separated custom values (case-insensitive) mapped into each of the three status tiers (defaults: `done, complete, completed` · `to-review, in-progress, review` · `to-start, todo, draft, stub`).

## Installation

### From Obsidian Community Plugins (recommended)
1. Open the [Vault Tree Map plugin page](https://community.obsidian.md/plugins/vault-tree-map), or open **Settings → Community plugins** in Obsidian (turn off Restricted mode if needed).
2. Click **Browse** and search for **Vault Tree Map**.
3. Click **Install**, then **Enable**.

### Manual
1. Download `main.js`, `manifest.json`, and `styles.css` from the latest GitHub release.
2. Place them in `<vault>/.obsidian/plugins/vault-tree-map/`.
3. Reload Obsidian and enable **Vault Tree Map**.
