/**
 * 4KB Binary Slotted Page Engine & IEEE CRC32 Integrity Layer
 *
 * Implements PostgreSQL-style 4096-byte slotted pages backed by Uint8Array + DataView
 * (little-endian):
 * - Bytes 0..23: Fixed 24-byte page header (pageId, lsn, freeSpaceLower,
 *   freeSpaceUpper, slotCount, pageType, flags, nextPageId, checksumCRC32)
 * - Bytes 24..freeSpaceLower: 8-byte slot directory entries growing forward
 * - Bytes freeSpaceUpper..4096: Variable-length MVCC tuples growing backward
 */

import {
  PAGE_HEADER_SIZE,
  PAGE_SIZE,
  type PageByteAnnotation,
  type PageHeaderInfo,
  type PageInspectionReport,
  type PageRegionMap,
  type PageTupleSummary,
  PageType,
  type SlotPointer,
  type SlotStatus,
  type SqlValue,
  type TupleRecord,
} from './types';

/** Byte width of a single slot directory entry. */
export const SLOT_ENTRY_SIZE = 8;

/** Byte width of a binary tuple header (xmin, xmax, payloadLen). */
export const TUPLE_HEADER_SIZE = 12;

const HEADER_PAGE_ID_OFFSET = 0;
const HEADER_LSN_OFFSET = 4;
const HEADER_FREE_LOWER_OFFSET = 8;
const HEADER_FREE_UPPER_OFFSET = 10;
const HEADER_SLOT_COUNT_OFFSET = 12;
const HEADER_PAGE_TYPE_OFFSET = 14;
const HEADER_FLAGS_OFFSET = 15;
const HEADER_NEXT_PAGE_OFFSET = 16;
const HEADER_CHECKSUM_OFFSET = 20;

const SLOT_STATUS_FREE = 0;
const SLOT_STATUS_LIVE = 1;
const SLOT_STATUS_DEAD = 2;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/** Precomputed standard IEEE 802.3 CRC32 lookup table (polynomial 0xEDB88320). */
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let bit = 0; bit < 8; bit++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

/**
 * Computes standard IEEE CRC32 over an arbitrary byte buffer.
 */
export function computeCRC32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function statusCodeToName(code: number): SlotStatus {
  if (code === SLOT_STATUS_LIVE) return 'live';
  if (code === SLOT_STATUS_DEAD) return 'dead';
  return 'free';
}

function encodeTupleBytes(record: {
  xmin: number;
  xmax: number | null;
  data: Record<string, SqlValue>;
}): Uint8Array {
  const json = JSON.stringify(record.data ?? {});
  const payload = textEncoder.encode(json);
  const out = new Uint8Array(TUPLE_HEADER_SIZE + payload.byteLength);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint32(0, record.xmin >>> 0, true);
  view.setUint32(4, (record.xmax ?? 0) >>> 0, true);
  view.setUint32(8, payload.byteLength >>> 0, true);
  out.set(payload, TUPLE_HEADER_SIZE);
  return out;
}

interface RawSlotEntry {
  slotIndex: number;
  offset: number;
  length: number;
  statusCode: number;
  flags: number;
  reserved: number;
}

/**
 * Fixed 4096-byte binary Slotted Page supporting MVCC tuple versions,
 * ARIES LSN tracking, CRC32 page verification, in-place dead-tuple marking,
 * and CTID-preserving VACUUM compaction.
 */
export class SlottedPage {
  readonly data: Uint8Array;
  private readonly view: DataView;

  constructor(
    pageId = 0,
    pageType: PageType = PageType.Heap,
    rawBytes?: Uint8Array,
  ) {
    if (rawBytes !== undefined) {
      if (rawBytes.byteLength !== PAGE_SIZE) {
        throw new RangeError(
          `SlottedPage expects ${PAGE_SIZE} bytes, received ${rawBytes.byteLength}`,
        );
      }
      this.data = new Uint8Array(PAGE_SIZE);
      this.data.set(rawBytes);
      this.view = new DataView(
        this.data.buffer,
        this.data.byteOffset,
        this.data.byteLength,
      );
      return;
    }

    this.data = new Uint8Array(PAGE_SIZE);
    this.view = new DataView(
      this.data.buffer,
      this.data.byteOffset,
      this.data.byteLength,
    );
    this.view.setUint32(HEADER_PAGE_ID_OFFSET, pageId >>> 0, true);
    this.view.setUint32(HEADER_LSN_OFFSET, 0, true);
    this.view.setUint16(HEADER_FREE_LOWER_OFFSET, PAGE_HEADER_SIZE, true);
    this.view.setUint16(HEADER_FREE_UPPER_OFFSET, PAGE_SIZE, true);
    this.view.setUint16(HEADER_SLOT_COUNT_OFFSET, 0, true);
    this.view.setUint8(HEADER_PAGE_TYPE_OFFSET, pageType);
    this.view.setUint8(HEADER_FLAGS_OFFSET, 0);
    this.view.setUint32(HEADER_NEXT_PAGE_OFFSET, 0, true);
    this.updateChecksum();
  }

