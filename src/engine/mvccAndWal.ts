/**
 * MVCC Snapshot Isolation, VACUUM Engine & ARIES Write-Ahead Log / Crash Recovery
 *
 * Implements PostgreSQL-style Multi-Version Concurrency Control (xmin/xmax
 * snapshots), non-blocking readers, dead-tuple VACUUM compaction, and full
 * 3-phase ARIES crash recovery (Analysis -> Redo -> Undo with CLRs).
 */

import { BufferPoolManager } from './bufferPool';
import { SlottedPage } from './slottedPage';
import {
  ActiveTxEntry,
  AriesRecoveryReport,
  AriesRecoveryStep,
  DirtyPageEntry,
  Snapshot,
  SqlValue,
  TransactionInfo,
  TransactionState,
  TupleId,
  TupleRecord,
  WalRecord,
} from './types';

/** Summary returned by the VACUUM garbage-collection engine. */
export interface VacuumResult {
  reclaimedTuples: number;
  reclaimedBytes: number;
  pagesCompacted: number[];
}

/** Summary returned when simulating a sudden power-failure crash. */
export interface CrashSimulationResult {
  droppedDirtyPageIds: number[];
  activeTxIdsAtCrash: number[];
  walHeadLsn: number;
}

function cloneTupleId(ctid: TupleId): TupleId {
  return { pageId: ctid.pageId, slotIndex: ctid.slotIndex };
}

function cloneTuple(tuple: TupleRecord): TupleRecord {
  const clonedData: Record<string, SqlValue> = {};
  for (const [key, value] of Object.entries(tuple.data)) {
    clonedData[key] = Array.isArray(value) ? [...value] : value;
  }
  return {
    ctid: cloneTupleId(tuple.ctid),
    xmin: tuple.xmin,
    xmax: tuple.xmax,
    data: clonedData,
  };
}

function collectRecordPageIds(rec: WalRecord): number[] {
  const ids = new Set<number>();
  if (rec.pageId !== undefined) {
    ids.add(rec.pageId);
  }
  if (rec.ctid !== undefined) {
    ids.add(rec.ctid.pageId);
  }
  if (rec.beforeImage?.ctid !== undefined) {
    ids.add(rec.beforeImage.ctid.pageId);
  }
  if (rec.afterImage?.ctid !== undefined) {
    ids.add(rec.afterImage.ctid.pageId);
  }
  return Array.from(ids);
}

/**
 * Coordinates transaction lifecycles, MVCC snapshot visibility, WAL logging,
 * dead-tuple VACUUM reclamation, and ARIES 3-phase crash recovery.
 */
export class TransactionAndRecoveryManager {
  public nextTxId: number = 1;
  public nextLsn: number = 1;
  public txTable: Map<number, TransactionInfo> = new Map();
  public walLog: WalRecord[] = [];
  public flushedLsn: number = 0;
  public isCrashed: boolean = false;

  private walByLsn: Map<number, WalRecord> = new Map();
  private lastCrashedAt: number | null = null;

  /**
   * Starts a new transaction, captures an MVCC snapshot of all currently
   * active transactions, logs a BEGIN WAL record, and registers it in txTable.
   */
  public beginTransaction(): TransactionInfo {
    const activeTxIds: number[] = [];
    for (const tx of this.txTable.values()) {
      if (tx.state === 'ACTIVE') {
        activeTxIds.push(tx.txId);
      }
    }
    activeTxIds.sort((a, b) => a - b);

    const txId = this.nextTxId++;
    const minActive = activeTxIds.length > 0 ? activeTxIds[0] : txId;
    const snapshot: Snapshot = {
      txId,
      xmin: minActive,
      xmax: txId,
      activeTxIds,
    };

    const lsn = this.nextLsn++;
    const beginRecord: WalRecord = {
      lsn,
      prevLsn: null,
      txId,
      type: 'BEGIN',
      timestamp: Date.now(),
    };
    this.appendWalRecord(beginRecord);

    const txInfo: TransactionInfo = {
      txId,
      state: 'ACTIVE',
      snapshot,
      startLsn: lsn,
      lastLsn: lsn,
      startedAt: Date.now(),
    };
    this.txTable.set(txId, txInfo);
    return txInfo;
  }

  /** Returns the transaction entry for `txId`, if known. */
  public getTransaction(txId: number): TransactionInfo | undefined {
    return this.txTable.get(txId);
  }

  /** Returns all tracked transactions (active, committed, and aborted). */
  public getAllTransactions(): TransactionInfo[] {
    return Array.from(this.txTable.values());
  }

  /**
   * Returns WAL records in chronological order. When `limit` is provided,
   * returns the most recent `limit` records.
   */
  public getWalRecords(limit?: number): WalRecord[] {
    if (limit === undefined) {
      return [...this.walLog];
    }
    if (limit <= 0) {
      return [];
    }
    return this.walLog.slice(-limit);
  }

  /**
   * Evaluates whether `tuple` is visible to `snapshot` under MVCC Snapshot
   * Isolation without blocking concurrent writers or readers.
   */
  public isTupleVisible(tuple: TupleRecord, snapshot: Snapshot): boolean {
    const creatorState = this.getTxStateForCreator(tuple.xmin);
    const creatorVisible =
      tuple.xmin === snapshot.txId ||
      (creatorState === 'COMMITTED' &&
        tuple.xmin < snapshot.xmax &&
        !snapshot.activeTxIds.includes(tuple.xmin));

    if (!creatorVisible) {
      return false;
    }

    if (tuple.xmax === null || tuple.xmax === 0) {
      return true;
    }

    const deleterState = this.getTxStateForCreator(tuple.xmax);
    const deleterInvisible =
      tuple.xmax !== snapshot.txId &&
      (deleterState !== 'COMMITTED' ||
        tuple.xmax >= snapshot.xmax ||
        snapshot.activeTxIds.includes(tuple.xmax));

    return deleterInvisible;
  }

