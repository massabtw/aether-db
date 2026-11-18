'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Compass,
  Crosshair,
  GitBranch,
  Layers,
  Maximize2,
  Network,
  Pause,
  Play,
  RotateCcw,
  Sparkles,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import type {
  BTreeKey,
  BTreeNodeSnapshot,
  BTreePathEdge,
  BTreeSnapshot,
  BTreeSplitEvent,
  BTreeTraversalTrace,
  HnswDistanceEntry,
  HnswNodeSnapshot,
  HnswPathStep,
  HnswSearchResult,
  HnswSearchTrace,
  HnswSnapshot,
  IndexDef,
} from '@/engine/types';

export type VisualizerMode = 'btree' | 'hnsw';

export interface BTreeAndHnswCanvasProps {
  btreeSnapshot: BTreeSnapshot | null;
  btreeTrace: BTreeTraversalTrace | null;
  hnswSnapshot: HnswSnapshot | null;
  hnswTrace: HnswSearchTrace | null;
  activeMode?: 'btree' | 'hnsw';
  onModeChange?: (mode: 'btree' | 'hnsw') => void;
  availableIndexes?: IndexDef[];
  selectedIndexName?: string;
  onSelectIndex?: (name: string) => void;
}

interface CameraState {
  x: number;
  y: number;
  scale: number;
}

interface BTreeNodeLayout {
  node: BTreeNodeSnapshot;
  depth: number;
  x: number;
  y: number;
  w: number;
  h: number;
  keyRanges: Array<{ key: BTreeKey; x0: number; x1: number; label: string }>;
}

interface BTreeLayoutResult {
  nodes: BTreeNodeLayout[];
  nodeMap: Map<string, BTreeNodeLayout>;
  bounds: { minX: number; minY: number; maxX: number; maxY: number };
  maxDepth: number;
}

interface HnswProjectedPoint {
  node: HnswNodeSnapshot;
  layer: number;
  u: number;
  v: number;
  x: number;
  y: number;
  r: number;
}

interface HnswPlaneLayout {
  layer: number;
  originY: number;
  corners: [number, number][];
}

interface HnswLayoutResult {
  points: HnswProjectedPoint[];
  pointByNodeAndLayer: Map<string, HnswProjectedPoint>;
  planes: HnswPlaneLayout[];
  queryPointByLayer: Map<number, { x: number; y: number }>;
  bounds: { minX: number; minY: number; maxX: number; maxY: number };
}

interface BTreeHoverInfo {
  kind: 'btree';
  node: BTreeNodeSnapshot;
  depth: number;
  visited: boolean;
  comparison?: string;
  splitInfo?: BTreeSplitEvent;
  screenX: number;
  screenY: number;
}

interface HnswHoverInfo {
  kind: 'hnsw';
  node: HnswNodeSnapshot;
  layer: number;
  neighborsOnLayer: string[];
  distanceEntry?: HnswDistanceEntry;
  topResult?: HnswSearchResult;
  isEntryPoint: boolean;
  visitedOnLayer: boolean;
  screenX: number;
  screenY: number;
}

type HoverInfo = BTreeHoverInfo | HnswHoverInfo | null;

const COLOR_BG = '#020617';
const COLOR_SURFACE = '#0f172a';
const COLOR_BORDER = '#1e293b';
const COLOR_CYAN = '#22d3ee';
const COLOR_EMERALD = '#34d399';
const COLOR_VIOLET = '#8b5cf6';
const COLOR_AMBER = '#fbbf24';
const COLOR_ROSE = '#f43f5e';
const COLOR_TEXT = '#e2e8f0';
const COLOR_MUTED = '#64748b';

const MONO_FONT =
  'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace';

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function easeInOutCubic(t: number): number {
  const x = clamp(t, 0, 1);
  return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
}

function compareBTreeKeys(a: BTreeKey, b: BTreeKey): number {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return String(a).localeCompare(String(b));
}

