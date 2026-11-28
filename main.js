'use strict';

const { Plugin, ItemView, PluginSettingTab, Setting } = require('obsidian');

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

// --- Graph Construction & Topological Sorting ------------------------------

function buildGraph(app, settings, overrideRoot) {
  const include = (settings.includeFolders || []).map(normalizeFolder).filter(Boolean);
  const exclude = (settings.excludeFolders || []).map(normalizeFolder).filter(Boolean);

  const fileByPath = new Map();
  const orderByPath = new Map();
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

  return {
    rootPath,
    displayName,
    prereqsOf,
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
    this.showPrereqArrows = Boolean(plugin.settings.showPrereqArrowsByDefault);

    this.tx = 40;
    this.ty = 40;
    this.scale = 1;
    this.isPanning = false;
    this.panStartX = 0;
    this.panStartY = 0;
    this.lastBounds = { minX: 0, minY: 0, maxX: 600, maxY: 400 };
    this.markerId = 'vtm-arrow-' + Math.random().toString(36).slice(2, 9);

    this.buildShell();
    this.refresh(true);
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

    const prereqLabel = toolbar.createEl('label', { cls: 'vtm-toggle' });
    const prereqCheck = prereqLabel.createEl('input', { attr: { type: 'checkbox' } });
    prereqCheck.checked = this.showPrereqArrows;
    prereqLabel.appendText(' Prerequisite arrows');

    const searchInput = toolbar.createEl('input', {
      cls: 'vtm-search',
      attr: { type: 'search', placeholder: 'Find note...' },
    });

    this.stage = this.wrapper.createEl('div', { cls: 'vtm-stage' });
    if (this.height) this.stage.style.height = this.height;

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

    // Pan & Zoom
    this.svg.addEventListener('pointerdown', (e) => {
      if (e.target.closest('.vtm-node-hit') || e.target.closest('.vtm-toggle-pill')) return;
      this.isPanning = true;
      this.panStartX = e.clientX - this.tx;
      this.panStartY = e.clientY - this.ty;
      this.svg.classList.add('vtm-panning');
      this.svg.setPointerCapture(e.pointerId);
    });

    this.svg.addEventListener('pointermove', (e) => {
      if (!this.isPanning) return;
      this.tx = e.clientX - this.panStartX;
      this.ty = e.clientY - this.panStartY;
      this.applyTransform();
    });

    this.svg.addEventListener('pointerup', (e) => {
      if (!this.isPanning) return;
      this.isPanning = false;
      this.svg.classList.remove('vtm-panning');
      this.svg.releasePointerCapture(e.pointerId);
    });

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
    searchInput.addEventListener('input', () => {
      this.searchQuery = searchInput.value;
      const q = this.searchQuery.trim().toLowerCase();
      if (q) this.expandAncestorsOfMatches(this.graph.rootPath, q);
      this.render(Boolean(q));
    });
  }

  refresh(shouldFit = false) {
    this.graph = buildGraph(this.app, this.plugin.settings, this.overrideRoot);
    if (!this.initialized) {
      this.initialized = true;
      this.initExpand(this.graph.rootPath, 0);
    }
    this.render(shouldFit);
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

  expandAncestorsOfMatches(path, q, stack = new Set()) {
    if (stack.has(path)) return false;
    const matched = this.graph.displayName(path).toLowerCase().includes(q);
    stack.add(path);
    let childMatched = false;
    for (const c of this.graph.getSortedChildren(path)) {
      if (this.expandAncestorsOfMatches(c, q, stack)) childMatched = true;
    }
    stack.delete(path);
    if (childMatched) this.expanded.add(path);
    return matched || childMatched;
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

    const buildVisibleTree = (path, depth, branchColor, stack = new Set()) => {
      const name = this.graph.displayName(path);
      const allKids = stack.has(path) ? [] : this.graph.getSortedChildren(path);
      const isOpen = this.expanded.has(path);
      const lines = wrapLabel(name, maxChars);
      const maxLen = Math.max(...lines.map((l) => l.length));
      const width = Math.max(88, Math.round(maxLen * CHAR_W + (depth === 0 ? 36 : 26)));
      const height = Math.max(32, lines.length * LINE_H + V_PAD);

      const node = {
        path,
        name,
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
          node.children.push(buildVisibleTree(childPath, depth + 1, cColor, stack));
        });
        stack.delete(path);
      }
      return node;
    };

    const tree = buildVisibleTree(this.graph.rootPath, 0, 'var(--interactive-accent)');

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
    const q = this.searchQuery.trim().toLowerCase();

    for (const n of nodes) {
      const isVirtual = n.path === VIRTUAL_ROOT;
      const isMatch = q && n.name.toLowerCase().includes(q);
      const cls = [
        'vtm-node',
        n.depth === 0 ? 'vtm-node-root' : '',
        isVirtual ? 'vtm-node-virtual' : '',
        isMatch ? 'vtm-node-match' : '',
      ]
        .filter(Boolean)
        .join(' ');

      const g = svgEl('g', { class: cls, transform: `translate(${n.x}, ${n.y})` });
      const hit = svgEl('g', { class: 'vtm-node-hit' });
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

      const text = svgEl('text', {
        class: 'vtm-label',
        x: n.width / 2,
        'text-anchor': 'middle',
      });
      const firstLineY = n.height / 2 - ((n.lines.length - 1) * LINE_H) / 2;
      n.lines.forEach((line, idx) => {
        const tspan = svgEl('tspan', {
          x: n.width / 2,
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
      titleEl.textContent =
        reqNames.length > 0 ? `${n.name}\nPrerequisites: ${reqNames.join(', ')}` : n.name;
      hit.appendChild(titleEl);

      if (!isVirtual) {
        hit.addEventListener('click', (e) => {
          e.stopPropagation();
          this.app.workspace.openLinkText(n.path, this.sourcePath, e.metaKey || e.ctrlKey);
        });

        hit.addEventListener('mouseenter', (e) => {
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
    return { customRoot: this.customRoot };
  }

  async setState(state, result) {
    this.customRoot = state?.customRoot;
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
      hoverParent: this,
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

  async openTreeMap(customRoot) {
    const existing = this.app.workspace
      .getLeavesOfType(VIEW_TYPE)
      .find((leaf) => leaf.view?.customRoot === customRoot);

    if (existing) {
      this.app.workspace.setActiveLeaf(existing, { focus: true });
      return;
    }

    const leaf = this.app.workspace.getLeaf('tab');
    await leaf.setViewState({
      type: VIEW_TYPE,
      active: true,
      state: { customRoot },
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