  /** Appends an INSERT WAL record for an active transaction. */
  public logInsert(
    txId: number,
    tableName: string,
    ctid: TupleId,
    afterImage: TupleRecord
  ): WalRecord {
    const tx = this.requireActiveTx(txId);
    const lsn = this.nextLsn++;
    const clonedAfter = cloneTuple(afterImage);
    clonedAfter.ctid = cloneTupleId(ctid);

    const record: WalRecord = {
      lsn,
      prevLsn: tx.lastLsn,
      txId,
      type: 'INSERT',
      tableName,
      ctid: cloneTupleId(ctid),
      pageId: ctid.pageId,
      beforeImage: null,
      afterImage: clonedAfter,
      timestamp: Date.now(),
    };
    this.appendWalRecord(record);
    tx.lastLsn = lsn;
    return record;
  }

  /** Appends an UPDATE WAL record linking `oldCtid` (beforeImage) and `newCtid` (afterImage). */
  public logUpdate(
    txId: number,
    tableName: string,
    oldCtid: TupleId,
    newCtid: TupleId,
    beforeImage: TupleRecord,
    afterImage: TupleRecord
  ): WalRecord {
    const tx = this.requireActiveTx(txId);
    const lsn = this.nextLsn++;

    const clonedBefore = cloneTuple(beforeImage);
    clonedBefore.ctid = cloneTupleId(oldCtid);

    const clonedAfter = cloneTuple(afterImage);
    clonedAfter.ctid = cloneTupleId(newCtid);

    const record: WalRecord = {
      lsn,
      prevLsn: tx.lastLsn,
      txId,
      type: 'UPDATE',
      tableName,
      ctid: cloneTupleId(newCtid),
      pageId: newCtid.pageId,
      beforeImage: clonedBefore,
      afterImage: clonedAfter,
      timestamp: Date.now(),
    };
    this.appendWalRecord(record);
    tx.lastLsn = lsn;
    return record;
  }

  /** Appends a DELETE WAL record for an active transaction. */
  public logDelete(
    txId: number,
    tableName: string,
    ctid: TupleId,
    beforeImage: TupleRecord
  ): WalRecord {
    const tx = this.requireActiveTx(txId);
    const lsn = this.nextLsn++;

    const clonedBefore = cloneTuple(beforeImage);
    clonedBefore.ctid = cloneTupleId(ctid);

    const record: WalRecord = {
      lsn,
      prevLsn: tx.lastLsn,
      txId,
      type: 'DELETE',
      tableName,
      ctid: cloneTupleId(ctid),
      pageId: ctid.pageId,
      beforeImage: clonedBefore,
      afterImage: null,
      timestamp: Date.now(),
    };
    this.appendWalRecord(record);
    tx.lastLsn = lsn;
    return record;
  }

  /**
   * Commits an active transaction by writing a COMMIT WAL record, updating its
   * txTable state to COMMITTED, and advancing `flushedLsn` (force-WAL-at-commit).
   */
  public commitTransaction(txId: number): WalRecord {
    const tx = this.requireActiveTx(txId);
    const lsn = this.nextLsn++;
    const record: WalRecord = {
      lsn,
      prevLsn: tx.lastLsn,
      txId,
      type: 'COMMIT',
      timestamp: Date.now(),
    };
    this.appendWalRecord(record);
    tx.lastLsn = lsn;
    tx.state = 'COMMITTED';
    if (lsn > this.flushedLsn) {
      this.flushedLsn = lsn;
    }
    return record;
  }

  /**
   * Aborts an active transaction by walking its WAL chain backward via `prevLsn`,
   * reverting SlottedPage mutations, emitting CLR records, writing a final ABORT
   * record, and marking the transaction ABORTED.
   */
  public abortTransaction(
    txId: number,
    bufferPool: BufferPoolManager,
    onUndoIndex?: (rec: WalRecord) => void
  ): WalRecord {
    const tx = this.requireActiveTx(txId);
    let currLsn: number | null = tx.lastLsn;

    while (currLsn !== null) {
      const rec = this.walByLsn.get(currLsn);
      if (!rec || rec.type === 'BEGIN') {
        break;
      }

      if (rec.type === 'CLR') {
        // ARIES skips already-compensated operations via undoNextLsn.
        currLsn = rec.undoNextLsn ?? null;
        continue;
      }

      if (rec.type === 'INSERT' || rec.type === 'UPDATE' || rec.type === 'DELETE') {
        const clr = this.compensateRecord(tx, rec, bufferPool);
        onUndoIndex?.(rec);
        currLsn = clr.undoNextLsn ?? null;
        continue;
      }

      currLsn = rec.prevLsn;
    }

    const abortRecord = this.writeAbortRecord(tx);
    if (abortRecord.lsn > this.flushedLsn) {
      this.flushedLsn = abortRecord.lsn;
    }
    return abortRecord;
  }

