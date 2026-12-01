<!-- Graph view (UI-42): notes as dots, links as lines, laid out by a force
     simulation on a canvas. Drag the background to pan, scroll to zoom, drag
     a dot to move it; hovering lights up a note's neighbours; clicking opens
     the note. "This note" shows only the notes within 1–2 links of the open one. -->
<script lang="ts">
  import { onMount } from "svelte";
  import { forceCenter, forceCollide, forceLink, forceManyBody, forceSimulation, forceX, forceY, type Simulation, type SimulationLinkDatum, type SimulationNodeDatum } from "d3-force";
  import { Waypoints, X } from "@lucide/svelte";
  import { app } from "../../lib/app.svelte";
  import { call, run } from "../../lib/host";
  import Checkbox from "./Checkbox.svelte";
  import Modal from "./Modal.svelte";
  import Segmented from "./Segmented.svelte";

  interface RawGraph {
    nodes: { id: string; title: string; tags: string[]; missing: boolean }[];
    edges: [string, string][];
  }
  interface Node extends SimulationNodeDatum {
    id: string;
    title: string;
    titleLower: string;
    shortTitle: string;
    missing: boolean;
    degree: number;
    r: number;
  }
  type Link = SimulationLinkDatum<Node> & { source: Node; target: Node };

  let raw = $state<RawGraph | null>(null);
  let scope = $state<"vault" | "local">(app.graphScope);
  let depth = $state(app.graphDepth);
  let showOrphans = $state(true);
  let showMissing = $state(false);
  let query = $state("");
  let canvas = $state<HTMLCanvasElement>();
  let stage = $state<HTMLDivElement>();
  let counts = $state({ nodes: 0, links: 0 });

  const current = $derived(app.doc?.path ?? null);
  const close = () => (app.graphOpen = false);

  onMount(() => {
    void call<RawGraph>("graphData").then((graph) => (raw = graph));
  });

  // ---------- Building what's shown ----------

  let nodes: Node[] = [];
  let links: Link[] = [];
  let neighbours = new Map<string, Set<string>>();
  let simulation: Simulation<Node, Link> | null = null;

  function build(graph: RawGraph) {
    const keep = new Set<string>();
    const adjacency = new Map<string, Set<string>>();
    const touch = (a: string, b: string) => {
      if (!adjacency.has(a)) adjacency.set(a, new Set());
      adjacency.get(a)!.add(b);
    };
    for (const [a, b] of graph.edges) {
      touch(a, b);
      touch(b, a);
    }
    const byId = new Map(graph.nodes.map((node) => [node.id, node]));
    if (scope === "local" && current && byId.has(current)) {
      // Breadth-first from the open note.
      let frontier = [current];
      keep.add(current);
      for (let step = 0; step < depth; step++) {
        const next: string[] = [];
        for (const id of frontier) for (const other of adjacency.get(id) ?? []) if (!keep.has(other)) (keep.add(other), next.push(other));
        frontier = next;
      }
    } else {
      for (const node of graph.nodes) keep.add(node.id);
    }
    for (const id of [...keep]) {
      const node = byId.get(id);
      if (!node || (node.missing && !showMissing) || (!showOrphans && !adjacency.get(id)?.size && id !== current)) keep.delete(id);
    }
    // Keep positions of notes already on screen, so toggling a filter doesn't scramble the layout.
    const previous = new Map(nodes.map((node) => [node.id, node]));
    nodes = [...keep].map((id) => {
      const node = byId.get(id)!;
      const old = previous.get(id);
      return {
        id,
        title: node.title,
        titleLower: node.title.toLowerCase(),
        shortTitle: node.title.length > 40 ? node.title.slice(0, 39) + "…" : node.title,
        missing: node.missing,
        degree: 0,
        r: 3.5,
        x: old?.x,
        y: old?.y,
        vx: old?.vx,
        vy: old?.vy,
      };
    });
    const index = new Map(nodes.map((node) => [node.id, node]));
    links = graph.edges
      .filter(([a, b]) => index.has(a) && index.has(b))
      .map(([a, b]) => ({ source: index.get(a)!, target: index.get(b)! }));
    neighbours = new Map(nodes.map((node) => [node.id, new Set<string>()]));
    for (const link of links) {
      link.source.degree++;
      link.target.degree++;
      neighbours.get(link.source.id)!.add(link.target.id);
      neighbours.get(link.target.id)!.add(link.source.id);
    }
    for (const node of nodes) node.r = radius(node);
    counts = { nodes: nodes.length, links: links.length };

    simulation?.stop();
    simulation = forceSimulation<Node, Link>(nodes)
      .force("link", forceLink<Node, Link>(links).id((node) => node.id).distance(46).strength(0.6))
      .force("charge", forceManyBody<Node>().strength(-90).distanceMax(420))
      .force("collide", forceCollide<Node>((node) => node.r + 3))
      .force("center", forceCenter(0, 0))
      // A gentle pull to the middle keeps unlinked notes from drifting away.
      .force("x", forceX<Node>(0).strength(0.04))
      .force("y", forceY<Node>(0).strength(0.04))
      .alpha(previous.size ? 0.5 : 1)
      .on("tick", () => {
        if (!userMoved) fit();
        scheduleDraw();
      });
    userMoved = false;
  }

  /** Until you pan or zoom, the view keeps the whole graph in sight as it settles. */
  let userMoved = false;

  function fit() {
    if (!nodes.length || !size.width) return;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const node of nodes) {
      minX = Math.min(minX, node.x ?? 0);
      maxX = Math.max(maxX, node.x ?? 0);
      minY = Math.min(minY, node.y ?? 0);
      maxY = Math.max(maxY, node.y ?? 0);
    }
    const margin = 70;
    const k = Math.max(0.15, Math.min(2.2, (size.width - margin * 2) / Math.max(1, maxX - minX), (size.height - margin * 2) / Math.max(1, maxY - minY)));
    view = { k, x: -((minX + maxX) / 2) * k, y: -((minY + maxY) / 2) * k };
  }

  function refit() {
    userMoved = false;
    fit();
    draw();
  }

  $effect(() => {
    if (!raw) return;
    void [scope, depth, showOrphans, showMissing, current];
    build(raw);
    app.graphScope = scope;
    app.graphDepth = depth;
  });

  // ---------- Drawing ----------

  let view = { x: 0, y: 0, k: 1 };
  let hovered: Node | null = null;
  let dragged: Node | null = null;
  let size = { width: 0, height: 0 };

  const radius = (node: Node) => 3.5 + Math.min(9, Math.sqrt(node.degree) * 1.6);

  function colours() {
    const style = getComputedStyle(document.documentElement);
    const get = (name: string, fallback: string) => style.getPropertyValue(name).trim() || fallback;
    return {
      node: get("--ui-text-3", "#888"),
      missing: get("--ui-faint", "#aaa"),
      link: get("--ui-strong-border", "#ccc"),
      accent: get("--ui-accent", "#3b82f6"),
      text: get("--ui-text", "#222"),
      label: get("--ui-text-2", "#555"),
      background: get("--ui-editor", "#fff"),
    };
  }
  let palette = colours();

  $effect(() => {
    // Re-read CSS tokens when appearance, theme, or accent changes while Graph is open.
    void app.state.isDark;
    void app.state.settings.darkTheme;
    void app.state.settings.lightTheme;
    void app.state.settings.accent;
    requestAnimationFrame(() => {
      palette = colours();
      scheduleDraw();
    });
  });

  let drawRaf = 0;
  let canvasBox: DOMRect | null = null;

  function scheduleDraw() {
    if (drawRaf) return;
    drawRaf = requestAnimationFrame(() => {
      drawRaf = 0;
      draw();
    });
  }

  function draw() {
    if (!canvas) return;
    const context = canvas.getContext("2d");
    if (!context) return;
    const ratio = window.devicePixelRatio || 1;
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    context.clearRect(0, 0, size.width, size.height);
    const focus = hovered ?? dragged;
    const lit = focus ? neighbours.get(focus.id) : null;
    const needle = query.trim().toLowerCase();
    const ox = view.x + size.width / 2;
    const oy = view.y + size.height / 2;
    const k = view.k;
    const rScale = Math.max(0.6, Math.min(k, 1.6));
    const labelScale = Math.min(k, 1.6);

    // Batch edges into at most 2 Canvas 2D stroke calls (inactive vs focused).
    context.lineWidth = 1;
    context.globalAlpha = focus || needle ? 0.12 : 0.55;
    context.strokeStyle = palette.link;
    context.beginPath();
    let hasActiveLink = false;
    for (const link of links) {
      if (focus && (link.source === focus || link.target === focus)) {
        hasActiveLink = true;
        continue;
      }
      context.moveTo((link.source.x ?? 0) * k + ox, (link.source.y ?? 0) * k + oy);
      context.lineTo((link.target.x ?? 0) * k + ox, (link.target.y ?? 0) * k + oy);
    }
    context.stroke();
    if (hasActiveLink) {
      context.globalAlpha = 0.95;
      context.strokeStyle = palette.accent;
      context.beginPath();
      for (const link of links) {
        if (link.source !== focus && link.target !== focus) continue;
        context.moveTo((link.source.x ?? 0) * k + ox, (link.source.y ?? 0) * k + oy);
        context.lineTo((link.target.x ?? 0) * k + ox, (link.target.y ?? 0) * k + oy);
      }
      context.stroke();
    }

    // Batch filled circles by (color, alpha) so thousands of nodes take ~4 fill calls.
    const buckets: { color: string; alpha: number; items: Node[] }[] = [
      { color: palette.node, alpha: 0.2, items: [] },
      { color: palette.node, alpha: 1, items: [] },
      { color: palette.accent, alpha: 0.2, items: [] },
      { color: palette.accent, alpha: 1, items: [] },
    ];
    const missingNodes: { node: Node; dim: boolean }[] = [];
    for (const node of nodes) {
      const match = !needle || node.titleLower.includes(needle);
      const dim = focus ? node !== focus && !lit?.has(node.id) : !match;
      if (node.missing && node.id !== current && node !== focus) {
        missingNodes.push({ node, dim });
        continue;
      }
      const isAccent = node.id === current || node === focus;
      buckets[(isAccent ? 2 : 0) + (dim ? 0 : 1)]!.items.push(node);
    }
    for (const bucket of buckets) {
      if (!bucket.items.length) continue;
      context.globalAlpha = bucket.alpha;
      context.fillStyle = bucket.color;
      context.beginPath();
      for (const node of bucket.items) {
        const px = (node.x ?? 0) * k + ox;
        const py = (node.y ?? 0) * k + oy;
        const r = node.r * rScale;
        context.moveTo(px + r, py);
        context.arc(px, py, r, 0, Math.PI * 2);
      }
      context.fill();
    }
    if (missingNodes.length) {
      context.fillStyle = palette.background;
      context.strokeStyle = palette.missing;
      context.setLineDash([2, 2]);
      for (const { node, dim } of missingNodes) {
        const px = (node.x ?? 0) * k + ox;
        const py = (node.y ?? 0) * k + oy;
        const r = node.r * rScale;
        context.globalAlpha = dim ? 0.2 : 1;
        context.beginPath();
        context.arc(px, py, r, 0, Math.PI * 2);
        context.fill();
        context.stroke();
      }
      context.setLineDash([]);
    }

    // Labels: the hovered note and its neighbours, search matches, the open note,
    // and everything once zoomed in enough to read.
    context.font = '12px "Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif';
    context.textAlign = "center";
    context.textBaseline = "top";
    for (const node of nodes) {
      const match = !needle || node.titleLower.includes(needle);
      const show = node === focus || lit?.has(node.id) || node.id === current || (needle && match) || (!focus && k >= 1.25) || (!focus && !needle && node.degree >= 8 && k >= 0.8);
      if (!show) continue;
      const px = (node.x ?? 0) * k + ox;
      const py = (node.y ?? 0) * k + oy;
      const dim = focus ? node !== focus && !lit?.has(node.id) : !match;
      context.globalAlpha = dim ? 0.3 : 1;
      context.fillStyle = node === focus ? palette.text : palette.label;
      context.fillText(node.shortTitle, px, py + node.r * labelScale + 3);
    }
    context.globalAlpha = 1;
  }

  // Redraw when the search changes (the simulation may have settled).
  $effect(() => {
    void query;
    scheduleDraw();
  });

  onMount(() => {
    const observer = new ResizeObserver(() => {
      if (!stage || !canvas) return;
      const ratio = window.devicePixelRatio || 1;
      size = { width: stage.clientWidth, height: stage.clientHeight };
      canvas.width = Math.round(size.width * ratio);
      canvas.height = Math.round(size.height * ratio);
      canvas.style.width = `${size.width}px`;
      canvas.style.height = `${size.height}px`;
      canvasBox = canvas.getBoundingClientRect();
      palette = colours();
      draw();
    });
    if (stage) observer.observe(stage);
    return () => {
      if (drawRaf) cancelAnimationFrame(drawRaf);
      observer.disconnect();
      simulation?.stop();
    };
  });

  // ---------- Pointer ----------

  function nodeAt(clientX: number, clientY: number): Node | null {
    if (!canvas) return null;
    const box = canvasBox ?? (canvasBox = canvas.getBoundingClientRect());
    const x = clientX - box.left;
    const y = clientY - box.top;
    const ox = view.x + size.width / 2;
    const oy = view.y + size.height / 2;
    const k = view.k;
    let best: Node | null = null;
    let bestDistSq = Infinity;
    for (const node of nodes) {
      const dx = (node.x ?? 0) * k + ox - x;
      const dy = (node.y ?? 0) * k + oy - y;
      const hit = Math.max(8, node.r * k + 4);
      const distSq = dx * dx + dy * dy;
      if (distSq < hit * hit && distSq < bestDistSq) {
        best = node;
        bestDistSq = distSq;
      }
    }
    return best;
  }

  let pan: { x: number; y: number; startX: number; startY: number; moved: boolean } | null = null;
  let pressed: { node: Node; x: number; y: number; moved: boolean } | null = null;

  function onPointerDown(event: PointerEvent) {
    if (canvas) canvasBox = canvas.getBoundingClientRect();
    canvas?.setPointerCapture(event.pointerId);
    const node = nodeAt(event.clientX, event.clientY);
    if (node) {
      pressed = { node, x: event.clientX, y: event.clientY, moved: false };
      dragged = node;
      node.fx = node.x;
      node.fy = node.y;
      simulation?.alphaTarget(0.25).restart();
    } else {
      pan = { x: view.x, y: view.y, startX: event.clientX, startY: event.clientY, moved: false };
    }
  }

  function onPointerMove(event: PointerEvent) {
    if (pressed) {
      if (Math.hypot(event.clientX - pressed.x, event.clientY - pressed.y) > 3) pressed.moved = true;
      pressed.node.fx = (pressed.node.fx ?? 0) + event.movementX / view.k;
      pressed.node.fy = (pressed.node.fy ?? 0) + event.movementY / view.k;
      return;
    }
    if (pan) {
      pan.moved = true;
      userMoved = true;
      view = { ...view, x: pan.x + event.clientX - pan.startX, y: pan.y + event.clientY - pan.startY };
      scheduleDraw();
      return;
    }
    const node = nodeAt(event.clientX, event.clientY);
    if (node !== hovered) {
      hovered = node;
      if (canvas) canvas.style.cursor = node ? "pointer" : "grab";
      scheduleDraw();
    }
  }

  function onPointerUp(event: PointerEvent) {
    if (pressed) {
      const { node, moved } = pressed;
      node.fx = null;
      node.fy = null;
      simulation?.alphaTarget(0);
      dragged = null;
      pressed = null;
      if (!moved) openNode(node, event.ctrlKey || event.button === 1);
    }
    pan = null;
  }

  function openNode(node: Node, newTab: boolean) {
    if (node.missing) run("openLink", node.title, newTab);
    else run("open", node.id, newTab);
    close();
  }

  function onWheel(event: WheelEvent) {
    event.preventDefault();
    if (!canvas) return;
    const box = canvasBox ?? (canvasBox = canvas.getBoundingClientRect());
    const px = event.clientX - box.left - size.width / 2;
    const py = event.clientY - box.top - size.height / 2;
    userMoved = true;
    const k = Math.max(0.15, Math.min(4, view.k * Math.exp(-event.deltaY * 0.0015)));
    // Zoom about the pointer.
    view = { k, x: px - ((px - view.x) * k) / view.k, y: py - ((py - view.y) * k) / view.k };
    scheduleDraw();
  }

  $effect(() => {
    const element = canvas;
    if (!element) return;
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => element.removeEventListener("wheel", onWheel);
  });

  function onKeydown(event: KeyboardEvent) {
    if (event.key === "Escape" && query) {
      event.preventDefault();
      event.stopPropagation();
      query = "";
    }
  }
