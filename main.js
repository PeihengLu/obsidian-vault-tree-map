'use strict';

const { Plugin, ItemView, PluginSettingTab, Setting, Notice, Menu, FuzzySuggestModal, TFile } = require('obsidian');

const VIEW_TYPE = 'vault-tree-map-view';
const SVG_NS = 'http://www.w3.org/2000/svg';
const VIRTUAL_ROOT = '__vtm_virtual_root__';

const BRANCH_COLORS = [
  '#6c8ebf', // blue
  '#82b366', // green
  '#d79b00', // amber
  '#b85450', // coral
  '#9673a6', // purple
  '#3b9ea8', // teal
];

const DEFAULT_SETTINGS = {
  parentFields: ['parent'],
  prerequisiteFields: ['prerequisites'],
  orderField: 'order',
  rootNote: '',
  includeFolders: [],
  excludeFolders: [],
  expandDepth: 2,
  maxCharsPerLine: 30,
  showPrereqArrowsByDefault: false,
  enableStatusBoxes: true,
  statusField: 'status',
  statusDoneValues: ['done', 'complete', 'completed'],
  statusReviewValues: ['to-review', 'in-progress', 'review'],
  statusStartValues: ['to-start', 'todo', 'draft', 'stub'],
};

// --- Utilities -------------------------------------------------------------

function svgEl(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  return el;
}

function toArray(val) {
  if (val === null || val === undefined || val === '') return [];
  return Array.isArray(val) ? val : [val];
}