  /** Reconstructs a SlottedPage from a serialized 4096-byte buffer without altering its contents. */
  static deserialize(bytes: Uint8Array): SlottedPage {
    if (bytes.byteLength !== PAGE_SIZE) {
      throw new RangeError(
        `SlottedPage.deserialize expects ${PAGE_SIZE} bytes, received ${bytes.byteLength}`,
      );
    }
    return new SlottedPage(undefined, undefined, bytes);
  }

  /** Computes IEEE CRC32 over the 4KB page with checksum bytes 20..23 treated as 0. */
  private computePageCRC32(): number {
    let crc = 0xffffffff;
    for (let i = 0; i < PAGE_SIZE; i++) {
      const byte = i >= HEADER_CHECKSUM_OFFSET && i < HEADER_CHECKSUM_OFFSET + 4 ? 0 : this.data[i];
      crc = CRC32_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  /** Updates the CRC32 field at bytes 20..23 and returns the new checksum. */
  updateChecksum(): number {
    const crc = this.computePageCRC32();
    this.view.setUint32(HEADER_CHECKSUM_OFFSET, crc, true);
    return crc;
  }

  /** Returns true iff stored checksum matches the 4KB page contents (sensitive to every byte). */
  verifyChecksum(): boolean {
    const stored = this.view.getUint32(HEADER_CHECKSUM_OFFSET, true);
    const computed = this.computePageCRC32();
    return (stored >>> 0) === (computed >>> 0);
  }

  /** Updates CRC32 and returns a cloned 4096-byte Uint8Array snapshot. */
  serialize(): Uint8Array {
    this.updateChecksum();
    return new Uint8Array(this.data);
  }

  /** Decodes the 24-byte page header. */
  getHeader(): PageHeaderInfo {
    return {
      pageId: this.view.getUint32(HEADER_PAGE_ID_OFFSET, true),
      lsn: this.view.getUint32(HEADER_LSN_OFFSET, true),
      freeSpaceLower: this.view.getUint16(HEADER_FREE_LOWER_OFFSET, true),
      freeSpaceUpper: this.view.getUint16(HEADER_FREE_UPPER_OFFSET, true),
      slotCount: this.view.getUint16(HEADER_SLOT_COUNT_OFFSET, true),
      pageType: this.view.getUint8(HEADER_PAGE_TYPE_OFFSET) as PageType,
      checksumCRC32: this.view.getUint32(HEADER_CHECKSUM_OFFSET, true),
    };
  }

  /** Sets the page LSN and refreshes the CRC32 checksum. */
  setLsn(lsn: number): void {
    this.view.setUint32(HEADER_LSN_OFFSET, lsn >>> 0, true);
    this.updateChecksum();
  }

  getFlags(): number {
    return this.view.getUint8(HEADER_FLAGS_OFFSET);
  }

  setFlags(flags: number): void {
    this.view.setUint8(HEADER_FLAGS_OFFSET, flags & 0xff);
    this.updateChecksum();
  }

  getNextPageId(): number {
    return this.view.getUint32(HEADER_NEXT_PAGE_OFFSET, true);
  }

  setNextPageId(nextPageId: number): void {
    this.view.setUint32(HEADER_NEXT_PAGE_OFFSET, nextPageId >>> 0, true);
    this.updateChecksum();
  }

  private readSlotRaw(slotIndex: number): RawSlotEntry {
    const base = PAGE_HEADER_SIZE + slotIndex * SLOT_ENTRY_SIZE;
    return {
      slotIndex,
      offset: this.view.getUint16(base, true),
      length: this.view.getUint16(base + 2, true),
      statusCode: this.view.getUint8(base + 4),
      flags: this.view.getUint8(base + 5),
      reserved: this.view.getUint16(base + 6, true),
    };
  }

  private writeSlotRaw(
    slotIndex: number,
    offset: number,
    length: number,
    statusCode: number,
    flags = 0,
    reserved = 0,
  ): void {
    const base = PAGE_HEADER_SIZE + slotIndex * SLOT_ENTRY_SIZE;
    this.view.setUint16(base, offset & 0xffff, true);
    this.view.setUint16(base + 2, length & 0xffff, true);
    this.view.setUint8(base + 4, statusCode & 0xff);
    this.view.setUint8(base + 5, flags & 0xff);
    this.view.setUint16(base + 6, reserved & 0xffff, true);
  }

  private findFirstFreeSlotIndex(): number {
    const slotCount = this.view.getUint16(HEADER_SLOT_COUNT_OFFSET, true);
    for (let i = 0; i < slotCount; i++) {
      if (this.view.getUint8(PAGE_HEADER_SIZE + i * SLOT_ENTRY_SIZE + 4) === SLOT_STATUS_FREE) {
        return i;
      }
    }
    return -1;
  }

  /**
   * Returns contiguous free bytes available for the next tuple insertion,
   * subtracting the 8-byte slot cost when no reusable free slot exists.
   */
  getFreeBytes(): number {
    const lower = this.view.getUint16(HEADER_FREE_LOWER_OFFSET, true);
    const upper = this.view.getUint16(HEADER_FREE_UPPER_OFFSET, true);
    const gap = Math.max(0, upper - lower);
    const slotCost = this.findFirstFreeSlotIndex() !== -1 ? 0 : SLOT_ENTRY_SIZE;
    return Math.max(0, gap - slotCost);
  }

  /**
   * Inserts a tuple into the first available free slot (or appends a new slot).
   * Returns the assigned slotIndex, or null if contiguous free space is insufficient.
   */
  insertTuple(
    record: { xmin: number; xmax: number | null; data: Record<string, SqlValue> },
    lsn?: number,
  ): number | null {
    const tupleBytes = encodeTupleBytes(record);
    const freeSlotIdx = this.findFirstFreeSlotIndex();
    const slotCount = this.view.getUint16(HEADER_SLOT_COUNT_OFFSET, true);
    const lower = this.view.getUint16(HEADER_FREE_LOWER_OFFSET, true);
    let upper = this.view.getUint16(HEADER_FREE_UPPER_OFFSET, true);

    const slotCost = freeSlotIdx !== -1 ? 0 : SLOT_ENTRY_SIZE;
    if (upper - lower < tupleBytes.byteLength + slotCost) {
      // Compact fragmented holes from prior slot deletions before failing.
      this.defragmentOccupiedTuples();
      upper = this.view.getUint16(HEADER_FREE_UPPER_OFFSET, true);
      if (upper - lower < tupleBytes.byteLength + slotCost) {
        this.updateChecksum();
        return null;
      }
    }

    const slotIndex = freeSlotIdx !== -1 ? freeSlotIdx : slotCount;
    const newUpper = upper - tupleBytes.byteLength;
    this.data.set(tupleBytes, newUpper);

    const statusCode =
      record.xmax !== null && record.xmax !== 0 ? SLOT_STATUS_DEAD : SLOT_STATUS_LIVE;
    this.writeSlotRaw(slotIndex, newUpper, tupleBytes.byteLength, statusCode);

    if (freeSlotIdx === -1) {
      this.view.setUint16(HEADER_SLOT_COUNT_OFFSET, slotCount + 1, true);
      this.view.setUint16(HEADER_FREE_LOWER_OFFSET, lower + SLOT_ENTRY_SIZE, true);
    }
    this.view.setUint16(HEADER_FREE_UPPER_OFFSET, newUpper, true);

    if (lsn !== undefined) {
      this.view.setUint32(HEADER_LSN_OFFSET, lsn >>> 0, true);
    }
    this.updateChecksum();
    return slotIndex;
  }

  /**
   * Idempotently inserts or overwrites a tuple at an exact slot index (for ARIES Redo).
   * Returns false if slotIndex is negative or insufficient space exists even after hole compaction.
   */
  insertTupleAtSlot(
    slotIndex: number,
    record: { xmin: number; xmax: number | null; data: Record<string, SqlValue> },
    lsn?: number,
  ): boolean {
    if (!Number.isInteger(slotIndex) || slotIndex < 0) {
      return false;
    }

    const tupleBytes = encodeTupleBytes(record);
    const statusCode =
      record.xmax !== null && record.xmax !== 0 ? SLOT_STATUS_DEAD : SLOT_STATUS_LIVE;
    const slotCount = this.view.getUint16(HEADER_SLOT_COUNT_OFFSET, true);
    const lower = this.view.getUint16(HEADER_FREE_LOWER_OFFSET, true);
    const upper = this.view.getUint16(HEADER_FREE_UPPER_OFFSET, true);

    // Ensure slot directory cannot collide with upper boundary even before compaction.
    if (slotIndex < slotCount) {
      const existing = this.readSlotRaw(slotIndex);
      if (
        existing.statusCode !== SLOT_STATUS_FREE &&
        existing.offset >= upper &&
        existing.offset + existing.length <= PAGE_SIZE
      ) {
        // Case 1: Tuple sits right at freeSpaceUpper; reclaim its space directly.
        if (existing.offset === upper) {
          const restoredUpper = upper + existing.length;
          if (restoredUpper - lower >= tupleBytes.byteLength) {
            this.data.fill(0, upper, restoredUpper);
            const newUpper = restoredUpper - tupleBytes.byteLength;
            this.data.set(tupleBytes, newUpper);
            this.writeSlotRaw(slotIndex, newUpper, tupleBytes.byteLength, statusCode);
            this.view.setUint16(HEADER_FREE_UPPER_OFFSET, newUpper, true);
            if (lsn !== undefined) {
              this.view.setUint32(HEADER_LSN_OFFSET, lsn >>> 0, true);
            }
            this.updateChecksum();
            return true;
          }
        }

        // Case 2: New binary representation fits inside existing slot span in-place.
        if (tupleBytes.byteLength <= existing.length) {
          this.data.set(tupleBytes, existing.offset);
          if (tupleBytes.byteLength < existing.length) {
            this.data.fill(
              0,
              existing.offset + tupleBytes.byteLength,
              existing.offset + existing.length,
            );
          }
          this.writeSlotRaw(slotIndex, existing.offset, tupleBytes.byteLength, statusCode);
          if (lsn !== undefined) {
            this.view.setUint32(HEADER_LSN_OFFSET, lsn >>> 0, true);
          }
          this.updateChecksum();
          return true;
        }

        // Case 3: Existing span too small; ensure total space after reclaiming old tuple + holes fits before mutating.
        let occupiedByOthers = 0;
        for (let i = 0; i < slotCount; i++) {
          if (i === slotIndex) continue;
          const other = this.readSlotRaw(i);
          if (
            other.statusCode !== SLOT_STATUS_FREE &&
            other.length > 0 &&
            other.offset >= lower &&
            other.offset + other.length <= PAGE_SIZE
          ) {
            occupiedByOthers += other.length;
          }
        }
        if (PAGE_SIZE - lower - occupiedByOthers < tupleBytes.byteLength) {
          return false;
        }

        this.data.fill(0, existing.offset, existing.offset + existing.length);
        this.writeSlotRaw(slotIndex, 0, 0, SLOT_STATUS_FREE);
      }

      // Check contiguous gap; if insufficient, defragment unreferenced holes first.
      if (this.view.getUint16(HEADER_FREE_UPPER_OFFSET, true) - lower < tupleBytes.byteLength) {
        this.defragmentOccupiedTuples();
      }

      const curUpper = this.view.getUint16(HEADER_FREE_UPPER_OFFSET, true);
      if (curUpper - lower < tupleBytes.byteLength) {
        return false;
      }

      const newUpper = curUpper - tupleBytes.byteLength;
      this.data.set(tupleBytes, newUpper);
      this.writeSlotRaw(slotIndex, newUpper, tupleBytes.byteLength, statusCode);
      this.view.setUint16(HEADER_FREE_UPPER_OFFSET, newUpper, true);
      if (lsn !== undefined) {
        this.view.setUint32(HEADER_LSN_OFFSET, lsn >>> 0, true);
      }
      this.updateChecksum();
      return true;
    }

    // Slot index >= slotCount: need to extend the slot directory.
    const extraSlots = slotIndex + 1 - slotCount;
    const extraSlotBytes = extraSlots * SLOT_ENTRY_SIZE;
    if (upper - lower < extraSlotBytes + tupleBytes.byteLength) {
      this.defragmentOccupiedTuples();
    }

    const curUpper = this.view.getUint16(HEADER_FREE_UPPER_OFFSET, true);
    if (curUpper - lower < extraSlotBytes + tupleBytes.byteLength) {
      return false;
    }

    for (let i = slotCount; i < slotIndex; i++) {
      this.writeSlotRaw(i, 0, 0, SLOT_STATUS_FREE);
    }

    const newUpper = curUpper - tupleBytes.byteLength;
    this.data.set(tupleBytes, newUpper);
    this.writeSlotRaw(slotIndex, newUpper, tupleBytes.byteLength, statusCode);
    this.view.setUint16(HEADER_SLOT_COUNT_OFFSET, slotIndex + 1, true);
    this.view.setUint16(HEADER_FREE_LOWER_OFFSET, lower + extraSlotBytes, true);
    this.view.setUint16(HEADER_FREE_UPPER_OFFSET, newUpper, true);
    if (lsn !== undefined) {
      this.view.setUint32(HEADER_LSN_OFFSET, lsn >>> 0, true);
    }
    this.updateChecksum();
    return true;
  }

  private decodeTupleAtSlot(slot: RawSlotEntry, pageId: number): TupleRecord | null {
    if (slot.statusCode === SLOT_STATUS_FREE) {
      return null;
    }
    if (
      slot.length < TUPLE_HEADER_SIZE ||
      slot.offset < PAGE_HEADER_SIZE ||
      slot.offset + slot.length > PAGE_SIZE
    ) {
      return null;
    }

    const xmin = this.view.getUint32(slot.offset, true);
    const rawXmax = this.view.getUint32(slot.offset + 4, true);
    const payloadLen = this.view.getUint32(slot.offset + 8, true);
    if (TUPLE_HEADER_SIZE + payloadLen > slot.length) {
      return null;
    }

    const payloadSlice = this.data.subarray(
      slot.offset + TUPLE_HEADER_SIZE,
      slot.offset + TUPLE_HEADER_SIZE + payloadLen,
    );
    let parsed: unknown;
    try {
      parsed = JSON.parse(textDecoder.decode(payloadSlice));
    } catch {
      return null;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    return {
      ctid: { pageId, slotIndex: slot.slotIndex },
      xmin,
      xmax: rawXmax === 0 ? null : rawXmax,
      data: parsed as Record<string, SqlValue>,
    };
  }

  /** Reads a live or dead tuple at slotIndex, or returns null if free/out of bounds. */
  readTuple(slotIndex: number): TupleRecord | null {
    const slotCount = this.view.getUint16(HEADER_SLOT_COUNT_OFFSET, true);
    if (!Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex >= slotCount) {
      return null;
    }
    const pageId = this.view.getUint32(HEADER_PAGE_ID_OFFSET, true);
    const slot = this.readSlotRaw(slotIndex);
    return this.decodeTupleAtSlot(slot, pageId);
  }

  /** Returns all tuples on this page (live only by default, or live + dead when includeDead=true). */
  getAllTuples(includeDead = false): TupleRecord[] {
    const pageId = this.view.getUint32(HEADER_PAGE_ID_OFFSET, true);
    const slotCount = this.view.getUint16(HEADER_SLOT_COUNT_OFFSET, true);
    const results: TupleRecord[] = [];
    for (let i = 0; i < slotCount; i++) {
      const slot = this.readSlotRaw(i);
      if (slot.statusCode === SLOT_STATUS_FREE) continue;
      if (!includeDead && slot.statusCode === SLOT_STATUS_DEAD) continue;
      const decoded = this.decodeTupleAtSlot(slot, pageId);
      if (decoded) {
        results.push(decoded);
      }
    }
    return results;
  }

  /** Marks an existing slot dead and sets its tuple header xmax (MVCC DELETE / UPDATE old version). */
  markTupleDead(slotIndex: number, xmax: number, lsn?: number): boolean {
    const slotCount = this.view.getUint16(HEADER_SLOT_COUNT_OFFSET, true);
    if (!Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex >= slotCount) {
      return false;
    }
    const slot = this.readSlotRaw(slotIndex);
    if (
      slot.statusCode === SLOT_STATUS_FREE ||
      slot.length < TUPLE_HEADER_SIZE ||
      slot.offset + slot.length > PAGE_SIZE
    ) {
      return false;
    }

    this.view.setUint32(slot.offset + 4, xmax >>> 0, true);
    this.writeSlotRaw(
      slotIndex,
      slot.offset,
      slot.length,
      SLOT_STATUS_DEAD,
      slot.flags,
      slot.reserved,
    );
    if (lsn !== undefined) {
      this.view.setUint32(HEADER_LSN_OFFSET, lsn >>> 0, true);
    }
    this.updateChecksum();
    return true;
  }

  /** Restores a dead (or live) tuple back to live status and clears xmax=0 (ARIES Undo/Abort). */
  restoreTupleAlive(slotIndex: number, lsn?: number): boolean {
    const slotCount = this.view.getUint16(HEADER_SLOT_COUNT_OFFSET, true);
    if (!Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex >= slotCount) {
      return false;
    }
    const slot = this.readSlotRaw(slotIndex);
    if (
      slot.statusCode === SLOT_STATUS_FREE ||
      slot.length < TUPLE_HEADER_SIZE ||
      slot.offset + slot.length > PAGE_SIZE
    ) {
      return false;
    }

    this.view.setUint32(slot.offset + 4, 0, true);
    this.writeSlotRaw(
      slotIndex,
      slot.offset,
      slot.length,
      SLOT_STATUS_LIVE,
      slot.flags,
      slot.reserved,
    );
    if (lsn !== undefined) {
      this.view.setUint32(HEADER_LSN_OFFSET, lsn >>> 0, true);
    }
    this.updateChecksum();
    return true;
  }

  /** Marks a slot completely free (used when undoing an uncommitted INSERT). */
  deleteTupleSlot(slotIndex: number, lsn?: number): boolean {
    const slotCount = this.view.getUint16(HEADER_SLOT_COUNT_OFFSET, true);
    if (!Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex >= slotCount) {
      return false;
    }
    const slot = this.readSlotRaw(slotIndex);
    if (slot.statusCode === SLOT_STATUS_FREE) {
      return false;
    }

    if (
      slot.length > 0 &&
      slot.offset >= PAGE_HEADER_SIZE &&
      slot.offset + slot.length <= PAGE_SIZE
    ) {
      this.data.fill(0, slot.offset, slot.offset + slot.length);
    }
    this.writeSlotRaw(slotIndex, 0, 0, SLOT_STATUS_FREE, 0, 0);

    // Reclaim contiguous trailing free space right at freeSpaceUpper if possible.
    const newUpper = this.computeTightestUpperFromOccupied();
    this.view.setUint16(HEADER_FREE_UPPER_OFFSET, newUpper, true);

    if (lsn !== undefined) {
      this.view.setUint32(HEADER_LSN_OFFSET, lsn >>> 0, true);
    }
    this.updateChecksum();
    return true;
  }

  private computeTightestUpperFromOccupied(): number {
    const slotCount = this.view.getUint16(HEADER_SLOT_COUNT_OFFSET, true);
    let minOffset = PAGE_SIZE;
    for (let i = 0; i < slotCount; i++) {
      const slot = this.readSlotRaw(i);
      if (slot.statusCode !== SLOT_STATUS_FREE && slot.length > 0 && slot.offset < minOffset) {
        minOffset = slot.offset;
      }
    }
    return minOffset;
  }

  private defragmentOccupiedTuples(): void {
    const slotCount = this.view.getUint16(HEADER_SLOT_COUNT_OFFSET, true);
    const lower = this.view.getUint16(HEADER_FREE_LOWER_OFFSET, true);
    const survivors: Array<{ slot: RawSlotEntry; bytes: Uint8Array }> = [];

    for (let i = 0; i < slotCount; i++) {
      const slot = this.readSlotRaw(i);
      if (
        slot.statusCode !== SLOT_STATUS_FREE &&
        slot.length > 0 &&
        slot.offset >= lower &&
        slot.offset + slot.length <= PAGE_SIZE
      ) {
        survivors.push({
          slot,
          bytes: this.data.slice(slot.offset, slot.offset + slot.length),
        });
      }
    }

    let cursor = PAGE_SIZE;
    for (const item of survivors) {
      cursor -= item.bytes.byteLength;
      this.data.set(item.bytes, cursor);
      this.writeSlotRaw(
        item.slot.slotIndex,
        cursor,
        item.bytes.byteLength,
        item.slot.statusCode,
        item.slot.flags,
        item.slot.reserved,
      );
    }

    if (cursor > lower) {
      this.data.fill(0, lower, cursor);
    }
    this.view.setUint16(HEADER_FREE_UPPER_OFFSET, cursor, true);
  }

  /**
   * Reclaims dead tuples satisfying canReclaim, marks their slots free while preserving
   * live slot indices (CTID stability), and defragments remaining tuples tightly against 4096.
   */
  vacuumCompact(
    canReclaim: (tuple: TupleRecord) => boolean,
    lsn?: number,
  ): { reclaimedTuples: number; reclaimedBytes: number; reclaimedSlots: number[] } {
    const pageId = this.view.getUint32(HEADER_PAGE_ID_OFFSET, true);
    const slotCount = this.view.getUint16(HEADER_SLOT_COUNT_OFFSET, true);
    const oldUpper = this.view.getUint16(HEADER_FREE_UPPER_OFFSET, true);

    const reclaimedSlots: number[] = [];
    let reclaimedTuples = 0;
    let reclaimedTupleBytes = 0;

    for (let i = 0; i < slotCount; i++) {
      const slot = this.readSlotRaw(i);
      if (slot.statusCode === SLOT_STATUS_FREE) continue;

      const tuple = this.decodeTupleAtSlot(slot, pageId);
      const isDeadOrAborted =
        slot.statusCode === SLOT_STATUS_DEAD || (tuple !== null && tuple.xmax !== null);
      if (tuple !== null && isDeadOrAborted && canReclaim(tuple)) {
        reclaimedTuples++;
        reclaimedTupleBytes += slot.length;
        reclaimedSlots.push(i);
        this.writeSlotRaw(i, 0, 0, SLOT_STATUS_FREE, 0, 0);
      }
    }

    this.defragmentOccupiedTuples();
    const newUpper = this.view.getUint16(HEADER_FREE_UPPER_OFFSET, true);
    const reclaimedBytes = Math.max(reclaimedTupleBytes, Math.max(0, newUpper - oldUpper));

    if (reclaimedTuples > 0 || newUpper !== oldUpper) {
      if (lsn !== undefined) {
        this.view.setUint32(HEADER_LSN_OFFSET, lsn >>> 0, true);
      }
      this.updateChecksum();
    } else if (lsn !== undefined) {
      this.setLsn(lsn);
    }

    return {
      reclaimedTuples,
      reclaimedBytes,
      reclaimedSlots,
    };
  }

  /** Builds a complete byte-level inspection report covering [0, 4096). */
  inspectHexAndMap(relationName?: string): PageInspectionReport {
    const header = this.getHeader();
    const checksumValid = this.verifyChecksum();
    const clampedLower = Math.min(
      PAGE_SIZE,
      Math.max(PAGE_HEADER_SIZE, header.freeSpaceLower),
    );

    const byteRegions: PageRegionMap[] = new Array<PageRegionMap>(PAGE_SIZE);
    for (let i = 0; i < PAGE_HEADER_SIZE; i++) {
      byteRegions[i] = 'header';
    }
    for (let i = PAGE_HEADER_SIZE; i < clampedLower; i++) {
      byteRegions[i] = 'slots';
    }
    for (let i = clampedLower; i < PAGE_SIZE; i++) {
      byteRegions[i] = 'free';
    }

    const slots: SlotPointer[] = [];
    const tuples: PageTupleSummary[] = [];
    const tupleAnnotations: Array<{
      startOffset: number;
      endOffset: number;
      region: PageRegionMap;
      slotIndex: number;
      xmin?: number;
      xmax?: number | null;
      preview?: string;
      status: SlotStatus;
    }> = [];

    const maxReadableSlots = Math.min(
      header.slotCount,
      Math.floor((PAGE_SIZE - PAGE_HEADER_SIZE) / SLOT_ENTRY_SIZE),
    );

    for (let i = 0; i < maxReadableSlots; i++) {
      const rawSlot = this.readSlotRaw(i);
      const status = statusCodeToName(rawSlot.statusCode);
      slots.push({
        slotIndex: i,
        offset: rawSlot.offset,
        length: rawSlot.length,
        status,
        flags: rawSlot.flags,
      });

      if (
        rawSlot.statusCode !== SLOT_STATUS_FREE &&
        rawSlot.length >= TUPLE_HEADER_SIZE &&
        rawSlot.offset >= clampedLower &&
        rawSlot.offset + rawSlot.length <= PAGE_SIZE
      ) {
        const region: PageRegionMap =
          rawSlot.statusCode === SLOT_STATUS_DEAD ? 'dead_tuple' : 'live_tuple';
        for (let b = rawSlot.offset; b < rawSlot.offset + rawSlot.length; b++) {
          byteRegions[b] = region;
        }

        let xmin: number | undefined;
        let xmax: number | null | undefined;
        let preview: string | undefined;
        try {
          const decoded = this.decodeTupleAtSlot(rawSlot, header.pageId);
          if (decoded) {
            xmin = decoded.xmin;
            xmax = decoded.xmax;
            preview = JSON.stringify(decoded.data);
          } else {
            xmin = this.view.getUint32(rawSlot.offset, true);
            const rx = this.view.getUint32(rawSlot.offset + 4, true);
            xmax = rx === 0 ? null : rx;
            preview = '<invalid tuple payload>';
          }
        } catch {
          xmin = this.view.getUint32(rawSlot.offset, true);
          const rx = this.view.getUint32(rawSlot.offset + 4, true);
          xmax = rx === 0 ? null : rx;
          preview = '<corrupt JSON payload>';
        }

        tuples.push({
          slotIndex: i,
          ctid: { pageId: header.pageId, slotIndex: i },
          offset: rawSlot.offset,
          length: rawSlot.length,
          status,
          xmin,
          xmax,
          preview,
        });

        tupleAnnotations.push({
          startOffset: rawSlot.offset,
          endOffset: rawSlot.offset + rawSlot.length,
          region,
          slotIndex: i,
          xmin,
          xmax,
          preview,
          status,
        });
      }
    }

    const regions: PageByteAnnotation[] = [
      {
        startOffset: 0,
        endOffset: PAGE_HEADER_SIZE,
        region: 'header',
        label: `Page Header (${PAGE_HEADER_SIZE}B)`,
        detail: `pageId=${header.pageId}, lsn=${header.lsn}, slots=${header.slotCount}, crc32=0x${header.checksumCRC32
          .toString(16)
          .padStart(8, '0')}`,
      },
    ];

    if (clampedLower > PAGE_HEADER_SIZE) {
      const slotDirEnd = Math.min(
        clampedLower,
        PAGE_HEADER_SIZE + maxReadableSlots * SLOT_ENTRY_SIZE,
      );
      for (let i = 0; i < maxReadableSlots && PAGE_HEADER_SIZE + (i + 1) * SLOT_ENTRY_SIZE <= clampedLower; i++) {
        const slotStart = PAGE_HEADER_SIZE + i * SLOT_ENTRY_SIZE;
        const s = slots[i];
        regions.push({
          startOffset: slotStart,
          endOffset: slotStart + SLOT_ENTRY_SIZE,
          region: 'slots',
          slotIndex: i,
          label: `Slot #${i} (${s.status})`,
          detail:
            s.status === 'free'
              ? 'Reusable free slot pointer'
              : `offset=${s.offset}, length=${s.length}B`,
        });
      }
      if (slotDirEnd < clampedLower) {
        regions.push({
          startOffset: slotDirEnd,
          endOffset: clampedLower,
          region: 'slots',
          label: 'Slot Directory Padding',
        });
      }
    }

    // Build contiguous sorted spans covering [clampedLower, PAGE_SIZE).
    tupleAnnotations.sort((a, b) => a.startOffset - b.startOffset);
    let cursor = clampedLower;
    for (const t of tupleAnnotations) {
      if (t.endOffset <= cursor) continue;
      const start = Math.max(cursor, t.startOffset);
      if (start > cursor) {
        regions.push({
          startOffset: cursor,
          endOffset: start,
          region: 'free',
          label:
            cursor === clampedLower && start === header.freeSpaceUpper
              ? `Contiguous Free Space (${start - cursor}B)`
              : `Fragmented Free Gap (${start - cursor}B)`,
        });
      }
      regions.push({
        startOffset: start,
        endOffset: t.endOffset,
        region: t.region,
        slotIndex: t.slotIndex,
        txMin: t.xmin,
        txMax: t.xmax ?? undefined,
        label: `Tuple (${header.pageId}, ${t.slotIndex}) [${t.status}]`,
        detail: t.preview,
      });
      cursor = t.endOffset;
    }

    if (cursor < PAGE_SIZE) {
      regions.push({
        startOffset: cursor,
        endOffset: PAGE_SIZE,
        region: 'free',
        label:
          cursor === clampedLower
            ? `Contiguous Free Space (${PAGE_SIZE - cursor}B)`
            : `Fragmented Free Gap (${PAGE_SIZE - cursor}B)`,
      });
    }

    return {
      pageId: header.pageId,
      lsn: header.lsn,
      freeSpaceLower: header.freeSpaceLower,
      freeSpaceUpper: header.freeSpaceUpper,
      freeBytes: this.getFreeBytes(),
      slotCount: header.slotCount,
      pageType: header.pageType,
      checksumCRC32: header.checksumCRC32,
      checksumValid,
      regions,
      byteRegions,
      bytes: Array.from(this.data),
      slots,
      tuples,
      relationName,
    };
  }
}

/**
 * Inspects either an in-memory SlottedPage instance or a raw 4096-byte Uint8Array page image.
 */
export function inspectPageHexAndMap(
  page: SlottedPage | Uint8Array,
  relationName?: string,
): PageInspectionReport {
  if (page instanceof SlottedPage) {
    return page.inspectHexAndMap(relationName);
  }
  return SlottedPage.deserialize(page).inspectHexAndMap(relationName);
}