</script>

<Modal width={1200} label="Graph view" panelClass="graph-modal" closeOnBackdrop onclose={close} onkeydown={onKeydown}>
  <div class="graph-shell">
    <header>
      <span class="title"><Waypoints size={16} /> Graph</span>
      <Segmented
        label="Show"
        options={[
          { value: "vault", label: "Whole vault" },
          { value: "local", label: "This note" },
        ]}
        value={scope}
        onchange={(value) => (scope = value)}
      />
      {#if scope === "local"}
        <Segmented
          label="Depth"
          options={[
            { value: "1", label: "1 link" },
            { value: "2", label: "2 links" },
          ]}
          value={String(depth) as "1" | "2"}
          onchange={(value) => (depth = Number(value))}
        />
      {/if}
      <input class="text-field search" type="search" placeholder="Find a note" aria-label="Find a note" bind:value={query} data-autofocus />
      <Checkbox label="Unlinked notes" checked={showOrphans} onchange={(checked) => (showOrphans = checked)} />
      <Checkbox label="Notes not created yet" checked={showMissing} onchange={(checked) => (showMissing = checked)} />
      <span class="spacer"></span>
      <span class="counts">{counts.nodes} notes · {counts.links} links</span>
      <button class="button fit" title="Fit the graph in the window" onclick={refit}>Fit</button>
      <button class="icon-button" title="Close (Esc)" aria-label="Close graph" onclick={close}><X size={16} /></button>
    </header>
    <div class="stage" bind:this={stage}>
      <canvas
        bind:this={canvas}
        onpointerdown={onPointerDown}
        onpointermove={onPointerMove}
        onpointerup={onPointerUp}
        onpointerleave={() => {
          if (!pressed && !pan && hovered) {
            hovered = null;
            draw();
          }
        }}
      ></canvas>
      {#if raw && counts.nodes === 0}
        <div class="empty">{scope === "local" && !current ? "Open a note to see its links." : "No notes to show."}</div>
      {/if}
      <div class="hint">Drag to move · Scroll to zoom · Click a note to open it · Ctrl+click for a new tab</div>
    </div>
  </div>
</Modal>

<style>
  :global(.panel.graph-modal) {
    width: calc(100vw - 48px) !important;
    height: calc(100vh - 48px);
    max-width: none;
    max-height: none;
    background: var(--ui-editor);
  }
  .graph-shell {
    height: 100%;
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }
  header {
    display: flex;
    align-items: center;
    gap: 12px;
    flex-wrap: wrap;
    padding: 10px 12px 10px 16px;
    border-bottom: 1px solid var(--ui-border);
    background: var(--ui-panel);
  }
  .title {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    font-weight: 600;
    color: var(--ui-text);
  }
  header :global(.segmented) {
    width: auto;
  }
  .search {
    width: 180px;
    height: 28px;
  }
  .spacer {
    flex: 1;
  }
  .fit {
    height: 28px;
    padding: 0 12px;
  }
  .counts {
    color: var(--ui-text-3);
    font-size: 12px;
  }
  .stage {
    position: relative;
    flex: 1;
    min-height: 0;
  }
  canvas {
    display: block;
    cursor: grab;
    touch-action: none;
  }
  canvas:active {
    cursor: grabbing;
  }
  .empty {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--ui-text-3);
    pointer-events: none;
  }
  .hint {
    position: absolute;
    left: 50%;
    bottom: 12px;
    transform: translateX(-50%);
    padding: 4px 10px;
    border-radius: 6px;
    background: color-mix(in srgb, var(--ui-panel) 85%, transparent);
    color: var(--ui-text-3);
    font-size: 11.5px;
    pointer-events: none;
    white-space: nowrap;
  }
  @keyframes fade-in {
    from {
      opacity: 0;
    }
  }
</style>