function parseCsvList(str) {
  return String(str || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function extractLinkTarget(val) {
  if (!val) return null;
  if (typeof val === 'object' && typeof val.path === 'string') return val.path;
  if (typeof val === 'string') {
    const m = val.match(/\[\[([^\]|#]+)/);
    return (m ? m[1] : val).trim();
  }
  return null;
}

function getFrontmatterValues(fm, fieldNames) {
  if (!fm || !fieldNames || fieldNames.length === 0) return [];
  const wanted = new Set(fieldNames.map((f) => f.toLowerCase()));
  const out = [];
  for (const [key, val] of Object.entries(fm)) {
    if (wanted.has(key.toLowerCase())) {
      for (const item of toArray(val)) out.push(item);
    }
  }
  return out;
}

function getNumericField(fm, fieldName) {
  if (!fm || !fieldName) return Infinity;
  const target = fieldName.toLowerCase();
  for (const [key, val] of Object.entries(fm)) {
    if (key.toLowerCase() === target && typeof val === 'number' && !Number.isNaN(val)) {
      return val;
    }
  }
  return Infinity;
}

function resolveNoteStatus(fm, settings) {
  if (!fm || !settings.enableStatusBoxes || !settings.statusField) return null;
  const vals = getFrontmatterValues(fm, [settings.statusField]).map((v) =>
    String(v || '').trim().toLowerCase()
  );
  if (vals.length === 0) return null;

  const doneSet = new Set((settings.statusDoneValues || []).map((s) => s.toLowerCase()));
  const reviewSet = new Set((settings.statusReviewValues || []).map((s) => s.toLowerCase()));
  const startSet = new Set((settings.statusStartValues || []).map((s) => s.toLowerCase()));

  for (const v of vals) {
    if (doneSet.has(v)) return 'done';
    if (reviewSet.has(v)) return 'to-review';
    if (startSet.has(v)) return 'to-start';
  }
  return null;
}

function normalizeFolder(folder) {
  return String(folder || '').replace(/^\/+|\/+$/g, '');
}

function pathMatchesFolder(filePath, folder) {
  const norm = normalizeFolder(folder);
  if (!norm) return true;
  return filePath === norm || filePath.startsWith(norm + '/');
}

function wrapLabel(str, maxChars) {
  const limit = Math.max(12, Number(maxChars) || 30);
  const words = String(str || '').split(/\s+/).filter(Boolean);
  if (words.length === 0) return [String(str || '')];
  const lines = [];
  let cur = '';
  for (const w of words) {
    if (!cur) {
      if (w.length <= limit) {
        cur = w;
      } else {
        for (let i = 0; i < w.length; i += limit) lines.push(w.slice(i, i + limit));
        cur = lines.pop() || '';
      }
    } else if (cur.length + 1 + w.length <= limit) {
      cur += ' ' + w;
    } else {
      lines.push(cur);
      if (w.length <= limit) {
        cur = w;
      } else {
        for (let i = 0; i < w.length; i += limit) lines.push(w.slice(i, i + limit));
        cur = lines.pop() || '';
      }
    }
  }
  if (cur) lines.push(cur);
  return lines;
}

// --- Reparent Fuzzy Picker Modal -------------------------------------------

class ReparentPickerModal extends FuzzySuggestModal {
  constructor(app, items, onChoose) {
    super(app);
    this.items = items;
    this.onChoose = onChoose;
    this.setPlaceholder('Choose new parent note...');
  }

  getItems() {
    return this.items;
  }

  getItemText(item) {
    return item.name;
  }

  onChooseItem(item) {
    this.onChoose(item.path);
  }
}

// --- Graph Construction & Topological Sorting ------------------------------

function buildGraph(app, settings, overrideRoot) {
  const include = (settings.includeFolders || []).map(normalizeFolder).filter(Boolean);
  const exclude = (settings.excludeFolders || []).map(normalizeFolder).filter(Boolean);

  const fileByPath = new Map();
  const orderByPath = new Map();
  const statusByPath = new Map();
  const childrenOf = new Map();
  const parentsOf = new Map();
  const prereqsOf = new Map();

  const resolveLink = (raw, fromPath) => {
    const target = extractLinkTarget(raw);
    if (!target) return null;
    const dest = app.metadataCache.getFirstLinkpathDest(target, fromPath || '');
    return dest ? dest.path : null;
  };

  const isIncluded = (filePath) => {
    if (include.length > 0 && !include.some((f) => pathMatchesFolder(filePath, f))) return false;
    if (exclude.length > 0 && exclude.some((f) => pathMatchesFolder(filePath, f))) return false;
    return true;
  };

  for (const file of app.vault.getMarkdownFiles()) {
    if (!isIncluded(file.path)) continue;
    fileByPath.set(file.path, file);
  }

  // Ensure configured root is loaded even if outside includeFolders
  const requestedRoot = overrideRoot !== undefined ? overrideRoot : settings.rootNote;
  let rootPath = null;
  if (requestedRoot) {
    rootPath = resolveLink(requestedRoot, '');
    if (rootPath && !fileByPath.has(rootPath)) {
      const rf = app.vault.getAbstractFileByPath(rootPath);
      if (rf && rf.extension === 'md') fileByPath.set(rootPath, rf);
    }
  }

  // Parse frontmatter for all loaded files
  for (const [path, file] of fileByPath.entries()) {
    const fm = app.metadataCache.getFileCache(file)?.frontmatter;
    orderByPath.set(path, getNumericField(fm, settings.orderField));
    statusByPath.set(path, resolveNoteStatus(fm, settings));

    const parentVals = getFrontmatterValues(fm, settings.parentFields);
    for (const raw of parentVals) {
      const targetPath = resolveLink(raw, path);
      if (!targetPath || targetPath === path) continue;
      if (!fileByPath.has(targetPath)) {
        const tf = app.vault.getAbstractFileByPath(targetPath);
        if (tf && tf.extension === 'md') fileByPath.set(targetPath, tf);
      }
      if (!childrenOf.has(targetPath)) childrenOf.set(targetPath, new Set());
      childrenOf.get(targetPath).add(path);
      if (!parentsOf.has(path)) parentsOf.set(path, new Set());
      parentsOf.get(path).add(targetPath);
    }

    const reqSet = new Set();
    const prereqVals = getFrontmatterValues(fm, settings.prerequisiteFields);
    for (const raw of prereqVals) {
      const reqPath = resolveLink(raw, path);
      if (reqPath && reqPath !== path) reqSet.add(reqPath);
    }
    prereqsOf.set(path, reqSet);
  }

  // If no explicit root found, synthesize a virtual root containing top-level branch notes
  if (!rootPath) {
    rootPath = VIRTUAL_ROOT;
    const topLevelAll = [];
    const topLevelWithKids = [];
    for (const path of fileByPath.keys()) {
      const ps = parentsOf.get(path);
      if (!ps || ps.size === 0) {
        topLevelAll.push(path);
        const kids = childrenOf.get(path);
        if (kids && kids.size > 0) topLevelWithKids.push(path);
      }
    }
    const chosen = topLevelWithKids.length > 0 ? topLevelWithKids : topLevelAll;
    childrenOf.set(VIRTUAL_ROOT, new Set(chosen));
  }

  const displayName = (path) => {
    if (path === VIRTUAL_ROOT) return app.vault.getName() || 'Vault';
    const f = fileByPath.get(path);
    return f ? f.basename : path.replace(/\.md$/, '').split('/').pop();
  };

  const compareNodes = (aPath, bPath) => {
    const oa = orderByPath.has(aPath) ? orderByPath.get(aPath) : Infinity;
    const ob = orderByPath.has(bPath) ? orderByPath.get(bPath) : Infinity;
    if (oa !== ob) return oa - ob;
    return displayName(aPath).toLowerCase().localeCompare(displayName(bPath).toLowerCase());
  };

  const descendantsCache = new Map();
  const getDescendants = (path, stack = new Set()) => {
    if (descendantsCache.has(path)) return descendantsCache.get(path);
    const res = new Set([path]);
    if (stack.has(path)) return res;
    stack.add(path);
    const kids = childrenOf.get(path);
    if (kids) {
      for (const k of kids) {
        for (const d of getDescendants(k, stack)) res.add(d);
      }
    }
    stack.delete(path);
    descendantsCache.set(path, res);
    return res;
  };

  const hasPath = (adj, start, target) => {
    const visited = new Set();
    const queue = [start];
    while (queue.length > 0) {
      const cur = queue.shift();
      if (cur === target) return true;
      if (visited.has(cur)) continue;
      visited.add(cur);
      const nexts = adj.get(cur);
      if (nexts) for (const n of nexts) queue.push(n);
    }
    return false;
  };

  const sortedChildrenCache = new Map();
  const getSortedChildren = (parentPath) => {
    if (sortedChildrenCache.has(parentPath)) return sortedChildrenCache.get(parentPath);
    const sibs = childrenOf.get(parentPath);
    if (!sibs || sibs.size === 0) {
      sortedChildrenCache.set(parentPath, []);
      return [];
    }

    const list = Array.from(sibs);
    const sibSet = new Set(list);
    const adj = new Map();
    const inDegree = new Map();
    for (const s of list) {
      adj.set(s, new Set());
      inDegree.set(s, 0);
    }

    const addEdge = (u, v) => {
      if (u === v || adj.get(u).has(v)) return;
      adj.get(u).add(v);
      inDegree.set(v, inDegree.get(v) + 1);
    };

    // 1. Direct sibling prerequisites
    for (const v of list) {
      const reqs = prereqsOf.get(v);
      if (!reqs) continue;
      for (const u of reqs) {
        if (sibSet.has(u) && u !== v) addEdge(u, v);
      }
    }

    // 2. Cycle-safe LCA-projected prerequisites
    const descMap = new Map();
    for (const s of list) descMap.set(s, getDescendants(s));
    const candidates = [];
    for (const v of list) {
      const vPrereqs = new Set();
      for (const d of descMap.get(v)) {
        const r = prereqsOf.get(d);
        if (r) for (const x of r) vPrereqs.add(x);
      }
      for (const u of list) {
        if (u === v || adj.get(u).has(v)) continue;
        const uDesc = descMap.get(u);
        for (const x of vPrereqs) {
          if (uDesc.has(x)) {
            candidates.push([u, v]);
            break;
          }
        }
      }
    }
    candidates.sort((a, b) => compareNodes(a[0], b[0]) || compareNodes(a[1], b[1]));
    for (const [u, v] of candidates) {
      if (!hasPath(adj, v, u)) addEdge(u, v);
    }

    // 3. Kahn's topological sort
    const ready = list.filter((s) => inDegree.get(s) === 0).sort(compareNodes);
    const ordered = [];
    while (ready.length > 0) {
      const u = ready.shift();
      ordered.push(u);
      for (const v of adj.get(u)) {
        const deg = inDegree.get(v) - 1;
        inDegree.set(v, deg);
        if (deg === 0) {
          ready.push(v);
          ready.sort(compareNodes);
        }
      }
    }
    if (ordered.length < list.length) {
      const rem = list.filter((s) => !ordered.includes(s)).sort(compareNodes);
      ordered.push(...rem);
    }

    sortedChildrenCache.set(parentPath, ordered);
    return ordered;
  };

  // Compute unfiled notes (not reachable from rootPath)
  const reachable = new Set();
  const rQueue = [rootPath];
  while (rQueue.length > 0) {
    const cur = rQueue.shift();
    if (reachable.has(cur)) continue;
    reachable.add(cur);
    const kids = childrenOf.get(cur);
    if (kids) for (const k of kids) rQueue.push(k);
  }
  const unfiledPaths = [];
  for (const path of fileByPath.keys()) {
    if (!reachable.has(path)) unfiledPaths.push(path);
  }
  unfiledPaths.sort((a, b) =>
    displayName(a).toLowerCase().localeCompare(displayName(b).toLowerCase())
  );

  return {
    rootPath,
    fileByPath,
    displayName,
    prereqsOf,
    statusByPath,
    unfiledPaths,
    getDescendants,
    getSortedChildren,
  };
}

// --- Interactive SVG Tree Map Renderer -------------------------------------

class TreeMapRenderer {
  constructor(app, plugin, containerEl, options = {}) {
    this.app = app;
    this.plugin = plugin;
    this.containerEl = containerEl;
    this.overrideRoot = options.root;
    this.expandDepth = options.expandDepth ?? plugin.settings.expandDepth;
    this.height = options.height || null;
    this.sourcePath = options.sourcePath || '';
    this.hoverParent = options.hoverParent || containerEl;

    this.expanded = new Set();
    this.initialized = false;
    this.searchQuery = '';
    this.searchMatches = [];
    this.searchMatchSet = new Set();
    this.searchIndex = -1;
    this.revealedPath = options.revealPath || null;
    this.categorizeOpen = Boolean(options.categorize);
    this.categorizeFilter = '';
    this.showPrereqArrows = Boolean(plugin.settings.showPrereqArrowsByDefault);

    this.tx = 40;
    this.ty = 40;
    this.scale = 1;
    this.isPanning = false;
    this.panStartX = 0;
    this.panStartY = 0;
    this.dragState = null;
    this.suppressNextClick = false;
    this.renderedNodes = [];
    this.lastBounds = { minX: 0, minY: 0, maxX: 600, maxY: 400 };
    this.markerId = 'vtm-arrow-' + Math.random().toString(36).slice(2, 9);

    this.buildShell();
    this.refresh(!this.revealedPath);
    if (this.revealedPath) {
      const path = this.revealedPath;
      requestAnimationFrame(() => this.revealNote(path));
    }
  }

  buildShell() {
    this.containerEl.empty();
    this.wrapper = this.containerEl.createEl('div', { cls: 'vtm-wrapper' });

    const toolbar = this.wrapper.createEl('div', { cls: 'vtm-toolbar' });
    const btnExpand = toolbar.createEl('button', { cls: 'vtm-btn', text: 'Expand all' });
    const btnCollapse = toolbar.createEl('button', { cls: 'vtm-btn', text: 'Collapse' });
    const btnFit = toolbar.createEl('button', { cls: 'vtm-btn', text: 'Fit' });
    const btnZoomIn = toolbar.createEl('button', { cls: 'vtm-btn', text: '+' });
    const btnZoomOut = toolbar.createEl('button', { cls: 'vtm-btn', text: '−' });

    this.btnCategorize = toolbar.createEl('button', { cls: 'vtm-btn', text: 'Categorize' });
    const btnCurrent = toolbar.createEl('button', {
      cls: 'vtm-btn',
      text: 'Current note',
      attr: { type: 'button' },
    });

    let btnFullscreen = null;
    if (this.height) {
      btnFullscreen = toolbar.createEl('button', { cls: 'vtm-btn', text: '⛶ Fullscreen' });
    }

    const prereqLabel = toolbar.createEl('label', { cls: 'vtm-toggle' });
    const prereqCheck = prereqLabel.createEl('input', { attr: { type: 'checkbox' } });
    prereqCheck.checked = this.showPrereqArrows;
    prereqLabel.appendText(' Prerequisite arrows');

    const searchGroup = toolbar.createEl('div', { cls: 'vtm-search-group' });
    this.searchInput = searchGroup.createEl('input', {
      cls: 'vtm-search',
      attr: { type: 'search', placeholder: 'Find note...', 'aria-label': 'Find note' },
    });
    this.btnSearchFind = searchGroup.createEl('button', {
      cls: 'vtm-btn',
      text: 'Find',
      attr: { type: 'button' },
    });
    this.btnSearchPrev = searchGroup.createEl('button', {
      cls: 'vtm-btn',
      text: 'Previous',
      attr: { type: 'button' },
    });
    this.btnSearchNext = searchGroup.createEl('button', {
      cls: 'vtm-btn',
      text: 'Next',
      attr: { type: 'button' },
    });
    this.searchStatusEl = searchGroup.createEl('span', { cls: 'vtm-search-status' });
    this.updateSearchUi();

    this.bodyEl = this.wrapper.createEl('div', { cls: 'vtm-body' });

    // Categorize drawer for dragging unfiled notes onto tree nodes
    this.catPanel = this.bodyEl.createEl('div', { cls: 'vtm-cat-panel' });
    const catHeader = this.catPanel.createEl('div', { cls: 'vtm-cat-header' });
    this.catTitleEl = catHeader.createEl('span', { cls: 'vtm-cat-title', text: 'Uncategorized' });
    const catCloseBtn = catHeader.createEl('button', { cls: 'vtm-cat-close', text: '×' });
    const catFilterInput = this.catPanel.createEl('input', {
      cls: 'vtm-cat-filter',
      attr: { type: 'search', placeholder: 'Filter uncategorized...' },
    });
    this.catHintEl = this.catPanel.createEl('div', {
      cls: 'vtm-cat-hint',
      text: 'Drag a note onto any box in the map to set its parent.',
    });
    this.catListEl = this.catPanel.createEl('div', { cls: 'vtm-cat-list' });

    catCloseBtn.addEventListener('click', () => this.setCategorizeOpen(false));
    catFilterInput.addEventListener('input', () => {
      this.categorizeFilter = catFilterInput.value;
      this.renderCategorizeList();
    });

    this.btnCategorize.addEventListener('click', () =>
      this.setCategorizeOpen(!this.categorizeOpen)
    );
    btnCurrent.addEventListener('click', () => {
      const file = this.plugin.getCurrentMarkdownFile();
      if (!file) {
        new Notice('No current note to reveal');
        return;
      }
      this.revealNote(file.path);
    });

    this.stage = this.bodyEl.createEl('div', { cls: 'vtm-stage' });
    this.inlineHeight = null;
    this.isFullscreen = false;
    this.fsPlaceholder = null;
    this.fsPaneHost = null;
    if (this.height) {
      this.wrapper.addClass('vtm-inline');
      const h = /^\d+(\.\d+)?$/.test(String(this.height).trim())
        ? `${String(this.height).trim()}px`
        : String(this.height).trim();
      this.inlineHeight = h;
      this.bodyEl.style.height = h;
    }

    this.onFsEsc = (e) => {
      if (e.key === 'Escape') this.setFullscreen(false);
    };

    this.setFullscreen = (next) => {
      if (!btnFullscreen || next === this.isFullscreen) return;
      this.isFullscreen = next;
      if (this.isFullscreen) {
        this.fsPlaceholder = document.createComment('vtm-fullscreen-anchor');
        this.wrapper.parentNode?.insertBefore(this.fsPlaceholder, this.wrapper);
        this.fsPaneHost = this.wrapper.closest('.view-content') || document.body;
        this.fsPaneHost.addClass('vtm-pane-host');
        this.fsPaneHost.appendChild(this.wrapper);
        this.wrapper.addClass('vtm-fullscreen');
        if (this.fsPaneHost === document.body) this.wrapper.addClass('vtm-fullscreen-window');
        this.bodyEl.style.height = '';
        btnFullscreen.setText('✕ Exit fullscreen');
        document.addEventListener('keydown', this.onFsEsc);
      } else {
        this.wrapper.removeClass('vtm-fullscreen', 'vtm-fullscreen-window');
        if (this.fsPaneHost) {
          this.fsPaneHost.removeClass('vtm-pane-host');
          this.fsPaneHost = null;
        }
        if (this.fsPlaceholder && this.fsPlaceholder.parentNode) {
          this.fsPlaceholder.parentNode.insertBefore(this.wrapper, this.fsPlaceholder);
          this.fsPlaceholder.remove();
        }
        this.fsPlaceholder = null;
        if (this.inlineHeight) this.bodyEl.style.height = this.inlineHeight;
        btnFullscreen.setText('⛶ Fullscreen');
        document.removeEventListener('keydown', this.onFsEsc);
      }
      requestAnimationFrame(() => this.fitToView());
    };

    if (btnFullscreen) {
      btnFullscreen.addEventListener('click', () => this.setFullscreen(!this.isFullscreen));
    }

    this.svg = svgEl('svg', { class: 'vtm-svg', width: '100%', height: '100%' });
    const defs = svgEl('defs');
    const marker = svgEl('marker', {
      id: this.markerId,
      viewBox: '0 0 10 10',
      refX: '8',
      refY: '5',
      markerWidth: '6',
      markerHeight: '6',
      orient: 'auto-start-reverse',
    });
    marker.appendChild(svgEl('path', { d: 'M 0 1 L 10 5 L 0 9 z', fill: 'var(--text-accent)' }));
    defs.appendChild(marker);
    this.svg.appendChild(defs);

    this.viewportG = svgEl('g', { class: 'vtm-viewport' });
    this.svg.appendChild(this.viewportG);
    this.stage.appendChild(this.svg);

    // Pan & Zoom (mouse / pen via Pointer Events) + Node Drag-and-Drop Reparenting
    const toWorld = (clientX, clientY) => {
      const rect = this.svg.getBoundingClientRect();
      return {
        x: (clientX - rect.left - this.tx) / this.scale,
        y: (clientY - rect.top - this.ty) / this.scale,
      };
    };

    const clearDropHighlights = () => {
      this.viewportG
        .querySelectorAll('.vtm-node-drop-valid, .vtm-node-drop-invalid, .vtm-node-dragging')
        .forEach((el) =>
          el.classList.remove('vtm-node-drop-valid', 'vtm-node-drop-invalid', 'vtm-node-dragging')
        );
    };

    const cancelNodeDrag = () => {
      if (!this.dragState) return;
      if (this.dragState.ghostG) this.dragState.ghostG.remove();
      clearDropHighlights();
      this.svg.classList.remove('vtm-dragging-node');
      this.dragState = null;
      document.removeEventListener('keydown', onDragEsc);
    };

    const onDragEsc = (e) => {
      if (e.key === 'Escape') cancelNodeDrag();
    };

    const createDragGhost = (ds) => {
      this.svg.classList.add('vtm-dragging-node');
      this.viewportG
        .querySelectorAll('.vtm-node-prereq-hi')
        .forEach((el) => el.classList.remove('vtm-node-prereq-hi'));
      if (ds.sourceG) ds.sourceG.classList.add('vtm-node-dragging');
      document.addEventListener('keydown', onDragEsc);

      const ghostG = svgEl('g', { class: 'vtm-drag-ghost' });
      const ghostLine = svgEl('path', { class: 'vtm-drag-line' });
      const ghostRect = svgEl('rect', {
        class: 'vtm-drag-card',
        width: ds.node.width,
        height: ds.node.height,
        rx: 7,
        ry: 7,
        stroke: ds.node.color,
      });
      const ghostTxt = svgEl('text', {
        class: 'vtm-label',
        x: ds.node.width / 2,
        y: ds.node.height / 2,
        'dominant-baseline': 'central',
        'text-anchor': 'middle',
      });
      ghostTxt.textContent = ds.node.lines[0] + (ds.node.lines.length > 1 ? '…' : '');
      const cardG = svgEl('g', { class: 'vtm-drag-card-g' });
      cardG.appendChild(ghostRect);
      cardG.appendChild(ghostTxt);
      ghostG.appendChild(ghostLine);
      ghostG.appendChild(cardG);
      this.viewportG.appendChild(ghostG);
      ds.ghostG = ghostG;
      ds.ghostLine = ghostLine;
      ds.cardG = cardG;
    };

    const updateNodeDrag = (clientX, clientY) => {
      const ds = this.dragState;
      if (!ds || !ds.cardG) return;
      const w = toWorld(clientX, clientY);
      const gx = w.x - ds.node.width / 2;
      const gy = w.y - ds.node.height / 2;
      ds.cardG.setAttribute('transform', `translate(${gx}, ${gy})`);
      if (ds.fromTray) {
        ds.ghostLine.setAttribute('d', '');
      } else {
        const sx = ds.node.x + ds.node.width / 2;
        const sy = ds.node.y + ds.node.height / 2;
        ds.ghostLine.setAttribute('d', `M ${sx} ${sy} L ${w.x} ${w.y}`);
      }

      this.viewportG
        .querySelectorAll('.vtm-node-drop-valid, .vtm-node-drop-invalid')
        .forEach((el) => el.classList.remove('vtm-node-drop-valid', 'vtm-node-drop-invalid'));

      let hitNode = null;
      for (let i = this.renderedNodes.length - 1; i >= 0; i--) {
        const cand = this.renderedNodes[i];
        if (
          w.x >= cand.x &&
          w.x <= cand.x + cand.width &&
          w.y >= cand.y &&
          w.y <= cand.y + cand.height
        ) {
          hitNode = cand;
          break;
        }
      }

      if (hitNode && hitNode.path !== ds.node.path) {
        const isCycle = ds.descendants.has(hitNode.path);
        const isSameParent = hitNode.path === ds.node.parentPath;
        const isInvalidRoot = ds.fromTray && hitNode.path === VIRTUAL_ROOT;
        const valid = !isCycle && !isSameParent && !isInvalidRoot;
        ds.dropTarget = hitNode;
        ds.dropValid = valid;
        if (hitNode._el) {
          hitNode._el.classList.add(valid ? 'vtm-node-drop-valid' : 'vtm-node-drop-invalid');
        }
      } else {
        ds.dropTarget = null;
        ds.dropValid = false;
      }
    };

    // Expose drag helpers so the Categorize tray can drag unfiled notes directly onto the SVG
    this._createDragGhost = createDragGhost;
    this._updateNodeDrag = updateNodeDrag;
    this._cancelNodeDrag = cancelNodeDrag;

    this.svg.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'touch' || e.button !== 0) return;
      if (e.target.closest('.vtm-toggle-pill')) return;
      const hitEl = e.target.closest('.vtm-node-hit');
      if (hitEl) {
        const node = hitEl._vtmNode;
        if (!node || node.depth === 0 || node.path === VIRTUAL_ROOT) return;
        this.dragState = {
          node,
          sourceG: hitEl.closest('.vtm-node'),
          pointerId: e.pointerId,
          startClientX: e.clientX,
          startClientY: e.clientY,
          active: false,
          ghostG: null,
          dropTarget: null,
          dropValid: false,
          descendants: this.graph.getDescendants(node.path),
        };
        return;
      }
      this.isPanning = true;
      this.panStartX = e.clientX - this.tx;
      this.panStartY = e.clientY - this.ty;
      this.svg.classList.add('vtm-panning');
      this.svg.setPointerCapture(e.pointerId);
    });

    this.svg.addEventListener('pointermove', (e) => {
      if (e.pointerType === 'touch') return;
      if (this.dragState) {
        const ds = this.dragState;
        if (!ds.active) {
          if (Math.hypot(e.clientX - ds.startClientX, e.clientY - ds.startClientY) <= 8) return;
          ds.active = true;
          this.suppressNextClick = true;
          try {
            this.svg.setPointerCapture(ds.pointerId);
          } catch (_) {}
          createDragGhost(ds);
        }
        updateNodeDrag(e.clientX, e.clientY);
        return;
      }

      if (!this.isPanning) return;
      this.tx = e.clientX - this.panStartX;
      this.ty = e.clientY - this.panStartY;
      this.applyTransform();
    });

    this.svg.addEventListener('pointerup', (e) => {
      if (e.pointerType === 'touch') return;
      if (this.dragState) {
        const ds = this.dragState;
        try {
          this.svg.releasePointerCapture(ds.pointerId);
        } catch (_) {}
        const wasActive = ds.active;
        const dropTarget = ds.dropTarget;
        const dropValid = ds.dropValid;
        const draggedNode = ds.node;
        cancelNodeDrag();
        if (wasActive) {
          this.suppressNextClick = true;
          window.setTimeout(() => {
            this.suppressNextClick = false;
          }, 180);
          if (dropTarget && dropValid) {
            this.reparentNote(draggedNode.path, draggedNode.parentPath, dropTarget.path);
          }
        }
        return;
      }
      if (!this.isPanning) return;
      this.isPanning = false;
      this.svg.classList.remove('vtm-panning');
      this.svg.releasePointerCapture(e.pointerId);
    });

    this.svg.addEventListener('pointercancel', () => {
      cancelNodeDrag();
      if (this.isPanning) {
        this.isPanning = false;
        this.svg.classList.remove('vtm-panning');
      }
    });

    // Touch Pan, Pinch-to-Zoom, Hold-to-Drag Reparenting & Tap-and-Hold Context Menu
    let touchMode = 'none'; // 'none' | 'pending' | 'pan' | 'pinch' | 'drag-armed' | 'drag'
    let touchOriginX = 0;
    let touchOriginY = 0;
    let touchPanStartX = 0;
    let touchPanStartY = 0;
    let longPressTimer = null;
    let longPressTargetNode = null;
    let longPressSourceG = null;
    let pinchDist0 = 1;
    let pinchScale0 = 1;
    let pinchWorldX = 0;
    let pinchWorldY = 0;

    const clearLongPress = () => {
      if (longPressTimer) {
        window.clearTimeout(longPressTimer);
        longPressTimer = null;
      }
      longPressTargetNode = null;
      longPressSourceG = null;
    };

    const getTouchMetrics = (touches) => {
      const rect = this.svg.getBoundingClientRect();
      const x1 = touches[0].clientX - rect.left;
      const y1 = touches[0].clientY - rect.top;
      const x2 = touches[1].clientX - rect.left;
      const y2 = touches[1].clientY - rect.top;
      return {
        dist: Math.hypot(x2 - x1, y2 - y1) || 1,
        midX: (x1 + x2) / 2,
        midY: (y1 + y2) / 2,
      };
    };

    const startPinch = (touches) => {
      clearLongPress();
      cancelNodeDrag();
      const m = getTouchMetrics(touches);
      touchMode = 'pinch';
      pinchDist0 = m.dist;
      pinchScale0 = this.scale;
      pinchWorldX = (m.midX - this.tx) / this.scale;
      pinchWorldY = (m.midY - this.ty) / this.scale;
    };

    this.stage.addEventListener(
      'touchstart',
      (e) => {
        // If our context menu (or any Obsidian menu) is open, let this tap dismiss it cleanly
        if (this.activeMenu || document.querySelector('.menu')) {
          if (this.activeMenu) {
            this.activeMenu.hide();
            this.activeMenu = null;
          }
          clearLongPress();
          cancelNodeDrag();
          touchMode = 'none';
          this.suppressNextClick = true;
          window.setTimeout(() => {
            this.suppressNextClick = false;
          }, 350);
          return;
        }
        e.stopPropagation();
        clearLongPress();
        cancelNodeDrag();
        if (e.touches.length === 1) {
          const t = e.touches[0];
          const hitEl = e.target.closest('.vtm-node-hit');
          const onPill = Boolean(e.target.closest('.vtm-toggle-pill'));
          touchOriginX = t.clientX;
          touchOriginY = t.clientY;
          touchPanStartX = t.clientX - this.tx;
          touchPanStartY = t.clientY - this.ty;
          longPressTargetNode = hitEl ? hitEl._vtmNode || null : null;
          longPressSourceG = hitEl ? hitEl.closest('.vtm-node') : null;

          if (!onPill) {
            const targetNode = longPressTargetNode;
            const sourceG = longPressSourceG;
            longPressTimer = window.setTimeout(() => {
              longPressTimer = null;
              this.suppressNextClick = true;
              if (targetNode && targetNode.depth > 0 && targetNode.path !== VIRTUAL_ROOT) {
                // Arm drag-and-drop: drag to reparent, or release in place for context menu
                touchMode = 'drag-armed';
                this.dragState = {
                  node: targetNode,
                  sourceG,
                  pointerId: null,
                  startClientX: touchOriginX,
                  startClientY: touchOriginY,
                  active: true,
                  ghostG: null,
                  dropTarget: null,
                  dropValid: false,
                  descendants: this.graph.getDescendants(targetNode.path),
                };
                createDragGhost(this.dragState);
                updateNodeDrag(touchOriginX, touchOriginY);
              } else {
                touchMode = 'none';
                window.setTimeout(() => {
                  this.suppressNextClick = false;
                }, 350);
                if (targetNode) this.showNodeMenu(targetNode, touchOriginX, touchOriginY);
                else this.showCanvasMenu(touchOriginX, touchOriginY);
              }
            }, 400);
          }

          if (hitEl || onPill) {
            // Allow tap to fire click unless the finger drags > 6px
            touchMode = 'pending';
          } else {
            touchMode = 'pan';
            e.preventDefault();
          }
        } else if (e.touches.length >= 2) {
          e.preventDefault();
          startPinch(e.touches);
        }
      },
      { passive: false }
    );

    this.stage.addEventListener(
      'touchmove',
      (e) => {
        e.stopPropagation();
        if (e.touches.length >= 2) {
          clearLongPress();
          e.preventDefault();
          if (touchMode !== 'pinch') {
            startPinch(e.touches);
            return;
          }
          const m = getTouchMetrics(e.touches);
          const nextScale = Math.min(2.5, Math.max(0.2, pinchScale0 * (m.dist / pinchDist0)));
          this.scale = nextScale;
          this.tx = m.midX - pinchWorldX * nextScale;
          this.ty = m.midY - pinchWorldY * nextScale;
          this.applyTransform();
          return;
        }

        if (e.touches.length === 1) {
          const t = e.touches[0];
          if (touchMode === 'drag-armed' || touchMode === 'drag') {
            e.preventDefault();
            if (
              touchMode === 'drag-armed' &&
              Math.hypot(t.clientX - touchOriginX, t.clientY - touchOriginY) > 10
            ) {
              touchMode = 'drag';
            }
            updateNodeDrag(t.clientX, t.clientY);
            return;
          }
          if (Math.hypot(t.clientX - touchOriginX, t.clientY - touchOriginY) > 6) {
            clearLongPress();
          }
          if (touchMode === 'pending') {
            if (Math.hypot(t.clientX - touchOriginX, t.clientY - touchOriginY) > 6) {
              touchMode = 'pan';
              this.suppressNextClick = true;
            } else {
              return;
            }
          }
          if (touchMode === 'pan') {
            e.preventDefault();
            this.tx = t.clientX - touchPanStartX;
            this.ty = t.clientY - touchPanStartY;
            this.applyTransform();
          }
        }
      },
      { passive: false }
    );

    const endTouch = (e) => {
      e.stopPropagation();
      clearLongPress();

      if (touchMode === 'drag-armed') {
        const node = this.dragState?.node;
        cancelNodeDrag();
        touchMode = 'none';
        this.suppressNextClick = true;
        window.setTimeout(() => {
          this.suppressNextClick = false;
        }, 350);
        if (e.type === 'touchend' && node) this.showNodeMenu(node, touchOriginX, touchOriginY);
        return;
      }

      if (touchMode === 'drag') {
        const ds = this.dragState;
        const dropTarget = ds?.dropTarget;
        const dropValid = ds?.dropValid;
        const draggedNode = ds?.node;
        cancelNodeDrag();
        touchMode = 'none';
        this.suppressNextClick = true;
        window.setTimeout(() => {
          this.suppressNextClick = false;
        }, 350);
        if (e.type === 'touchend' && draggedNode && dropTarget && dropValid) {
          this.reparentNote(draggedNode.path, draggedNode.parentPath, dropTarget.path);
        }
        return;
      }

      if (touchMode === 'pan' || touchMode === 'pinch') {
        this.suppressNextClick = true;
        window.setTimeout(() => {
          this.suppressNextClick = false;
        }, 250);
      }
      if (e.touches.length === 1) {
        // Smooth transition when lifting one finger after a pinch
        const t = e.touches[0];
        touchMode = 'pan';
        touchPanStartX = t.clientX - this.tx;
        touchPanStartY = t.clientY - this.ty;
      } else if (e.touches.length >= 2) {
        startPinch(e.touches);
      } else {
        touchMode = 'none';
      }
    };

    this.stage.addEventListener('touchend', endTouch, { passive: false });
    this.stage.addEventListener('touchcancel', endTouch, { passive: false });
    this.stage.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const hitEl = e.target.closest('.vtm-node-hit');
      if (hitEl && hitEl._vtmNode) {
        this.showNodeMenu(hitEl._vtmNode, e.clientX, e.clientY);
      } else {
        this.showCanvasMenu(e.clientX, e.clientY);
      }
    });
    this.stage.addEventListener(
      'click',
      (e) => {
        if (this.suppressNextClick) {
          e.preventDefault();
          e.stopPropagation();
        }
      },
      true
    );

    this.svg.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        const rect = this.svg.getBoundingClientRect();
        const mx = e.clientX - rect.left;
        const my = e.clientY - rect.top;
        const factor = e.deltaY < 0 ? 1.1 : 0.9;
        const nextScale = Math.min(2.5, Math.max(0.2, this.scale * factor));
        const ratio = nextScale / this.scale;
        this.tx = mx - (mx - this.tx) * ratio;
        this.ty = my - (my - this.ty) * ratio;
        this.scale = nextScale;
        this.applyTransform();
      },
      { passive: false }
    );

    // Toolbar actions
    btnExpand.addEventListener('click', () => {
      this.expandAll(this.graph.rootPath);
      this.render(true);
    });
    btnCollapse.addEventListener('click', () => {
      this.expanded.clear();
      this.expanded.add(this.graph.rootPath);
      this.render(true);
    });
    btnFit.addEventListener('click', () => this.fitToView());
    btnZoomIn.addEventListener('click', () => {
      this.scale = Math.min(2.5, this.scale * 1.2);
      this.applyTransform();
    });
    btnZoomOut.addEventListener('click', () => {
      this.scale = Math.max(0.2, this.scale / 1.2);
      this.applyTransform();
    });
    prereqCheck.addEventListener('change', () => {
      this.showPrereqArrows = prereqCheck.checked;
      this.render(false);
    });
    this.btnSearchFind.addEventListener('click', () => this.runSearch());
    this.btnSearchPrev.addEventListener('click', () => this.cycleSearch(-1));
    this.btnSearchNext.addEventListener('click', () => this.cycleSearch(1));
    this.searchInput.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      if (e.shiftKey) this.cycleSearch(-1);
      else if (this.searchCanCycle()) this.cycleSearch(1);
      else this.runSearch();
    });
    this.searchInput.addEventListener('input', () => this.updateSearchUi());
    this.searchInput.addEventListener('search', () => {
      if (!this.searchInput.value.trim()) this.clearSearch();
    });
  }

  async reparentNote(childPath, oldParentPath, newParentPath) {
    const file = this.app.vault.getAbstractFileByPath(childPath);
    if (!file) return;

    const parentFields =
      this.plugin.settings.parentFields && this.plugin.settings.parentFields.length > 0
        ? this.plugin.settings.parentFields
        : ['parent'];
    const wantedLower = new Set(parentFields.map((f) => f.toLowerCase()));

    const resolveLink = (raw) => {
      const target = extractLinkTarget(raw);
      if (!target) return null;
      const dest = this.app.metadataCache.getFirstLinkpathDest(target, childPath);
      return dest ? dest.path : null;
    };

    const newParentName =
      newParentPath === VIRTUAL_ROOT ? null : this.graph.displayName(newParentPath);
    const newParentLink = newParentName ? `[[${newParentName}]]` : null;

    await this.app.fileManager.processFrontMatter(file, (fm) => {
      // Find the existing parent key matching oldParentPath, or fall back to first configured key
      let targetKey = null;
      for (const key of Object.keys(fm)) {
        if (!wantedLower.has(key.toLowerCase())) continue;
        if (!targetKey) targetKey = key;
        const vals = toArray(fm[key]);
        if (vals.some((v) => resolveLink(v) === oldParentPath)) {
          targetKey = key;
          break;
        }
      }
      if (!targetKey) targetKey = parentFields[0];

      const current = fm[targetKey];
      if (Array.isArray(current)) {
        const updated = [];
        let replaced = false;
        for (const item of current) {
          const resolved = resolveLink(item);
          if (!replaced && resolved === oldParentPath) {
            replaced = true;
            if (newParentLink) updated.push(newParentLink);
          } else {
            updated.push(item);
          }
        }
        if (!replaced && newParentLink) updated.push(newParentLink);
        // Deduplicate by resolved path
        const seen = new Set();
        const deduped = updated.filter((item) => {
          const k = resolveLink(item) || String(item);
          if (seen.has(k)) return false;
          seen.add(k);
          return true;
        });
        if (deduped.length === 0) delete fm[targetKey];
        else if (deduped.length === 1) fm[targetKey] = deduped[0];
        else fm[targetKey] = deduped;
      } else {
        if (newParentLink) fm[targetKey] = newParentLink;
        else delete fm[targetKey];
      }
    });

    if (newParentPath !== VIRTUAL_ROOT) this.expanded.add(newParentPath);
    const childName = this.graph.displayName(childPath);
    new Notice(
      newParentName
        ? `Moved "${childName}" under "${newParentName}"`
        : `Moved "${childName}" to top level`
    );
  }

  setCategorizeOpen(open) {
    this.categorizeOpen = Boolean(open);
    this.catPanel.toggleClass('vtm-cat-open', this.categorizeOpen);
    this.btnCategorize.toggleClass('vtm-btn-active', this.categorizeOpen);
    if (this.categorizeOpen) this.renderCategorizeList();
    requestAnimationFrame(() => this.fitToView());
  }

  openParentPickerFor(notePath, oldParentPath) {
    const desc = this.graph.getDescendants(notePath);
    const choices = [];
    if (oldParentPath && this.graph.rootPath === VIRTUAL_ROOT) {
      choices.push({
        path: VIRTUAL_ROOT,
        name: `${this.graph.displayName(VIRTUAL_ROOT)} (top level)`,
      });
    }
    for (const p of this.graph.fileByPath.keys()) {
      if (!desc.has(p) && p !== oldParentPath) {
        choices.push({ path: p, name: this.graph.displayName(p) });
      }
    }
    choices.sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
    new ReparentPickerModal(this.app, choices, (targetPath) => {
      this.reparentNote(notePath, oldParentPath, targetPath);
    }).open();
  }

  renderCategorizeList() {
    if (!this.graph || !this.catListEl) return;
    const unfiled = this.graph.unfiledPaths || [];
    this.btnCategorize.setText(
      unfiled.length > 0 ? `Categorize (${unfiled.length})` : 'Categorize'
    );
    this.catPanel.toggleClass('vtm-cat-open', this.categorizeOpen);
    this.btnCategorize.toggleClass('vtm-btn-active', this.categorizeOpen);
    this.catTitleEl.setText(`Uncategorized (${unfiled.length})`);

    if (!this.categorizeOpen) return;

    this.catListEl.empty();
    const q = this.categorizeFilter.trim().toLowerCase();
    const filtered = q
      ? unfiled.filter((p) => this.graph.displayName(p).toLowerCase().includes(q))
      : unfiled;

    if (filtered.length === 0) {
      this.catListEl.createEl('div', {
        cls: 'vtm-cat-empty',
        text: unfiled.length === 0 ? 'All notes are categorized!' : 'No matching uncategorized notes.',
      });
      return;
    }

    for (const path of filtered) {
      const name = this.graph.displayName(path);
      const status = this.graph.statusByPath.get(path) || null;
      const card = this.catListEl.createEl('div', {
        cls: [
          'vtm-cat-card',
          status ? `vtm-cat-status-${status}` : '',
          this.revealedPath === path ? 'vtm-cat-card-revealed' : '',
        ]
          .filter(Boolean)
          .join(' '),
      });
      card.setAttr('data-path', path);

      const labelSpan = card.createEl('span', { cls: 'vtm-cat-label', text: name });
      labelSpan.setAttr('title', `${name} — drag onto a tree node or click to open`);

      const pickBtn = card.createEl('button', {
        cls: 'vtm-cat-pick',
        text: '↗',
        attr: { 'aria-label': 'Choose parent note', title: 'Choose parent note' },
      });
      pickBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.openParentPickerFor(path, null);
      });

      // Click to open note (unless dragged)
      let cardDragged = false;
      card.addEventListener('click', (e) => {
        if (cardDragged) {
          cardDragged = false;
          return;
        }
        if (e.target.closest('.vtm-cat-pick')) return;
        this.app.workspace.openLinkText(path, this.sourcePath, e.metaKey || e.ctrlKey);
      });

      const startTrayDrag = (startX, startY, isTouch) => {
        const lines = wrapLabel(name, this.plugin.settings.maxCharsPerLine || 30);
        const maxLen = Math.max(...lines.map((l) => l.length));
        const width = Math.max(88, Math.round(maxLen * 7.2 + 26));
        const height = Math.max(32, lines.length * 16 + 16);
        const pseudoNode = {
          path,
          parentPath: null,
          name,
          lines,
          width,
          height,
          color: 'var(--interactive-accent)',
          x: 0,
          y: 0,
        };
        this.dragState = {
          node: pseudoNode,
          sourceG: null,
          pointerId: null,
          startClientX: startX,
          startClientY: startY,
          active: true,
          fromTray: true,
          ghostG: null,
          dropTarget: null,
          dropValid: false,
          descendants: this.graph.getDescendants(path),
        };
        card.addClass('vtm-cat-card-dragging');
        this._createDragGhost(this.dragState);
        this._updateNodeDrag(startX, startY);
        if (isTouch) cardDragged = true;
      };

      const finishTrayDrag = (commit) => {
        card.removeClass('vtm-cat-card-dragging');
        const ds = this.dragState;
        const dropTarget = ds?.dropTarget;
        const dropValid = ds?.dropValid;
        this._cancelNodeDrag();
        if (commit && dropTarget && dropValid) {
          this.reparentNote(path, null, dropTarget.path);
        }
      };

      // Desktop mouse/pen drag from tray onto SVG tree
      card.addEventListener('pointerdown', (e) => {
        if (e.pointerType === 'touch' || e.button !== 0 || e.target.closest('.vtm-cat-pick')) return;
        const startX = e.clientX;
        const startY = e.clientY;
        let active = false;

        const onMove = (me) => {
          if (!active) {
            if (Math.hypot(me.clientX - startX, me.clientY - startY) <= 6) return;
            active = true;
            cardDragged = true;
            startTrayDrag(me.clientX, me.clientY, false);
          } else {
            this._updateNodeDrag(me.clientX, me.clientY);
          }
        };

        const onUp = () => {
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', onUp);
          window.removeEventListener('pointercancel', onCancel);
          if (active) finishTrayDrag(true);
        };

        const onCancel = () => {
          window.removeEventListener('pointermove', onMove);
          window.removeEventListener('pointerup', onUp);
          window.removeEventListener('pointercancel', onCancel);
          if (active) finishTrayDrag(false);
        };

        window.addEventListener('pointermove', onMove);
        window.addEventListener('pointerup', onUp);
        window.addEventListener('pointercancel', onCancel);
      });

      // Mobile touch drag from tray onto SVG tree (horizontal pull or 250ms hold starts drag; vertical swipe scrolls tray)
      card.addEventListener(
        'touchstart',
        (e) => {
          if (e.touches.length !== 1 || e.target.closest('.vtm-cat-pick')) return;
          e.stopPropagation();
          const t0 = e.touches[0];
          const startX = t0.clientX;
          const startY = t0.clientY;
          let active = false;
          let scrolling = false;

          const holdTimer = window.setTimeout(() => {
            if (!scrolling && !active) {
              active = true;
              startTrayDrag(startX, startY, true);
            }
          }, 250);

          const onTouchMove = (te) => {
            if (te.touches.length !== 1) return;
            const t = te.touches[0];
            if (!active && !scrolling) {
              const dx = Math.abs(t.clientX - startX);
              const dy = Math.abs(t.clientY - startY);
              if (dx > 10 && dx > dy) {
                window.clearTimeout(holdTimer);
                active = true;
                startTrayDrag(t.clientX, t.clientY, true);
              } else if (dy > 10) {
                window.clearTimeout(holdTimer);
                scrolling = true;
                return;
              }
            }
            if (active) {
              te.preventDefault();
              te.stopPropagation();
              this._updateNodeDrag(t.clientX, t.clientY);
            }
          };

          const cleanup = (commit) => {
            window.clearTimeout(holdTimer);
            window.removeEventListener('touchmove', onTouchMove);
            window.removeEventListener('touchend', onTouchEnd);
            window.removeEventListener('touchcancel', onTouchCancel);
            if (active) finishTrayDrag(commit);
          };

          const onTouchEnd = () => cleanup(true);
          const onTouchCancel = () => cleanup(false);

          window.addEventListener('touchmove', onTouchMove, { passive: false });
          window.addEventListener('touchend', onTouchEnd);
          window.addEventListener('touchcancel', onTouchCancel);
        },
        { passive: true }
      );
    }
  }

  refresh(shouldFit = false) {
    this.graph = buildGraph(this.app, this.plugin.settings, this.overrideRoot);
    if (!this.initialized) {
      this.initialized = true;
      this.initExpand(this.graph.rootPath, 0);
    }
    this.renderCategorizeList();
    if (this.searchQuery) this.syncSearchMatches({ preserveIndex: true });
    this.render(shouldFit);
    this.updateSearchUi();
  }

  initExpand(path, depth, stack = new Set()) {
    if (depth < this.expandDepth && !stack.has(path)) {
      this.expanded.add(path);
      stack.add(path);
      for (const c of this.graph.getSortedChildren(path)) this.initExpand(c, depth + 1, stack);
      stack.delete(path);
    }
  }

  expandAll(path, stack = new Set()) {
    if (stack.has(path)) return;
    const kids = this.graph.getSortedChildren(path);
    if (kids.length > 0) {
      this.expanded.add(path);
      stack.add(path);
      for (const c of kids) this.expandAll(c, stack);
      stack.delete(path);
    }
  }

  collapseAll(path, stack = new Set()) {
    if (stack.has(path)) return;
    this.expanded.delete(path);
    stack.add(path);
    for (const c of this.graph.getSortedChildren(path)) this.collapseAll(c, stack);
    stack.delete(path);
  }

  showNodeMenu(node, x, y) {
    const menu = new Menu();

    if (node.totalKids > 0) {
      menu.addItem((item) =>
        item
          .setTitle('Expand all sub-notes')
          .setIcon('chevrons-right')
          .onClick(() => {
            this.expandAll(node.path);
            this.render(false);
          })
      );
      menu.addItem((item) =>
        item
          .setTitle('Collapse all sub-notes')
          .setIcon('chevrons-left')
          .onClick(() => {
            this.collapseAll(node.path);
            this.render(false);
          })
      );
    }

    if (node.path !== VIRTUAL_ROOT) {
      if (node.totalKids > 0) menu.addSeparator();
      if (node.depth > 0) {
        menu.addItem((item) =>
          item
            .setTitle('Move under…')
            .setIcon('folder-input')
            .onClick(() => this.openParentPickerFor(node.path, node.parentPath))
        );
      }
      menu.addItem((item) =>
        item
          .setTitle('Open note')
          .setIcon('file-text')
          .onClick(() => this.app.workspace.openLinkText(node.path, this.sourcePath, false))
      );
      menu.addItem((item) =>
        item
          .setTitle('Open in new tab')
          .setIcon('file-plus')
          .onClick(() => this.app.workspace.openLinkText(node.path, this.sourcePath, true))
      );
      if (node.totalKids > 0) {
        menu.addItem((item) =>
          item
            .setTitle('Open subtree in new map')
            .setIcon('git-fork')
            .onClick(() => this.plugin.openTreeMap(node.name))
        );
      }
    }

    if (this.activeMenu) this.activeMenu.hide();
    this.activeMenu = menu;
    menu.onHide(() => {
      if (this.activeMenu === menu) this.activeMenu = null;
    });
    menu.showAtPosition({ x, y });
  }

  showCanvasMenu(x, y) {
    const menu = new Menu();
    menu.addItem((item) =>
      item
        .setTitle('Expand all')
        .setIcon('chevrons-right')
        .onClick(() => {
          this.expandAll(this.graph.rootPath);
          this.render(true);
        })
    );
    menu.addItem((item) =>
      item
        .setTitle('Collapse all')
        .setIcon('chevrons-left')
        .onClick(() => {
          this.expanded.clear();
          this.expanded.add(this.graph.rootPath);
          this.render(true);
        })
    );
    menu.addSeparator();
    menu.addItem((item) =>
      item
        .setTitle('Fit to view')
        .setIcon('maximize-2')
        .onClick(() => this.fitToView())
    );
    if (this.activeMenu) this.activeMenu.hide();
    this.activeMenu = menu;
    menu.onHide(() => {
      if (this.activeMenu === menu) this.activeMenu = null;
    });
    menu.showAtPosition({ x, y });
  }

  collectSearchMatches(q) {
    const matches = [];
    const seen = new Set();
    const walk = (path, stack) => {
      if (stack.has(path)) return;
      stack.add(path);
      if (
        path !== VIRTUAL_ROOT &&
        !seen.has(path) &&
        this.graph.displayName(path).toLowerCase().includes(q)
      ) {
        seen.add(path);
        matches.push(path);
      }
      for (const child of this.graph.getSortedChildren(path)) walk(child, stack);
      stack.delete(path);
    };
    walk(this.graph.rootPath, new Set());
    return matches;
  }

  expandPathsTo(targetPath) {
    const walk = (path, stack) => {
      if (stack.has(path)) return false;
      if (path === targetPath) {
        for (const ancestor of stack) this.expanded.add(ancestor);
        return true;
      }
      stack.add(path);
      let found = false;
      for (const child of this.graph.getSortedChildren(path)) {
        if (walk(child, stack)) found = true;
      }
      stack.delete(path);
      if (found) this.expanded.add(path);
      return found;
    };
    return walk(this.graph.rootPath, new Set());
  }

  revealNote(path) {
    if (!path || !this.graph) return false;
    if (path !== this.graph.rootPath && !this.graph.fileByPath.has(path)) {
      new Notice('This note is not shown in the tree map');
      return false;
    }

    this.revealedPath = path;
    const found = path === this.graph.rootPath ? true : this.expandPathsTo(path);
    if (!found) {
      const unfiled = (this.graph.unfiledPaths || []).includes(path);
      if (unfiled) {
        this.setCategorizeOpen(true);
        this.renderCategorizeList();
        requestAnimationFrame(() => {
          const card = this.catListEl.querySelector(`[data-path="${CSS.escape(path)}"]`);
          if (card) card.scrollIntoView({ block: 'nearest' });
        });
        new Notice('This note is uncategorized');
        return true;
      }
      new Notice('This note is not shown in the tree map');
      return false;
    }

    this.render(false);
    requestAnimationFrame(() => this.centerOnPath(path));
    return true;
  }

  submittedSearchQuery() {
    return this.searchInput ? this.searchInput.value.trim().toLowerCase() : '';
  }

  searchCanCycle() {
    return (
      this.searchMatches.length > 0 &&
      this.searchQuery &&
      this.submittedSearchQuery() === this.searchQuery
    );
  }

  updateSearchUi() {
    if (!this.btnSearchPrev || !this.btnSearchNext || !this.searchStatusEl) return;
    const count = this.searchMatches.length;
    const canCycle = this.searchCanCycle();
    this.btnSearchPrev.disabled = !canCycle;
    this.btnSearchNext.disabled = !canCycle;
    if (!this.searchQuery) this.searchStatusEl.setText('');
    else if (count === 0) this.searchStatusEl.setText('No matches');
    else this.searchStatusEl.setText(`${this.searchIndex + 1} / ${count}`);
  }

  syncSearchMatches({ preserveIndex = false } = {}) {
    const previousPath =
      preserveIndex && this.searchIndex >= 0 ? this.searchMatches[this.searchIndex] : null;
    this.searchMatches = this.searchQuery ? this.collectSearchMatches(this.searchQuery) : [];
    this.searchMatchSet = new Set(this.searchMatches);
    if (this.searchMatches.length === 0) {
      this.searchIndex = -1;
      return;
    }
    const kept = previousPath ? this.searchMatches.indexOf(previousPath) : -1;
    this.searchIndex = kept >= 0 ? kept : 0;
  }

  revealSearchMatches() {
    this.expanded.clear();
    this.expanded.add(this.graph.rootPath);
    for (const path of this.searchMatches) this.expandPathsTo(path);
  }

  clearSearch() {
    this.searchQuery = '';
    this.searchMatches = [];
    this.searchMatchSet = new Set();
    this.searchIndex = -1;
    this.updateSearchUi();
    this.render(false);
  }

  runSearch() {
    const q = this.submittedSearchQuery();
    if (!q) {
      this.clearSearch();
      return;
    }
    this.revealedPath = null;
    this.searchQuery = q;
    this.syncSearchMatches();
    if (this.searchMatches.length === 0) {
      this.updateSearchUi();
      this.render(false);
      return;
    }
    this.revealSearchMatches();
    this.render(false);
    this.centerOnPath(this.searchMatches[this.searchIndex]);
    this.updateSearchUi();
  }

  cycleSearch(delta) {
    if (!this.searchCanCycle()) {
      this.runSearch();
      return;
    }
    const count = this.searchMatches.length;
    this.searchIndex = (this.searchIndex + delta + count) % count;
    const path = this.searchMatches[this.searchIndex];
    this.expandPathsTo(path);
    this.render(false);
    this.centerOnPath(path);
    this.updateSearchUi();
  }

  centerOnPath(path) {
    const node = this.renderedNodes.find((n) => n.path === path);
    if (!node) return;
    const rect = this.stage.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const cx = node.x + node.width / 2;
    const cy = node.y + node.height / 2;
    this.tx = rect.width / 2 - cx * this.scale;
    this.ty = rect.height / 2 - cy * this.scale;
    this.applyTransform();
  }

  applyTransform() {
    this.viewportG.setAttribute('transform', `translate(${this.tx}, ${this.ty}) scale(${this.scale})`);
  }

  fitToView() {
    const rect = this.stage.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const pad = 40;
    const bw = Math.max(1, this.lastBounds.maxX - this.lastBounds.minX);
    const bh = Math.max(1, this.lastBounds.maxY - this.lastBounds.minY);
    const sx = (rect.width - pad * 2) / bw;
    const sy = (rect.height - pad * 2) / bh;
    this.scale = Math.min(1.15, Math.max(0.25, Math.min(sx, sy)));
    this.tx = (rect.width - bw * this.scale) / 2 - this.lastBounds.minX * this.scale;
    this.ty = (rect.height - bh * this.scale) / 2 - this.lastBounds.minY * this.scale;
    this.applyTransform();
  }

  render(shouldFit = false) {
    while (this.viewportG.firstChild) this.viewportG.removeChild(this.viewportG.firstChild);

    const LINE_H = 16;
    const V_PAD = 16;
    const V_GAP = 12;
    const H_GAP = 54;
    const CHAR_W = 7.2;
    const maxChars = this.plugin.settings.maxCharsPerLine || 30;

    const buildVisibleTree = (path, depth, branchColor, parentPath = null, stack = new Set()) => {
      const name = this.graph.displayName(path);
      const allKids = stack.has(path) ? [] : this.graph.getSortedChildren(path);
      const isOpen = this.expanded.has(path);
      const status = depth > 0 ? this.graph.statusByPath.get(path) || null : null;
      const lines = wrapLabel(name, maxChars);
      const maxLen = Math.max(...lines.map((l) => l.length));
      const statusPad = status ? 18 : 0;
      const width = Math.max(88, Math.round(maxLen * CHAR_W + (depth === 0 ? 36 : 26) + statusPad));
      const height = Math.max(32, lines.length * LINE_H + V_PAD);

      const node = {
        path,
        parentPath,
        name,
        status,
        lines,
        depth,
        width,
        height,
        color: branchColor,
        totalKids: allKids.length,
        descCount: this.graph.getDescendants(path).size - 1,
        isOpen,
        children: [],
        x: 0,
        y: 0,
      };

      if (isOpen && allKids.length > 0) {
        stack.add(path);
        allKids.forEach((childPath, idx) => {
          const cColor = depth === 0 ? BRANCH_COLORS[idx % BRANCH_COLORS.length] : branchColor;
          node.children.push(buildVisibleTree(childPath, depth + 1, cColor, path, stack));
        });
        stack.delete(path);
      }
      return node;
    };

    const tree = buildVisibleTree(this.graph.rootPath, 0, 'var(--interactive-accent)', null);

    let nextLeafY = 0;
    const shiftSubtree = (node, dy) => {
      node.y += dy;
      for (const c of node.children) shiftSubtree(c, dy);
    };
    const assignPositions = (node, x) => {
      node.x = x;
      if (node.children.length === 0) {
        node.y = nextLeafY;
        nextLeafY += node.height + V_GAP;
      } else {
        const startY = nextLeafY;
        const childX = x + node.width + H_GAP;
        for (const c of node.children) assignPositions(c, childX);
        const first = node.children[0];
        const last = node.children[node.children.length - 1];
        const childrenMidY = (first.y + last.y + last.height) / 2;
        node.y = childrenMidY - node.height / 2;
        if (node.y < startY) {
          const shift = startY - node.y;
          shiftSubtree(node, shift);
          nextLeafY += shift;
        }
        if (node.y + node.height + V_GAP > nextLeafY) {
          nextLeafY = node.y + node.height + V_GAP;
        }
      }
    };
    assignPositions(tree, 0);

    const nodes = [];
    const edges = [];
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;

    const collect = (n) => {
      nodes.push(n);
      minX = Math.min(minX, n.x);
      minY = Math.min(minY, n.y);
      maxX = Math.max(maxX, n.x + n.width + 26);
      maxY = Math.max(maxY, n.y + n.height);
      for (const c of n.children) {
        edges.push([n, c]);
        collect(c);
      }
    };
    collect(tree);
    this.renderedNodes = nodes;
    this.lastBounds = { minX, minY, maxX, maxY };

    const nodeByPath = new Map(nodes.map((n) => [n.path, n]));
    const edgesG = svgEl('g', { class: 'vtm-edges' });
    const prereqsG = svgEl('g', { class: 'vtm-prereqs' });
    const nodesG = svgEl('g', { class: 'vtm-nodes' });
    this.viewportG.appendChild(edgesG);
    this.viewportG.appendChild(prereqsG);
    this.viewportG.appendChild(nodesG);

    // 1. Branches
    for (const [p, c] of edges) {
      const x1 = p.x + p.width;
      const y1 = p.y + p.height / 2;
      const x2 = c.x;
      const y2 = c.y + c.height / 2;
      const mx = (x1 + x2) / 2;
      edgesG.appendChild(
        svgEl('path', {
          d: `M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`,
          class: 'vtm-edge',
          stroke: c.color,
        })
      );
    }

    // 2. Optional prerequisite arrows
    if (this.showPrereqArrows) {
      for (const n of nodes) {
        const reqs = this.graph.prereqsOf.get(n.path);
        if (!reqs) continue;
        for (const reqPath of reqs) {
          const src = nodeByPath.get(reqPath);
          if (!src || src === n) continue;
          if (n.depth === src.depth + 1 && src.children.some((k) => k.path === n.path)) continue;
          const x1 = src.x + src.width / 2;
          const y1 = src.y + src.height / 2;
          const x2 = n.x + n.width / 2;
          const y2 = n.y + n.height / 2;
          const dx = x2 - x1;
          const dy = y2 - y1;
          const cx = (x1 + x2) / 2 - dy * 0.12;
          const cy = (y1 + y2) / 2 + dx * 0.12;
          prereqsG.appendChild(
            svgEl('path', {
              d: `M ${x1} ${y1} Q ${cx} ${cy}, ${x2} ${y2}`,
              class: 'vtm-prereq-edge',
              'marker-end': `url(#${this.markerId})`,
            })
          );
        }
      }
    }

    // 3. Nodes
    const nodeElsByPath = new Map();
    const currentMatch =
      this.searchIndex >= 0 ? this.searchMatches[this.searchIndex] : null;

    for (const n of nodes) {
      const isVirtual = n.path === VIRTUAL_ROOT;
      const isMatch = this.searchMatchSet.has(n.path);
      const isCurrentMatch = currentMatch === n.path;
      const isRevealed = this.revealedPath === n.path;
      const cls = [
        'vtm-node',
        n.depth === 0 ? 'vtm-node-root' : '',
        isVirtual ? 'vtm-node-virtual' : '',
        isMatch ? 'vtm-node-match' : '',
        isCurrentMatch || isRevealed ? 'vtm-node-match-current' : '',
        isRevealed ? 'vtm-node-revealed' : '',
        n.status ? `vtm-status-${n.status}` : '',
      ]
        .filter(Boolean)
        .join(' ');

      const g = svgEl('g', { class: cls, transform: `translate(${n.x}, ${n.y})` });
      n._el = g;
      const hit = svgEl('g', { class: 'vtm-node-hit' });
      hit._vtmNode = n;
      hit.appendChild(
        svgEl('rect', {
          class: 'vtm-card',
          width: n.width,
          height: n.height,
          rx: n.depth === 0 ? 10 : 7,
          ry: n.depth === 0 ? 10 : 7,
          stroke: n.color,
        })
      );

      if (n.status) {
        const badgeChar = n.status === 'done' ? '✓' : n.status === 'to-review' ? '◐' : '○';
        const badge = svgEl('text', {
          class: 'vtm-status-badge',
          x: 12,
          y: n.height / 2,
          'dominant-baseline': 'central',
          'text-anchor': 'middle',
        });
        badge.textContent = badgeChar;
        hit.appendChild(badge);
      }

      const textCenterX = n.status ? (n.width + 14) / 2 : n.width / 2;
      const text = svgEl('text', {
        class: 'vtm-label',
        x: textCenterX,
        'text-anchor': 'middle',
      });
      const firstLineY = n.height / 2 - ((n.lines.length - 1) * LINE_H) / 2;
      n.lines.forEach((line, idx) => {
        const tspan = svgEl('tspan', {
          x: textCenterX,
          y: firstLineY + idx * LINE_H,
          'dominant-baseline': 'central',
        });
        tspan.textContent = line;
        text.appendChild(tspan);
      });
      hit.appendChild(text);

      const reqs = this.graph.prereqsOf.get(n.path);
      const reqNames = reqs
        ? Array.from(reqs)
            .map((r) => this.graph.displayName(r))
            .sort()
        : [];
      const titleEl = svgEl('title');
      const tipLines = [n.name];
      if (n.status) tipLines.push(`Status: ${n.status}`);
      if (reqNames.length > 0) tipLines.push(`Prerequisites: ${reqNames.join(', ')}`);
      titleEl.textContent = tipLines.join('\n');
      hit.appendChild(titleEl);

      if (!isVirtual) {
        hit.addEventListener('click', (e) => {
          e.stopPropagation();
          const newTab = e.metaKey || e.ctrlKey;
          if (this.isFullscreen && !newTab) this.setFullscreen(false);
          this.app.workspace.openLinkText(n.path, this.sourcePath, newTab);
        });

        hit.addEventListener('mouseenter', (e) => {
          if (this.dragState?.active) return;
          this.app.workspace.trigger('hover-link', {
            event: e,
            source: 'vault-tree-map',
            hoverParent: this.hoverParent,
            targetEl: hit,
            linktext: n.path,
            sourcePath: this.sourcePath,
          });
          if (reqs) {
            for (const r of reqs) {
              const els = nodeElsByPath.get(r);
              if (els) for (const el of els) el.classList.add('vtm-node-prereq-hi');
            }
          }
        });

        hit.addEventListener('mouseleave', () => {
          if (reqs) {
            for (const r of reqs) {
              const els = nodeElsByPath.get(r);
              if (els) for (const el of els) el.classList.remove('vtm-node-prereq-hi');
            }
          }
        });
      }

      g.appendChild(hit);

      if (n.totalKids > 0) {
        const pill = svgEl('g', {
          class: 'vtm-toggle-pill',
          transform: `translate(${n.width + 11}, ${n.height / 2})`,
        });
        const pillBg = svgEl('circle', {
          r: !n.isOpen && n.descCount >= 10 ? 11 : 9,
          class: 'vtm-pill-bg',
          stroke: n.color,
        });
        const pillTxt = svgEl('text', {
          class: 'vtm-pill-txt',
          x: 0,
          y: 0.5,
          'dominant-baseline': 'central',
          'text-anchor': 'middle',
        });
        pillTxt.textContent = n.isOpen ? '−' : `+${n.descCount}`;
        pill.appendChild(pillBg);
        pill.appendChild(pillTxt);

        pill.addEventListener('click', (e) => {
          e.stopPropagation();
          if (this.expanded.has(n.path)) this.expanded.delete(n.path);
          else this.expanded.add(n.path);
          this.render(false);
        });
        g.appendChild(pill);
      }

      nodesG.appendChild(g);
      if (!nodeElsByPath.has(n.path)) nodeElsByPath.set(n.path, []);
      nodeElsByPath.get(n.path).push(g);
    }

    if (shouldFit) {
      requestAnimationFrame(() => this.fitToView());
    } else {
      this.applyTransform();
    }
  }
}

