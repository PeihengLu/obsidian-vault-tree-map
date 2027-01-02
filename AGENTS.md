# Contributor & Agent Guide — Vault Tree Map

This repository contains the **Vault Tree Map** Obsidian community plugin (`vault-tree-map`), which renders an interactive, expandable SVG mind map of a vault's note hierarchy (`parent` / sub-notes) ordered topologically by `prerequisites`.

## Architecture & Files

This plugin intentionally uses **zero external dependencies and no build step** (plain CommonJS JavaScript + CSS loaded directly by Obsidian):

- `main.js` — Complete plugin implementation:
  - **Utilities:** frontmatter extraction (case-insensitive multi-field matching), wikilink parsing, folder include/exclude matching, and multi-line word wrapping (`wrapLabel`).
  - **`buildGraph()`:** scans `app.vault.getMarkdownFiles()` + `app.metadataCache`, builds `parent` → children and `prerequisites` graphs, synthesizes a virtual root (`VIRTUAL_ROOT`) when no explicit root is configured, and sorts every sibling group using Kahn's topological sort with cycle-safe lowest-common-ancestor (LCA) edge projection + optional numeric `order` tie-breaking.
  - **`TreeMapRenderer`:** horizontal left-to-right SVG tree layout, Bézier branches, optional cross-branch prerequisite arrows, multi-line wrapped cards, status-based box styles (`done`, `to-review`, `to-start`), desktop pan/zoom + drag-and-drop reparenting (`app.fileManager.processFrontMatter`), mobile/iOS isolated touch pan + two-finger pinch-to-zoom, and native `Menu` context menus (right-click on desktop, 500ms tap-and-hold on mobile).
  - **`VaultTreeMapView` (`ItemView`):** native full-pane Obsidian tab (`VIEW_TYPE = 'vault-tree-map-view'`) that live-refreshes (debounced) on metadata changes, renames, and deletes.
  - **`VaultTreeMapSettingTab`:** settings UI for parent/prerequisite/order fields, scope, display, and custom status mappings.
  - **`VaultTreeMapPlugin`:** registers the view, ribbon icon, commands (`open-map`, `open-current-subtree`, `reveal-current-note`), and the ```` ```vault-tree-map ```` inline code block processor.
- `styles.css` — Theme-aware styles using Obsidian CSS variables (`--background-primary`, `--text-normal`, `--text-accent`, etc.). All classes are prefixed with `vtm-`.
- `manifest.json` — Plugin metadata and current semantic version (`x.y.z`).
- `versions.json` — Maps each plugin version to its minimum compatible Obsidian `minAppVersion`.
- `.github/workflows/release.yml` — Triggered on tag push (`*.*.*`); runs `actions/attest-build-provenance` and creates the GitHub Release with `main.js`, `manifest.json`, and `styles.css`.

## Obsidian Review Guidelines to Preserve

Keep these rules in mind whenever modifying code or styles:

- **No `!important` in `styles.css`:** override styles using higher selector specificity (e.g. `.vtm-node.vtm-node-match .vtm-card`) or CSS variables instead.
- **Safe DOM/SVG construction:** use `document.createElementNS` / Obsidian's `createEl` and `.textContent` — never `innerHTML`.
- **UI copy & settings:** use sentence case across labels, commands, and descriptions. Do not repeat the plugin name in command titles, and do not add a top-level `<h2>` repeating the plugin name in `PluginSettingTab` (use `new Setting(containerEl).setName(...).setHeading()` for sections).
- **Lifecycle & APIs:** avoid `workspace.activeLeaf` and do not detach views in `onunload()`. Use `app.fileManager.processFrontMatter` for all frontmatter edits.
- **Desktop & mobile input:**
  - Only call `svg.setPointerCapture(...)` *after* a node drag exceeds the movement threshold (`> 8px`), otherwise normal clicks on node cards are retargeted and fail to open notes.
  - Keep `touch-action: none` on `.vtm-stage` / `.vtm-svg` and stop propagation on touch events so Obsidian Mobile's sidebar-swipe and pull-down command gestures do not hijack canvas panning or pinch-to-zoom.
  - Inline ```` ```vault-tree-map ```` code blocks use `.vtm-inline` (`flex: none` on `.vtm-stage`) so explicit `height` parameters are respected without collapsing in flex layouts.

## Testing & Releasing

1. **Syntax check:**
   ```bash
   node --check main.js
   ```
2. **Local testing in Obsidian:** copy `main.js`, `manifest.json`, and `styles.css` into `<vault>/.obsidian/plugins/vault-tree-map/` and reload the plugin.
3. **Cutting a release:**
   - Bump `"version"` in `manifest.json` (format `x.y.z`, no `v` prefix) and add the corresponding entry in `versions.json`.
   - Commit and push to `main`, then push a matching tag (e.g. `git tag 1.0.3 && git push origin 1.0.3`).
   - `.github/workflows/release.yml` will automatically attest the release assets and publish the GitHub Release.
