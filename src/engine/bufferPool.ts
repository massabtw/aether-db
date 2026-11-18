/**
 * Virtual Disk & LRU-K (K=2) Buffer Pool Manager
 *
 * Manages persistent 4096-byte page storage in VirtualDisk and an in-memory
 * BufferPoolManager with LRU-K (K=2) eviction, pin counting, dirty-page
 * tracking, flush control, and simulated power-loss RAM volatility.
 */

import { inspectPageHexAndMap, SlottedPage } from './slottedPage';
import {
  type BufferFrameMeta,
  type BufferPoolMetrics,
  PAGE_SIZE,
  type PageInspectionReport,
  PageType,
} from './types';

/** JSON-serializable snapshot of all pages persisted on VirtualDisk. */
export interface VirtualDiskSnapshot {
  nextPageId: number;
  pages: Array<{ pageId: number; bytes: number[] }>;
}

/**
 * Simulated non-volatile block device storing raw 4096-byte slotted pages.
 */
export class VirtualDisk {
  private pages: Map<number, Uint8Array> = new Map();
  private nextPageId = 1;

  /** Reads a 4096-byte page copy from disk. Throws if pageId does not exist. */
  readPage(pageId: number): Uint8Array {
    const stored = this.pages.get(pageId);
    if (!stored) {
      throw new Error(`VirtualDisk: page ${pageId} does not exist`);
    }
    return new Uint8Array(stored);
  }

  /** Writes a 4096-byte page buffer to disk. */
  writePage(pageId: number, bytes: Uint8Array): void {
    if (bytes.byteLength !== PAGE_SIZE) {
      throw new RangeError(
        `VirtualDisk.writePage expects ${PAGE_SIZE} bytes, received ${bytes.byteLength}`,
      );
    }
    this.pages.set(pageId, new Uint8Array(bytes));
    if (pageId >= this.nextPageId) {
      this.nextPageId = pageId + 1;
    }
  }

  /** Allocates a fresh page ID, initializes a valid 4KB SlottedPage on disk, and returns pageId. */
  allocatePage(pageType: PageType = PageType.Heap): number {
    const pageId = this.nextPageId++;
    const page = new SlottedPage(pageId, pageType);
    this.pages.set(pageId, page.serialize());
    return pageId;
  }

  hasPage(pageId: number): boolean {
    return this.pages.has(pageId);
  }

  listPageIds(): number[] {
    return Array.from(this.pages.keys()).sort((a, b) => a - b);
  }

  getNextPageId(): number {
    return this.nextPageId;
  }

  exportSnapshot(): VirtualDiskSnapshot {
    const pageIds = this.listPageIds();
    return {
      nextPageId: this.nextPageId,
      pages: pageIds.map((pageId) => ({
        pageId,
        bytes: Array.from(this.pages.get(pageId)!),
      })),
    };
  }

  importSnapshot(
    snapshot:
      | VirtualDiskSnapshot
      | { nextPageId: number; pages: Record<string, number[] | Uint8Array> },
  ): void {
    this.pages.clear();
    let maxSeenPageId = 0;

    if (Array.isArray(snapshot.pages)) {
      for (const entry of snapshot.pages) {
        const bytes = new Uint8Array(entry.bytes);
        if (bytes.byteLength !== PAGE_SIZE) {
          throw new RangeError(
            `VirtualDisk.importSnapshot page ${entry.pageId} has invalid size ${bytes.byteLength}`,
          );
        }
        this.pages.set(entry.pageId, bytes);
        if (entry.pageId > maxSeenPageId) {
          maxSeenPageId = entry.pageId;
        }
      }
    } else {
      for (const [rawId, rawBytes] of Object.entries(snapshot.pages)) {
        const pageId = Number(rawId);
        const bytes = rawBytes instanceof Uint8Array ? new Uint8Array(rawBytes) : new Uint8Array(rawBytes);
        if (bytes.byteLength !== PAGE_SIZE) {
          throw new RangeError(
            `VirtualDisk.importSnapshot page ${pageId} has invalid size ${bytes.byteLength}`,
          );
        }
        this.pages.set(pageId, bytes);
        if (pageId > maxSeenPageId) {
          maxSeenPageId = pageId;
        }
      }
    }

    this.nextPageId = Math.max(snapshot.nextPageId ?? 1, maxSeenPageId + 1, 1);
  }
}