  /**
   * Reclaims dead tuples created by aborted transactions or deleted by committed
   * transactions older than any active snapshot horizon, then compacts each page.
   */
  public runVacuum(
    bufferPool: BufferPoolManager,
    pageIds: number[],
    relationName: string,
    onReclaim?: (ctid: TupleId, tuple: TupleRecord) => void
  ): VacuumResult {
    const oldestActiveTxId = this.computeOldestActiveHorizon();
    let reclaimedTuples = 0;
    let reclaimedBytes = 0;
    const pagesCompacted: number[] = [];

    for (const pageId of pageIds) {
      const page = this.tryFetchPage(bufferPool, pageId, relationName);
      if (!page) {
        continue;
      }

      let modified = false;
      try {
        // Ensure any still-marked-live tuple from an aborted tx enters vacuumCompact.
        for (const liveTuple of page.getAllTuples(false)) {
          if (this.getTxStateForCreator(liveTuple.xmin) === 'ABORTED') {
            page.markTupleDead(liveTuple.ctid.slotIndex, 0);
          }
        }

        const candidatesBySlot = new Map<number, TupleRecord>();
        const result = page.vacuumCompact((tuple: TupleRecord) => {
          const creatorState = this.getTxStateForCreator(tuple.xmin);
          const createdByAborted = creatorState === 'ABORTED';
          const deletedByOldCommit =
            tuple.xmax !== null &&
            tuple.xmax !== 0 &&
            this.txTable.get(tuple.xmax)?.state === 'COMMITTED' &&
            tuple.xmax < oldestActiveTxId;

          const shouldReclaim = createdByAborted || deletedByOldCommit;
          if (shouldReclaim) {
            candidatesBySlot.set(tuple.ctid.slotIndex, cloneTuple(tuple));
          }
          return shouldReclaim;
        });

        if (result.reclaimedTuples > 0) {
          modified = true;
          reclaimedTuples += result.reclaimedTuples;
          reclaimedBytes += result.reclaimedBytes;
          pagesCompacted.push(pageId);
          bufferPool.markDirty(pageId);

          if (onReclaim) {
            for (const slotIndex of result.reclaimedSlots) {
              const tuple = candidatesBySlot.get(slotIndex);
              if (tuple) {
                onReclaim(cloneTupleId(tuple.ctid), tuple);
              }
            }
          }
        }
      } finally {
        bufferPool.unpinPage(pageId, modified);
      }
    }

    return {
      reclaimedTuples,
      reclaimedBytes,
      pagesCompacted,
    };
  }

  /**
   * Simulates an abrupt power failure: drops all un-flushed dirty pages from
   * BufferPool RAM while preserving VirtualDisk and the durable WAL stream.
   */
  public simulatePowerFailureCrash(
    bufferPool: BufferPoolManager
  ): CrashSimulationResult {
    const droppedDirtyPageIds = bufferPool.discardDirtyPages();
    const activeTxIdsAtCrash: number[] = [];
    for (const tx of this.txTable.values()) {
      if (tx.state === 'ACTIVE') {
        activeTxIdsAtCrash.push(tx.txId);
      }
    }
    activeTxIdsAtCrash.sort((a, b) => a - b);

    const walHeadLsn =
      this.walLog.length > 0 ? this.walLog[this.walLog.length - 1].lsn : 0;

    this.isCrashed = true;
    this.lastCrashedAt = Date.now();

    return {
      droppedDirtyPageIds,
      activeTxIdsAtCrash,
      walHeadLsn,
    };
  }

