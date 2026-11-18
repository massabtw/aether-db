'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Binary,
  CheckCircle2,
  Cpu,
  Database,
  HardDrive,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Zap,
} from 'lucide-react';
import {
  PAGE_HEADER_SIZE,
  PAGE_SIZE,
  PageType,
} from '@/engine/types';
import type {
  BufferFrameMeta,
  BufferPoolMetrics,
  PageByteAnnotation,
  PageInspectionReport,
  PageRegionMap,
  PageTupleSummary,
  SlotPointer,
} from '@/engine/types';

export interface SlottedPageInspectorProps {
  pageIds: number[];
  selectedPageId: number | null;
  onSelectPage: (pageId: number) => void;
  inspection: PageInspectionReport | null;
  bufferPool: BufferPoolMetrics | null;
  onFlushAll?: () => void;
  onCorruptByteTest?: (pageId: number, offset: number) => void;
}

interface RegionTheme {
  label: string;
  shortTag: string;
  hexBg: string;
  hexText: string;
  asciiText: string;
  stripClass: string;
  badgeClass: string;
  canvasFill: string;
  canvasGlow: string;
}

const REGION_THEMES: Record<PageRegionMap, RegionTheme> = {
  header: {
    label: 'Header (24B)',
    shortTag: 'HDR',
    hexBg: 'bg-cyan-500/20',
    hexText: 'text-cyan-300',
    asciiText: 'text-cyan-200',
    stripClass: 'bg-cyan-500/80 border-cyan-300/60',
    badgeClass: 'border-cyan-400/40 bg-cyan-500/15 text-cyan-300',
    canvasFill: '#22d3ee',
    canvasGlow: 'rgba(34, 211, 238, 0.9)',
  },
  slots: {
    label: 'Line Pointers (Slots)',
    shortTag: 'SLOT',
    hexBg: 'bg-amber-400/20',
    hexText: 'text-amber-300',
    asciiText: 'text-amber-200',
    stripClass: 'bg-amber-400/85 border-amber-200/60',
    badgeClass: 'border-amber-400/40 bg-amber-500/15 text-amber-300',
    canvasFill: '#fbbf24',
    canvasGlow: 'rgba(251, 191, 36, 0.9)',
  },
  free: {
    label: 'Free Space',
    shortTag: 'FREE',
    hexBg: 'bg-transparent',
    hexText: 'text-slate-600',
    asciiText: 'text-slate-700',
    stripClass: 'bg-slate-900 border-dashed border-slate-700',
    badgeClass: 'border-slate-700 bg-slate-900 text-slate-400',
    canvasFill: '#0f172a',
    canvasGlow: 'rgba(148, 163, 184, 0.7)',
  },
  dead_tuple: {
    label: 'Dead Tuples (MVCC xmax)',
    shortTag: 'DEAD',
    hexBg: 'bg-rose-500/25',
    hexText: 'text-rose-300',
    asciiText: 'text-rose-200',
    stripClass: 'bg-rose-500/85 border-rose-300/60',
    badgeClass: 'border-rose-500/40 bg-rose-500/15 text-rose-300',
    canvasFill: '#f43f5e',
    canvasGlow: 'rgba(244, 63, 94, 0.9)',
  },
  live_tuple: {
    label: 'Live Tuples (xmin active)',
    shortTag: 'LIVE',
    hexBg: 'bg-emerald-500/20',
    hexText: 'text-emerald-300',
    asciiText: 'text-emerald-200',
    stripClass: 'bg-emerald-400/85 border-emerald-200/60',
    badgeClass: 'border-emerald-400/40 bg-emerald-500/15 text-emerald-300',
    canvasFill: '#34d399',
    canvasGlow: 'rgba(52, 211, 153, 0.9)',
  },
};

function getPageTypeBadge(pageType?: PageType): { label: string; className: string } {
  switch (pageType) {
    case PageType.Heap:
      return {
        label: 'HEAP',
        className: 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300',
      };
    case PageType.BTreeInternal:
      return {
        label: 'BTREE_INT',
        className: 'border-violet-500/40 bg-violet-500/10 text-violet-300',
      };
    case PageType.BTreeLeaf:
      return {
        label: 'BTREE_LEAF',
        className: 'border-cyan-500/40 bg-cyan-500/10 text-cyan-300',
      };
    default:
      return {
        label: 'PAGE',
        className: 'border-slate-700 bg-slate-800/70 text-slate-400',
      };
  }
}

function getHeaderFieldName(offset: number): string | null {
  if (offset < 0 || offset >= PAGE_HEADER_SIZE) return null;
  if (offset <= 3) return 'pageId (uint32 LE)';
  if (offset <= 7) return 'lsn (uint32 LE)';
  if (offset <= 9) return 'freeSpaceLower (uint16 LE)';
  if (offset <= 11) return 'freeSpaceUpper (uint16 LE)';
  if (offset <= 13) return 'slotCount (uint16 LE)';
  if (offset === 14) return 'pageType (uint8)';
  if (offset === 15) return 'flags (uint8)';
  if (offset <= 19) return 'nextPageId (uint32 LE)';
  return 'checksumCRC32 (uint32 LE)';
}

function formatHexByte(b: number): string {
  return (b & 0xff).toString(16).toUpperCase().padStart(2, '0');
}

function formatHexOffset(offset: number): string {
  return `0x${offset.toString(16).toUpperCase().padStart(4, '0')}`;
}

function formatAsciiChar(b: number): string {
  return b >= 32 && b <= 126 ? String.fromCharCode(b) : '.';
}

interface NormalizedSegment {
  startOffset: number;
  endOffset: number;
  region: PageRegionMap;
  label: string;
  slotIndex?: number;
  txMin?: number;
  txMax?: number;
  detail?: string;
}

interface ByteIndexMaps {
  byteRegion: PageRegionMap[];
  byteAnnotation: Array<PageByteAnnotation | null>;
  byteTuple: Array<PageTupleSummary | null>;
  byteSlot: Array<SlotPointer | null>;
  tupleBySlot: Map<number, PageTupleSummary>;
  slotByIndex: Map<number, SlotPointer>;
  segments: NormalizedSegment[];
}