interface InternalFrame {
  frameId: number;
  pageId: number | null;
  page: SlottedPage | null;
  pinCount: number;
  isDirty: boolean;
  refBit: boolean;
  lastAccessTick: number;
  accessHistory: number[];
  relationName?: string;
}

/**
 * In-memory Buffer Pool Manager implementing LRU-K (default K=2) replacement.
 */
export class BufferPoolManager {
  readonly disk: VirtualDisk;
  readonly capacity: number;
  readonly k: number;

  private frames: InternalFrame[];
  private pageTable: Map<number, number> = new Map();
  private knownRelations: Map<number, string> = new Map();

  private currentTick = 0;
  private cacheHits = 0;
  private diskReads = 0;
  private diskWrites = 0;
  private evictions = 0;

  constructor(disk: VirtualDisk, capacity = 48, k = 2) {
    if (!Number.isInteger(capacity) || capacity < 1) {
      throw new RangeError(`BufferPoolManager capacity must be >= 1, received ${capacity}`);
    }
    if (!Number.isInteger(k) || k < 1) {
      throw new RangeError(`BufferPoolManager K must be >= 1, received ${k}`);
    }
    this.disk = disk;
    this.capacity = capacity;
    this.k = k;
    this.frames = Array.from({ length: capacity }, (_, frameId) => ({
      frameId,
      pageId: null,
      page: null,
      pinCount: 0,
      isDirty: false,
      refBit: false,
      lastAccessTick: 0,
      accessHistory: [],
      relationName: undefined,
    }));
  }

  private recordAccess(frame: InternalFrame, tick: number): void {
    frame.accessHistory.push(tick);
    if (frame.accessHistory.length > this.k) {
      frame.accessHistory.shift();
    }
    frame.lastAccessTick = tick;
    frame.refBit = true;
  }

  /**
   * Selects an empty frame, or evicts an unpinned frame using LRU-K:
   * frames with < K recorded accesses have infinite backward K-distance
   * and are evicted first (tie-broken by oldest first access); otherwise the
   * frame with the smallest K-th most recent access tick is chosen.
   */
  private acquireFrame(): InternalFrame {
    const empty = this.frames.find((frame) => frame.pageId === null);
    if (empty) {
      return empty;
    }

    let victim: InternalFrame | null = null;
    for (const candidate of this.frames) {
      if (candidate.pinCount > 0 || candidate.pageId === null) {
        continue;
      }
      if (!victim) {
        victim = candidate;
        continue;
      }

      const candLessThanK = candidate.accessHistory.length < this.k;
      const vicLessThanK = victim.accessHistory.length < this.k;

      if (candLessThanK !== vicLessThanK) {
        if (candLessThanK) {
          victim = candidate;
        }
        continue;
      }

      // Both have < K accesses (tie-break by oldest first access) OR
      // both have K accesses (evict smallest K-th most recent access tick = index 0).
      const candKey = candidate.accessHistory[0] ?? 0;
      const vicKey = victim.accessHistory[0] ?? 0;
      if (candKey < vicKey) {
        victim = candidate;
      } else if (candKey === vicKey) {
        if (candidate.lastAccessTick < victim.lastAccessTick) {
          victim = candidate;
        } else if (
          candidate.lastAccessTick === victim.lastAccessTick &&
          candidate.frameId < victim.frameId
        ) {
          victim = candidate;
        }
      }
    }

    if (!victim || victim.pageId === null || !victim.page) {
      throw new Error('BufferPoolManager: all frames are pinned, cannot evict');
    }

    if (victim.isDirty) {
      this.disk.writePage(victim.pageId, victim.page.serialize());
      this.diskWrites++;
    }

    this.pageTable.delete(victim.pageId);
    this.evictions++;

    victim.pageId = null;
    victim.page = null;
    victim.pinCount = 0;
    victim.isDirty = false;
    victim.refBit = false;
    victim.lastAccessTick = 0;
    victim.accessHistory = [];
    victim.relationName = undefined;

    return victim;
  }