  /**
   * Executes full 3-phase ARIES crash recovery:
   * 1. ANALYSIS: Reconstructs DirtyPageTable, ActiveTxTable, winners, and losers.
   * 2. REDO: Repeats history from min(recLsn) where page.lsn < record.lsn.
   * 3. UNDO: Rolls back all loser transactions backward via prevLsn/undoNextLsn,
   *    emitting CLRs and final ABORT records, then flushes recovered pages.
   */
  public runAriesRecovery(
    bufferPool: BufferPoolManager,
    onIndexSync?: (phase: 'REDO' | 'UNDO', rec: WalRecord) => void
  ): AriesRecoveryReport {
    const crashedAt = this.lastCrashedAt ?? Date.now();
    const steps: AriesRecoveryStep[] = [];
    const repairedPages = new Set<number>();

    // ------------------------------------------------------------------
    // Phase 1: ANALYSIS
    // ------------------------------------------------------------------
    const dpt = new Map<number, number>();
    const att = new Map<number, ActiveTxEntry>();
    const winnerSet = new Set<number>();

    const sortedWal = [...this.walLog].sort((a, b) => a.lsn - b.lsn);
    for (const rec of sortedWal) {
      if (rec.type === 'BEGIN') {
        att.set(rec.txId, {
          txId: rec.txId,
          state: 'ACTIVE',
          lastLsn: rec.lsn,
          undoNextLsn: rec.lsn,
        });
        this.ensureTxEntry(rec.txId, rec.lsn, 'ACTIVE');
        steps.push({
          phase: 'ANALYSIS',
          lsn: rec.lsn,
          txId: rec.txId,
          action: 'SCAN_BEGIN',
          detail: `Tx ${rec.txId} entered ATT at LSN ${rec.lsn}`,
        });
        continue;
      }

      if (rec.type === 'INSERT' || rec.type === 'UPDATE' || rec.type === 'DELETE') {
        const entry = att.get(rec.txId) ?? {
          txId: rec.txId,
          state: 'ACTIVE' as TransactionState,
          lastLsn: rec.lsn,
          undoNextLsn: rec.lsn,
        };
        entry.lastLsn = rec.lsn;
        entry.undoNextLsn = rec.lsn;
        att.set(rec.txId, entry);
        this.ensureTxEntry(rec.txId, rec.lsn, 'ACTIVE');

        const touchedPages = collectRecordPageIds(rec);
        for (const pid of touchedPages) {
          if (!dpt.has(pid)) {
            dpt.set(pid, rec.lsn);
          }
        }

        steps.push({
          phase: 'ANALYSIS',
          lsn: rec.lsn,
          txId: rec.txId,
          action: `SCAN_${rec.type}`,
          detail: `Tx ${rec.txId} ${rec.type} on page(s) [${touchedPages.join(', ')}]`,
          pageId: rec.pageId ?? rec.ctid?.pageId,
          ctid: rec.ctid ? cloneTupleId(rec.ctid) : undefined,
        });
        continue;
      }

      if (rec.type === 'CLR') {
        const entry = att.get(rec.txId) ?? {
          txId: rec.txId,
          state: 'ACTIVE' as TransactionState,
          lastLsn: rec.lsn,
          undoNextLsn: rec.undoNextLsn ?? null,
        };
        entry.lastLsn = rec.lsn;
        entry.undoNextLsn = rec.undoNextLsn ?? null;
        att.set(rec.txId, entry);
        this.ensureTxEntry(rec.txId, rec.lsn, 'ACTIVE');

        const touchedPages = collectRecordPageIds(rec);
        for (const pid of touchedPages) {
          if (!dpt.has(pid)) {
            dpt.set(pid, rec.lsn);
          }
        }

        steps.push({
          phase: 'ANALYSIS',
          lsn: rec.lsn,
          txId: rec.txId,
          action: 'SCAN_CLR',
          detail: `Tx ${rec.txId} CLR (undoNextLsn=${rec.undoNextLsn ?? 'null'})`,
          pageId: rec.pageId ?? rec.ctid?.pageId,
          ctid: rec.ctid ? cloneTupleId(rec.ctid) : undefined,
        });
        continue;
      }

      if (rec.type === 'COMMIT' || rec.type === 'ABORT') {
        const finalState: TransactionState =
          rec.type === 'COMMIT' ? 'COMMITTED' : 'ABORTED';
        att.delete(rec.txId);
        winnerSet.add(rec.txId);
        const txEntry = this.ensureTxEntry(rec.txId, rec.lsn, finalState);
        txEntry.state = finalState;
        txEntry.lastLsn = rec.lsn;
        steps.push({
          phase: 'ANALYSIS',
          lsn: rec.lsn,
          txId: rec.txId,
          action: `SCAN_${rec.type}`,
          detail: `Tx ${rec.txId} classified as WINNER (${finalState})`,
        });
      }
    }

    const dirtyPageTable: DirtyPageEntry[] = Array.from(dpt.entries())
      .map(([pageId, recLsn]) => ({ pageId, recLsn }))
      .sort((a, b) => a.pageId - b.pageId);

    const activeTxTable: ActiveTxEntry[] = Array.from(att.values()).sort(
      (a, b) => a.txId - b.txId
    );
    const winnerTxIds = Array.from(winnerSet).sort((a, b) => a - b);
    const loserTxIds = activeTxTable.map((entry) => entry.txId);

    // ------------------------------------------------------------------
    // Phase 2: REDO (Repeating History)
    // ------------------------------------------------------------------
    let recoveredCount = 0;
    if (dirtyPageTable.length > 0) {
      const minRecLsn = Math.min(...dirtyPageTable.map((entry) => entry.recLsn));

      for (const rec of sortedWal) {
        if (rec.lsn < minRecLsn) {
          continue;
        }
        if (
          rec.type !== 'INSERT' &&
          rec.type !== 'UPDATE' &&
          rec.type !== 'DELETE' &&
          rec.type !== 'CLR'
        ) {
          continue;
        }

        const redoPages = this.applyRedoRecord(rec, dpt, bufferPool);
        if (redoPages.length > 0) {
          recoveredCount++;
          for (const pid of redoPages) {
            repairedPages.add(pid);
          }
          steps.push({
            phase: 'REDO',
            lsn: rec.lsn,
            txId: rec.txId,
            action: `REDO_${rec.type}`,
            detail: `Re-applied LSN ${rec.lsn} (${rec.type}) on page(s) [${redoPages.join(', ')}]`,
            pageId: redoPages[0],
            ctid: rec.ctid ? cloneTupleId(rec.ctid) : undefined,
          });
          onIndexSync?.('REDO', rec);
        }
      }
    }

    // ------------------------------------------------------------------
    // Phase 3: UNDO (Roll back Losers in descending LSN order)
    // ------------------------------------------------------------------
    let undoneCount = 0;
    const toUndo = new Map<number, number | null>();
    for (const entry of activeTxTable) {
      toUndo.set(entry.txId, entry.lastLsn);
    }

    while (toUndo.size > 0) {
      let targetTxId: number | null = null;
      let maxLsn = -1;

      for (const [txId, nextUndoLsn] of toUndo.entries()) {
        if (nextUndoLsn === null) {
          targetTxId = txId;
          maxLsn = Number.MAX_SAFE_INTEGER;
          break;
        }
        if (nextUndoLsn > maxLsn) {
          maxLsn = nextUndoLsn;
          targetTxId = txId;
        }
      }

      if (targetTxId === null) {
        break;
      }

      const nextUndoLsn = toUndo.get(targetTxId) ?? null;
      const tx = this.ensureTxEntry(targetTxId, nextUndoLsn ?? 0, 'ACTIVE');

      if (nextUndoLsn === null) {
        const abortRec = this.writeAbortRecord(tx);
        steps.push({
          phase: 'UNDO',
          lsn: abortRec.lsn,
          txId: targetTxId,
          action: 'WRITE_ABORT',
          detail: `Completed UNDO for loser Tx ${targetTxId}; wrote ABORT LSN ${abortRec.lsn}`,
        });
        toUndo.delete(targetTxId);
        continue;
      }

      const rec = this.walByLsn.get(nextUndoLsn);
      if (!rec || rec.type === 'BEGIN') {
        const abortRec = this.writeAbortRecord(tx);
        steps.push({
          phase: 'UNDO',
          lsn: abortRec.lsn,
          txId: targetTxId,
          action: 'WRITE_ABORT',
          detail: `Reached BEGIN for loser Tx ${targetTxId}; wrote ABORT LSN ${abortRec.lsn}`,
        });
        toUndo.delete(targetTxId);
        continue;
      }

      if (rec.type === 'CLR') {
        const jumpTarget = rec.undoNextLsn ?? null;
        toUndo.set(targetTxId, jumpTarget);
        steps.push({
          phase: 'UNDO',
          lsn: rec.lsn,
          txId: targetTxId,
          action: 'SKIP_CLR',
          detail: `Skipped CLR LSN ${rec.lsn}; jumping to undoNextLsn=${jumpTarget ?? 'null'}`,
          pageId: rec.pageId ?? rec.ctid?.pageId,
          ctid: rec.ctid ? cloneTupleId(rec.ctid) : undefined,
        });
        continue;
      }

      if (rec.type === 'INSERT' || rec.type === 'UPDATE' || rec.type === 'DELETE') {
        const clr = this.compensateRecord(tx, rec, bufferPool, repairedPages);
        undoneCount++;
        toUndo.set(targetTxId, clr.undoNextLsn ?? null);

        steps.push({
          phase: 'UNDO',
          lsn: clr.lsn,
          txId: targetTxId,
          action: `UNDO_${rec.type}`,
          detail: `Reverted Tx ${targetTxId} ${rec.type} (LSN ${rec.lsn}) via CLR LSN ${clr.lsn}`,
          pageId: clr.pageId ?? clr.ctid?.pageId,
          ctid: rec.ctid ? cloneTupleId(rec.ctid) : undefined,
        });
        onIndexSync?.('UNDO', rec);
        continue;
      }

      toUndo.set(targetTxId, rec.prevLsn);
    }

    bufferPool.flushAll();
    const headLsn =
      this.walLog.length > 0 ? this.walLog[this.walLog.length - 1].lsn : 0;
    if (headLsn > this.flushedLsn) {
      this.flushedLsn = headLsn;
    }
    this.isCrashed = false;
    this.lastCrashedAt = null;

    return {
      crashedAt,
      dirtyPageTable,
      activeTxTable,
      winnerTxIds,
      loserTxIds,
      steps,
      recoveredCount,
      undoneCount,
      repairedPages: Array.from(repairedPages).sort((a, b) => a - b),
      finalFlushedLsn: this.flushedLsn,
    };
  }