// --- Native Obsidian ItemView (Full-Pane Tab) ------------------------------

class VaultTreeMapView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.customRoot = undefined;
    this.initialRevealPath = null;
    this.renderer = null;
  }

  getViewType() {
    return VIEW_TYPE;
  }

  getDisplayText() {
    if (this.customRoot) return `Tree map: ${this.customRoot}`;
    return 'Vault tree map';
  }

  getIcon() {
    return 'git-fork';
  }

  getState() {
    return { customRoot: this.customRoot, categorize: this.renderer?.categorizeOpen || false };
  }

  async setState(state, result) {
    this.customRoot = state?.customRoot;
    this.initialCategorize = Boolean(state?.categorize);
    this.initialRevealPath = state?.revealPath || null;
    await super.setState(state, result);
    this.renderView();
  }

  async onOpen() {
    this.contentEl.addClass('vtm-view-container');
    this.renderView();
  }

  renderView() {
    if (!this.contentEl) return;
    this.renderer = new TreeMapRenderer(this.app, this.plugin, this.contentEl, {
      root: this.customRoot,
      categorize: this.initialCategorize,
      hoverParent: this,
      revealPath: this.initialRevealPath,
    });
  }

  refresh() {
    if (this.renderer) this.renderer.refresh(false);
  }

  async onClose() {
    this.renderer = null;
  }
}