  /** Allocates a new page on VirtualDisk, pins it in RAM, and returns its SlottedPage. */
  newPage(pageType: PageType = PageType.Heap, relationName?: string): SlottedPage {
    const frame = this.acquireFrame();
    const pageId = this.disk.allocatePage(pageType);
    const page = SlottedPage.deserialize(this.disk.readPage(pageId));
    const tick = ++this.currentTick;

    frame.pageId = pageId;
    frame.page = page;
    frame.pinCount = 1;
    frame.isDirty = false;
    frame.accessHistory = [];
    frame.relationName = relationName;
    this.recordAccess(frame, tick);

    this.pageTable.set(pageId, frame.frameId);
    if (relationName !== undefined) {
      this.knownRelations.set(pageId, relationName);
    }

    return page;
  }

  /** Fetches a page into the buffer pool (from RAM on hit, or VirtualDisk on miss) and pins it. */
  fetchPage(pageId: number, relationName?: string): SlottedPage {
    const tick = ++this.currentTick;
    const existingFrameId = this.pageTable.get(pageId);
    if (existingFrameId !== undefined) {
      const frame = this.frames[existingFrameId];
      if (frame && frame.pageId === pageId && frame.page) {
        this.cacheHits++;
        frame.pinCount++;
        this.recordAccess(frame, tick);
        if (relationName !== undefined) {
          frame.relationName = relationName;
          this.knownRelations.set(pageId, relationName);
        }
        return frame.page;
      }
    }

    // Read from disk before evicting any frame so an invalid pageId never evicts live cache.
    const raw = this.disk.readPage(pageId);
    const page = SlottedPage.deserialize(raw);
    const frame = this.acquireFrame();

    this.diskReads++;
    const resolvedRelation = relationName ?? this.knownRelations.get(pageId);
    frame.pageId = pageId;
    frame.page = page;
    frame.pinCount = 1;
    frame.isDirty = false;
    frame.accessHistory = [];
    frame.relationName = resolvedRelation;
    this.recordAccess(frame, tick);

    this.pageTable.set(pageId, frame.frameId);
    if (resolvedRelation !== undefined) {
      this.knownRelations.set(pageId, resolvedRelation);
    }

    return page;
  }

  /** Marks a buffered page dirty and optionally updates its header LSN. */
  markDirty(pageId: number, lsn?: number): void {
    const frameId = this.pageTable.get(pageId);
    if (frameId === undefined) {
      throw new Error(`BufferPoolManager.markDirty: page ${pageId} is not in buffer pool`);
    }
    const frame = this.frames[frameId];
    if (!frame || frame.pageId !== pageId || !frame.page) {
      throw new Error(`BufferPoolManager.markDirty: frame mismatch for page ${pageId}`);
    }
    frame.isDirty = true;
    if (lsn !== undefined) {
      frame.page.setLsn(lsn);
    }
  }

  /** Decrements a page's pinCount and marks it dirty if isDirty is true. */
  unpinPage(pageId: number, isDirty: boolean): boolean {
    const frameId = this.pageTable.get(pageId);
    if (frameId === undefined) {
      return false;
    }
    const frame = this.frames[frameId];
    if (!frame || frame.pageId !== pageId) {
      return false;
    }
    if (isDirty) {
      frame.isDirty = true;
    }
    if (frame.pinCount > 0) {
      frame.pinCount--;
    }
    return true;
  }

  /** Flushes a single page from RAM to VirtualDisk, clearing its dirty flag. */
  flushPage(pageId: number): boolean {
    const frameId = this.pageTable.get(pageId);
    if (frameId === undefined) {
      return false;
    }
    const frame = this.frames[frameId];
    if (!frame || frame.pageId !== pageId || !frame.page) {
      return false;
    }
    this.disk.writePage(pageId, frame.page.serialize());
    this.diskWrites++;
    frame.isDirty = false;
    return true;
  }