  /** Flushes dirty buffer pages and advances `flushedLsn` to the WAL head. */
  public checkpoint(bufferPool: BufferPoolManager): { flushedLsn: number } {
    bufferPool.flushAll();
    const headLsn =
      this.walLog.length > 0 ? this.walLog[this.walLog.length - 1].lsn : 0;
    if (headLsn > this.flushedLsn) {
      this.flushedLsn = headLsn;
    }
    return { flushedLsn: this.flushedLsn };
  }

  /** Resets all transaction, WAL, and crash state back to initial defaults. */
  public reset(): void {
    this.nextTxId = 1;
    this.nextLsn = 1;
    this.txTable.clear();
    this.walLog = [];
    this.walByLsn.clear();
    this.flushedLsn = 0;
    this.isCrashed = false;
    this.lastCrashedAt = null;
  }

  private getTxStateForCreator(txId: number): TransactionState {
    if (txId <= 0) {
      return 'COMMITTED';
    }
    return this.txTable.get(txId)?.state ?? 'COMMITTED';
  }

  private computeOldestActiveHorizon(): number {
    let oldest: number | null = null;
    for (const tx of this.txTable.values()) {
      if (tx.state === 'ACTIVE') {
        // Respect both txId and snapshot.xmin so active concurrent snapshots
        // never lose versions deleted by a concurrently committed transaction.
        const txHorizon = Math.min(tx.txId, tx.snapshot.xmin);
        if (oldest === null || txHorizon < oldest) {
          oldest = txHorizon;
        }
      }
    }
    return oldest ?? this.nextTxId;
  }

  private requireActiveTx(txId: number): TransactionInfo {
    const tx = this.txTable.get(txId);
    if (!tx) {
      throw new Error(`Transaction ${txId} does not exist in txTable`);
    }
    if (tx.state !== 'ACTIVE') {
      throw new Error(`Transaction ${txId} is ${tx.state}, expected ACTIVE`);
    }
    return tx;
  }

  private ensureTxEntry(
    txId: number,
    lastLsn: number,
    state: TransactionState
  ): TransactionInfo {
    const existing = this.txTable.get(txId);
    if (existing) {
      if (lastLsn > existing.lastLsn) {
        existing.lastLsn = lastLsn;
      }
      if (txId >= this.nextTxId) {
        this.nextTxId = txId + 1;
      }
      return existing;
    }

    if (txId >= this.nextTxId) {
      this.nextTxId = txId + 1;
    }
    const created: TransactionInfo = {
      txId,
      state,
      snapshot: {
        txId,
        xmin: txId,
        xmax: txId,
        activeTxIds: [],
      },
      startLsn: lastLsn,
      lastLsn,
      startedAt: Date.now(),
    };
    this.txTable.set(txId, created);
    return created;
  }

  private appendWalRecord(record: WalRecord): void {
    this.walLog.push(record);
    this.walByLsn.set(record.lsn, record);
    if (record.lsn >= this.nextLsn) {
      this.nextLsn = record.lsn + 1;
    }
  }