function buildByteIndexMaps(inspection: PageInspectionReport | null): ByteIndexMaps {
  const byteRegion: PageRegionMap[] = new Array<PageRegionMap>(PAGE_SIZE).fill('free');
  const byteAnnotation: Array<PageByteAnnotation | null> = new Array(PAGE_SIZE).fill(null);
  const byteTuple: Array<PageTupleSummary | null> = new Array(PAGE_SIZE).fill(null);
  const byteSlot: Array<SlotPointer | null> = new Array(PAGE_SIZE).fill(null);
  const tupleBySlot = new Map<number, PageTupleSummary>();
  const slotByIndex = new Map<number, SlotPointer>();

  if (!inspection) {
    return {
      byteRegion,
      byteAnnotation,
      byteTuple,
      byteSlot,
      tupleBySlot,
      slotByIndex,
      segments: [],
    };
  }

  for (const s of inspection.slots) {
    slotByIndex.set(s.slotIndex, s);
  }
  for (const t of inspection.tuples) {
    tupleBySlot.set(t.slotIndex, t);
  }

  // Seed baseline regions from header & pointers
  for (let i = 0; i < Math.min(PAGE_HEADER_SIZE, PAGE_SIZE); i++) {
    byteRegion[i] = 'header';
  }
  const slotEnd = Math.min(PAGE_SIZE, Math.max(PAGE_HEADER_SIZE, inspection.freeSpaceLower));
  for (let i = PAGE_HEADER_SIZE; i < slotEnd; i++) {
    byteRegion[i] = 'slots';
  }

  // Apply explicit byteRegions if provided
  if (inspection.byteRegions && inspection.byteRegions.length === PAGE_SIZE) {
    for (let i = 0; i < PAGE_SIZE; i++) {
      byteRegion[i] = inspection.byteRegions[i];
    }
  }

  // Map slot directory ranges (8 bytes per slot starting at PAGE_HEADER_SIZE)
  for (const slot of inspection.slots) {
    const start = PAGE_HEADER_SIZE + slot.slotIndex * 8;
    const end = Math.min(PAGE_SIZE, start + 8);
    for (let i = start; i < end; i++) {
      byteSlot[i] = slot;
    }
  }

  // Map tuple data ranges
  for (const tuple of inspection.tuples) {
    const start = Math.max(0, tuple.offset);
    const end = Math.min(PAGE_SIZE, tuple.offset + tuple.length);
    const region: PageRegionMap = tuple.status === 'dead' ? 'dead_tuple' : 'live_tuple';
    for (let i = start; i < end; i++) {
      byteTuple[i] = tuple;
      if (!inspection.byteRegions) {
        byteRegion[i] = region;
      }
    }
  }

  // Apply explicit PageByteAnnotation entries (prioritizing non-free annotations)
  const sortedAnnotations = [...inspection.regions].sort((a, b) => {
    if (a.region === 'free' && b.region !== 'free') return -1;
    if (a.region !== 'free' && b.region === 'free') return 1;
    return a.startOffset - b.startOffset;
  });

  for (const ann of sortedAnnotations) {
    const start = Math.max(0, ann.startOffset);
    const end = Math.min(PAGE_SIZE, ann.endOffset);
    for (let i = start; i < end; i++) {
      if (!inspection.byteRegions && (ann.region !== 'free' || byteRegion[i] === 'free')) {
        byteRegion[i] = ann.region;
      }
      byteAnnotation[i] = ann;
    }
  }

  // Build ordered contiguous segments covering [0..4096) for the proportional strip
  const segments: NormalizedSegment[] = [];
  let cursor = 0;
  while (cursor < PAGE_SIZE) {
    const reg = byteRegion[cursor];
    const ann = byteAnnotation[cursor];
    const tup = byteTuple[cursor];
    const slot = byteSlot[cursor];
    const groupSlot = ann?.slotIndex ?? tup?.slotIndex ?? slot?.slotIndex;

    let end = cursor + 1;
    while (end < PAGE_SIZE) {
      const nextReg = byteRegion[end];
      const nextAnn = byteAnnotation[end];
      const nextTup = byteTuple[end];
      const nextSlot = byteSlot[end];
      const nextGroupSlot = nextAnn?.slotIndex ?? nextTup?.slotIndex ?? nextSlot?.slotIndex;
      if (nextReg !== reg || nextGroupSlot !== groupSlot) {
        break;
      }
      end++;
    }

    const defaultLabel =
      reg === 'header'
        ? 'Page Header (24B)'
        : reg === 'slots'
          ? groupSlot !== undefined
            ? `Slot #${groupSlot}`
            : 'Slot Directory'
          : reg === 'free'
            ? `Contiguous Free Space (${end - cursor}B)`
            : groupSlot !== undefined
              ? `Tuple slot#${groupSlot} (${reg === 'dead_tuple' ? 'DEAD' : 'LIVE'})`
              : REGION_THEMES[reg].label;

    segments.push({
      startOffset: cursor,
      endOffset: end,
      region: reg,
      label: ann?.label ?? defaultLabel,
      slotIndex: groupSlot,
      txMin: ann?.txMin ?? tup?.xmin,
      txMax: ann?.txMax ?? (tup?.xmax ?? undefined),
      detail: ann?.detail ?? tup?.preview,
    });
    cursor = end;
  }

  return {
    byteRegion,
    byteAnnotation,
    byteTuple,
    byteSlot,
    tupleBySlot,
    slotByIndex,
    segments,
  };
}