// --- Settings Tab ----------------------------------------------------------

class VaultTreeMapSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();

    new Setting(containerEl).setName('Hierarchy and ordering').setHeading();

    new Setting(containerEl)
      .setName('Parent fields')
      .setDesc('Frontmatter properties that define a note’s parent (comma-separated, e.g. parent, up).')
      .addText((text) =>
        text
          .setPlaceholder('parent')
          .setValue((this.plugin.settings.parentFields || []).join(', '))
          .onChange(async (value) => {
            this.plugin.settings.parentFields = parseCsvList(value);
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName('Prerequisite fields')
      .setDesc('Frontmatter properties used to topologically order siblings (comma-separated, e.g. prerequisites, requires).')
      .addText((text) =>
        text
          .setPlaceholder('prerequisites')
          .setValue((this.plugin.settings.prerequisiteFields || []).join(', '))
          .onChange(async (value) => {
            this.plugin.settings.prerequisiteFields = parseCsvList(value);
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName('Tie-breaker order field')
      .setDesc('Optional numeric frontmatter property used to break ties among siblings with no prerequisite edge.')
      .addText((text) =>
        text
          .setPlaceholder('order')
          .setValue(this.plugin.settings.orderField || '')
          .onChange(async (value) => {
            this.plugin.settings.orderField = value.trim();
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl).setName('Scope').setHeading();

    new Setting(containerEl)
      .setName('Default root note')
      .setDesc('Note name or path to use as the tree root. Leave blank to group top-level notes under a virtual vault root.')
      .addText((text) =>
        text
          .setPlaceholder('Leave blank for virtual root')
          .setValue(this.plugin.settings.rootNote || '')
          .onChange(async (value) => {
            this.plugin.settings.rootNote = value.trim();
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName('Include folders')
      .setDesc('Only include notes inside these folders (comma-separated). Leave blank to include the entire vault.')
      .addText((text) =>
        text
          .setPlaceholder('notes')
          .setValue((this.plugin.settings.includeFolders || []).join(', '))
          .onChange(async (value) => {
            this.plugin.settings.includeFolders = parseCsvList(value);
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName('Exclude folders')
      .setDesc('Folders to exclude from the map (comma-separated, e.g. notes/-archive, templates).')
      .addText((text) =>
        text
          .setPlaceholder('notes/-archive, templates')
          .setValue((this.plugin.settings.excludeFolders || []).join(', '))
          .onChange(async (value) => {
            this.plugin.settings.excludeFolders = parseCsvList(value);
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl).setName('Display').setHeading();

    new Setting(containerEl)
      .setName('Default expand depth')
      .setDesc('Number of tree levels expanded when the map first opens.')
      .addSlider((slider) =>
        slider
          .setLimits(1, 6, 1)
          .setValue(this.plugin.settings.expandDepth ?? 2)
          .setDynamicTooltip()
          .onChange(async (value) => {
            this.plugin.settings.expandDepth = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName('Line wrap width')
      .setDesc('Wrap long note titles across multiple lines after roughly this many characters.')
      .addSlider((slider) =>
        slider
          .setLimits(16, 60, 2)
          .setValue(this.plugin.settings.maxCharsPerLine ?? 30)
          .setDynamicTooltip()
          .onChange(async (value) => {
            this.plugin.settings.maxCharsPerLine = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName('Show prerequisite arrows by default')
      .setDesc('Draw dashed cross-branch prerequisite arrows automatically when opening the map.')
      .addToggle((toggle) =>
        toggle
          .setValue(Boolean(this.plugin.settings.showPrereqArrowsByDefault))
          .onChange(async (value) => {
            this.plugin.settings.showPrereqArrowsByDefault = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl).setName('Status boxes').setHeading();

    new Setting(containerEl)
      .setName('Style boxes by note status')
      .setDesc('Use distinct box styles and badges for done, to-review, and to-start notes.')
      .addToggle((toggle) =>
        toggle
          .setValue(Boolean(this.plugin.settings.enableStatusBoxes))
          .onChange(async (value) => {
            this.plugin.settings.enableStatusBoxes = value;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName('Status property')
      .setDesc('Frontmatter property containing the note status (string or list).')
      .addText((text) =>
        text
          .setPlaceholder('status')
          .setValue(this.plugin.settings.statusField || '')
          .onChange(async (value) => {
            this.plugin.settings.statusField = value.trim();
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName('Done status values')
      .setDesc('Custom status values mapped to "done" (comma-separated, case-insensitive).')
      .addText((text) =>
        text
          .setPlaceholder('done, complete, completed')
          .setValue((this.plugin.settings.statusDoneValues || []).join(', '))
          .onChange(async (value) => {
            this.plugin.settings.statusDoneValues = parseCsvList(value);
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName('To-review status values')
      .setDesc('Custom status values mapped to "to-review" (comma-separated, case-insensitive).')
      .addText((text) =>
        text
          .setPlaceholder('to-review, in-progress, review')
          .setValue((this.plugin.settings.statusReviewValues || []).join(', '))
          .onChange(async (value) => {
            this.plugin.settings.statusReviewValues = parseCsvList(value);
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName('To-start status values')
      .setDesc('Custom status values mapped to "to-start" (comma-separated, case-insensitive).')
      .addText((text) =>
        text
          .setPlaceholder('to-start, todo, draft, stub')
          .setValue((this.plugin.settings.statusStartValues || []).join(', '))
          .onChange(async (value) => {
            this.plugin.settings.statusStartValues = parseCsvList(value);
            await this.plugin.saveSettings();
          })
      );
  }
}

// --- Plugin Entry Point ----------------------------------------------------

module.exports = class VaultTreeMapPlugin extends Plugin {
  async onload() {
    await this.loadSettings();

    this.registerView(VIEW_TYPE, (leaf) => new VaultTreeMapView(leaf, this));
    this.addSettingTab(new VaultTreeMapSettingTab(this.app, this));

    this.addRibbonIcon('git-fork', 'Open vault tree map', () => this.openTreeMap());

    this.addCommand({
      id: 'open-map',
      name: 'Open map',
      callback: () => this.openTreeMap(),
    });

    this.addCommand({
      id: 'open-current-subtree',
      name: 'Open map for current note',
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file) return false;
        if (!checking) this.openTreeMap(file.basename);
        return true;
      },
    });

    this.addCommand({
      id: 'reveal-current-note',
      name: 'Reveal current note in map',
      checkCallback: (checking) => {
        const file = this.getCurrentMarkdownFile();
        if (!file) return false;
        if (!checking) this.revealInTreeMap(file);
        return true;
      },
    });

    const addRevealMenuItem = (menu, file) => {
      if (!(file instanceof TFile) || file.extension !== 'md') return;
      menu.addItem((item) =>
        item
          .setTitle('Reveal in tree map')
          .setIcon('git-fork')
          .onClick(() => this.revealInTreeMap(file))
      );
    };
    this.registerEvent(this.app.workspace.on('file-menu', (menu, file) => addRevealMenuItem(menu, file)));
    this.registerEvent(
      this.app.workspace.on('editor-menu', (menu, _editor, info) => addRevealMenuItem(menu, info.file))
    );

    this.addCommand({
      id: 'categorize-unfiled',
      name: 'Categorize unfiled notes',
      callback: () => this.openTreeMap(undefined, true),
    });

    // Inline code block: ```vault-tree-map
    const handleCodeBlock = (source, el, ctx) => {
      const cfg = {};
      for (const line of source.split(/\r?\n/)) {
        const m = line.match(/^\s*([a-zA-Z]+)\s*:\s*(.+?)\s*$/);
        if (!m) continue;
        const key = m[1].trim();
        const val = m[2].trim().replace(/^["']|["']$/g, '');
        if (key === 'root') cfg.root = val;
        else if (key === 'expandDepth') cfg.expandDepth = Number(val);
        else if (key === 'height') cfg.height = val;
      }
      new TreeMapRenderer(this.app, this, el, {
        root: cfg.root,
        expandDepth: cfg.expandDepth,
        height: cfg.height || '65vh',
        sourcePath: ctx.sourcePath,
      });
    };

    this.registerMarkdownCodeBlockProcessor('vault-tree-map', handleCodeBlock);

    // Live-refresh open map tabs when frontmatter changes
    this.refreshTimer = null;
    this.registerEvent(this.app.metadataCache.on('changed', () => this.scheduleRefresh()));
    this.registerEvent(this.app.vault.on('rename', () => this.scheduleRefresh()));
    this.registerEvent(this.app.vault.on('delete', () => this.scheduleRefresh()));
  }

  onunload() {
    if (this.refreshTimer) window.clearTimeout(this.refreshTimer);
  }

  scheduleRefresh() {
    if (this.refreshTimer) window.clearTimeout(this.refreshTimer);
    this.refreshTimer = window.setTimeout(() => {
      this.refreshTimer = null;
      this.refreshAllViews();
    }, 300);
  }

  refreshAllViews() {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
      if (leaf.view instanceof VaultTreeMapView) leaf.view.refresh();
    }
  }

  getCurrentMarkdownFile() {
    const active = this.app.workspace.getActiveFile();
    if (active && active.extension === 'md') return active;
    for (const path of this.app.workspace.getLastOpenFiles()) {
      const file = this.app.vault.getAbstractFileByPath(path);
      if (file instanceof TFile && file.extension === 'md') return file;
    }
    return null;
  }

  async revealInTreeMap(file) {
    if (!file) {
      new Notice('No current note to reveal');
      return;
    }

    const existing = this.app.workspace
      .getLeavesOfType(VIEW_TYPE)
      .find((leaf) => leaf.view instanceof VaultTreeMapView && !leaf.view.customRoot);

    if (existing) {
      this.app.workspace.setActiveLeaf(existing, { focus: true });
      if (existing.view instanceof VaultTreeMapView && existing.view.renderer) {
        existing.view.renderer.revealNote(file.path);
      }
      return;
    }

    const leaf = this.app.workspace.getLeaf('tab');
    await leaf.setViewState({
      type: VIEW_TYPE,
      active: true,
      state: { revealPath: file.path },
    });
    this.app.workspace.setActiveLeaf(leaf, { focus: true });
  }

  async openTreeMap(customRoot, categorize = false) {
    const existing = this.app.workspace
      .getLeavesOfType(VIEW_TYPE)
      .find((leaf) => leaf.view?.customRoot === customRoot);

    if (existing) {
      this.app.workspace.setActiveLeaf(existing, { focus: true });
      if (categorize && existing.view instanceof VaultTreeMapView && existing.view.renderer) {
        existing.view.renderer.setCategorizeOpen(true);
      }
      return;
    }

    const leaf = this.app.workspace.getLeaf('tab');
    await leaf.setViewState({
      type: VIEW_TYPE,
      active: true,
      state: { customRoot, categorize },
    });
    this.app.workspace.setActiveLeaf(leaf, { focus: true });
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }

  async saveSettings() {
    await this.saveData(this.settings);
    this.refreshAllViews();
  }
};