  private writeAbortRecord(tx: TransactionInfo): WalRecord {
    const lsn = this.nextLsn++;
    const abortRec: WalRecord = {
      lsn,
      prevLsn: tx.lastLsn,
      txId: tx.txId,
      type: 'ABORT',
      timestamp: Date.now(),
    };
    this.appendWalRecord(abortRec);
    tx.lastLsn = lsn;
    tx.state = 'ABORTED';
    return abortRec;
  }

  private tryFetchPage(
    bufferPool: BufferPoolManager,
    pageId: number,
    relationName?: string
  ): SlottedPage | null {
    try {
      const page = bufferPool.fetchPage(pageId, relationName) as
        | SlottedPage
        | null
        | undefined;
      return page ?? null;
    } catch {
      return null;
    }
  }

  private ensurePageLsn(page: SlottedPage, lsn: number): void {
    if (page.getHeader().lsn < lsn) {
      page.setLsn(lsn);
    }
  }

  /**
   * Emits a CLR and physically reverts an INSERT, UPDATE, or DELETE mutation
   * on the affected SlottedPage(s).
   */
  private compensateRecord(
    tx: TransactionInfo,
    rec: WalRecord,
    bufferPool: BufferPoolManager,
    repairedPages?: Set<number>
  ): WalRecord {
    const clrLsn = this.nextLsn++;
    let clrBefore: TupleRecord | null = null;
    let clrAfter: TupleRecord | null = null;
    let clrCtid: TupleId | undefined = rec.ctid
      ? cloneTupleId(rec.ctid)
      : undefined;

    if (rec.type === 'INSERT') {
      const targetCtid = rec.ctid ?? rec.afterImage?.ctid;
      clrBefore = rec.afterImage ? cloneTuple(rec.afterImage) : null;
      clrAfter = null;
      if (targetCtid) {
        clrCtid = cloneTupleId(targetCtid);
        const page = this.tryFetchPage(bufferPool, targetCtid.pageId, rec.tableName);
        if (page) {
          let dirty = false;
          try {
            page.deleteTupleSlot(targetCtid.slotIndex, clrLsn);
            this.ensurePageLsn(page, clrLsn);
            bufferPool.markDirty(targetCtid.pageId, clrLsn);
            repairedPages?.add(targetCtid.pageId);
            dirty = true;
          } finally {
            bufferPool.unpinPage(targetCtid.pageId, dirty);
          }
        }
      }
    } else if (rec.type === 'DELETE') {
      const targetCtid = rec.ctid ?? rec.beforeImage?.ctid;
      clrBefore = null;
      clrAfter = rec.beforeImage ? cloneTuple(rec.beforeImage) : null;
      if (targetCtid) {
        clrCtid = cloneTupleId(targetCtid);
        const page = this.tryFetchPage(bufferPool, targetCtid.pageId, rec.tableName);
        if (page) {
          let dirty = false;
          try {
            const restored = page.restoreTupleAlive(targetCtid.slotIndex, clrLsn);
            if (!restored && rec.beforeImage) {
              page.insertTupleAtSlot(
                targetCtid.slotIndex,
                {
                  xmin: rec.beforeImage.xmin,
                  xmax: rec.beforeImage.xmax,
                  data: rec.beforeImage.data,
                },
                clrLsn
              );
            }
            this.ensurePageLsn(page, clrLsn);
            bufferPool.markDirty(targetCtid.pageId, clrLsn);
            repairedPages?.add(targetCtid.pageId);
            dirty = true;
          } finally {
            bufferPool.unpinPage(targetCtid.pageId, dirty);
          }
        }
      }
    } else if (rec.type === 'UPDATE') {
      const oldCtid = rec.beforeImage?.ctid ?? rec.ctid;
      const newCtid = rec.afterImage?.ctid ?? rec.ctid;
      clrBefore = rec.afterImage ? cloneTuple(rec.afterImage) : null;
      clrAfter = rec.beforeImage ? cloneTuple(rec.beforeImage) : null;
      clrCtid = oldCtid ? cloneTupleId(oldCtid) : clrCtid;

      this.revertUpdatePair(
        oldCtid,
        newCtid,
        rec.beforeImage ?? null,
        clrLsn,
        rec.tableName,
        bufferPool,
        repairedPages
      );
    }

    const clr: WalRecord = {
      lsn: clrLsn,
      prevLsn: tx.lastLsn,
      txId: tx.txId,
      type: 'CLR',
      tableName: rec.tableName,
      ctid: clrCtid,
      pageId: clrCtid?.pageId ?? rec.pageId,
      beforeImage: clrBefore,
      afterImage: clrAfter,
      undoNextLsn: rec.prevLsn,
      timestamp: Date.now(),
    };
    this.appendWalRecord(clr);
    tx.lastLsn = clrLsn;
    return clr;
  }