export function SlottedPageInspector({
  pageIds,
  selectedPageId,
  onSelectPage,
  inspection,
  bufferPool,
  onFlushAll,
  onCorruptByteTest,
}: SlottedPageInspectorProps) {
  const [hoveredOffset, setHoveredOffset] = useState<number | null>(null);
  const [pinnedOffset, setPinnedOffset] = useState<number | null>(null);
  const [collapseFreeRows, setCollapseFreeRows] = useState<boolean>(false);

  const matrixCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const hexScrollRef = useRef<HTMLDivElement | null>(null);
  const hexRowRefs = useRef<Map<number, HTMLDivElement>>(new Map());

  // Reset pinned/hovered byte offsets when switching pages
  useEffect(() => {
    setHoveredOffset(null);
    setPinnedOffset(null);
  }, [selectedPageId, inspection?.pageId]);

  const frameByPageId = useMemo(() => {
    const map = new Map<number, BufferFrameMeta>();
    if (bufferPool) {
      for (const frame of bufferPool.frames) {
        if (frame.pageId !== null) {
          map.set(frame.pageId, frame);
        }
      }
    }
    return map;
  }, [bufferPool]);

  const byteMaps = useMemo(() => buildByteIndexMaps(inspection), [inspection]);

  const activeOffset = hoveredOffset ?? pinnedOffset;

  // Determine the semantic group (region + optional slotIndex) currently highlighted
  const activeFocus = useMemo(() => {
    if (activeOffset === null || !inspection) return null;
    const region = byteMaps.byteRegion[activeOffset];
    const ann = byteMaps.byteAnnotation[activeOffset];
    const tuple = byteMaps.byteTuple[activeOffset];
    const slot = byteMaps.byteSlot[activeOffset];
    const slotIdx = ann?.slotIndex ?? tuple?.slotIndex ?? slot?.slotIndex;

    const linkedTuple =
      tuple ?? (slotIdx !== undefined ? byteMaps.tupleBySlot.get(slotIdx) ?? null : null);
    const linkedSlot =
      slot ?? (slotIdx !== undefined ? byteMaps.slotByIndex.get(slotIdx) ?? null : null);

    const rawByte = inspection.bytes[activeOffset] ?? 0;
    const headerField = getHeaderFieldName(activeOffset);

    return {
      offset: activeOffset,
      rawByte,
      region,
      annotation: ann,
      slotIndex: slotIdx,
      linkedTuple,
      linkedSlot,
      headerField,
    };
  }, [activeOffset, inspection, byteMaps]);

  const scrollHexToOffset = useCallback(
    (offset: number) => {
      const rowIdx = Math.floor(Math.max(0, Math.min(PAGE_SIZE - 1, offset)) / 16);
      const rowEl = hexRowRefs.current.get(rowIdx);
      if (rowEl) {
        rowEl.scrollIntoView({ block: 'center', behavior: 'smooth' });
        return;
      }
      if (collapseFreeRows) {
        setCollapseFreeRows(false);
        requestAnimationFrame(() => {
          hexRowRefs.current.get(rowIdx)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
        });
      }
    },
    [collapseFreeRows]
  );

  // Render the 64x64 byte pixel/block matrix on a crisp HiDPI canvas
  useEffect(() => {
    const canvas = matrixCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const cssSize = 256;
    const dpr = window.devicePixelRatio || 1;
    const target = Math.round(cssSize * dpr);
    if (canvas.width !== target || canvas.height !== target) {
      canvas.width = target;
      canvas.height = target;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    ctx.fillStyle = '#020617';
    ctx.fillRect(0, 0, cssSize, cssSize);

    const cellSize = cssSize / 64; // 4px per byte cell
    const focusSlot = activeFocus?.slotIndex;
    const focusRegion = activeFocus?.region;

    for (let offset = 0; offset < PAGE_SIZE; offset++) {
      const row = Math.floor(offset / 64);
      const col = offset % 64;
      const x = col * cellSize;
      const y = row * cellSize;
      const reg = byteMaps.byteRegion[offset];
      const theme = REGION_THEMES[reg];

      if (reg === 'free') {
        ctx.fillStyle = '#0f172a';
        ctx.fillRect(x + 0.3, y + 0.3, cellSize - 0.6, cellSize - 0.6);
        if ((row + col) % 2 === 0) {
          ctx.fillStyle = 'rgba(51, 65, 85, 0.45)';
          ctx.fillRect(x + 1.3, y + 1.3, 1.3, 1.3);
        }
      } else {
        ctx.fillStyle = theme.canvasFill;
        ctx.fillRect(x + 0.3, y + 0.3, cellSize - 0.6, cellSize - 0.6);
      }

      // Highlight matching slot/tuple or hovered region
      if (activeFocus) {
        const ann = byteMaps.byteAnnotation[offset];
        const tup = byteMaps.byteTuple[offset];
        const slot = byteMaps.byteSlot[offset];
        const offsetSlot = ann?.slotIndex ?? tup?.slotIndex ?? slot?.slotIndex;

        const matchesSlot =
          focusSlot !== undefined && offsetSlot !== undefined && offsetSlot === focusSlot;
        const matchesHeader = focusRegion === 'header' && reg === 'header';

        if (matchesSlot || matchesHeader) {
          ctx.strokeStyle = '#ffffff';
          ctx.lineWidth = 0.7;
          ctx.strokeRect(x + 0.35, y + 0.35, cellSize - 0.7, cellSize - 0.7);
        }
      }
    }

    // Active byte crosshair
    if (activeFocus) {
      const row = Math.floor(activeFocus.offset / 64);
      const col = activeFocus.offset % 64;
      const x = col * cellSize;
      const y = row * cellSize;
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 1.5;
      ctx.strokeRect(x - 0.5, y - 0.5, cellSize + 1, cellSize + 1);
    }
  }, [byteMaps, activeFocus]);

  // Compute Hex Rows (256 rows of 16 bytes)
  const hexRows = useMemo(() => {
    if (!inspection) return [];
    const rows: Array<{
      rowIndex: number;
      baseOffset: number;
      dominantRegion: PageRegionMap;
      slotTag: string | null;
      isAllFree: boolean;
    }> = [];

    for (let r = 0; r < PAGE_SIZE / 16; r++) {
      const base = r * 16;
      let isAllFree = true;
      let dominantRegion: PageRegionMap = 'free';
      let slotTag: string | null = null;

      for (let c = 0; c < 16; c++) {
        const off = base + c;
        const reg = byteMaps.byteRegion[off];
        if (reg !== 'free') {
          isAllFree = false;
          if (dominantRegion === 'free') {
            dominantRegion = reg;
          }
          if (!slotTag) {
            const tup = byteMaps.byteTuple[off];
            const slot = byteMaps.byteSlot[off];
            const ann = byteMaps.byteAnnotation[off];
            const si = ann?.slotIndex ?? tup?.slotIndex ?? slot?.slotIndex;
            if (si !== undefined) {
              slotTag = `${REGION_THEMES[reg].shortTag}#${si}`;
            } else {
              slotTag = REGION_THEMES[reg].shortTag;
            }
          }
        }
      }

      rows.push({
        rowIndex: r,
        baseOffset: base,
        dominantRegion,
        slotTag,
        isAllFree,
      });
    }
    return rows;
  }, [inspection, byteMaps]);

  const visibleHexRows = useMemo(() => {
    if (!collapseFreeRows) return hexRows;
    return hexRows.filter((row, idx) => {
      if (!row.isAllFree) return true;
      // Keep boundary free rows adjacent to data for context
      const prevNonFree = idx > 0 && !hexRows[idx - 1].isAllFree;
      const nextNonFree = idx < hexRows.length - 1 && !hexRows[idx + 1].isAllFree;
      return prevNonFree || nextNonFree;
    });
  }, [hexRows, collapseFreeRows]);

  // Buffer Pool derived metrics
  const poolTelemetry = useMemo(() => {
    if (!bufferPool) return null;
    const totalReq = bufferPool.cacheHits + bufferPool.diskReads;
    const hitPct =
      totalReq > 0
        ? (bufferPool.cacheHits / totalReq) * 100
        : bufferPool.hitRatio > 1
          ? bufferPool.hitRatio
          : bufferPool.hitRatio * 100;
    const totalPinCount = bufferPool.frames.reduce((acc, f) => acc + f.pinCount, 0);
    const pinnedFramesCount = bufferPool.frames.filter((f) => f.pinCount > 0).length;
    return {
      hitPct,
      totalPinCount,
      pinnedFramesCount,
    };
  }, [bufferPool]);

  // Determine sensible default target byte for CRC32 corruption test
  const corruptTestTargetOffset = useMemo(() => {
    if (!inspection) return 24;
    if (pinnedOffset !== null) return pinnedOffset;
    if (inspection.tuples.length > 0) {
      const t = inspection.tuples[0];
      return Math.min(PAGE_SIZE - 1, t.offset + Math.min(12, Math.max(0, t.length - 1)));
    }
    if (inspection.freeSpaceUpper < PAGE_SIZE) {
      return inspection.freeSpaceUpper;
    }
    return PAGE_HEADER_SIZE;
  }, [inspection, pinnedOffset]);

  const slotCounts = useMemo(() => {
    if (!inspection) return { live: 0, dead: 0, free: 0 };
    let live = 0;
    let dead = 0;
    let free = 0;
    for (const s of inspection.slots) {
      if (s.status === 'live') live++;
      else if (s.status === 'dead') dead++;
      else free++;
    }
    return { live, dead, free };
  }, [inspection]);

  return (
    <div className="flex flex-col gap-4 rounded-xl border border-slate-800 bg-slate-950 p-4 text-slate-200 shadow-2xl">
      {/* Top Bar: Page Selector Pills & Hardware Actions */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800/80 pb-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1.5 pr-2 font-mono text-xs font-semibold text-cyan-400">
            <HardDrive className="h-4 w-4" />
            <span>4KB SLOTTED PAGES</span>
          </div>

          {pageIds.length === 0 ? (
            <span className="font-mono text-xs text-slate-500">No pages allocated</span>
          ) : (
            <div className="flex flex-wrap items-center gap-1.5">
              {pageIds.map((pid) => {
                const isSelected = pid === selectedPageId;
                const frame = frameByPageId.get(pid);
                const pageType =
                  frame?.pageType ??
                  (inspection?.pageId === pid ? inspection.pageType : undefined);
                const typeBadge = getPageTypeBadge(pageType);
                const isDirty = frame?.isDirty ?? false;

                return (
                  <button
                    key={pid}
                    type="button"
                    onClick={() => onSelectPage(pid)}
                    className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 font-mono text-xs transition-all ${
                      isSelected
                        ? 'border-cyan-400/70 bg-cyan-500/15 text-cyan-200 shadow-glow-cyan'
                        : 'border-slate-800 bg-slate-900/80 text-slate-400 hover:border-slate-700 hover:text-slate-200'
                    }`}
                  >
                    <span className="font-semibold">#{pid}</span>
                    <span
                      className={`rounded border px-1 py-0 text-[9px] leading-tight ${typeBadge.className}`}
                    >
                      {typeBadge.label}
                    </span>
                    {isDirty && (
                      <span
                        title="Dirty Page in Buffer Pool"
                        className="h-1.5 w-1.5 rounded-full bg-amber-400 shadow-[0_0_6px_#fbbf24]"
                      />
                    )}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* Action Buttons */}
        <div className="flex flex-wrap items-center gap-2 font-mono text-xs">
          <button
            type="button"
            onClick={() => onFlushAll?.()}
            disabled={!onFlushAll || !bufferPool || bufferPool.dirtyCount === 0}
            className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-3 py-1.5 text-emerald-300 transition hover:bg-emerald-500/20 disabled:cursor-not-allowed disabled:opacity-40"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            <span>Flush Dirty Pages</span>
            {bufferPool && bufferPool.dirtyCount > 0 && (
              <span className="rounded bg-emerald-500/25 px-1.5 py-0.2 text-[10px] text-emerald-200">
                {bufferPool.dirtyCount}
              </span>
            )}
          </button>

          {onCorruptByteTest && (
            <button
              type="button"
              onClick={() =>
                inspection && onCorruptByteTest(inspection.pageId, corruptTestTargetOffset)
              }
              disabled={!inspection}
              title={`Flip 1 bit at offset ${formatHexOffset(corruptTestTargetOffset)} to verify IEEE CRC32 page integrity`}
              className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/50 bg-rose-500/10 px-3 py-1.5 text-rose-300 transition hover:bg-rose-500/20 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Zap className="h-3.5 w-3.5" />
              <span>Flip 1 Byte (CRC32 Test)</span>
            </button>
          )}
        </div>
      </div>

      {/* Section 1: 24-Byte Header Telemetry Cards */}
      {inspection ? (
        <>
          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4 lg:grid-cols-7">
            <div className="rounded-lg border border-slate-800 bg-slate-900/75 p-2.5 font-mono">
              <div className="text-[10px] uppercase tracking-wider text-slate-500">Page ID</div>
              <div className="mt-1 flex items-center justify-between gap-1">
                <span className="text-base font-bold text-cyan-300">#{inspection.pageId}</span>
                <span
                  className={`rounded border px-1.5 py-0.5 text-[9px] ${
                    getPageTypeBadge(inspection.pageType).className
                  }`}
                >
                  {getPageTypeBadge(inspection.pageType).label}
                </span>
              </div>
              {inspection.relationName && (
                <div className="mt-0.5 truncate text-[10px] text-slate-400">
                  rel: {inspection.relationName}
                </div>
              )}
            </div>

            <div className="rounded-lg border border-slate-800 bg-slate-900/75 p-2.5 font-mono">
              <div className="text-[10px] uppercase tracking-wider text-slate-500">Page LSN</div>
              <div className="mt-1 text-base font-bold text-violet-300">
                #{inspection.lsn}
              </div>
              <div className="mt-0.5 text-[10px] text-slate-500">
                0x{(inspection.lsn >>> 0).toString(16).toUpperCase().padStart(6, '0')}
              </div>
            </div>

            <div className="rounded-lg border border-slate-800 bg-slate-900/75 p-2.5 font-mono">
              <div className="text-[10px] uppercase tracking-wider text-slate-500">
                freeSpaceLower
              </div>
              <div className="mt-1 text-base font-bold text-amber-300">
                {inspection.freeSpaceLower} B
              </div>
              <div className="mt-0.5 text-[10px] text-slate-500">
                {formatHexOffset(inspection.freeSpaceLower)} (slots →)
              </div>
            </div>

            <div className="rounded-lg border border-slate-800 bg-slate-900/75 p-2.5 font-mono">
              <div className="text-[10px] uppercase tracking-wider text-slate-500">
                freeSpaceUpper
              </div>
              <div className="mt-1 text-base font-bold text-emerald-300">
                {inspection.freeSpaceUpper} B
              </div>
              <div className="mt-0.5 text-[10px] text-slate-500">
                {formatHexOffset(inspection.freeSpaceUpper)} (← tuples)
              </div>
            </div>

            <div className="rounded-lg border border-slate-800 bg-slate-900/75 p-2.5 font-mono">
              <div className="text-[10px] uppercase tracking-wider text-slate-500">freeBytes</div>
              <div className="mt-1 text-base font-bold text-slate-100">
                {inspection.freeBytes} B
              </div>
              <div className="mt-0.5 text-[10px] text-slate-500">
                {(((PAGE_SIZE - inspection.freeBytes) / PAGE_SIZE) * 100).toFixed(1)}% allocated
              </div>
            </div>

            <div className="rounded-lg border border-slate-800 bg-slate-900/75 p-2.5 font-mono">
              <div className="text-[10px] uppercase tracking-wider text-slate-500">slotCount</div>
              <div className="mt-1 text-base font-bold text-slate-100">
                {inspection.slotCount}
              </div>
              <div className="mt-0.5 text-[10px] text-slate-400">
                <span className="text-emerald-400">{slotCounts.live}L</span> /{' '}
                <span className="text-rose-400">{slotCounts.dead}D</span> /{' '}
                <span className="text-slate-500">{slotCounts.free}F</span>
              </div>
            </div>

            <div
              className={`rounded-lg border p-2.5 font-mono ${
                inspection.checksumValid
                  ? 'border-emerald-500/40 bg-emerald-500/10'
                  : 'border-rose-500/60 bg-rose-500/15 shadow-glow-rose'
              }`}
            >
              <div className="flex items-center justify-between text-[10px] uppercase tracking-wider">
                <span className="text-slate-400">checksumCRC32</span>
                {inspection.checksumValid ? (
                  <span className="inline-flex items-center gap-1 rounded bg-emerald-500/20 px-1.5 py-0.5 text-[9px] font-bold text-emerald-300">
                    <ShieldCheck className="h-3 w-3" />
                    VALID
                  </span>
                ) : (
                  <span className="inline-flex animate-pulse items-center gap-1 rounded bg-rose-500/30 px-1.5 py-0.5 text-[9px] font-bold text-rose-200">
                    <ShieldAlert className="h-3 w-3" />
                    CORRUPT
                  </span>
                )}
              </div>
              <div
                className={`mt-1 text-sm font-bold ${
                  inspection.checksumValid ? 'text-emerald-300' : 'text-rose-300'
                }`}
              >
                0x{(inspection.checksumCRC32 >>> 0).toString(16).toUpperCase().padStart(8, '0')}
              </div>
              <div className="mt-0.5 text-[10px] text-slate-400">
                {inspection.checksumValid ? 'IEEE-802.3 verified' : 'Checksum mismatch!'}
              </div>
            </div>
          </div>

          {/* Section 2: Proportional 4,096-Byte Memory Map Strip */}
          <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-3">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2 font-mono text-xs">
              <span className="font-semibold text-slate-200">
                4,096-BYTE SLOTTED PAGE MEMORY MAP (0x0000 → 0x0FFF)
              </span>
              <div className="flex flex-wrap items-center gap-3 text-[10px]">
                {(Object.keys(REGION_THEMES) as PageRegionMap[]).map((reg) => (
                  <span key={reg} className="inline-flex items-center gap-1.5 text-slate-300">
                    <span
                      className={`inline-block h-2.5 w-2.5 rounded-sm border ${REGION_THEMES[reg].stripClass}`}
                    />
                    {REGION_THEMES[reg].label}
                  </span>
                ))}
              </div>
            </div>

            <div className="flex h-9 w-full overflow-hidden rounded-lg border border-slate-800 bg-slate-950 p-0.5">
              {byteMaps.segments.map((seg) => {
                const len = seg.endOffset - seg.startOffset;
                const pct = (len / PAGE_SIZE) * 100;
                const theme = REGION_THEMES[seg.region];
                const isActive =
                  activeFocus !== null &&
                  activeFocus.offset >= seg.startOffset &&
                  activeFocus.offset < seg.endOffset;

                return (
                  <button
                    key={`${seg.startOffset}-${seg.endOffset}`}
                    type="button"
                    onMouseEnter={() => setHoveredOffset(seg.startOffset)}
                    onMouseLeave={() => setHoveredOffset(null)}
                    onClick={() => {
                      setPinnedOffset(seg.startOffset);
                      scrollHexToOffset(seg.startOffset);
                    }}
                    title={`${seg.label} [${seg.startOffset}..${seg.endOffset}) · ${len} B`}
                    style={{ width: `${pct}%`, minWidth: seg.region === 'free' ? '8px' : '5px' }}
                    className={`relative h-full border-r border-slate-950/70 transition-all last:border-r-0 ${
                      theme.stripClass
                    } ${isActive ? 'ring-2 ring-white brightness-125 z-10' : 'hover:brightness-110'}`}
                  />
                );
              })}
            </div>

            <div className="mt-1.5 flex items-center justify-between font-mono text-[10px] text-slate-500">
              <span>0x0000 · Header + Slots grow right → ({inspection.freeSpaceLower} B)</span>
              <span>Free Gap ({inspection.freeBytes} B)</span>
              <span>← Tuples grow left ({inspection.freeSpaceUpper} B) · 0x0FFF</span>
            </div>
          </div>

          {/* Section 3: 64x64 Byte Matrix + Interactive 16-Byte Hex Dump + Tuple X-Ray */}
          <div className="grid grid-cols-1 gap-4 xl:grid-cols-12">
            {/* Left: 64x64 Byte Pixel/Block Matrix & X-Ray Inspector */}
            <div className="flex flex-col gap-3 xl:col-span-4">
              <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-3">
                <div className="mb-2 flex items-center justify-between font-mono text-xs">
                  <span className="font-semibold text-cyan-300">64×64 BYTE MATRIX (4,096 B)</span>
                  <span className="text-[10px] text-slate-500">Click byte to jump</span>
                </div>

                <div className="flex justify-center">
                  <div className="relative rounded-lg border border-slate-800 bg-slate-950 p-2">
                    <canvas
                      ref={matrixCanvasRef}
                      onMouseMove={(e) => {
                        const rect = e.currentTarget.getBoundingClientRect();
                        const col = Math.max(
                          0,
                          Math.min(63, Math.floor(((e.clientX - rect.left) / rect.width) * 64))
                        );
                        const row = Math.max(
                          0,
                          Math.min(63, Math.floor(((e.clientY - rect.top) / rect.height) * 64))
                        );
                        setHoveredOffset(row * 64 + col);
                      }}
                      onMouseLeave={() => setHoveredOffset(null)}
                      onClick={(e) => {
                        const rect = e.currentTarget.getBoundingClientRect();
                        const col = Math.max(
                          0,
                          Math.min(63, Math.floor(((e.clientX - rect.left) / rect.width) * 64))
                        );
                        const row = Math.max(
                          0,
                          Math.min(63, Math.floor(((e.clientY - rect.top) / rect.height) * 64))
                        );
                        const off = row * 64 + col;
                        setPinnedOffset(off);
                        scrollHexToOffset(off);
                      }}
                      className="h-[256px] w-[256px] cursor-crosshair block"
                    />
                    <div className="mt-1.5 flex justify-between font-mono text-[9px] text-slate-500">
                      <span>0x000</span>
                      <span>0x400</span>
                      <span>0x800</span>
                      <span>0xC00</span>
                      <span>0xFFF</span>
                    </div>
                  </div>
                </div>
              </div>

              {/* Active Byte / Tuple / Slot X-Ray Metadata Card */}
              <div className="flex-1 rounded-xl border border-slate-800 bg-slate-900/75 p-3 font-mono text-xs">
                <div className="mb-2 flex items-center justify-between border-b border-slate-800 pb-1.5">
                  <span className="font-semibold text-slate-200">BYTE & TUPLE X-RAY</span>
                  {activeFocus ? (
                    <span
                      className={`rounded border px-1.5 py-0.5 text-[10px] ${
                        REGION_THEMES[activeFocus.region].badgeClass
                      }`}
                    >
                      {REGION_THEMES[activeFocus.region].shortTag}
                    </span>
                  ) : (
                    <span className="text-[10px] text-slate-500">HOVER OR CLICK BYTE</span>
                  )}
                </div>

                {activeFocus ? (
                  <div className="space-y-2 text-[11px]">
                    <div className="grid grid-cols-2 gap-2 rounded-lg border border-slate-800/80 bg-slate-950/70 p-2">
                      <div>
                        <span className="text-slate-500">Offset: </span>
                        <span className="text-cyan-300 font-semibold">
                          {formatHexOffset(activeFocus.offset)} ({activeFocus.offset})
                        </span>
                      </div>
                      <div>
                        <span className="text-slate-500">Value: </span>
                        <span className="text-slate-100">
                          0x{formatHexByte(activeFocus.rawByte)} ({activeFocus.rawByte})
                        </span>
                      </div>
                      <div className="col-span-2">
                        <span className="text-slate-500">Binary: </span>
                        <span className="text-slate-300">
                          0b{(activeFocus.rawByte & 0xff).toString(2).padStart(8, '0')}
                        </span>
                        <span className="ml-2 text-slate-500">
                          ASCII: &apos;{formatAsciiChar(activeFocus.rawByte)}&apos;
                        </span>
                      </div>
                    </div>

                    {activeFocus.headerField && (
                      <div className="rounded-lg border border-cyan-500/30 bg-cyan-500/10 p-2 text-cyan-200">
                        Header Field: <span className="font-semibold">{activeFocus.headerField}</span>
                      </div>
                    )}

                    {activeFocus.linkedSlot && (
                      <div className="rounded-lg border border-amber-400/30 bg-amber-500/10 p-2 text-amber-200">
                        <div>
                          Slot #{activeFocus.linkedSlot.slotIndex} ·{' '}
                          <span className="uppercase font-semibold">
                            {activeFocus.linkedSlot.status}
                          </span>
                        </div>
                        <div className="text-[10px] text-amber-300/80">
                          ptr=[{activeFocus.linkedSlot.offset}..
                          {activeFocus.linkedSlot.offset + activeFocus.linkedSlot.length}) · len=
                          {activeFocus.linkedSlot.length} B
                        </div>
                      </div>
                    )}

                    {activeFocus.linkedTuple ? (
                      <div
                        className={`rounded-lg border p-2 ${
                          activeFocus.linkedTuple.status === 'dead'
                            ? 'border-rose-500/40 bg-rose-500/10 text-rose-200'
                            : 'border-emerald-500/40 bg-emerald-500/10 text-emerald-200'
                        }`}
                      >
                        <div className="flex items-center justify-between font-semibold">
                          <span>
                            ctid=({activeFocus.linkedTuple.ctid.pageId},{' '}
                            {activeFocus.linkedTuple.ctid.slotIndex})
                          </span>
                          <span className="uppercase">{activeFocus.linkedTuple.status}</span>
                        </div>
                        <div className="mt-1 flex gap-3 text-[10px]">
                          <span>xmin={activeFocus.linkedTuple.xmin ?? '-'}</span>
                          <span>
                            xmax=
                            {activeFocus.linkedTuple.xmax !== null &&
                            activeFocus.linkedTuple.xmax !== undefined &&
                            activeFocus.linkedTuple.xmax !== 0
                              ? activeFocus.linkedTuple.xmax
                              : 'NULL'}
                          </span>
                          <span>len={activeFocus.linkedTuple.length} B</span>
                        </div>
                        {activeFocus.linkedTuple.preview && (
                          <div className="mt-1.5 break-all rounded bg-slate-950/80 p-1.5 text-[10px] text-slate-300">
                            {activeFocus.linkedTuple.preview}
                          </div>
                        )}
                      </div>
                    ) : (
                      activeFocus.annotation?.detail && (
                        <div className="rounded-lg border border-slate-800 bg-slate-950/70 p-2 text-[10px] text-slate-300">
                          {activeFocus.annotation.label}: {activeFocus.annotation.detail}
                        </div>
                      )
                    )}
                  </div>
                ) : (
                  <div className="flex h-32 flex-col items-center justify-center gap-1.5 text-center text-[11px] text-slate-500">
                    <Binary className="h-5 w-5 text-slate-600" />
                    <span>Move cursor over the 64×64 matrix, strip, or hex dump</span>
                    <span className="text-[10px] text-slate-600">
                      Inspects raw header fields, slot pointers & MVCC xmin/xmax tuples
                    </span>
                  </div>
                )}
              </div>
            </div>

            {/* Right: Interactive 16-Byte Hex Dump Viewer */}
            <div className="flex flex-col rounded-xl border border-slate-800 bg-slate-900/60 p-3 xl:col-span-8">
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2 font-mono text-xs">
                <div className="flex items-center gap-2">
                  <span className="font-semibold text-slate-200">
                    INTERACTIVE HEX DUMP (16 BYTES/ROW)
                  </span>
                  {pinnedOffset !== null && (
                    <span className="rounded border border-cyan-400/40 bg-cyan-500/10 px-1.5 py-0.5 text-[10px] text-cyan-300">
                      Pinned {formatHexOffset(pinnedOffset)}
                    </span>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
                  <button
                    type="button"
                    onClick={() => {
                      setPinnedOffset(0);
                      scrollHexToOffset(0);
                    }}
                    className="rounded border border-slate-700 bg-slate-950 px-2 py-0.5 text-cyan-300 hover:border-cyan-400/50"
                  >
                    Header (0x0000)
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setPinnedOffset(PAGE_HEADER_SIZE);
                      scrollHexToOffset(PAGE_HEADER_SIZE);
                    }}
                    className="rounded border border-slate-700 bg-slate-950 px-2 py-0.5 text-amber-300 hover:border-amber-400/50"
                  >
                    Slots (0x0018)
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const target =
                        inspection.freeSpaceUpper < PAGE_SIZE
                          ? inspection.freeSpaceUpper
                          : PAGE_SIZE - 16;
                      setPinnedOffset(target);
                      scrollHexToOffset(target);
                    }}
                    className="rounded border border-slate-700 bg-slate-950 px-2 py-0.5 text-emerald-300 hover:border-emerald-400/50"
                  >
                    Tuples ({formatHexOffset(Math.min(PAGE_SIZE - 16, inspection.freeSpaceUpper))})
                  </button>
                  <button
                    type="button"
                    onClick={() => setCollapseFreeRows((v) => !v)}
                    className={`rounded border px-2 py-0.5 transition ${
                      collapseFreeRows
                        ? 'border-cyan-400/50 bg-cyan-500/15 text-cyan-200'
                        : 'border-slate-700 bg-slate-950 text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {collapseFreeRows ? 'Show All 256 Rows' : 'Compact Free Gap'}
                  </button>
                </div>
              </div>

              {/* Column Header */}
              <div className="grid grid-cols-[62px_1fr_144px_72px] items-center gap-2 border-b border-slate-800 bg-slate-950/90 px-2.5 py-1.5 font-mono text-[10px] text-slate-500">
                <span>OFFSET</span>
                <span>00 01 02 03 04 05 06 07 · 08 09 0A 0B 0C 0D 0E 0F</span>
                <span>ASCII</span>
                <span className="text-right">REGION</span>
              </div>

              {/* Scrollable Hex Rows */}
              <div
                ref={hexScrollRef}
                className="h-[378px] overflow-y-auto rounded-b-lg bg-slate-950/95 font-mono text-[11px]"
              >
                {visibleHexRows.map((row) => {
                  const rowTheme = REGION_THEMES[row.dominantRegion];
                  return (
                    <div
                      key={row.rowIndex}
                      ref={(el) => {
                        if (el) hexRowRefs.current.set(row.rowIndex, el);
                        else hexRowRefs.current.delete(row.rowIndex);
                      }}
                      className="grid grid-cols-[62px_1fr_144px_72px] items-center gap-2 border-b border-slate-900/70 px-2.5 py-0.5 hover:bg-slate-900/60"
                    >
                      <span className="text-[10px] text-slate-500">
                        {formatHexOffset(row.baseOffset)}
                      </span>

                      {/* 16 Hex Bytes */}
                      <div className="flex flex-wrap items-center gap-x-0.5">
                        {Array.from({ length: 16 }, (_, col) => {
                          const offset = row.baseOffset + col;
                          const b = inspection.bytes[offset] ?? 0;
                          const reg = byteMaps.byteRegion[offset];
                          const theme = REGION_THEMES[reg];
                          const ann = byteMaps.byteAnnotation[offset];
                          const tup = byteMaps.byteTuple[offset];
                          const slot = byteMaps.byteSlot[offset];
                          const offSlot = ann?.slotIndex ?? tup?.slotIndex ?? slot?.slotIndex;

                          const isExactFocus = activeFocus?.offset === offset;
                          const isRegionFocus =
                            activeFocus !== null &&
                            ((activeFocus.slotIndex !== undefined &&
                              offSlot === activeFocus.slotIndex) ||
                              (activeFocus.region === 'header' && reg === 'header'));

                          return (
                            <React.Fragment key={col}>
                              {col === 8 && <span className="w-1.5" />}
                              <span
                                onMouseEnter={() => setHoveredOffset(offset)}
                                onMouseLeave={() => setHoveredOffset(null)}
                                onClick={() => setPinnedOffset(offset)}
                                className={`cursor-pointer rounded-[2px] px-[2px] leading-5 transition-colors ${
                                  theme.hexBg
                                } ${theme.hexText} ${
                                  isExactFocus
                                    ? 'ring-1 ring-white bg-white/20 text-white font-bold'
                                    : isRegionFocus
                                      ? 'brightness-125 underline decoration-white/60'
                                      : ''
                                }`}
                              >
                                {formatHexByte(b)}
                              </span>
                            </React.Fragment>
                          );
                        })}
                      </div>

                      {/* 16 ASCII Chars */}
                      <div className="flex items-center tracking-tight">
                        {Array.from({ length: 16 }, (_, col) => {
                          const offset = row.baseOffset + col;
                          const b = inspection.bytes[offset] ?? 0;
                          const reg = byteMaps.byteRegion[offset];
                          const theme = REGION_THEMES[reg];
                          const isExactFocus = activeFocus?.offset === offset;
                          return (
                            <span
                              key={col}
                              onMouseEnter={() => setHoveredOffset(offset)}
                              onMouseLeave={() => setHoveredOffset(null)}
                              onClick={() => setPinnedOffset(offset)}
                              className={`cursor-pointer w-[8.5px] text-center ${
                                theme.asciiText
                              } ${isExactFocus ? 'bg-white/25 text-white font-bold' : ''}`}
                            >
                              {formatAsciiChar(b)}
                            </span>
                          );
                        })}
                      </div>

                      <span
                        className={`text-right text-[9px] font-semibold ${
                          row.isAllFree ? 'text-slate-600' : rowTheme.hexText
                        }`}
                      >
                        {row.slotTag ?? rowTheme.shortTag}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        </>
      ) : (
        <div className="flex h-48 flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-slate-800 bg-slate-900/30 font-mono text-xs text-slate-500">
          <Database className="h-7 w-7 text-slate-700" />
          <span>SELECT A 4KB PAGE ABOVE TO INSPECT BINARY LAYOUT & CRC32 HEADER</span>
        </div>
      )}

      {/* Section 4: Buffer Pool LRU-K Telemetry Strip & Frame Table */}
      <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-3">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 font-mono text-xs font-semibold text-slate-200">
            <Cpu className="h-4 w-4 text-violet-400" />
            <span>BUFFER POOL (LRU-K / CLOCK) TELEMETRY</span>
          </div>
          {bufferPool && (
            <span className="font-mono text-[11px] text-slate-400">
              Frames Resident: {bufferPool.frameCount} / {bufferPool.poolCapacity}
              {bufferPool.clockHand !== undefined ? ` · Clock Hand: #${bufferPool.clockHand}` : ''}
            </span>
          )}
        </div>

        {bufferPool && poolTelemetry ? (
          <>
            <div className="mb-3 grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
              <div className="rounded-lg border border-slate-800 bg-slate-950/90 p-2 font-mono">
                <div className="text-[10px] text-slate-500">HIT RATIO</div>
                <div className="mt-0.5 text-sm font-bold text-emerald-300">
                  {poolTelemetry.hitPct.toFixed(1)}%
                </div>
                <div className="mt-1 h-1 w-full overflow-hidden rounded-full bg-slate-800">
                  <div
                    className="h-full bg-emerald-400"
                    style={{ width: `${Math.min(100, Math.max(0, poolTelemetry.hitPct))}%` }}
                  />
                </div>
              </div>

              <div className="rounded-lg border border-slate-800 bg-slate-950/90 p-2 font-mono">
                <div className="text-[10px] text-slate-500">CACHE HITS</div>
                <div className="mt-0.5 text-sm font-bold text-cyan-300">
                  {bufferPool.cacheHits}
                </div>
              </div>

              <div className="rounded-lg border border-slate-800 bg-slate-950/90 p-2 font-mono">
                <div className="text-[10px] text-slate-500">DISK READS</div>
                <div className="mt-0.5 text-sm font-bold text-violet-300">
                  {bufferPool.diskReads}
                  {bufferPool.diskWrites !== undefined ? (
                    <span className="ml-1.5 text-[10px] font-normal text-slate-500">
                      ({bufferPool.diskWrites}W)
                    </span>
                  ) : null}
                </div>
              </div>

              <div className="rounded-lg border border-slate-800 bg-slate-950/90 p-2 font-mono">
                <div className="text-[10px] text-slate-500">EVICTIONS</div>
                <div className="mt-0.5 text-sm font-bold text-rose-300">
                  {bufferPool.evictions}
                </div>
              </div>

              <div className="rounded-lg border border-slate-800 bg-slate-950/90 p-2 font-mono">
                <div className="text-[10px] text-slate-500">DIRTY COUNT</div>
                <div
                  className={`mt-0.5 text-sm font-bold ${
                    bufferPool.dirtyCount > 0 ? 'text-amber-300' : 'text-slate-300'
                  }`}
                >
                  {bufferPool.dirtyCount}
                </div>
              </div>

              <div className="rounded-lg border border-slate-800 bg-slate-950/90 p-2 font-mono">
                <div className="text-[10px] text-slate-500">PIN COUNT</div>
                <div className="mt-0.5 text-sm font-bold text-slate-200">
                  {poolTelemetry.totalPinCount}{' '}
                  <span className="text-[10px] font-normal text-slate-500">
                    ({poolTelemetry.pinnedFramesCount} frm)
                  </span>
                </div>
              </div>
            </div>

            {/* Frame State Table */}
            <div className="max-h-[210px] overflow-auto rounded-lg border border-slate-800 bg-slate-950/90">
              <table className="w-full text-left font-mono text-[11px]">
                <thead className="sticky top-0 border-b border-slate-800 bg-slate-900 text-[10px] uppercase text-slate-400">
                  <tr>
                    <th className="px-2.5 py-1.5">Frame</th>
                    <th className="px-2.5 py-1.5">Page ID</th>
                    <th className="px-2.5 py-1.5">Type / Relation</th>
                    <th className="px-2.5 py-1.5">Pin</th>
                    <th className="px-2.5 py-1.5">State</th>
                    <th className="px-2.5 py-1.5">Ref Bit</th>
                    <th className="px-2.5 py-1.5">Last Tick</th>
                    <th className="px-2.5 py-1.5">Page LSN</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-900">
                  {bufferPool.frames.length === 0 ? (
                    <tr>
                      <td colSpan={8} className="px-3 py-4 text-center text-slate-500">
                        Buffer pool frames empty
                      </td>
                    </tr>
                  ) : (
                    bufferPool.frames.map((frame) => {
                      const isCurrent =
                        frame.pageId !== null && frame.pageId === selectedPageId;
                      const badge = getPageTypeBadge(frame.pageType);
                      return (
                        <tr
                          key={frame.frameId}
                          onClick={() => {
                            if (frame.pageId !== null) onSelectPage(frame.pageId);
                          }}
                          className={`transition-colors ${
                            frame.pageId !== null ? 'cursor-pointer hover:bg-slate-900/80' : ''
                          } ${isCurrent ? 'bg-cyan-500/10' : ''}`}
                        >
                          <td className="px-2.5 py-1.5 text-slate-400">F{frame.frameId}</td>
                          <td className="px-2.5 py-1.5 font-semibold">
                            {frame.pageId !== null ? (
                              <span className={isCurrent ? 'text-cyan-300' : 'text-slate-200'}>
                                #{frame.pageId}
                              </span>
                            ) : (
                              <span className="text-slate-600">EMPTY</span>
                            )}
                          </td>
                          <td className="px-2.5 py-1.5">
                            {frame.pageId !== null ? (
                              <span className="inline-flex items-center gap-1.5">
                                <span
                                  className={`rounded border px-1 py-0 text-[9px] ${badge.className}`}
                                >
                                  {badge.label}
                                </span>
                                {frame.relationName && (
                                  <span className="text-slate-400">{frame.relationName}</span>
                                )}
                              </span>
                            ) : (
                              <span className="text-slate-600">-</span>
                            )}
                          </td>
                          <td className="px-2.5 py-1.5">
                            <span
                              className={
                                frame.pinCount > 0 ? 'font-bold text-cyan-300' : 'text-slate-500'
                              }
                            >
                              {frame.pinCount}
                            </span>
                          </td>
                          <td className="px-2.5 py-1.5">
                            {frame.pageId === null ? (
                              <span className="text-slate-600">-</span>
                            ) : frame.isDirty ? (
                              <span className="inline-flex items-center gap-1 rounded border border-amber-400/40 bg-amber-500/15 px-1.5 py-0.5 text-[9px] font-semibold text-amber-300">
                                <AlertTriangle className="h-2.5 w-2.5" />
                                DIRTY
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1 rounded border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 text-[9px] text-emerald-300">
                                <CheckCircle2 className="h-2.5 w-2.5" />
                                CLEAN
                              </span>
                            )}
                          </td>
                          <td className="px-2.5 py-1.5 text-slate-300">
                            {frame.refBit ? '1' : '0'}
                          </td>
                          <td className="px-2.5 py-1.5 text-slate-400">
                            {frame.lastAccessTick}
                          </td>
                          <td className="px-2.5 py-1.5 text-violet-300">#{frame.lsn}</td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </>
        ) : (
          <div className="rounded-lg border border-dashed border-slate-800 bg-slate-950/60 p-4 text-center font-mono text-xs text-slate-500">
            Buffer Pool telemetry unavailable
          </div>
        )}
      </div>
    </div>
  );
}

export default SlottedPageInspector;