function formatKeyShort(key: BTreeKey): string {
  const str = String(key);
  return str.length > 11 ? `${str.slice(0, 9)}..` : str;
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

function drawCrown(ctx: CanvasRenderingContext2D, cx: number, cy: number, size: number): void {
  const w = size * 1.3;
  const h = size;
  const left = cx - w / 2;
  const bottom = cy;
  ctx.beginPath();
  ctx.moveTo(left, bottom);
  ctx.lineTo(left - size * 0.12, bottom - h * 0.85);
  ctx.lineTo(left + w * 0.28, bottom - h * 0.42);
  ctx.lineTo(cx, bottom - h);
  ctx.lineTo(left + w * 0.72, bottom - h * 0.42);
  ctx.lineTo(left + w + size * 0.12, bottom - h * 0.85);
  ctx.lineTo(left + w, bottom);
  ctx.closePath();
}

function drawStar(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  outerR: number,
  innerR: number,
  points = 5
): void {
  ctx.beginPath();
  const step = Math.PI / points;
  for (let i = 0; i < points * 2; i++) {
    const r = i % 2 === 0 ? outerR : innerR;
    const angle = i * step - Math.PI / 2;
    const x = cx + Math.cos(angle) * r;
    const y = cy + Math.sin(angle) * r;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.closePath();
}

function drawArrowhead(
  ctx: CanvasRenderingContext2D,
  tipX: number,
  tipY: number,
  angle: number,
  size: number
): void {
  ctx.beginPath();
  ctx.moveTo(tipX, tipY);
  ctx.lineTo(tipX - Math.cos(angle - 0.45) * size, tipY - Math.sin(angle - 0.45) * size);
  ctx.lineTo(tipX - Math.cos(angle + 0.45) * size, tipY - Math.sin(angle + 0.45) * size);
  ctx.closePath();
  ctx.fill();
}

function computeBTreeLayout(snapshot: BTreeSnapshot | null): BTreeLayoutResult {
  if (!snapshot || !snapshot.rootId || snapshot.nodes.length === 0) {
    return {
      nodes: [],
      nodeMap: new Map(),
      bounds: { minX: 0, minY: 0, maxX: 600, maxY: 360 },
      maxDepth: 0,
    };
  }

  const rawMap = new Map<string, BTreeNodeSnapshot>();
  for (const n of snapshot.nodes) {
    rawMap.set(n.id, n);
  }

  const depthMap = new Map<string, number>();
  const orderedByDepth = new Map<number, BTreeNodeSnapshot[]>();
  const visited = new Set<string>();

  const queue: Array<{ id: string; depth: number }> = [{ id: snapshot.rootId, depth: 0 }];
  while (queue.length > 0) {
    const item = queue.shift()!;
    if (visited.has(item.id)) continue;
    const node = rawMap.get(item.id);
    if (!node) continue;
    visited.add(item.id);
    depthMap.set(item.id, item.depth);
    const list = orderedByDepth.get(item.depth) ?? [];
    list.push(node);
    orderedByDepth.set(item.depth, list);
    if (node.childrenIds && node.childrenIds.length > 0) {
      for (const childId of node.childrenIds) {
        if (!visited.has(childId)) {
          queue.push({ id: childId, depth: item.depth + 1 });
        }
      }
    }
  }

  // Attach any unreachable nodes cleanly at their declared level or maxDepth
  let maxDepth = 0;
  for (const d of depthMap.values()) {
    if (d > maxDepth) maxDepth = d;
  }
  for (const node of snapshot.nodes) {
    if (!visited.has(node.id)) {
      const d = node.isLeaf ? maxDepth : clamp(node.level ?? 0, 0, maxDepth);
      depthMap.set(node.id, d);
      const list = orderedByDepth.get(d) ?? [];
      list.push(node);
      orderedByDepth.set(d, list);
      visited.add(node.id);
    }
  }

  // Compute box dimensions for every node
  const boxSize = new Map<string, { w: number; h: number; keyRanges: BTreeNodeLayout['keyRanges'] }>();
  const NODE_H = 50;
  const HEADER_PAD = 16;

  for (const node of snapshot.nodes) {
    const keys = node.keys;
    let cursorX = 8;
    const keyRanges: BTreeNodeLayout['keyRanges'] = [];
    if (keys.length === 0) {
      boxSize.set(node.id, { w: 96, h: NODE_H, keyRanges: [] });
      continue;
    }
    for (let i = 0; i < keys.length; i++) {
      const label = formatKeyShort(keys[i]);
      const cellW = clamp(label.length * 7.8 + 16, 38, 108);
      keyRanges.push({ key: keys[i], x0: cursorX, x1: cursorX + cellW, label });
      cursorX += cellW + 4;
    }
    const w = Math.max(84, cursorX + 4);
    boxSize.set(node.id, { w, h: NODE_H + HEADER_PAD * 0.25, keyRanges });
  }

  // Recursive subtree layout so leaves never collide and parents center over children
  const LEAF_GAP = 26;
  const LEVEL_GAP = 112;
  const posMap = new Map<string, { x: number; y: number }>();
  let nextLeafCursor = 0;

  const placed = new Set<string>();
  const placeSubtree = (nodeId: string): { minCenter: number; maxCenter: number } | null => {
    if (placed.has(nodeId)) {
      const existing = posMap.get(nodeId);
      const sz = boxSize.get(nodeId);
      if (existing && sz) {
        const cx = existing.x + sz.w / 2;
        return { minCenter: cx, maxCenter: cx };
      }
      return null;
    }
    placed.add(nodeId);
    const node = rawMap.get(nodeId);
    const sz = boxSize.get(nodeId);
    const depth = depthMap.get(nodeId) ?? 0;
    if (!node || !sz) return null;

    const validChildren = (node.childrenIds ?? []).filter((cid) => rawMap.has(cid));
    if (node.isLeaf || validChildren.length === 0) {
      const x = nextLeafCursor;
      nextLeafCursor += sz.w + LEAF_GAP;
      const y = depth * LEVEL_GAP;
      posMap.set(nodeId, { x, y });
      const cx = x + sz.w / 2;
      return { minCenter: cx, maxCenter: cx };
    }

    let firstCenter: number | null = null;
    let lastCenter: number | null = null;
    for (const cid of validChildren) {
      const res = placeSubtree(cid);
      if (res) {
        if (firstCenter === null) firstCenter = res.minCenter;
        lastCenter = res.maxCenter;
      }
    }

    if (firstCenter === null || lastCenter === null) {
      const x = nextLeafCursor;
      nextLeafCursor += sz.w + LEAF_GAP;
      const y = depth * LEVEL_GAP;
      posMap.set(nodeId, { x, y });
      const cx = x + sz.w / 2;
      return { minCenter: cx, maxCenter: cx };
    }

    const desiredCenter = (firstCenter + lastCenter) / 2;
    const x = desiredCenter - sz.w / 2;
    const y = depth * LEVEL_GAP;
    posMap.set(nodeId, { x, y });
    return { minCenter: firstCenter, maxCenter: lastCenter };
  };

  placeSubtree(snapshot.rootId);

  // Place any unvisited orphan nodes sequentially to the right
  for (const node of snapshot.nodes) {
    if (!posMap.has(node.id)) {
      const sz = boxSize.get(node.id)!;
      const depth = depthMap.get(node.id) ?? maxDepth;
      posMap.set(node.id, { x: nextLeafCursor, y: depth * LEVEL_GAP });
      nextLeafCursor += sz.w + LEAF_GAP;
    }
  }

  // Overlap resolution pass per depth level (prevents any wide internal node collisions)
  for (let d = 0; d <= maxDepth; d++) {
    const levelNodes = (orderedByDepth.get(d) ?? []).filter((n) => posMap.has(n.id));
    levelNodes.sort((a, b) => posMap.get(a.id)!.x - posMap.get(b.id)!.x);
    let minAllowedX = -Infinity;
    for (const n of levelNodes) {
      const p = posMap.get(n.id)!;
      const sz = boxSize.get(n.id)!;
      if (p.x < minAllowedX) {
        p.x = minAllowedX;
      }
      minAllowedX = p.x + sz.w + 20;
    }
  }

  const layoutNodes: BTreeNodeLayout[] = [];
  const nodeMap = new Map<string, BTreeNodeLayout>();
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const node of snapshot.nodes) {
    const p = posMap.get(node.id);
    const sz = boxSize.get(node.id);
    if (!p || !sz) continue;
    const item: BTreeNodeLayout = {
      node,
      depth: depthMap.get(node.id) ?? 0,
      x: p.x,
      y: p.y,
      w: sz.w,
      h: sz.h,
      keyRanges: sz.keyRanges,
    };
    layoutNodes.push(item);
    nodeMap.set(node.id, item);
    minX = Math.min(minX, item.x);
    minY = Math.min(minY, item.y);
    maxX = Math.max(maxX, item.x + item.w);
    maxY = Math.max(maxY, item.y + item.h);
  }

  if (!Number.isFinite(minX)) {
    return {
      nodes: [],
      nodeMap,
      bounds: { minX: 0, minY: 0, maxX: 600, maxY: 360 },
      maxDepth: 0,
    };
  }

  return {
    nodes: layoutNodes,
    nodeMap,
    bounds: { minX: minX - 24, minY: minY - 36, maxX: maxX + 24, maxY: maxY + 36 },
    maxDepth,
  };
}

function computeHnswLayout(
  snapshot: HnswSnapshot | null,
  trace: HnswSearchTrace | null
): HnswLayoutResult {
  if (!snapshot || snapshot.nodes.length === 0) {
    return {
      points: [],
      pointByNodeAndLayer: new Map(),
      planes: [],
      queryPointByLayer: new Map(),
      bounds: { minX: 0, minY: 0, maxX: 640, maxY: 420 },
    };
  }

  const maxLevel = Math.max(
    0,
    snapshot.maxLevel,
    ...snapshot.nodes.map((n) => n.level)
  );

  // Extract raw 2D coordinates (preferring coords2D, falling back to coords3D[0..1])
  const getRawXY = (n: HnswNodeSnapshot): [number, number] => {
    if (n.coords2D && Number.isFinite(n.coords2D[0]) && Number.isFinite(n.coords2D[1])) {
      return n.coords2D;
    }
    if (n.coords3D && Number.isFinite(n.coords3D[0]) && Number.isFinite(n.coords3D[1])) {
      return [n.coords3D[0], n.coords3D[1]];
    }
    return [0, 0];
  };

  let rawMinX = Infinity;
  let rawMaxX = -Infinity;
  let rawMinY = Infinity;
  let rawMaxY = -Infinity;

  for (const n of snapshot.nodes) {
    const [rx, ry] = getRawXY(n);
    rawMinX = Math.min(rawMinX, rx);
    rawMaxX = Math.max(rawMaxX, rx);
    rawMinY = Math.min(rawMinY, ry);
    rawMaxY = Math.max(rawMaxY, ry);
  }

  let queryRawXY: [number, number] | null = null;
  if (trace?.queryCoords2D) {
    queryRawXY = trace.queryCoords2D;
  } else if (trace?.queryCoords3D) {
    queryRawXY = [trace.queryCoords3D[0], trace.queryCoords3D[1]];
  } else if (trace && trace.topResults.length > 0) {
    const nodeById = new Map(snapshot.nodes.map((n) => [n.id, n]));
    let sx = 0;
    let sy = 0;
    let cnt = 0;
    for (const hit of trace.topResults.slice(0, 3)) {
      const target = nodeById.get(hit.nodeId);
      if (target) {
        const [rx, ry] = getRawXY(target);
        sx += rx;
        sy += ry;
        cnt += 1;
      }
    }
    if (cnt > 0) {
      queryRawXY = [sx / cnt + 0.04, sy / cnt - 0.04];
    }
  }

  if (queryRawXY) {
    rawMinX = Math.min(rawMinX, queryRawXY[0]);
    rawMaxX = Math.max(rawMaxX, queryRawXY[0]);
    rawMinY = Math.min(rawMinY, queryRawXY[1]);
    rawMaxY = Math.max(rawMaxY, queryRawXY[1]);
  }

  const spanX = rawMaxX - rawMinX;
  const spanY = rawMaxY - rawMinY;

  const toUV = (rx: number, ry: number): [number, number] => {
    const u = spanX < 1e-6 ? 0.5 : 0.1 + ((rx - rawMinX) / spanX) * 0.8;
    const v = spanY < 1e-6 ? 0.5 : 0.1 + ((ry - rawMinY) / spanY) * 0.8;
    return [u, v];
  };

  // Isometric plane geometry
  const PLANE_W = 500;
  const PLANE_SKEW = 175;
  const PLANE_H = 185;
  const LAYER_GAP = maxLevel === 0 ? 0 : clamp(430 / maxLevel, 118, 178);

  const projectPoint = (u: number, v: number, layer: number): { x: number; y: number } => {
    const originY = (maxLevel - layer) * LAYER_GAP;
    const x = (u - 0.5) * PLANE_W + (v - 0.5) * PLANE_SKEW;
    const y = originY + (v - 0.5) * PLANE_H;
    return { x, y };
  };

  const planes: HnswPlaneLayout[] = [];
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (let layer = 0; layer <= maxLevel; layer++) {
    const c00 = projectPoint(0, 0, layer);
    const c10 = projectPoint(1, 0, layer);
    const c11 = projectPoint(1, 1, layer);
    const c01 = projectPoint(0, 1, layer);
    const corners: [number, number][] = [
      [c00.x, c00.y],
      [c10.x, c10.y],
      [c11.x, c11.y],
      [c01.x, c01.y],
    ];
    for (const [cx, cy] of corners) {
      minX = Math.min(minX, cx);
      minY = Math.min(minY, cy);
      maxX = Math.max(maxX, cx);
      maxY = Math.max(maxY, cy);
    }
    planes.push({
      layer,
      originY: (maxLevel - layer) * LAYER_GAP,
      corners,
    });
  }

  const points: HnswProjectedPoint[] = [];
  const pointByNodeAndLayer = new Map<string, HnswProjectedPoint>();

  // Deterministic slight separation if two nodes happen to project to exact same coordinates
  const seenCoords = new Map<string, number>();

  for (const node of snapshot.nodes) {
    const [rx, ry] = getRawXY(node);
    const [baseU, baseV] = toUV(rx, ry);
    const coordKey = `${baseU.toFixed(3)}:${baseV.toFixed(3)}`;
    const dupIdx = seenCoords.get(coordKey) ?? 0;
    seenCoords.set(coordKey, dupIdx + 1);
    const angle = dupIdx * 2.39996;
    const offsetMag = dupIdx === 0 ? 0 : 0.018 * Math.sqrt(dupIdx);
    const u = clamp(baseU + Math.cos(angle) * offsetMag, 0.05, 0.95);
    const v = clamp(baseV + Math.sin(angle) * offsetMag, 0.05, 0.95);

    for (let layer = 0; layer <= node.level; layer++) {
      const { x, y } = projectPoint(u, v, layer);
      const pt: HnswProjectedPoint = {
        node,
        layer,
        u,
        v,
        x,
        y,
        r: layer === 0 ? 6.5 : 8.5,
      };
      points.push(pt);
      pointByNodeAndLayer.set(`${node.id}@${layer}`, pt);
    }
  }

  const queryPointByLayer = new Map<number, { x: number; y: number }>();
  if (queryRawXY) {
    const [qu, qv] = toUV(queryRawXY[0], queryRawXY[1]);
    for (let layer = 0; layer <= maxLevel; layer++) {
      queryPointByLayer.set(layer, projectPoint(qu, qv, layer));
    }
  }

  return {
    points,
    pointByNodeAndLayer,
    planes,
    queryPointByLayer,
    bounds: {
      minX: minX - 110,
      minY: minY - 46,
      maxX: maxX + 60,
      maxY: maxY + 46,
    },
  };
}

export function BTreeAndHnswCanvas({
  btreeSnapshot,
  btreeTrace,
  hnswSnapshot,
  hnswTrace,
  activeMode,
  onModeChange,
  availableIndexes,
  selectedIndexName,
  onSelectIndex,
}: BTreeAndHnswCanvasProps) {
  const [internalMode, setInternalMode] = useState<VisualizerMode>(() => {
    if (activeMode) return activeMode;
    if (!btreeSnapshot && hnswSnapshot) return 'hnsw';
    return 'btree';
  });

  const mode: VisualizerMode = activeMode ?? internalMode;

  useEffect(() => {
    if (activeMode) {
      setInternalMode(activeMode);
    }
  }, [activeMode]);

  const handleModeSwitch = useCallback(
    (nextMode: VisualizerMode) => {
      setInternalMode(nextMode);
      onModeChange?.(nextMode);
    },
    [onModeChange]
  );

  // Prefer btreeSnapshot, unless btreeTrace references split/new nodes only in snapshotAfter
  const effectiveBTreeSnapshot = useMemo(() => {
    if (!btreeSnapshot) return btreeTrace?.snapshotAfter ?? null;
    if (btreeTrace?.snapshotAfter) {
      const snapIds = new Set(btreeSnapshot.nodes.map((n) => n.id));
      const missing =
        btreeTrace.visitedNodeIds.some((id) => !snapIds.has(id)) ||
        btreeTrace.splitEvents.some((s) => !snapIds.has(s.newRightNodeId));
      if (missing) return btreeTrace.snapshotAfter;
    }
    return btreeSnapshot;
  }, [btreeSnapshot, btreeTrace]);

  const btreeLayout = useMemo(
    () => computeBTreeLayout(effectiveBTreeSnapshot),
    [effectiveBTreeSnapshot]
  );

  const hnswLayout = useMemo(
    () => computeHnswLayout(hnswSnapshot, hnswTrace),
    [hnswSnapshot, hnswTrace]
  );

  const btreeTraceStepCount = useMemo(() => {
    if (!btreeTrace) return 0;
    const edgeSteps = btreeTrace.pathEdges.length;
    const nodeSteps = edgeSteps === 0 ? btreeTrace.visitedNodeIds.length : 0;
    const splitSteps = btreeTrace.splitEvents.length > 0 ? 1.5 : 0;
    return Math.max(1, edgeSteps + nodeSteps) + splitSteps;
  }, [btreeTrace]);

  const hnswTraceStepCount = useMemo(() => {
    if (!hnswTrace) return 0;
    return Math.max(1, hnswTrace.pathNodes.length);
  }, [hnswTrace]);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const sizeRef = useRef<{ width: number; height: number }>({ width: 860, height: 500 });
  const cameraRef = useRef<CameraState>({ x: 0, y: 0, scale: 1 });
  const isPanningRef = useRef(false);
  const panStartRef = useRef<{ clientX: number; clientY: number; camX: number; camY: number }>({
    clientX: 0,
    clientY: 0,
    camX: 0,
    camY: 0,
  });

  // 60fps animation state stored in refs for zero-React-overhead frame rendering
  const animRef = useRef<{
    playing: boolean;
    progress: number; // 0..1 across totalUnits
    speed: number;
    lastTs: number;
  }>({
    playing: true,
    progress: 1,
    speed: 1,
    lastTs: 0,
  });

  const [isPlaying, setIsPlaying] = useState(true);
  const [speed, setSpeed] = useState<number>(1);
  const [animProgressUi, setAnimProgressUi] = useState(1);
  const [zoomPercent, setZoomPercent] = useState(100);
  const [hoverInfo, setHoverInfo] = useState<HoverInfo>(null);
  const hoveredKeyRef = useRef<string | null>(null);

  const fitToCanvas = useCallback(() => {
    const { width, height } = sizeRef.current;
    if (width <= 20 || height <= 20) return;
    const bounds = mode === 'btree' ? btreeLayout.bounds : hnswLayout.bounds;
    const boxW = Math.max(160, bounds.maxX - bounds.minX);
    const boxH = Math.max(140, bounds.maxY - bounds.minY);
    const padX = 48;
    const padY = 54;
    const scale = clamp(
      Math.min((width - padX * 2) / boxW, (height - padY * 2) / boxH),
      0.24,
      1.35
    );
    const cx = (bounds.minX + bounds.maxX) / 2;
    const cy = (bounds.minY + bounds.maxY) / 2;
    cameraRef.current = {
      scale,
      x: width / 2 - cx * scale,
      y: height / 2 - cy * scale,
    };
    setZoomPercent(Math.round(scale * 100));
  }, [mode, btreeLayout.bounds, hnswLayout.bounds]);

  // Observe container dimensions for HiDPI scaling
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const updateSize = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        const firstMeasure = sizeRef.current.width === 860 && sizeRef.current.height === 500;
        sizeRef.current = { width: rect.width, height: rect.height };
        if (firstMeasure) {
          fitToCanvas();
        }
      }
    };
    updateSize();
    const ro = new ResizeObserver(updateSize);
    ro.observe(el);
    return () => ro.disconnect();
  }, [fitToCanvas]);

  // Refit camera when mode or structural bounds change meaningfully
  const layoutFitSignature = useMemo(() => {
    if (mode === 'btree') {
      return `btree:${effectiveBTreeSnapshot?.indexName ?? ''}:${effectiveBTreeSnapshot?.nodes.length ?? 0}:${effectiveBTreeSnapshot?.height ?? 0}`;
    }
    return `hnsw:${hnswSnapshot?.indexName ?? ''}:${hnswSnapshot?.nodes.length ?? 0}:${hnswSnapshot?.maxLevel ?? 0}`;
  }, [
    mode,
    effectiveBTreeSnapshot?.indexName,
    effectiveBTreeSnapshot?.nodes.length,
    effectiveBTreeSnapshot?.height,
    hnswSnapshot?.indexName,
    hnswSnapshot?.nodes.length,
    hnswSnapshot?.maxLevel,
  ]);

  useEffect(() => {
    fitToCanvas();
  }, [layoutFitSignature, fitToCanvas]);

  // Restart animation cleanly whenever a new trace arrives
  useEffect(() => {
    const hasTrace = mode === 'btree' ? Boolean(btreeTrace) : Boolean(hnswTrace);
    animRef.current.progress = hasTrace ? 0 : 1;
    animRef.current.playing = hasTrace;
    animRef.current.lastTs = performance.now();
    setIsPlaying(hasTrace);
    setAnimProgressUi(hasTrace ? 0 : 1);
  }, [mode, btreeTrace, hnswTrace]);

  useEffect(() => {
    animRef.current.speed = speed;
  }, [speed]);

  const handlePlayPause = useCallback(() => {
    if (animRef.current.progress >= 0.999) {
      animRef.current.progress = 0;
      animRef.current.playing = true;
      animRef.current.lastTs = performance.now();
      setIsPlaying(true);
      setAnimProgressUi(0);
      return;
    }
    const next = !animRef.current.playing;
    animRef.current.playing = next;
    animRef.current.lastTs = performance.now();
    setIsPlaying(next);
  }, []);

  const handleReplay = useCallback(() => {
    animRef.current.progress = 0;
    animRef.current.playing = true;
    animRef.current.lastTs = performance.now();
    setIsPlaying(true);
    setAnimProgressUi(0);
  }, []);

  const handleZoomBy = useCallback((factor: number) => {
    const { width, height } = sizeRef.current;
    const cam = cameraRef.current;
    const nextScale = clamp(cam.scale * factor, 0.22, 3.5);
    const ratio = nextScale / cam.scale;
    const cx = width / 2;
    const cy = height / 2;
    cameraRef.current = {
      scale: nextScale,
      x: cx - (cx - cam.x) * ratio,
      y: cy - (cy - cam.y) * ratio,
    };
    setZoomPercent(Math.round(nextScale * 100));
  }, []);

  // Mouse wheel zoom centered on cursor
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      const cam = cameraRef.current;
      const zoomFactor = e.deltaY < 0 ? 1.12 : 0.89;
      const nextScale = clamp(cam.scale * zoomFactor, 0.22, 3.5);
      const ratio = nextScale / cam.scale;
      cameraRef.current = {
        scale: nextScale,
        x: mx - (mx - cam.x) * ratio,
        y: my - (my - cam.y) * ratio,
      };
      setZoomPercent(Math.round(nextScale * 100));
    };
    canvas.addEventListener('wheel', onWheel, { passive: false });
    return () => canvas.removeEventListener('wheel', onWheel);
  }, []);

  // Hit-testing for hover tooltips
  const updateHoverFromPointer = useCallback(
    (clientX: number, clientY: number) => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const rect = canvas.getBoundingClientRect();
      const sx = clientX - rect.left;
      const sy = clientY - rect.top;
      const cam = cameraRef.current;
      const wx = (sx - cam.x) / cam.scale;
      const wy = (sy - cam.y) / cam.scale;

      if (mode === 'btree') {
        let hit: BTreeNodeLayout | null = null;
        for (let i = btreeLayout.nodes.length - 1; i >= 0; i--) {
          const item = btreeLayout.nodes[i];
          if (wx >= item.x && wx <= item.x + item.w && wy >= item.y && wy <= item.y + item.h) {
            hit = item;
            break;
          }
        }
        if (!hit) {
          if (hoveredKeyRef.current !== null) {
            hoveredKeyRef.current = null;
            setHoverInfo(null);
          }
          return;
        }
        const newKey = `btree:${hit.node.id}`;
        const visited = btreeTrace ? btreeTrace.visitedNodeIds.includes(hit.node.id) : false;
        const edgeMatch = btreeTrace?.pathEdges.find((e) => e.toId === hit!.node.id);
        const splitInfo = btreeTrace?.splitEvents.find(
          (s) => s.sourceNodeId === hit!.node.id || s.newRightNodeId === hit!.node.id || s.parentNodeId === hit!.node.id
        );
        hoveredKeyRef.current = newKey;
        setHoverInfo({
          kind: 'btree',
          node: hit.node,
          depth: hit.depth,
          visited,
          comparison: edgeMatch?.comparisonDetail,
          splitInfo,
          screenX: sx,
          screenY: sy,
        });
      } else {
        // HNSW hit-test closest projected circle across layers (prefer higher layers when overlapping)
        let best: HnswProjectedPoint | null = null;
        let bestDist = Infinity;
        const hitRadius = Math.max(12, 14 / cam.scale);
        for (let i = hnswLayout.points.length - 1; i >= 0; i--) {
          const pt = hnswLayout.points[i];
          const dx = wx - pt.x;
          const dy = wy - pt.y;
          const d = Math.hypot(dx, dy);
          if (d <= hitRadius && (best === null || pt.layer > best.layer || (pt.layer === best.layer && d < bestDist))) {
            best = pt;
            bestDist = d;
          }
        }
        if (!best) {
          if (hoveredKeyRef.current !== null) {
            hoveredKeyRef.current = null;
            setHoverInfo(null);
          }
          return;
        }
        const newKey = `hnsw:${best.node.id}@${best.layer}`;
        hoveredKeyRef.current = newKey;
        const neighborsOnLayer = best.node.neighborsByLayer[best.layer] ?? [];
        const distanceEntry = hnswTrace?.candidateDistances.find(
          (c) => c.nodeId === best!.node.id && c.layer === best!.layer
        ) ?? hnswTrace?.candidateDistances.find((c) => c.nodeId === best!.node.id);
        const topResult = hnswTrace?.topResults.find((r) => r.nodeId === best!.node.id);
        const visitedOnLayer = Boolean(
          hnswTrace?.visitedByLayer[best.layer]?.includes(best.node.id)
        );
        setHoverInfo({
          kind: 'hnsw',
          node: best.node,
          layer: best.layer,
          neighborsOnLayer,
          distanceEntry,
          topResult,
          isEntryPoint: hnswSnapshot?.entryPointId === best.node.id,
          visitedOnLayer,
          screenX: sx,
          screenY: sy,
        });
      }
    },
    [mode, btreeLayout.nodes, btreeTrace, hnswLayout.points, hnswSnapshot?.entryPointId, hnswTrace]
  );

  // Main 60fps HTML5 Canvas Render Loop
  useEffect(() => {
    let rafId = 0;
    let lastUiSync = 0;

    const renderFrame = (now: number) => {
      const canvas = canvasRef.current;
      if (!canvas) {
        rafId = requestAnimationFrame(renderFrame);
        return;
      }
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        rafId = requestAnimationFrame(renderFrame);
        return;
      }

      // Advance animation progress smoothly based on wall-clock delta
      const anim = animRef.current;
      const dt = anim.lastTs > 0 ? Math.min(0.08, (now - anim.lastTs) / 1000) : 0;
      anim.lastTs = now;

      const totalSteps = mode === 'btree' ? btreeTraceStepCount : hnswTraceStepCount;
      const totalDurationSec = Math.max(1.2, totalSteps * 0.52) / anim.speed;

      if (anim.playing && totalSteps > 0) {
        anim.progress = Math.min(1, anim.progress + dt / totalDurationSec);
        if (anim.progress >= 1) {
          anim.playing = false;
          setIsPlaying(false);
        }
        if (now - lastUiSync > 50 || anim.progress >= 1) {
          lastUiSync = now;
          setAnimProgressUi(anim.progress);
        }
      }

      // HiDPI resize synchronization
      const { width, height } = sizeRef.current;
      const dpr = window.devicePixelRatio || 1;
      const targetW = Math.max(1, Math.round(width * dpr));
      const targetH = Math.max(1, Math.round(height * dpr));
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      // Clear background
      ctx.fillStyle = COLOR_BG;
      ctx.fillRect(0, 0, width, height);

      // Subtle hardware coordinate grid in screen space
      const cam = cameraRef.current;
      const gridStep = Math.max(20, 40 * cam.scale);
      const offsetX = ((cam.x % gridStep) + gridStep) % gridStep;
      const offsetY = ((cam.y % gridStep) + gridStep) % gridStep;
      ctx.strokeStyle = 'rgba(30, 41, 59, 0.36)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let gx = offsetX; gx < width; gx += gridStep) {
        ctx.moveTo(gx, 0);
        ctx.lineTo(gx, height);
      }
      for (let gy = offsetY; gy < height; gy += gridStep) {
        ctx.moveTo(0, gy);
        ctx.lineTo(width, gy);
      }
      ctx.stroke();

      // Apply world camera transform
      ctx.save();
      ctx.translate(cam.x, cam.y);
      ctx.scale(cam.scale, cam.scale);

      const pulse = 0.5 + 0.5 * Math.sin(now * 0.005);

      if (mode === 'btree') {
        drawBTreeScene(
          ctx,
          effectiveBTreeSnapshot,
          btreeLayout,
          btreeTrace,
          anim.progress,
          pulse,
          hoveredKeyRef.current
        );
      } else {
        drawHnswScene(
          ctx,
          hnswSnapshot,
          hnswLayout,
          hnswTrace,
          anim.progress,
          pulse,
          hoveredKeyRef.current
        );
      }

      ctx.restore();
      rafId = requestAnimationFrame(renderFrame);
    };

    rafId = requestAnimationFrame(renderFrame);
    return () => cancelAnimationFrame(rafId);
  }, [
    mode,
    effectiveBTreeSnapshot,
    btreeLayout,
    btreeTrace,
    btreeTraceStepCount,
    hnswSnapshot,
    hnswLayout,
    hnswTrace,
    hnswTraceStepCount,
  ]);

  // Derived Telemetry Metrics
  const btreeStats = useMemo(() => {
    if (!effectiveBTreeSnapshot) return null;
    const totalNodes = effectiveBTreeSnapshot.nodes.length;
    const visitedCount = btreeTrace ? new Set(btreeTrace.visitedNodeIds).size : 0;
    const visitPct = totalNodes > 0 ? Math.round((visitedCount / totalNodes) * 100) : 0;
    return {
      order: effectiveBTreeSnapshot.order,
      height: effectiveBTreeSnapshot.height,
      totalKeys: effectiveBTreeSnapshot.totalKeys,
      totalNodes,
      visitedCount,
      visitPct,
      operation: btreeTrace?.operation ?? null,
      splits: btreeTrace?.splitEvents.length ?? 0,
      matchedCount: btreeTrace?.matchedTupleIds?.length ?? 0,
    };
  }, [effectiveBTreeSnapshot, btreeTrace]);

  const hnswStats = useMemo(() => {
    if (!hnswSnapshot) return null;
    const visitedUnique = new Set<string>();
    if (hnswTrace) {
      for (const ids of Object.values(hnswTrace.visitedByLayer)) {
        for (const id of ids) visitedUnique.add(id);
      }
      for (const step of hnswTrace.pathNodes) {
        visitedUnique.add(step.toId);
      }
    }
    return {
      dimensions: hnswSnapshot.dimensions,
      maxLevel: hnswSnapshot.maxLevel,
      totalNodes: hnswSnapshot.totalNodes,
      metric: hnswSnapshot.metric ?? 'cosine',
      m: hnswSnapshot.m,
      efConstruction: hnswSnapshot.efConstruction,
      hops: hnswTrace?.pathNodes.length ?? 0,
      visitedCount: visitedUnique.size,
      topKCount: hnswTrace?.topResults.length ?? 0,
    };
  }, [hnswSnapshot, hnswTrace]);

  const hasActiveTrace = mode === 'btree' ? Boolean(btreeTrace) : Boolean(hnswTrace);

  return (
    <div className="flex flex-col rounded-xl border border-slate-800 bg-slate-950 text-slate-200 shadow-2xl overflow-hidden">
      {/* Top Hardware Control Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800/90 bg-slate-900/75 px-4 py-2.5">
        <div className="flex flex-wrap items-center gap-2.5">
          {/* Mode Switcher */}
          <div className="inline-flex rounded-lg border border-slate-800 bg-slate-950 p-0.5 font-mono text-xs">
            <button
              type="button"
              onClick={() => handleModeSwitch('btree')}
              className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 transition-all ${
                mode === 'btree'
                  ? 'bg-cyan-500/15 text-cyan-400 border border-cyan-400/40 shadow-glow-cyan'
                  : 'text-slate-400 hover:text-slate-200 border border-transparent'
              }`}
            >
              <GitBranch className="h-3.5 w-3.5" />
              <span>B+Tree Index</span>
            </button>
            <button
              type="button"
              onClick={() => handleModeSwitch('hnsw')}
              className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 transition-all ${
                mode === 'hnsw'
                  ? 'bg-violet-500/20 text-violet-300 border border-violet-500/40 shadow-glow-violet'
                  : 'text-slate-400 hover:text-slate-200 border border-transparent'
              }`}
            >
              <Network className="h-3.5 w-3.5" />
              <span>HNSW Vector Graph</span>
            </button>
          </div>

          {/* Index Selector */}
          {availableIndexes && availableIndexes.length > 0 && (
            <div className="flex items-center gap-1.5">
              <span className="font-mono text-[10px] uppercase tracking-wider text-slate-500">
                IDX:
              </span>
              <select
                value={selectedIndexName ?? ''}
                onChange={(e) => {
                  const nextName = e.target.value;
                  onSelectIndex?.(nextName);
                  const found = availableIndexes.find((idx) => idx.name === nextName);
                  if (found) {
                    const targetMode: VisualizerMode = found.type === 'HNSW' ? 'hnsw' : 'btree';
                    if (targetMode !== mode) {
                      handleModeSwitch(targetMode);
                    }
                  }
                }}
                className="rounded-md border border-slate-700/80 bg-slate-950 px-2.5 py-1 font-mono text-xs text-cyan-300 outline-none focus:border-cyan-400"
              >
                {availableIndexes.map((idx) => (
                  <option key={idx.name} value={idx.name}>
                    {idx.name} ({idx.type} · {idx.tableName}.{idx.columnName})
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>

        {/* Playback + Camera Controls */}
        <div className="flex flex-wrap items-center gap-2 font-mono text-xs">
          <button
            type="button"
            onClick={handlePlayPause}
            disabled={!hasActiveTrace}
            className="inline-flex items-center gap-1.5 rounded-md border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-1 text-emerald-300 transition hover:bg-emerald-500/20 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {isPlaying ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
            <span>{isPlaying ? 'Pause' : animProgressUi >= 0.999 ? 'Play' : 'Resume'}</span>
          </button>

          <button
            type="button"
            onClick={handleReplay}
            disabled={!hasActiveTrace}
            className="inline-flex items-center gap-1.5 rounded-md border border-cyan-500/40 bg-cyan-500/10 px-2.5 py-1 text-cyan-300 transition hover:bg-cyan-500/20 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            <span>Replay</span>
          </button>

          <div className="inline-flex items-center rounded-md border border-slate-800 bg-slate-950 p-0.5 text-[11px]">
            {[0.5, 1, 2].map((s) => (
              <button
                key={s}
                type="button"
                onClick={() => setSpeed(s)}
                className={`rounded px-1.5 py-0.5 transition ${
                  speed === s
                    ? 'bg-slate-800 text-cyan-300'
                    : 'text-slate-500 hover:text-slate-300'
                }`}
              >
                {s}x
              </button>
            ))}
          </div>

          <div className="h-4 w-px bg-slate-800" />

          <button
            type="button"
            onClick={() => handleZoomBy(1.18)}
            title="Zoom In"
            className="rounded-md border border-slate-800 bg-slate-950 p-1.5 text-slate-300 transition hover:border-slate-700 hover:text-cyan-400"
          >
            <ZoomIn className="h-3.5 w-3.5" />
          </button>
          <span className="min-w-[42px] text-center text-[11px] text-slate-400">
            {zoomPercent}%
          </span>
          <button
            type="button"
            onClick={() => handleZoomBy(0.84)}
            title="Zoom Out"
            className="rounded-md border border-slate-800 bg-slate-950 p-1.5 text-slate-300 transition hover:border-slate-700 hover:text-cyan-400"
          >
            <ZoomOut className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={fitToCanvas}
            title="Fit to Canvas"
            className="inline-flex items-center gap-1 rounded-md border border-slate-800 bg-slate-950 px-2 py-1 text-[11px] text-slate-300 transition hover:border-cyan-500/40 hover:text-cyan-300"
          >
            <Maximize2 className="h-3 w-3" />
            <span>Fit</span>
          </button>
        </div>
      </div>

      {/* Stats Telemetry Strip */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/70 bg-slate-950/90 px-4 py-2 font-mono text-[11px]">
        {mode === 'btree' ? (
          btreeStats ? (
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1 rounded border border-slate-800 bg-slate-900 px-2 py-0.5 text-slate-300">
                <Layers className="h-3 w-3 text-cyan-400" />
                ORDER d={btreeStats.order}
              </span>
              <span className="inline-flex items-center gap-1 rounded border border-slate-800 bg-slate-900 px-2 py-0.5 text-slate-300">
                HEIGHT h={btreeStats.height}
              </span>
              <span className="inline-flex items-center gap-1 rounded border border-slate-800 bg-slate-900 px-2 py-0.5 text-slate-300">
                KEYS={btreeStats.totalKeys} · NODES={btreeStats.totalNodes}
              </span>
              {btreeStats.operation && (
                <span className="inline-flex items-center gap-1 rounded border border-emerald-500/40 bg-emerald-500/10 px-2 py-0.5 text-emerald-300">
                  <Activity className="h-3 w-3" />
                  OP: {btreeStats.operation.toUpperCase()} · VISITED {btreeStats.visitedCount}/
                  {btreeStats.totalNodes} ({btreeStats.visitPct}%) · O(log N)
                </span>
              )}
              {btreeStats.splits > 0 && (
                <span className="inline-flex items-center gap-1 rounded border border-amber-400/40 bg-amber-500/10 px-2 py-0.5 text-amber-300">
                  <Sparkles className="h-3 w-3" />
                  SPLITS: {btreeStats.splits}
                </span>
              )}
              {btreeStats.matchedCount > 0 && (
                <span className="inline-flex items-center gap-1 rounded border border-cyan-400/40 bg-cyan-500/10 px-2 py-0.5 text-cyan-300">
                  MATCHED CTIDS: {btreeStats.matchedCount}
                </span>
              )}
            </div>
          ) : (
            <span className="text-slate-500">B+TREE TELEMETRY · NO INDEX SNAPSHOT LOADED</span>
          )
        ) : hnswStats ? (
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1 rounded border border-slate-800 bg-slate-900 px-2 py-0.5 text-slate-300">
              <Compass className="h-3 w-3 text-violet-400" />
              DIM={hnswStats.dimensions}D · {hnswStats.metric.toUpperCase()}
            </span>
            <span className="inline-flex items-center gap-1 rounded border border-slate-800 bg-slate-900 px-2 py-0.5 text-slate-300">
              LAYERS=0..{hnswStats.maxLevel} · NODES={hnswStats.totalNodes}
            </span>
            {(hnswStats.m !== undefined || hnswStats.efConstruction !== undefined) && (
              <span className="inline-flex items-center gap-1 rounded border border-slate-800 bg-slate-900 px-2 py-0.5 text-slate-400">
                M={hnswStats.m ?? '-'} · efC={hnswStats.efConstruction ?? '-'}
              </span>
            )}
            {hnswTrace && (
              <span className="inline-flex items-center gap-1 rounded border border-emerald-500/40 bg-emerald-500/10 px-2 py-0.5 text-emerald-300">
                <Crosshair className="h-3 w-3" />
                HOPS={hnswStats.hops} · VISITED={hnswStats.visitedCount}/{hnswStats.totalNodes} ·
                TOP-K={hnswStats.topKCount}
              </span>
            )}
          </div>
        ) : (
          <span className="text-slate-500">HNSW VECTOR GRAPH · NO INDEX SNAPSHOT LOADED</span>
        )}

        {/* Animation Timeline Progress */}
        {hasActiveTrace && (
          <div className="flex items-center gap-2">
            <span className="text-slate-500">TRACE</span>
            <div className="h-1.5 w-28 overflow-hidden rounded-full bg-slate-800">
              <div
                className={`h-full transition-[width] duration-75 ${
                  mode === 'btree' ? 'bg-cyan-400' : 'bg-violet-400'
                }`}
                style={{ width: `${Math.round(animProgressUi * 100)}%` }}
              />
            </div>
            <span className="w-8 text-right text-slate-300">
              {Math.round(animProgressUi * 100)}%
            </span>
          </div>
        )}
      </div>

      {/* Main 60fps Canvas Viewport */}
      <div
        ref={containerRef}
        className="relative h-[500px] w-full select-none overflow-hidden bg-slate-950"
      >
        <canvas
          ref={canvasRef}
          onPointerDown={(e) => {
            if (e.button !== 0) return;
            isPanningRef.current = true;
            panStartRef.current = {
              clientX: e.clientX,
              clientY: e.clientY,
              camX: cameraRef.current.x,
              camY: cameraRef.current.y,
            };
            e.currentTarget.setPointerCapture(e.pointerId);
          }}
          onPointerMove={(e) => {
            if (isPanningRef.current) {
              const dx = e.clientX - panStartRef.current.clientX;
              const dy = e.clientY - panStartRef.current.clientY;
              cameraRef.current = {
                ...cameraRef.current,
                x: panStartRef.current.camX + dx,
                y: panStartRef.current.camY + dy,
              };
            }
            updateHoverFromPointer(e.clientX, e.clientY);
          }}
          onPointerUp={(e) => {
            isPanningRef.current = false;
            if (e.currentTarget.hasPointerCapture(e.pointerId)) {
              e.currentTarget.releasePointerCapture(e.pointerId);
            }
          }}
          onPointerLeave={() => {
            isPanningRef.current = false;
            hoveredKeyRef.current = null;
            setHoverInfo(null);
          }}
          className="block h-full w-full cursor-grab active:cursor-grabbing"
        />

        {/* Empty State Overlay */}
        {mode === 'btree' && (!effectiveBTreeSnapshot || effectiveBTreeSnapshot.nodes.length === 0) && (
          <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 text-center">
            <GitBranch className="h-9 w-9 text-slate-700" />
            <p className="font-mono text-xs text-slate-400">
              NO B+TREE NODES IN ACTIVE SNAPSHOT
            </p>
            <p className="font-mono text-[11px] text-slate-600">
              Create a B+Tree index or run a key lookup/insert to inspect balanced splits & O(log N)
              traversal.
            </p>
          </div>
        )}

        {mode === 'hnsw' && (!hnswSnapshot || hnswSnapshot.nodes.length === 0) && (
          <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 text-center">
            <Network className="h-9 w-9 text-slate-700" />
            <p className="font-mono text-xs text-slate-400">
              NO HNSW GRAPH NODES IN ACTIVE SNAPSHOT
            </p>
            <p className="font-mono text-[11px] text-slate-600">
              Create a VECTOR HNSW index or execute a similarity search to visualize multi-layer
              navigable proximity planes.
            </p>
          </div>
        )}

        {/* Interactive Hover Tooltip */}
        {hoverInfo && (
          <div
            className="pointer-events-none absolute z-20 max-w-xs rounded-lg border border-cyan-400/40 bg-slate-900/95 p-3 font-mono text-[11px] text-slate-200 shadow-2xl backdrop-blur-md"
            style={{
              left: Math.min(Math.max(12, hoverInfo.screenX + 14), Math.max(12, sizeRef.current.width - 280)),
              top: Math.min(Math.max(12, hoverInfo.screenY + 14), Math.max(12, sizeRef.current.height - 190)),
            }}
          >
            {hoverInfo.kind === 'btree' ? (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-3 border-b border-slate-800 pb-1">
                  <span className="font-semibold text-cyan-300">
                    {hoverInfo.depth === 0
                      ? 'ROOT'
                      : hoverInfo.node.isLeaf
                        ? 'LEAF'
                        : 'INTERNAL'}{' '}
                    · {hoverInfo.node.id}
                  </span>
                  {hoverInfo.node.pageId !== undefined && (
                    <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-amber-300">
                      Page #{hoverInfo.node.pageId}
                    </span>
                  )}
                </div>
                <div className="text-slate-300">
                  <span className="text-slate-500">Keys ({hoverInfo.node.keys.length}): </span>
                  <span className="text-emerald-300">
                    [{hoverInfo.node.keys.map((k) => String(k)).join(', ')}]
                  </span>
                </div>
                <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-[10px] text-slate-400">
                  <span>Depth: L{hoverInfo.depth}</span>
                  <span>Values: {hoverInfo.node.valuesCount}</span>
                  {hoverInfo.node.isLeaf ? (
                    <span>NextLeaf: {hoverInfo.node.nextLeafId ?? 'NULL'}</span>
                  ) : (
                    <span>Children: {hoverInfo.node.childrenIds?.length ?? 0}</span>
                  )}
                </div>
                {hoverInfo.visited && (
                  <div className="rounded border border-cyan-500/30 bg-cyan-500/10 px-2 py-1 text-[10px] text-cyan-300">
                    Visited in trace{hoverInfo.comparison ? ` · ${hoverInfo.comparison}` : ''}
                  </div>
                )}
                {hoverInfo.splitInfo && (
                  <div className="rounded border border-amber-400/40 bg-amber-500/10 px-2 py-1 text-[10px] text-amber-300">
                    Split Event · Promoted key {String(hoverInfo.splitInfo.promotedKey)}
                    {hoverInfo.splitInfo.isRootSplit ? ' (New Root)' : ''}
                  </div>
                )}
              </div>
            ) : (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2 border-b border-slate-800 pb-1">
                  <span className="truncate font-semibold text-violet-300">
                    {hoverInfo.node.label}
                  </span>
                  <span className="shrink-0 rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-cyan-300">
                    L{hoverInfo.layer} / max L{hoverInfo.node.level}
                  </span>
                </div>
                <div className="flex flex-wrap gap-2 text-[10px] text-slate-400">
                  <span>Node: {hoverInfo.node.id}</span>
                  <span>Doc: #{String(hoverInfo.node.docId)}</span>
                  {hoverInfo.isEntryPoint && (
                    <span className="text-amber-300 font-semibold">★ ENTRY POINT</span>
                  )}
                </div>
                <div className="text-[10px] text-slate-300">
                  <span className="text-slate-500">
                    Neighbors@L{hoverInfo.layer} ({hoverInfo.neighborsOnLayer.length}):{' '}
                  </span>
                  {hoverInfo.neighborsOnLayer.length > 0
                    ? hoverInfo.neighborsOnLayer.slice(0, 6).join(', ') +
                      (hoverInfo.neighborsOnLayer.length > 6 ? '…' : '')
                    : 'none'}
                </div>
                <div className="text-[10px] text-slate-400">
                  <span className="text-slate-500">Vec[:6]: </span>[
                  {hoverInfo.node.vectorPreview
                    .slice(0, 6)
                    .map((v) => v.toFixed(3))
                    .join(', ')}
                  ]
                </div>
                {(hoverInfo.topResult || hoverInfo.distanceEntry) && (
                  <div className="rounded border border-emerald-500/30 bg-emerald-500/10 px-2 py-1 text-[10px] text-emerald-300">
                    Dist:{' '}
                    {(
                      hoverInfo.topResult?.distance ??
                      hoverInfo.distanceEntry?.distance ??
                      0
                    ).toFixed(4)}
                    {hoverInfo.topResult
                      ? ` · Sim: ${(hoverInfo.topResult.similarity * 100).toFixed(1)}%`
                      : ''}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* Bottom Legend & Top-K Strip */}
        <div className="pointer-events-none absolute bottom-3 left-3 right-3 flex flex-wrap items-end justify-between gap-2">
          <div className="pointer-events-auto flex flex-wrap items-center gap-3 rounded-lg border border-slate-800/90 bg-slate-900/85 px-3 py-1.5 font-mono text-[10px] text-slate-300 backdrop-blur">
            {mode === 'btree' ? (
              <>
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-2 w-2 rounded-full bg-cyan-400 shadow-[0_0_8px_#22d3ee]" />
                  Traversed Path
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-2 w-2 rounded-full bg-emerald-400 shadow-[0_0_8px_#34d399]" />
                  Matched Leaf / nextLeaf Link
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-2 w-2 rounded-full bg-amber-400 shadow-[0_0_8px_#fbbf24]" />
                  Node Split / Promotion
                </span>
              </>
            ) : (
              <>
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-2 w-2 rounded-full bg-amber-400 shadow-[0_0_8px_#fbbf24]" />
                  Entry Crown
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-2 w-2 rounded-full bg-cyan-400 shadow-[0_0_8px_#22d3ee]" />
                  Greedy/Beam Hop
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-2 w-2 rounded-full bg-emerald-400 shadow-[0_0_8px_#34d399]" />
                  Top-K Match
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-2 w-2 rounded-full bg-rose-500 shadow-[0_0_8px_#f43f5e]" />
                  Query Vector ★
                </span>
              </>
            )}
          </div>

          {mode === 'hnsw' && hnswTrace && hnswTrace.topResults.length > 0 && (
            <div className="pointer-events-auto flex flex-wrap items-center gap-1.5 rounded-lg border border-emerald-500/30 bg-slate-900/90 px-2.5 py-1.5 font-mono text-[10px] backdrop-blur">
              <span className="text-emerald-400 font-semibold">TOP-K:</span>
              {hnswTrace.topResults.slice(0, 4).map((res, idx) => (
                <span
                  key={res.nodeId}
                  className="rounded border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 text-emerald-200"
                >
                  #{idx + 1} {res.label} ({(res.similarity * 100).toFixed(0)}%)
                </span>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// ============================================================================
// B+Tree Canvas Rendering Pipeline
// ============================================================================

function drawBTreeScene(
  ctx: CanvasRenderingContext2D,
  snapshot: BTreeSnapshot | null,
  layout: BTreeLayoutResult,
  trace: BTreeTraversalTrace | null,
  animProgress: number,
  pulse: number,
  hoveredKey: string | null
): void {
  if (!snapshot || layout.nodes.length === 0) return;

  const { nodeMap } = layout;

  // Build ordered animation timeline for trace
  const pathEdges: BTreePathEdge[] = trace
    ? [...trace.pathEdges].sort((a, b) => a.stepIndex - b.stepIndex)
    : [];
  const hasSplits = Boolean(trace && trace.splitEvents.length > 0);
  const splitWeight = hasSplits ? 1.5 : 0;
  const edgeWeight = pathEdges.length > 0 ? pathEdges.length : trace?.visitedNodeIds.length ? 1 : 0;
  const totalUnits = Math.max(1, edgeWeight + splitWeight);
  const currentUnit = animProgress * totalUnits;

  const activeVisitedIds = new Set<string>();
  if (trace) {
    if (pathEdges.length > 0) {
      if (trace.visitedNodeIds[0]) activeVisitedIds.add(trace.visitedNodeIds[0]);
      for (let i = 0; i < pathEdges.length; i++) {
        if (currentUnit >= i) activeVisitedIds.add(pathEdges[i].fromId);
        if (currentUnit >= i + 0.92) activeVisitedIds.add(pathEdges[i].toId);
      }
      if (animProgress >= 0.98) {
        for (const id of trace.visitedNodeIds) activeVisitedIds.add(id);
      }
    } else if (trace.visitedNodeIds.length > 0) {
      for (const id of trace.visitedNodeIds) activeVisitedIds.add(id);
    }
  }

  const splitNodeIds = new Set<string>();
  const splitPhaseActive = hasSplits && currentUnit >= edgeWeight;
  const splitPhaseT = splitPhaseActive ? clamp((currentUnit - edgeWeight) / splitWeight, 0, 1) : 0;
  if (trace && splitPhaseActive) {
    for (const s of trace.splitEvents) {
      splitNodeIds.add(s.sourceNodeId);
      splitNodeIds.add(s.newRightNodeId);
    }
  }

  // 1. Draw static parent -> child Bezier links
  for (const parent of layout.nodes) {
    const children = parent.node.childrenIds ?? [];
    if (children.length === 0) continue;
    const portCount = Math.max(children.length, parent.node.keys.length + 1);
    for (let i = 0; i < children.length; i++) {
      const child = nodeMap.get(children[i]);
      if (!child) continue;
      const frac = portCount <= 1 ? 0.5 : (i + 0.5) / portCount;
      const sx = parent.x + parent.w * frac;
      const sy = parent.y + parent.h;
      const tx = child.x + child.w / 2;
      const ty = child.y;
      const ctrlY = (sy + ty) / 2;

      ctx.strokeStyle = 'rgba(100, 116, 139, 0.36)';
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      ctx.moveTo(sx, sy);
      ctx.bezierCurveTo(sx, ctrlY, tx, ctrlY, tx, ty);
      ctx.stroke();
    }
  }

  // 2. Draw horizontal nextLeafId sibling arrows along the bottom leaf chain
  for (const item of layout.nodes) {
    if (!item.node.isLeaf || !item.node.nextLeafId) continue;
    const nextItem = nodeMap.get(item.node.nextLeafId);
    if (!nextItem) continue;

    const isHorizontalRight = nextItem.x >= item.x + item.w - 4 && Math.abs(nextItem.y - item.y) < 12;
    ctx.save();
    ctx.strokeStyle = 'rgba(52, 211, 153, 0.55)';
    ctx.fillStyle = 'rgba(52, 211, 153, 0.8)';
    ctx.lineWidth = 1.6;
    ctx.setLineDash([4, 3]);

    if (isHorizontalRight) {
      const sx = item.x + item.w + 2;
      const sy = item.y + item.h / 2;
      const tx = nextItem.x - 5;
      const ty = nextItem.y + nextItem.h / 2;
      ctx.beginPath();
      ctx.moveTo(sx, sy);
      ctx.lineTo(tx, ty);
      ctx.stroke();
      ctx.setLineDash([]);
      drawArrowhead(ctx, nextItem.x - 1, ty, 0, 6);
    } else {
      const sx = item.x + item.w / 2;
      const sy = item.y + item.h + 2;
      const tx = nextItem.x + nextItem.w / 2;
      const ty = nextItem.y + nextItem.h + 4;
      const dipY = Math.max(sy, ty) + 28;
      ctx.beginPath();
      ctx.moveTo(sx, sy);
      ctx.bezierCurveTo(sx, dipY, tx, dipY, tx, ty);
      ctx.stroke();
      ctx.setLineDash([]);
      drawArrowhead(ctx, tx, ty - 2, -Math.PI / 2, 6);
    }
    ctx.restore();
  }

  // 3. Draw animated glowing traversal beam across pathEdges
  if (trace && pathEdges.length > 0) {
    for (let i = 0; i < pathEdges.length; i++) {
      if (currentUnit < i) break;
      const edge = pathEdges[i];
      const fromNode = nodeMap.get(edge.fromId);
      const toNode = nodeMap.get(edge.toId);
      if (!fromNode || !toNode) continue;

      const segT = clamp(currentUnit - i, 0, 1);
      const isLeafHop = fromNode.node.isLeaf && toNode.node.isLeaf;

      let sx: number;
      let sy: number;
      let tx: number;
      let ty: number;
      let c1x: number;
      let c1y: number;
      let c2x: number;
      let c2y: number;

      if (isLeafHop) {
        sx = fromNode.x + fromNode.w;
        sy = fromNode.y + fromNode.h / 2;
        tx = toNode.x;
        ty = toNode.y + toNode.h / 2;
        c1x = sx + (tx - sx) * 0.35;
        c1y = sy;
        c2x = sx + (tx - sx) * 0.65;
        c2y = ty;
      } else {
        const childIdx = (fromNode.node.childrenIds ?? []).indexOf(toNode.node.id);
        const portCount = Math.max(
          (fromNode.node.childrenIds ?? []).length,
          fromNode.node.keys.length + 1
        );
        const frac = childIdx >= 0 ? (childIdx + 0.5) / portCount : 0.5;
        sx = fromNode.x + fromNode.w * frac;
        sy = fromNode.y + fromNode.h;
        tx = toNode.x + toNode.w / 2;
        ty = toNode.y;
        const midY = (sy + ty) / 2;
        c1x = sx;
        c1y = midY;
        c2x = tx;
        c2y = midY;
      }

      const beamColor = isLeafHop ? COLOR_EMERALD : COLOR_CYAN;
      ctx.save();
      ctx.strokeStyle = beamColor;
      ctx.lineWidth = segT < 1 ? 3.2 : 2.5;
      ctx.shadowColor = beamColor;
      ctx.shadowBlur = segT < 1 ? 16 : 9;

      // Sample partial cubic bezier up to segT
      const STEPS = 20;
      const maxStep = Math.max(1, Math.round(STEPS * easeInOutCubic(segT)));
      ctx.beginPath();
      for (let s = 0; s <= maxStep; s++) {
        const t = s / STEPS;
        const mt = 1 - t;
        const px =
          mt * mt * mt * sx + 3 * mt * mt * t * c1x + 3 * mt * t * t * c2x + t * t * t * tx;
        const py =
          mt * mt * mt * sy + 3 * mt * mt * t * c1y + 3 * mt * t * t * c2y + t * t * t * ty;
        if (s === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.stroke();

      // Moving energy orb at beam head
      const headT = easeInOutCubic(segT);
      const mt = 1 - headT;
      const orbX =
        mt * mt * mt * sx +
        3 * mt * mt * headT * c1x +
        3 * mt * headT * headT * c2x +
        headT * headT * headT * tx;
      const orbY =
        mt * mt * mt * sy +
        3 * mt * mt * headT * c1y +
        3 * mt * headT * headT * c2y +
        headT * headT * headT * ty;

      if (segT < 0.99) {
        ctx.fillStyle = '#ffffff';
        ctx.beginPath();
        ctx.arc(orbX, orbY, 4.5, 0, Math.PI * 2);
        ctx.fill();
      }

      // Comparison badge along active/completed edge
      if (edge.comparisonDetail && segT > 0.35) {
        const mx = (sx + tx) / 2;
        const my = (sy + ty) / 2;
        ctx.shadowBlur = 0;
        ctx.font = `10px ${MONO_FONT}`;
        const label =
          edge.comparisonDetail.length > 26
            ? `${edge.comparisonDetail.slice(0, 24)}..`
            : edge.comparisonDetail;
        const tw = ctx.measureText(label).width + 10;
        ctx.fillStyle = 'rgba(2, 6, 23, 0.92)';
        ctx.strokeStyle = 'rgba(34, 211, 238, 0.5)';
        ctx.lineWidth = 1;
        drawRoundedRect(ctx, mx - tw / 2, my - 9, tw, 18, 4);
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = '#a5f3fc';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(label, mx, my);
      }
      ctx.restore();
    }
  }

  // 4. Draw B+Tree Nodes (Root -> Internal -> Leaves)
  const traceCompleted = animProgress >= 0.94;
  for (const item of layout.nodes) {
    const { node, depth, x, y, w, h, keyRanges } = item;
    const isRoot = depth === 0;
    const isVisited = activeVisitedIds.has(node.id);
    const isSplit = splitNodeIds.has(node.id);
    const isHovered = hoveredKey === `btree:${node.id}`;

    // Expanding split shockwave ring
    if (isSplit) {
      const ringRadius = 10 + splitPhaseT * 26 + pulse * 4;
      ctx.save();
      ctx.strokeStyle = `rgba(251, 191, 36, ${0.75 * (1 - splitPhaseT * 0.5)})`;
      ctx.lineWidth = 2;
      drawRoundedRect(
        ctx,
        x - ringRadius * 0.35,
        y - ringRadius * 0.25,
        w + ringRadius * 0.7,
        h + ringRadius * 0.5,
        12
      );
      ctx.stroke();
      ctx.restore();
    }

    ctx.save();
    let borderColor = isRoot ? 'rgba(139, 92, 246, 0.65)' : node.isLeaf ? 'rgba(52, 211, 153, 0.45)' : COLOR_BORDER;
    if (isVisited) {
      borderColor = COLOR_CYAN;
      ctx.shadowColor = COLOR_CYAN;
      ctx.shadowBlur = 12 + pulse * 5;
    }
    if (isSplit) {
      borderColor = COLOR_AMBER;
      ctx.shadowColor = COLOR_AMBER;
      ctx.shadowBlur = 16 + pulse * 6;
    }
    if (isHovered) {
      borderColor = '#f8fafc';
      ctx.shadowColor = COLOR_CYAN;
      ctx.shadowBlur = 18;
    }

    ctx.fillStyle = isVisited ? '#0c192c' : COLOR_SURFACE;
    ctx.strokeStyle = borderColor;
    ctx.lineWidth = isVisited || isSplit || isHovered ? 2 : 1.3;
    drawRoundedRect(ctx, x, y, w, h, 8);
    ctx.fill();
    ctx.stroke();
    ctx.shadowBlur = 0;

    // Top badge strip inside node
    const badgeColor = isSplit
      ? COLOR_AMBER
      : isRoot
        ? '#a78bfa'
        : node.isLeaf
          ? COLOR_EMERALD
          : COLOR_CYAN;
    const roleLabel = isRoot ? 'ROOT' : node.isLeaf ? 'LEAF' : 'INT';
    ctx.font = `600 9px ${MONO_FONT}`;
    ctx.fillStyle = badgeColor;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText(`${roleLabel} ${node.id}`, x + 8, y + 5);

    if (node.pageId !== undefined) {
      ctx.fillStyle = COLOR_MUTED;
      ctx.textAlign = 'right';
      ctx.fillText(`p#${node.pageId}`, x + w - 8, y + 5);
    }

    // Key cells
    if (keyRanges.length === 0) {
      ctx.fillStyle = COLOR_MUTED;
      ctx.font = `11px ${MONO_FONT}`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('[empty]', x + w / 2, y + h * 0.64);
    } else {
      const cellY = y + 19;
      const cellH = h - 25;
      for (const kr of keyRanges) {
        let isKeyMatched = false;
        if (trace && traceCompleted && node.isLeaf && isVisited && trace.targetKey !== undefined) {
          if (trace.operation === 'range' && trace.rangeEndKey !== undefined) {
            isKeyMatched =
              compareBTreeKeys(kr.key, trace.targetKey) >= 0 &&
              compareBTreeKeys(kr.key, trace.rangeEndKey) <= 0;
          } else {
            isKeyMatched = compareBTreeKeys(kr.key, trace.targetKey) === 0;
          }
        }

        const cellBg = isKeyMatched
          ? trace?.operation === 'delete'
            ? 'rgba(244, 63, 94, 0.25)'
            : 'rgba(52, 211, 153, 0.24)'
          : 'rgba(2, 6, 23, 0.72)';
        const cellBorder = isKeyMatched
          ? trace?.operation === 'delete'
            ? COLOR_ROSE
            : COLOR_EMERALD
          : isVisited
            ? 'rgba(34, 211, 238, 0.45)'
            : '#334155';

        ctx.fillStyle = cellBg;
        ctx.strokeStyle = cellBorder;
        ctx.lineWidth = isKeyMatched ? 1.5 : 1;
        drawRoundedRect(ctx, x + kr.x0, cellY, kr.x1 - kr.x0, cellH, 4);
        ctx.fill();
        ctx.stroke();

        ctx.fillStyle = isKeyMatched ? '#ecfdf5' : COLOR_TEXT;
        ctx.font = `600 11px ${MONO_FONT}`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(kr.label, x + (kr.x0 + kr.x1) / 2, cellY + cellH / 2 + 0.5);
      }
    }
    ctx.restore();
  }

  // 5. Draw animated Split Promotion Arcs
  if (trace && splitPhaseActive) {
    for (const s of trace.splitEvents) {
      const src = nodeMap.get(s.sourceNodeId);
      const right = nodeMap.get(s.newRightNodeId);
      const parent = s.parentNodeId ? nodeMap.get(s.parentNodeId) : null;
      if (src && right) {
        ctx.save();
        ctx.strokeStyle = COLOR_AMBER;
        ctx.lineWidth = 2;
        ctx.setLineDash([5, 4]);
        ctx.shadowColor = COLOR_AMBER;
        ctx.shadowBlur = 12;

        // Horizontal split arrow between source and new right sibling
        const sy = src.y + src.h / 2;
        ctx.beginPath();
        ctx.moveTo(src.x + src.w, sy);
        ctx.lineTo(right.x, right.y + right.h / 2);
        ctx.stroke();

        // Promotion arc up to parent
        if (parent) {
          const midX = (src.x + src.w + right.x) / 2;
          const midY = src.y;
          const px = parent.x + parent.w / 2;
          const py = parent.y + parent.h;
          ctx.beginPath();
          ctx.moveTo(midX, midY);
          ctx.quadraticCurveTo(midX, (midY + py) / 2, px, py);
          ctx.stroke();
          ctx.setLineDash([]);
          ctx.fillStyle = COLOR_AMBER;
          drawArrowhead(ctx, px, py + 2, -Math.PI / 2, 7);

          const badgeX = lerp(midX, px, 0.5);
          const badgeY = lerp(midY, py, 0.5);
          const tag = s.isRootSplit
            ? `NEW ROOT ↑ ${String(s.promotedKey)}`
            : `SPLIT ↑ ${String(s.promotedKey)}`;
          ctx.font = `700 10px ${MONO_FONT}`;
          const tw = ctx.measureText(tag).width + 12;
          ctx.shadowBlur = 0;
          ctx.fillStyle = '#1e1b4b';
          ctx.strokeStyle = COLOR_AMBER;
          ctx.lineWidth = 1.2;
          drawRoundedRect(ctx, badgeX - tw / 2, badgeY - 10, tw, 20, 5);
          ctx.fill();
          ctx.stroke();
          ctx.fillStyle = '#fde68a';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(tag, badgeX, badgeY);
        } else if (s.isRootSplit) {
          const badgeX = (src.x + src.w + right.x) / 2;
          const badgeY = src.y - 20;
          const tag = `NEW ROOT ↑ ${String(s.promotedKey)}`;
          ctx.font = `700 10px ${MONO_FONT}`;
          const tw = ctx.measureText(tag).width + 12;
          ctx.shadowBlur = 0;
          ctx.fillStyle = '#1e1b4b';
          ctx.strokeStyle = COLOR_AMBER;
          ctx.lineWidth = 1.2;
          drawRoundedRect(ctx, badgeX - tw / 2, badgeY - 10, tw, 20, 5);
          ctx.fill();
          ctx.stroke();
          ctx.fillStyle = '#fde68a';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(tag, badgeX, badgeY);
        }
        ctx.restore();
      }
    }
  }
}

// ============================================================================
// HNSW 3D-Isometric Layered Planes Canvas Rendering Pipeline
// ============================================================================

function drawHnswScene(
  ctx: CanvasRenderingContext2D,
  snapshot: HnswSnapshot | null,
  layout: HnswLayoutResult,
  trace: HnswSearchTrace | null,
  animProgress: number,
  pulse: number,
  hoveredKey: string | null
): void {
  if (!snapshot || layout.points.length === 0) return;

  const { planes, points, pointByNodeAndLayer, queryPointByLayer } = layout;

  const topKMap = new Map<string, { rank: number; result: HnswSearchResult }>();
  if (trace) {
    trace.topResults.forEach((res, idx) => {
      topKMap.set(res.nodeId, { rank: idx + 1, result: res });
    });
  }

  // Timeline progress over pathNodes
  const pathSteps: HnswPathStep[] = trace
    ? [...trace.pathNodes].sort((a, b) => a.stepIndex - b.stepIndex)
    : [];
  const totalSteps = Math.max(1, pathSteps.length);
  const currentStep = animProgress * totalSteps;

  const animatedVisited = new Set<string>();
  if (trace) {
    for (let i = 0; i < pathSteps.length; i++) {
      if (currentStep >= i) {
        const s = pathSteps[i];
        if (s.fromId) animatedVisited.add(`${s.fromId}@${s.layer}`);
        if (currentStep >= i + 0.75) animatedVisited.add(`${s.toId}@${s.layer}`);
      }
    }
    if (animProgress >= 0.96) {
      for (const [layerStr, ids] of Object.entries(trace.visitedByLayer)) {
        for (const id of ids) animatedVisited.add(`${id}@${layerStr}`);
      }
    }
  }

  // 1. Draw vertical multi-layer pillars for nodes existing across >= 2 layers
  for (const node of snapshot.nodes) {
    if (node.level <= 0) continue;
    const topPt = pointByNodeAndLayer.get(`${node.id}@${node.level}`);
    const basePt = pointByNodeAndLayer.get(`${node.id}@0`);
    if (!topPt || !basePt) continue;
    ctx.save();
    ctx.strokeStyle =
      hoveredKey?.startsWith(`hnsw:${node.id}@`)
        ? 'rgba(34, 211, 238, 0.7)'
        : 'rgba(139, 92, 246, 0.22)';
    ctx.lineWidth = hoveredKey?.startsWith(`hnsw:${node.id}@`) ? 1.8 : 1;
    ctx.setLineDash([3, 4]);
    ctx.beginPath();
    ctx.moveTo(topPt.x, topPt.y);
    ctx.lineTo(basePt.x, basePt.y);
    ctx.stroke();
    ctx.restore();
  }

  // 2. Render each layer plane bottom-up (Layer 0 -> maxLevel)
  for (const plane of planes) {
    const { layer, corners } = plane;
    const isTop = layer === snapshot.maxLevel;
    const isBase = layer === 0;

    ctx.save();
    ctx.beginPath();
    ctx.moveTo(corners[0][0], corners[0][1]);
    ctx.lineTo(corners[1][0], corners[1][1]);
    ctx.lineTo(corners[2][0], corners[2][1]);
    ctx.lineTo(corners[3][0], corners[3][1]);
    ctx.closePath();

    ctx.fillStyle = isBase
      ? 'rgba(15, 23, 42, 0.76)'
      : isTop
        ? 'rgba(30, 27, 75, 0.56)'
        : 'rgba(15, 23, 42, 0.58)';
    ctx.fill();

    ctx.strokeStyle = isBase
      ? 'rgba(34, 211, 238, 0.32)'
      : isTop
        ? 'rgba(139, 92, 246, 0.45)'
        : 'rgba(71, 85, 105, 0.48)';
    ctx.lineWidth = isBase || isTop ? 1.4 : 1;
    ctx.stroke();

    // Subtle isometric grid lines inside plane
    ctx.strokeStyle = 'rgba(51, 65, 85, 0.2)';
    ctx.lineWidth = 0.8;
    const SUBS = 5;
    for (let s = 1; s < SUBS; s++) {
      const f = s / SUBS;
      // U-axis lines
      ctx.beginPath();
      ctx.moveTo(lerp(corners[0][0], corners[1][0], f), lerp(corners[0][1], corners[1][1], f));
      ctx.lineTo(lerp(corners[3][0], corners[2][0], f), lerp(corners[3][1], corners[2][1], f));
      ctx.stroke();
      // V-axis lines
      ctx.beginPath();
      ctx.moveTo(lerp(corners[0][0], corners[3][0], f), lerp(corners[0][1], corners[3][1], f));
      ctx.lineTo(lerp(corners[1][0], corners[2][0], f), lerp(corners[1][1], corners[2][1], f));
      ctx.stroke();
    }

    // Layer badge on left edge
    const layerNodesCount = points.filter((p) => p.layer === layer).length;
    const labelX = corners[0][0] - 12;
    const labelY = (corners[0][1] + corners[3][1]) / 2;
    ctx.font = `700 10px ${MONO_FONT}`;
    ctx.fillStyle = isTop ? '#c4b5fd' : isBase ? '#67e8f9' : '#94a3b8';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    const roleTag = isBase ? 'BASE' : isTop ? 'ENTRY' : 'NAV';
    ctx.fillText(`L${layer} · ${roleTag} (${layerNodesCount})`, labelX, labelY);
    ctx.restore();

    // 3. Draw graph edges on this layer
    const drawnEdges = new Set<string>();
    ctx.save();
    ctx.strokeStyle = isBase ? 'rgba(56, 189, 248, 0.17)' : 'rgba(139, 92, 246, 0.34)';
    ctx.lineWidth = isBase ? 1 : 1.3;
    for (const pt of points) {
      if (pt.layer !== layer) continue;
      const neighbors = pt.node.neighborsByLayer[layer] ?? [];
      for (const nId of neighbors) {
        const edgeKey = pt.node.id < nId ? `${pt.node.id}|${nId}` : `${nId}|${pt.node.id}`;
        if (drawnEdges.has(edgeKey)) continue;
        drawnEdges.add(edgeKey);
        const target = pointByNodeAndLayer.get(`${nId}@${layer}`);
        if (!target) continue;
        ctx.beginPath();
        ctx.moveTo(pt.x, pt.y);
        ctx.lineTo(target.x, target.y);
        ctx.stroke();
      }
    }
    ctx.restore();
  }

  // 4. Query Vector vertical projection laser & Query Star on Layer 0
  if (trace && queryPointByLayer.size > 0) {
    const qTop = queryPointByLayer.get(snapshot.maxLevel);
    const qBase = queryPointByLayer.get(0);
    if (qTop && qBase) {
      ctx.save();
      ctx.strokeStyle = 'rgba(244, 63, 94, 0.38)';
      ctx.lineWidth = 1.2;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(qTop.x, qTop.y);
      ctx.lineTo(qBase.x, qBase.y);
      ctx.stroke();
      ctx.restore();
    }

    for (const [layer, qp] of queryPointByLayer.entries()) {
      if (layer > 0) {
        ctx.save();
        ctx.fillStyle = 'rgba(244, 63, 94, 0.45)';
        ctx.beginPath();
        ctx.arc(qp.x, qp.y, 3.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      }
    }

    if (qBase) {
      // Proximity dashed links from Query Star to Top-K results once animation nears end
      if (animProgress >= 0.85) {
        for (const res of trace.topResults) {
          const hitPt = pointByNodeAndLayer.get(`${res.nodeId}@0`);
          if (!hitPt) continue;
          ctx.save();
          ctx.strokeStyle = 'rgba(52, 211, 153, 0.55)';
          ctx.lineWidth = 1.3;
          ctx.setLineDash([3, 3]);
          ctx.beginPath();
          ctx.moveTo(qBase.x, qBase.y);
          ctx.lineTo(hitPt.x, hitPt.y);
          ctx.stroke();
          ctx.restore();
        }
      }

      // Draw glowing Query Star
      ctx.save();
      ctx.shadowColor = COLOR_ROSE;
      ctx.shadowBlur = 14 + pulse * 6;
      ctx.fillStyle = COLOR_ROSE;
      ctx.strokeStyle = '#ffe4e6';
      ctx.lineWidth = 1.3;
      drawStar(ctx, qBase.x, qBase.y, 10 + pulse * 1.5, 4.5, 5);
      ctx.fill();
      ctx.stroke();
      ctx.shadowBlur = 0;

      ctx.font = `700 10px ${MONO_FONT}`;
      ctx.fillStyle = '#fda4af';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText('QUERY ★', qBase.x + 13, qBase.y);
      ctx.restore();
    }
  }

  // 5. Animated glowing traversal beam across HnswSearchTrace.pathNodes
  if (trace && pathSteps.length > 0) {
    let prevPt: HnswProjectedPoint | null = null;
    for (let i = 0; i < pathSteps.length; i++) {
      if (currentStep < i) break;
      const step = pathSteps[i];
      const segT = clamp(currentStep - i, 0, 1);
      const toPt = pointByNodeAndLayer.get(`${step.toId}@${step.layer}`);
      const fromSameLayer = step.fromId
        ? pointByNodeAndLayer.get(`${step.fromId}@${step.layer}`)
        : null;

      // Handle vertical descent from upper layer when dropping layer
      if (prevPt && prevPt.layer > step.layer) {
        const dropOrigin = prevPt;
        const dropTarget =
          (step.fromId && pointByNodeAndLayer.get(`${step.fromId}@${step.layer}`)) || toPt;
        if (dropTarget && dropOrigin !== dropTarget) {
          ctx.save();
          ctx.strokeStyle = COLOR_VIOLET;
          ctx.lineWidth = 2.4;
          ctx.shadowColor = COLOR_VIOLET;
          ctx.shadowBlur = 12;
          ctx.beginPath();
          ctx.moveTo(dropOrigin.x, dropOrigin.y);
          const dropT = easeInOutCubic(Math.min(1, segT * 2));
          ctx.lineTo(
            lerp(dropOrigin.x, dropTarget.x, dropT),
            lerp(dropOrigin.y, dropTarget.y, dropT)
          );
          ctx.stroke();
          ctx.restore();
        }
      }

      if (fromSameLayer && toPt && fromSameLayer !== toPt) {
        const t = easeInOutCubic(segT);
        const hx = lerp(fromSameLayer.x, toPt.x, t);
        const hy = lerp(fromSameLayer.y, toPt.y, t);

        ctx.save();
        const beamColor = step.accepted ? COLOR_CYAN : 'rgba(251, 191, 36, 0.72)';
        ctx.strokeStyle = beamColor;
        ctx.lineWidth = step.accepted ? 2.8 : 1.5;
        if (!step.accepted) ctx.setLineDash([4, 4]);
        ctx.shadowColor = step.accepted ? COLOR_CYAN : COLOR_AMBER;
        ctx.shadowBlur = step.accepted ? 14 : 6;

        ctx.beginPath();
        ctx.moveTo(fromSameLayer.x, fromSameLayer.y);
        ctx.lineTo(hx, hy);
        ctx.stroke();

        if (segT < 0.98 && step.accepted) {
          ctx.setLineDash([]);
          ctx.fillStyle = '#ffffff';
          ctx.beginPath();
          ctx.arc(hx, hy, 4, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.restore();
      }

      if (toPt && (step.accepted || prevPt === null)) {
        prevPt = toPt;
      }
    }
  }

  // 6. Draw Nodes across layers, Entry Crown, and Top-K Rings
  const showAllFinalHighlights = animProgress >= 0.92;
  for (const pt of points) {
    const isEntry = snapshot.entryPointId === pt.node.id;
    const isTopLayerEntry = isEntry && pt.layer === pt.node.level;
    const topK = topKMap.get(pt.node.id);
    const isVisited = animatedVisited.has(`${pt.node.id}@${pt.layer}`);
    const isHovered = hoveredKey?.startsWith(`hnsw:${pt.node.id}@`) ?? false;
    const isExactHovered = hoveredKey === `hnsw:${pt.node.id}@${pt.layer}`;

    ctx.save();

    // Top-K glowing target halo on Layer 0 (and faint on upper)
    if (topK && showAllFinalHighlights && pt.layer === 0) {
      ctx.strokeStyle = COLOR_EMERALD;
      ctx.lineWidth = 2;
      ctx.shadowColor = COLOR_EMERALD;
      ctx.shadowBlur = 14 + pulse * 5;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, pt.r + 5 + pulse * 1.5, 0, Math.PI * 2);
      ctx.stroke();
      ctx.shadowBlur = 0;
    }

    // Node body
    let fillColor = pt.layer === 0 ? '#1e293b' : '#312e81';
    let strokeColor = pt.layer === 0 ? '#64748b' : '#8b5cf6';

    if (isVisited) {
      fillColor = '#083344';
      strokeColor = COLOR_CYAN;
      ctx.shadowColor = COLOR_CYAN;
      ctx.shadowBlur = 10;
    }
    if (topK && showAllFinalHighlights) {
      fillColor = '#064e3b';
      strokeColor = COLOR_EMERALD;
      ctx.shadowColor = COLOR_EMERALD;
      ctx.shadowBlur = 12;
    }
    if (isEntry) {
      strokeColor = COLOR_AMBER;
    }
    if (isHovered) {
      strokeColor = '#ffffff';
      ctx.shadowColor = COLOR_CYAN;
      ctx.shadowBlur = 14;
    }

    ctx.fillStyle = fillColor;
    ctx.strokeStyle = strokeColor;
    ctx.lineWidth = isExactHovered || isEntry || (topK && showAllFinalHighlights) ? 2.2 : 1.4;
    ctx.beginPath();
    ctx.arc(pt.x, pt.y, isExactHovered ? pt.r + 2 : pt.r, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.shadowBlur = 0;

    // Entry Point Crown Marker on top layer
    if (isTopLayerEntry) {
      ctx.fillStyle = COLOR_AMBER;
      ctx.strokeStyle = '#fef3c7';
      ctx.lineWidth = 1;
      ctx.shadowColor = COLOR_AMBER;
      ctx.shadowBlur = 12 + pulse * 4;
      drawCrown(ctx, pt.x, pt.y - pt.r - 4, 11);
      ctx.fill();
      ctx.stroke();
      ctx.shadowBlur = 0;

      ctx.font = `700 9px ${MONO_FONT}`;
      ctx.fillStyle = '#fde68a';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'bottom';
      ctx.fillText('ENTRY', pt.x, pt.y - pt.r - 17);
    }

    // Labels for Top-K hits, upper layers, or hovered node
    if (topK && showAllFinalHighlights && pt.layer === 0) {
      ctx.font = `700 9px ${MONO_FONT}`;
      ctx.fillStyle = '#6ee7b7';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(`#${topK.rank} ${pt.node.label}`, pt.x + pt.r + 7, pt.y);
    } else if (pt.layer > 0 || isHovered) {
      ctx.font = `500 9px ${MONO_FONT}`;
      ctx.fillStyle = isHovered ? '#f8fafc' : '#cbd5e1';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(pt.node.label, pt.x + pt.r + 5, pt.y);
    }

    ctx.restore();
  }
}

export default BTreeAndHnswCanvas;
