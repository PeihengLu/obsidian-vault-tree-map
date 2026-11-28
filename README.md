# Vault Tree Map (Obsidian Plugin)

An interactive, expandable mind map of your Obsidian vault's note hierarchy (`parent` / sub-notes) with automatic topological ordering by `prerequisites`.

Unlike single-note Markdown mind mappers, **Vault Tree Map** visualizes the tree structure *across your entire vault* (or any folder/subtree) directly from YAML frontmatter — giving you a Notion-style notes-and-subnotes hierarchy without restricting free-form `[[wikilinks]]`.

## Features

- **Configurable frontmatter fields:** choose which properties act as **parent** (supports single or multi-parent lists) and which act as **prerequisites**, plus an optional numeric tie-breaker (`order`).
- **Topological ordering with LCA projection:** siblings under every node are ordered top-to-bottom by their prerequisite graph, including cycle-safe projection of dependencies between descendants.
- **Native full-pane tab (`ItemView`):** opens as a dedicated Obsidian tab that keeps your tabs, split panes, and sidebars accessible, and live-refreshes when frontmatter changes.
- **Interactive SVG canvas:**
  - Click **`+N` / `−`** pills to expand or collapse any subtree in place.
  - Full multi-line wrapped note titles (no truncation).
  - Pan (drag), zoom (scroll wheel / `+` / `−`), `Fit`, `Expand all`, `Collapse`, live `Find note...` search, and an optional `Prerequisite arrows` overlay.
  - Click a node to open it (`Cmd`/`Ctrl`-click for a new tab); hover to trigger Obsidian Page Preview and highlight visible prerequisites.
- **Subtree & inline views:**
  - Command **Open map for current note** opens a tab rooted at the active note.
  - Embed a tree map inside any note using a `vault-tree-map` code block.

## Frontmatter Example

```yaml
---
parent: "[[Calculus and Real Analysis]]"
prerequisites:
  - "[[limit]]"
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

````markdown
```vault-tree-map
root: Math
expandDepth: 2
height: 65vh
```
````

## Installation

### Via BRAT (recommended)
1. Install the **BRAT** community plugin in Obsidian.
2. Open BRAT settings → **Add Beta plugin** and enter `PeihengLu/obsidian-vault-tree-map`.
3. Enable **Vault Tree Map** in **Settings → Community plugins**.

### Manual
1. Download `main.js`, `manifest.json`, and `styles.css` from the latest GitHub release.
2. Place them in `<vault>/.obsidian/plugins/vault-tree-map/`.
3. Reload Obsidian and enable **Vault Tree Map**.