  private revertUpdatePair(
    oldCtid: TupleId | undefined,
    newCtid: TupleId | undefined,
    beforeImage: TupleRecord | null,
    lsn: number,
    tableName: string | undefined,
    bufferPool: BufferPoolManager,
    repairedPages?: Set<number>
  ): void {
    if (oldCtid && newCtid && oldCtid.pageId === newCtid.pageId) {
      const page = this.tryFetchPage(bufferPool, oldCtid.pageId, tableName);
      if (!page) {
        return;
      }
      let dirty = false;
      try {
        page.deleteTupleSlot(newCtid.slotIndex, lsn);
        const restored = page.restoreTupleAlive(oldCtid.slotIndex, lsn);
        if (!restored && beforeImage) {
          page.insertTupleAtSlot(
            oldCtid.slotIndex,
            {
              xmin: beforeImage.xmin,
              xmax: beforeImage.xmax,
              data: beforeImage.data,
            },
            lsn
          );
        }
        this.ensurePageLsn(page, lsn);
        bufferPool.markDirty(oldCtid.pageId, lsn);
        repairedPages?.add(oldCtid.pageId);
        dirty = true;
      } finally {
        bufferPool.unpinPage(oldCtid.pageId, dirty);
      }
      return;
    }

    if (newCtid) {
      const newPage = this.tryFetchPage(bufferPool, newCtid.pageId, tableName);
      if (newPage) {
        let dirty = false;
        try {
          newPage.deleteTupleSlot(newCtid.slotIndex, lsn);
          this.ensurePageLsn(newPage, lsn);
          bufferPool.markDirty(newCtid.pageId, lsn);
          repairedPages?.add(newCtid.pageId);
          dirty = true;
        } finally {
          bufferPool.unpinPage(newCtid.pageId, dirty);
        }
      }
    }

    if (oldCtid) {
      const oldPage = this.tryFetchPage(bufferPool, oldCtid.pageId, tableName);
      if (oldPage) {
        let dirty = false;
        try {
          const restored = oldPage.restoreTupleAlive(oldCtid.slotIndex, lsn);
          if (!restored && beforeImage) {
            oldPage.insertTupleAtSlot(
              oldCtid.slotIndex,
              {
                xmin: beforeImage.xmin,
                xmax: beforeImage.xmax,
                data: beforeImage.data,
              },
              lsn
            );
          }
          this.ensurePageLsn(oldPage, lsn);
          bufferPool.markDirty(oldCtid.pageId, lsn);
          repairedPages?.add(oldCtid.pageId);
          dirty = true;
        } finally {
          bufferPool.unpinPage(oldCtid.pageId, dirty);
        }
      }
    }
  }

  /**
   * Re-applies a WAL record during ARIES Phase 2 REDO for each affected page
   * present in the DirtyPageTable whose on-page LSN is strictly less than `rec.lsn`.
   */
  private applyRedoRecord(
    rec: WalRecord,
    dpt: Map<number, number>,
    bufferPool: BufferPoolManager
  ): number[] {
    const redonePages: number[] = [];

    if (rec.type === 'INSERT') {
      const ctid = rec.ctid ?? rec.afterImage?.ctid;
      const after = rec.afterImage;
      if (!ctid || !after) {
        return redonePages;
      }
      if (this.isPageInDpt(ctid.pageId, rec.lsn, dpt)) {
        const applied = this.withPage(bufferPool, ctid.pageId, rec.tableName, (page) => {
          if (page.getHeader().lsn >= rec.lsn) {
            return false;
          }
          page.insertTupleAtSlot(
            ctid.slotIndex,
            { xmin: after.xmin, xmax: after.xmax, data: after.data },
            rec.lsn
          );
          this.ensurePageLsn(page, rec.lsn);
          bufferPool.markDirty(ctid.pageId, rec.lsn);
          return true;
        });
        if (applied) {
          redonePages.push(ctid.pageId);
        }
      }
      return redonePages;
    }

    if (rec.type === 'DELETE') {
      const ctid = rec.ctid ?? rec.beforeImage?.ctid;
      if (!ctid) {
        return redonePages;
      }
      if (this.isPageInDpt(ctid.pageId, rec.lsn, dpt)) {
        const applied = this.withPage(bufferPool, ctid.pageId, rec.tableName, (page) => {
          if (page.getHeader().lsn >= rec.lsn) {
            return false;
          }
          const marked = page.markTupleDead(ctid.slotIndex, rec.txId, rec.lsn);
          if (!marked && rec.beforeImage) {
            page.insertTupleAtSlot(
              ctid.slotIndex,
              {
                xmin: rec.beforeImage.xmin,
                xmax: rec.txId,
                data: rec.beforeImage.data,
              },
              rec.lsn
            );
          }
          this.ensurePageLsn(page, rec.lsn);
          bufferPool.markDirty(ctid.pageId, rec.lsn);
          return true;
        });
        if (applied) {
          redonePages.push(ctid.pageId);
        }
      }
      return redonePages;
    }

    if (rec.type === 'UPDATE') {
      const oldCtid = rec.beforeImage?.ctid ?? rec.ctid;
      const newCtid = rec.afterImage?.ctid ?? rec.ctid;
      const after = rec.afterImage;
      if (oldCtid && newCtid && oldCtid.pageId === newCtid.pageId) {
        const pid = oldCtid.pageId;
        if (this.isPageInDpt(pid, rec.lsn, dpt)) {
          const applied = this.withPage(bufferPool, pid, rec.tableName, (page) => {
            // Capture page LSN before mutating either slot on the shared page.
            if (page.getHeader().lsn >= rec.lsn) {
              return false;
            }
            const marked = page.markTupleDead(oldCtid.slotIndex, rec.txId, rec.lsn);
            if (!marked && rec.beforeImage) {
              page.insertTupleAtSlot(
                oldCtid.slotIndex,
                {
                  xmin: rec.beforeImage.xmin,
                  xmax: rec.txId,
                  data: rec.beforeImage.data,
                },
                rec.lsn
              );
            }
            if (after) {
              page.insertTupleAtSlot(
                newCtid.slotIndex,
                { xmin: after.xmin, xmax: after.xmax, data: after.data },
                rec.lsn
              );
            }
            this.ensurePageLsn(page, rec.lsn);
            bufferPool.markDirty(pid, rec.lsn);
            return true;
          });
          if (applied) {
            redonePages.push(pid);
          }
        }
        return redonePages;
      }

      if (oldCtid && this.isPageInDpt(oldCtid.pageId, rec.lsn, dpt)) {
        const applied = this.withPage(bufferPool, oldCtid.pageId, rec.tableName, (page) => {
          if (page.getHeader().lsn >= rec.lsn) {
            return false;
          }
          const marked = page.markTupleDead(oldCtid.slotIndex, rec.txId, rec.lsn);
          if (!marked && rec.beforeImage) {
            page.insertTupleAtSlot(
              oldCtid.slotIndex,
              {
                xmin: rec.beforeImage.xmin,
                xmax: rec.txId,
                data: rec.beforeImage.data,
              },
              rec.lsn
            );
          }
          this.ensurePageLsn(page, rec.lsn);
          bufferPool.markDirty(oldCtid.pageId, rec.lsn);
          return true;
        });
        if (applied) {
          redonePages.push(oldCtid.pageId);
        }
      }

      if (newCtid && after && this.isPageInDpt(newCtid.pageId, rec.lsn, dpt)) {
        const applied = this.withPage(bufferPool, newCtid.pageId, rec.tableName, (page) => {
          if (page.getHeader().lsn >= rec.lsn) {
            return false;
          }
          page.insertTupleAtSlot(
            newCtid.slotIndex,
            { xmin: after.xmin, xmax: after.xmax, data: after.data },
            rec.lsn
          );
          this.ensurePageLsn(page, rec.lsn);
          bufferPool.markDirty(newCtid.pageId, rec.lsn);
          return true;
        });
        if (applied) {
          redonePages.push(newCtid.pageId);
        }
      }
      return redonePages;
    }

    if (rec.type === 'CLR') {
      return this.applyRedoClr(rec, dpt, bufferPool);
    }

    return redonePages;
  }