  /** Flushes all dirty frames in RAM to VirtualDisk and returns the count flushed. */
  flushAll(): number {
    let flushed = 0;
    for (const frame of this.frames) {
      if (frame.pageId !== null && frame.page && frame.isDirty) {
        this.disk.writePage(frame.pageId, frame.page.serialize());
        this.diskWrites++;
        frame.isDirty = false;
        flushed++;
      }
    }
    return flushed;
  }

  /**
   * Simulates sudden power loss by dropping all dirty RAM frames WITHOUT writing
   * them to VirtualDisk. Returns the discarded dirty page IDs.
   */
  discardDirtyPages(): number[] {
    const discarded: number[] = [];
    for (const frame of this.frames) {
      if (frame.pageId === null) continue;
      if (frame.isDirty) {
        discarded.push(frame.pageId);
        this.pageTable.delete(frame.pageId);
        frame.pageId = null;
        frame.page = null;
        frame.pinCount = 0;
        frame.isDirty = false;
        frame.refBit = false;
        frame.lastAccessTick = 0;
        frame.accessHistory = [];
        frame.relationName = undefined;
      } else {
        // Clear any volatile transaction pins left by crashed tasks.
        frame.pinCount = 0;
      }
    }
    return discarded.sort((a, b) => a - b);
  }

  /** Clears all frames and resets buffer pool telemetry (leaves VirtualDisk untouched). */
  reset(): void {
    this.pageTable.clear();
    this.currentTick = 0;
    this.cacheHits = 0;
    this.diskReads = 0;
    this.diskWrites = 0;
    this.evictions = 0;
    for (const frame of this.frames) {
      frame.pageId = null;
      frame.page = null;
      frame.pinCount = 0;
      frame.isDirty = false;
      frame.refBit = false;
      frame.lastAccessTick = 0;
      frame.accessHistory = [];
      frame.relationName = undefined;
    }
  }

  /** Returns buffer pool metrics and per-frame status for the Internals Studio. */
  getMetrics(): BufferPoolMetrics {
    let frameCount = 0;
    let dirtyCount = 0;

    const frames: BufferFrameMeta[] = this.frames.map((frame) => {
      if (frame.pageId !== null) {
        frameCount++;
        if (frame.isDirty) {
          dirtyCount++;
        }
      }
      return {
        frameId: frame.frameId,
        pageId: frame.pageId,
        pageType: frame.page ? frame.page.getHeader().pageType : undefined,
        pinCount: frame.pinCount,
        isDirty: frame.isDirty,
        refBit: frame.refBit,
        lastAccessTick: frame.lastAccessTick,
        lsn: frame.page ? frame.page.getHeader().lsn : 0,
        relationName: frame.relationName,
      };
    });

    const totalLookups = this.cacheHits + this.diskReads;
    const hitRatio = totalLookups > 0 ? this.cacheHits / totalLookups : 0;

    return {
      poolCapacity: this.capacity,
      frameCount,
      cacheHits: this.cacheHits,
      diskReads: this.diskReads,
      diskWrites: this.diskWrites,
      dirtyCount,
      evictions: this.evictions,
      hitRatio,
      frames,
    };
  }

  /**
   * Non-intrusively inspects a page (preferring live RAM state if buffered,
   * otherwise reading directly from VirtualDisk) without altering pins or LRU ticks.
   */
  inspectPage(pageId: number, relationName?: string): PageInspectionReport | null {
    const resolvedRelation = relationName ?? this.knownRelations.get(pageId);
    const frameId = this.pageTable.get(pageId);
    if (frameId !== undefined) {
      const frame = this.frames[frameId];
      if (frame && frame.pageId === pageId && frame.page) {
        return frame.page.inspectHexAndMap(resolvedRelation ?? frame.relationName);
      }
    }

    if (!this.disk.hasPage(pageId)) {
      return null;
    }

    const bytes = this.disk.readPage(pageId);
    return inspectPageHexAndMap(bytes, resolvedRelation);
  }

  /** Returns sorted list of all page IDs known on VirtualDisk or buffered in RAM. */
  listKnownPageIds(): number[] {
    const ids = new Set<number>(this.disk.listPageIds());
    for (const pageId of this.pageTable.keys()) {
      ids.add(pageId);
    }
    return Array.from(ids).sort((a, b) => a - b);
  }
}