  private applyRedoClr(
    rec: WalRecord,
    dpt: Map<number, number>,
    bufferPool: BufferPoolManager
  ): number[] {
    const redonePages: number[] = [];
    const removeCtid = rec.beforeImage?.ctid ?? (!rec.afterImage ? rec.ctid : undefined);
    const restoreCtid = rec.afterImage?.ctid ?? (!rec.beforeImage ? rec.ctid : undefined);

    if (
      rec.beforeImage &&
      rec.afterImage &&
      removeCtid &&
      restoreCtid &&
      removeCtid.pageId === restoreCtid.pageId
    ) {
      const pid = removeCtid.pageId;
      if (this.isPageInDpt(pid, rec.lsn, dpt)) {
        const applied = this.withPage(bufferPool, pid, rec.tableName, (page) => {
          if (page.getHeader().lsn >= rec.lsn) {
            return false;
          }
          page.deleteTupleSlot(removeCtid.slotIndex, rec.lsn);
          const restored = page.restoreTupleAlive(restoreCtid.slotIndex, rec.lsn);
          if (!restored && rec.afterImage) {
            page.insertTupleAtSlot(
              restoreCtid.slotIndex,
              {
                xmin: rec.afterImage.xmin,
                xmax: rec.afterImage.xmax,
                data: rec.afterImage.data,
              },
              rec.lsn
            );
          }
          this.ensurePageLsn(page, rec.lsn);
          bufferPool.markDirty(pid, rec.lsn);
          return true;
        });
        if (applied) {
          redonePages.push(pid);
        }
      }
      return redonePages;
    }

    if (rec.beforeImage && removeCtid && this.isPageInDpt(removeCtid.pageId, rec.lsn, dpt)) {
      const applied = this.withPage(
        bufferPool,
        removeCtid.pageId,
        rec.tableName,
        (page) => {
          if (page.getHeader().lsn >= rec.lsn) {
            return false;
          }
          page.deleteTupleSlot(removeCtid.slotIndex, rec.lsn);
          this.ensurePageLsn(page, rec.lsn);
          bufferPool.markDirty(removeCtid.pageId, rec.lsn);
          return true;
        }
      );
      if (applied) {
        redonePages.push(removeCtid.pageId);
      }
    }

    if (rec.afterImage && restoreCtid && this.isPageInDpt(restoreCtid.pageId, rec.lsn, dpt)) {
      const afterImage = rec.afterImage;
      const applied = this.withPage(
        bufferPool,
        restoreCtid.pageId,
        rec.tableName,
        (page) => {
          if (page.getHeader().lsn >= rec.lsn) {
            return false;
          }
          const restored = page.restoreTupleAlive(restoreCtid.slotIndex, rec.lsn);
          if (!restored) {
            page.insertTupleAtSlot(
              restoreCtid.slotIndex,
              {
                xmin: afterImage.xmin,
                xmax: afterImage.xmax,
                data: afterImage.data,
              },
              rec.lsn
            );
          }
          this.ensurePageLsn(page, rec.lsn);
          bufferPool.markDirty(restoreCtid.pageId, rec.lsn);
          return true;
        }
      );
      if (applied) {
        redonePages.push(restoreCtid.pageId);
      }
    }

    return redonePages;
  }

  private isPageInDpt(
    pageId: number,
    recordLsn: number,
    dpt: Map<number, number>
  ): boolean {
    const recLsn = dpt.get(pageId);
    return recLsn !== undefined && recordLsn >= recLsn;
  }

  private withPage(
    bufferPool: BufferPoolManager,
    pageId: number,
    relationName: string | undefined,
    fn: (page: SlottedPage) => boolean
  ): boolean {
    const page = this.tryFetchPage(bufferPool, pageId, relationName);
    if (!page) {
      return false;
    }
    let dirty = false;
    try {
      dirty = fn(page);
      return dirty;
    } finally {
      bufferPool.unpinPage(pageId, dirty);
    }
  }
}
