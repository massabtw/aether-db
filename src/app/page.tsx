'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  ChevronRight,
  Cpu,
  Database,
  FileCode2,
  GitBranch,
  HardDrive,
  Layers,
  Network,
  Play,
  RotateCcw,
  ShieldAlert,
  Sparkles,
  Table2,
  Terminal,
  Zap,
} from 'lucide-react';
import {
  BTreeAndHnswCanvas,
  type VisualizerMode,
} from '@/components/BTreeAndHnswCanvas';
import { SlottedPageInspector } from '@/components/SlottedPageInspector';
import {
  MvccAndWalLab,
  type MvccSessionState,
  type VacuumStats,
} from '@/components/MvccAndWalLab';
import {
  createPresetDatabase,
  PRESET_QUERIES,
  type PresetQuery,
} from '@/engine/presets';
import type { AetherDatabase } from '@/engine/sqlCompiler';
import type {
  AriesRecoveryReport,
  BTreeSnapshot,
  BTreeTraversalTrace,
  BufferPoolMetrics,
  CatalogSnapshot,
  ExplainNode,
  HnswSearchTrace,
  HnswSnapshot,
  PageInspectionReport,
  QueryExecutionResult,
  SqlValue,
  TransactionInfo,
  WalRecord,
} from '@/engine/types';

type StudioTab = 'canvas' | 'pages' | 'mvcc';

interface EngineUiSnapshot {
  catalog: CatalogSnapshot;
  bufferPool: BufferPoolMetrics;
  pageIds: number[];
  walRecords: WalRecord[];
  transactions: TransactionInfo[];
  isCrashed: boolean;
  lastRecoveryReport: AriesRecoveryReport | null;
}

const EMPTY_SESSION: MvccSessionState = {
  tx: null,
  rows: [],
  log: [],
};

function formatResultCell(val: SqlValue): { text: string; title?: string; isVector?: boolean } {
  if (val === null) return { text: 'NULL' };
  if (typeof val === 'boolean') return { text: val ? 'true' : 'false' };
  if (typeof val === 'number') {
    if (Number.isInteger(val)) return { text: String(val) };
    return { text: val.toFixed(4) };
  }
  if (Array.isArray(val)) {
    const preview = val
      .slice(0, 6)
      .map((n) => (typeof n === 'number' ? n.toFixed(3) : String(n)))
      .join(', ');
    return {
      text: `[vec ${val.length}D]`,
      title: `[${preview}${val.length > 6 ? ', ...' : ''}]`,
      isVector: true,
    };
  }
  return { text: String(val), title: String(val) };
}

function getOperatorBadgeClass(operator: ExplainNode['operator']): string {
  switch (operator) {
    case 'HnswVectorScan':
      return 'border-violet-500/50 bg-violet-500/15 text-violet-300';
    case 'IndexSeek':
    case 'IndexRangeScan':
      return 'border-cyan-400/50 bg-cyan-500/15 text-cyan-300';
    case 'SeqScan':
      return 'border-amber-400/50 bg-amber-500/15 text-amber-300';
    case 'HashJoin':
    case 'NestedLoopJoin':
      return 'border-emerald-400/50 bg-emerald-500/15 text-emerald-300';
    case 'Insert':
    case 'Update':
    case 'Delete':
      return 'border-rose-500/50 bg-rose-500/15 text-rose-300';
    default:
      return 'border-slate-700 bg-slate-800/80 text-slate-300';
  }
}

function ExplainPlanTree({
  node,
  depth = 0,
}: {
  node: ExplainNode;
  depth?: number;
}) {
  return (
    <div className={depth > 0 ? 'ml-4 border-l border-slate-800 pl-3 mt-2' : ''}>
      <div className="rounded-lg border border-slate-800/90 bg-slate-950/90 px-3 py-2 font-mono text-[11px]">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span
              className={`rounded border px-2 py-0.5 text-[10px] font-bold ${getOperatorBadgeClass(
                node.operator
              )}`}
            >
              {node.operator}
            </span>
            {node.relation && (
              <span className="text-slate-200 font-semibold">{node.relation}</span>
            )}
            {node.indexName && (
              <span className="rounded border border-slate-700 bg-slate-900 px-1.5 py-0.5 text-[10px] text-cyan-300">
                via {node.indexName}
              </span>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2 text-[10px] text-slate-400">
            <span className="rounded bg-slate-900 px-1.5 py-0.5 text-amber-300">
              cost={node.estimatedCost.toFixed(2)}
            </span>
            <span className="rounded bg-slate-900 px-1.5 py-0.5 text-emerald-300">
              rows={node.actualRows}
            </span>
            <span className="rounded bg-slate-900 px-1.5 py-0.5 text-slate-300">
              scanned={node.rowsScanned}
            </span>
            <span className="rounded bg-slate-900 px-1.5 py-0.5 text-cyan-300">
              pages={node.pagesTouched}
            </span>
            <span className="rounded bg-slate-900 px-1.5 py-0.5 text-violet-300">
              {node.executionTimeUs}µs
            </span>
          </div>
        </div>
        {node.detail && (
          <div className="mt-1 text-[10px] text-slate-400 break-words">{node.detail}</div>
        )}
      </div>
      {node.children.map((child, idx) => (
        <ExplainPlanTree key={`${child.operator}-${depth}-${idx}`} node={child} depth={depth + 1} />
      ))}
    </div>
  );
}

function findPlanIndexName(node?: ExplainNode): string | undefined {
  if (!node) return undefined;
  if (node.indexName) return node.indexName;
  for (const child of node.children) {
    const found = findPlanIndexName(child);
    if (found) return found;
  }
  return undefined;
}

function inferTableFromSelectSql(sql: string, availableTables: string[]): string | null {
  const match = /\b(?:FROM|INTO|UPDATE)\s+([a-zA-Z_][a-zA-Z0-9_]*)/i.exec(sql);
  if (!match) return null;
  const candidate = match[1].toLowerCase();
  const found = availableTables.find((t) => t.toLowerCase() === candidate);
  return found ?? null;
}

export default function AetherStudioPage() {
  const dbRef = useRef<AetherDatabase | null>(null);

  const [mounted, setMounted] = useState(false);
  const [studioTab, setStudioTab] = useState<StudioTab>('canvas');

  // Engine telemetry snapshots
  const [engineSnap, setEngineSnap] = useState<EngineUiSnapshot | null>(null);
  const [selectedPageId, setSelectedPageId] = useState<number | null>(null);
  const [pageInspection, setPageInspection] = useState<PageInspectionReport | null>(null);

  // Index visualizer state
  const [canvasMode, setCanvasMode] = useState<VisualizerMode>('btree');
  const [selectedIndexName, setSelectedIndexName] = useState<string>('idx_tx_id');
  const [btreeSnapshot, setBtreeSnapshot] = useState<BTreeSnapshot | null>(null);
  const [btreeTrace, setBtreeTrace] = useState<BTreeTraversalTrace | null>(null);
  const [hnswSnapshot, setHnswSnapshot] = useState<HnswSnapshot | null>(null);
  const [hnswTrace, setHnswTrace] = useState<HnswSearchTrace | null>(null);

  // SQL Workbench state
  const [sqlInput, setSqlInput] = useState<string>(PRESET_QUERIES[0].sql);
  const [activePresetId, setActivePresetId] = useState<string | null>(PRESET_QUERIES[0].id);
  const [queryResult, setQueryResult] = useState<QueryExecutionResult | null>(null);
  const [showExplainTree, setShowExplainTree] = useState<boolean>(true);

  // MVCC & ARIES Lab state
  const [mvccTable, setMvccTable] = useState<string>('accounts');
  const [txASession, setTxASession] = useState<MvccSessionState>(EMPTY_SESSION);
  const [txBSession, setTxBSession] = useState<MvccSessionState>(EMPTY_SESSION);
  const [vacuumStats, setVacuumStats] = useState<VacuumStats | null>(null);

  const pickPreferredPageId = useCallback((db: AetherDatabase, currentPageId: number | null): number | null => {
    const ids = db.listPageIds();
    if (ids.length === 0) return null;
    if (currentPageId !== null && ids.includes(currentPageId)) {
      return currentPageId;
    }
    // Prefer a cloud_transactions page containing MVCC dead tuples so Page X-Ray is immediately rich
    for (const pid of ids) {
      const rep = db.inspectPage(pid);
      if (rep && rep.tuples.some((t) => t.status === 'dead')) {
        return pid;
      }
    }
    return ids[0];
  }, []);

  const refreshAllFromDb = useCallback(
    (
      overridePageId?: number | null,
      overrideIndexName?: string,
      overrideMvccTable?: string
    ) => {
      const db = dbRef.current;
      if (!db) return;

      const catalog = db.getCatalogSnapshot();
      const bufferPool = db.getBufferPoolMetrics();
      const pageIds = db.listPageIds();
      const walRecords = db.getWalRecords();
      const transactions = db.getAllTransactions();
      const isCrashed = db.getIsCrashed();
      const lastRecoveryReport = db.getLastRecoveryReport();

      setEngineSnap({
        catalog,
        bufferPool,
        pageIds,
        walRecords,
        transactions,
        isCrashed,
        lastRecoveryReport,
      });

      // Resolve selected page & inspection
      const nextPageId = pickPreferredPageId(
        db,
        overridePageId !== undefined ? overridePageId : selectedPageId
      );
      setSelectedPageId(nextPageId);
      setPageInspection(nextPageId !== null ? db.inspectPage(nextPageId) : null);

      // Resolve B+Tree & HNSW snapshots
      const btreeIndexes = catalog.indexes.filter((i) => i.type === 'BTREE');
      const hnswIndexes = catalog.indexes.filter((i) => i.type === 'HNSW');
      const targetIdxName = overrideIndexName ?? selectedIndexName;
      const targetIdx = catalog.indexes.find(
        (i) => i.name.toLowerCase() === targetIdxName.toLowerCase()
      );

      const resolvedBTreeIdx =
        targetIdx?.type === 'BTREE'
          ? targetIdx.name
          : btreeIndexes.find((i) => i.name === 'idx_tx_id')?.name ?? btreeIndexes[0]?.name;
      const resolvedHnswIdx =
        targetIdx?.type === 'HNSW'
          ? targetIdx.name
          : hnswIndexes.find((i) => i.name === 'idx_docs_embedding')?.name ?? hnswIndexes[0]?.name;

      setBtreeSnapshot(resolvedBTreeIdx ? db.getBTreeSnapshot(resolvedBTreeIdx) : null);
      setHnswSnapshot(resolvedHnswIdx ? db.getHnswSnapshot(resolvedHnswIdx) : null);

      if (!targetIdx && catalog.indexes.length > 0) {
        const fallback = resolvedBTreeIdx ?? resolvedHnswIdx ?? catalog.indexes[0].name;
        setSelectedIndexName(fallback);
      }

      // Refresh MVCC session snapshots & visible rows safely
      const targetTbl = overrideMvccTable ?? mvccTable;
      const tableExists = catalog.tables.some(
        (t) => t.name.toLowerCase() === targetTbl.toLowerCase()
      );
      const effectiveTbl = tableExists
        ? targetTbl
        : catalog.tables.find((t) => t.name === 'accounts')?.name ?? catalog.tables[0]?.name ?? '';

      const txMap = new Map(transactions.map((t) => [t.txId, t]));

      const refreshSession = (prev: MvccSessionState): MvccSessionState => {
        const updatedTx = prev.tx ? txMap.get(prev.tx.txId) ?? prev.tx : null;
        let rows = prev.rows;
        if (effectiveTbl && !isCrashed) {
          try {
            const readTxId = updatedTx?.state === 'ACTIVE' ? updatedTx.txId : undefined;
            rows = db.getTableRows(effectiveTbl, readTxId);
          } catch {
            // Keep existing rows if table was dropped
          }
        }
        return {
          ...prev,
          tx: updatedTx,
          rows,
        };
      };

      setTxASession(refreshSession);
      setTxBSession(refreshSession);
    },
    [selectedPageId, selectedIndexName, mvccTable, pickPreferredPageId]
  );

  // Initialize AetherDatabase once on client mount
  useEffect(() => {
    const db = createPresetDatabase();
    dbRef.current = db;

    // Run initial preset query so Results + HNSW/B+Tree Canvas look alive immediately
    const initialPreset = PRESET_QUERIES[0];
    const res = db.execute(initialPreset.sql);
    setQueryResult(res);
    if (res.hnswTrace) {
      setHnswTrace(res.hnswTrace);
      setCanvasMode('hnsw');
      setSelectedIndexName('idx_docs_embedding');
    } else if (res.btreeTrace) {
      setBtreeTrace(res.btreeTrace);
      setCanvasMode('btree');
      setSelectedIndexName('idx_tx_id');
    }

    // Seed initial MVCC session row previews
    const initialAccountRows = db.getTableRows('accounts');
    setTxASession({
      tx: null,
      rows: initialAccountRows,
      log: ['Ready on table `accounts` (5 committed rows). Click BEGIN to start Session A.'],
    });
    setTxBSession({
      tx: null,
      rows: initialAccountRows,
      log: ['Ready on table `accounts` (5 committed rows). Click BEGIN to start Session B.'],
    });

    const catalog = db.getCatalogSnapshot();
    const firstDeadPage =
      db.listPageIds().find((pid) => db.inspectPage(pid)?.tuples.some((t) => t.status === 'dead')) ??
      db.listPageIds()[0] ??
      null;

    setEngineSnap({
      catalog,
      bufferPool: db.getBufferPoolMetrics(),
      pageIds: db.listPageIds(),
      walRecords: db.getWalRecords(),
      transactions: db.getAllTransactions(),
      isCrashed: db.getIsCrashed(),
      lastRecoveryReport: db.getLastRecoveryReport(),
    });
    setSelectedPageId(firstDeadPage);
    setPageInspection(firstDeadPage !== null ? db.inspectPage(firstDeadPage) : null);
    setBtreeSnapshot(db.getBTreeSnapshot('idx_tx_id'));
    setHnswSnapshot(db.getHnswSnapshot('idx_docs_embedding'));
    setMounted(true);
  }, []);

  const executeSqlInWorkbench = useCallback(
    (sqlToRun: string, options?: { preset?: PresetQuery; forceExplainAnalyze?: boolean }) => {
      const db = dbRef.current;
      if (!db) return;

      let finalSql = sqlToRun.trim();
      if (!finalSql) return;

      if (options?.forceExplainAnalyze) {
        if (/^\s*EXPLAIN\s+(?!ANALYZE\b)/i.test(finalSql)) {
          finalSql = finalSql.replace(/^\s*EXPLAIN\s+/i, 'EXPLAIN ANALYZE ');
        } else if (!/^\s*EXPLAIN\b/i.test(finalSql)) {
          finalSql = `EXPLAIN ANALYZE ${finalSql}`;
        }
      }

      const res = db.execute(finalSql);
      setQueryResult(res);

      let nextIndexName: string | undefined;
      const planIdx = findPlanIndexName(res.explainPlan);
      const catalog = db.getCatalogSnapshot();
      const sqlTargetTable = inferTableFromSelectSql(
        finalSql,
        catalog.tables.map((t) => t.name)
      );

      if (res.hnswTrace) {
        setHnswTrace(res.hnswTrace);
        setCanvasMode('hnsw');
        const matchedHnsw =
          planIdx ??
          catalog.indexes.find(
            (i) =>
              i.type === 'HNSW' &&
              (!sqlTargetTable || i.tableName.toLowerCase() === sqlTargetTable.toLowerCase())
          )?.name ??
          catalog.indexes.find((i) => i.type === 'HNSW')?.name;
        if (matchedHnsw) {
          nextIndexName = matchedHnsw;
          setSelectedIndexName(matchedHnsw);
        }
      }
      if (res.btreeTrace) {
        setBtreeTrace(res.btreeTrace);
        if (!res.hnswTrace) {
          setCanvasMode('btree');
          const matchedBTree =
            planIdx ??
            catalog.indexes.find(
              (i) =>
                i.type === 'BTREE' &&
                (!sqlTargetTable || i.tableName.toLowerCase() === sqlTargetTable.toLowerCase())
            )?.name ??
            catalog.indexes.find((i) => i.type === 'BTREE')?.name;
          if (matchedBTree) {
            nextIndexName = matchedBTree;
            setSelectedIndexName(matchedBTree);
          }
        }
      }

      if (options?.preset) {
        if (options.preset.highlightPanel === 'page') {
          setStudioTab('pages');
        } else if (options.preset.highlightPanel === 'btree') {
          setStudioTab('canvas');
          setCanvasMode('btree');
          if (!nextIndexName) {
            const matched =
              catalog.indexes.find(
                (i) =>
                  i.type === 'BTREE' &&
                  (!sqlTargetTable || i.tableName.toLowerCase() === sqlTargetTable.toLowerCase())
              )?.name ?? catalog.indexes.find((i) => i.type === 'BTREE')?.name;
            if (matched) {
              nextIndexName = matched;
              setSelectedIndexName(matched);
            }
          }
        } else if (options.preset.highlightPanel === 'hnsw') {
          setStudioTab('canvas');
          setCanvasMode('hnsw');
        } else if (options.preset.highlightPanel === 'mvcc') {
          setStudioTab('mvcc');
        }
      }

      if (res.commandType === 'VACUUM') {
        setVacuumStats({
          reclaimedTuples: Number(res.rows[0]?.reclaimed_tuples ?? 0),
          reclaimedBytes: Number(res.rows[0]?.reclaimed_bytes ?? 0),
          pagesCompacted: [],
        });
      }

      refreshAllFromDb(undefined, nextIndexName);
    },
    [refreshAllFromDb]
  );

  const handleSelectPage = useCallback((pageId: number) => {
    const db = dbRef.current;
    if (!db) return;
    setSelectedPageId(pageId);
    setPageInspection(db.inspectPage(pageId));
  }, []);

  const handleFlushAllPages = useCallback(() => {
    const db = dbRef.current;
    if (!db) return;
    db.flushAllPages();
    refreshAllFromDb();
  }, [refreshAllFromDb]);

  const handleCorruptByteTest = useCallback(
    (pageId: number, offset: number) => {
      const db = dbRef.current;
      if (!db) return;
      const updated = db.corruptPageByteForTest(pageId, offset);
      setSelectedPageId(pageId);
      setPageInspection(updated);
      refreshAllFromDb(pageId);
    },
    [refreshAllFromDb]
  );

  const handleSelectIndex = useCallback((name: string) => {
    const db = dbRef.current;
    if (!db) return;
    setSelectedIndexName(name);
    const catalog = db.getCatalogSnapshot();
    const idx = catalog.indexes.find((i) => i.name === name);
    if (idx?.type === 'HNSW') {
      setCanvasMode('hnsw');
      setHnswSnapshot(db.getHnswSnapshot(name));
    } else if (idx?.type === 'BTREE') {
      setCanvasMode('btree');
      setBtreeSnapshot(db.getBTreeSnapshot(name));
    }
  }, []);

  const handleResetEngine = useCallback(() => {
    const db = dbRef.current;
    if (!db) return;
    if (db.resetToDefault) {
      db.resetToDefault();
    } else {
      dbRef.current = createPresetDatabase();
    }
    const activeDb = dbRef.current!;
    const preset0 = PRESET_QUERIES[0];
    setSqlInput(preset0.sql);
    setActivePresetId(preset0.id);
    const res = activeDb.execute(preset0.sql);
    setQueryResult(res);
    setBtreeTrace(null);
    setHnswTrace(res.hnswTrace ?? null);
    setCanvasMode(res.hnswTrace ? 'hnsw' : 'btree');
    setSelectedIndexName(res.hnswTrace ? 'idx_docs_embedding' : 'idx_tx_id');
    setVacuumStats(null);
    setMvccTable('accounts');
    const accountRows = activeDb.getTableRows('accounts');
    setTxASession({
      tx: null,
      rows: accountRows,
      log: ['Engine reset to preset state. Click BEGIN to start Session A.'],
    });
    setTxBSession({
      tx: null,
      rows: accountRows,
      log: ['Engine reset to preset state. Click BEGIN to start Session B.'],
    });
    const deadPid =
      activeDb
        .listPageIds()
        .find((pid) => activeDb.inspectPage(pid)?.tuples.some((t) => t.status === 'dead')) ??
      activeDb.listPageIds()[0] ??
      null;
    refreshAllFromDb(deadPid, res.hnswTrace ? 'idx_docs_embedding' : 'idx_tx_id', 'accounts');
  }, [refreshAllFromDb]);

  // MVCC Dual-Session Handlers
  const handleBeginTx = useCallback(
    (slot: 'A' | 'B') => {
      const db = dbRef.current;
      if (!db) return;
      try {
        const tx = db.beginTransaction();
        const rows = db.getTableRows(mvccTable, tx.txId);
        const msg = `BEGIN Tx #${tx.txId} · snapshot { xmin:${tx.snapshot.xmin}, xmax:${tx.snapshot.xmax}, active:[${tx.snapshot.activeTxIds.join(', ')}] }`;
        const updater = (prev: MvccSessionState): MvccSessionState => ({
          tx,
          rows,
          log: [...prev.log.slice(-19), msg],
        });
        if (slot === 'A') setTxASession(updater);
        else setTxBSession(updater);
        refreshAllFromDb();
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        const updater = (prev: MvccSessionState): MvccSessionState => ({
          ...prev,
          log: [...prev.log.slice(-19), `ERROR: ${errMsg}`],
        });
        if (slot === 'A') setTxASession(updater);
        else setTxBSession(updater);
      }
    },
    [mvccTable, refreshAllFromDb]
  );

  const handleCommitTx = useCallback(
    (slot: 'A' | 'B') => {
      const db = dbRef.current;
      if (!db) return;
      const session = slot === 'A' ? txASession : txBSession;
      if (!session.tx || session.tx.state !== 'ACTIVE') return;
      try {
        const rec = db.commitTransaction(session.tx.txId);
        const msg = `COMMIT Tx #${session.tx.txId} · WAL LSN #${rec.lsn}`;
        const appendLog = (prev: MvccSessionState): MvccSessionState => ({
          ...prev,
          log: [...prev.log.slice(-19), msg],
        });
        if (slot === 'A') setTxASession(appendLog);
        else setTxBSession(appendLog);
        refreshAllFromDb();
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        const appendErr = (prev: MvccSessionState): MvccSessionState => ({
          ...prev,
          log: [...prev.log.slice(-19), `COMMIT ERROR: ${errMsg}`],
        });
        if (slot === 'A') setTxASession(appendErr);
        else setTxBSession(appendErr);
      }
    },
    [txASession, txBSession, refreshAllFromDb]
  );

  const handleRollbackTx = useCallback(
    (slot: 'A' | 'B') => {
      const db = dbRef.current;
      if (!db) return;
      const session = slot === 'A' ? txASession : txBSession;
      if (!session.tx || session.tx.state !== 'ACTIVE') return;
      try {
        const rec = db.rollbackTransaction(session.tx.txId);
        const msg = `ROLLBACK Tx #${session.tx.txId} · CLR/ABORT LSN #${rec.lsn}`;
        const appendLog = (prev: MvccSessionState): MvccSessionState => ({
          ...prev,
          log: [...prev.log.slice(-19), msg],
        });
        if (slot === 'A') setTxASession(appendLog);
        else setTxBSession(appendLog);
        refreshAllFromDb();
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        const appendErr = (prev: MvccSessionState): MvccSessionState => ({
          ...prev,
          log: [...prev.log.slice(-19), `ROLLBACK ERROR: ${errMsg}`],
        });
        if (slot === 'A') setTxASession(appendErr);
        else setTxBSession(appendErr);
      }
    },
    [txASession, txBSession, refreshAllFromDb]
  );

  const handleExecuteTxSql = useCallback(
    (slot: 'A' | 'B', sql: string) => {
      const db = dbRef.current;
      if (!db) return;
      const session = slot === 'A' ? txASession : txBSession;
      const activeTxId = session.tx?.state === 'ACTIVE' ? session.tx.txId : undefined;
      const catalogTables = db.getCatalogSnapshot().tables.map((t) => t.name);
      const inferredTable = inferTableFromSelectSql(sql, catalogTables);
      const nextTargetTable = inferredTable ?? mvccTable;
      if (inferredTable && inferredTable !== mvccTable) {
        setMvccTable(inferredTable);
      }

      const res = db.execute(sql, activeTxId);
      const summary = res.ok
        ? `${res.commandType} (${res.rowCount} rows, ${res.executionTimeUs}µs): ${res.message}`
        : `ERR: ${res.error ?? res.message}`;

      const updateTarget = (prev: MvccSessionState): MvccSessionState => ({
        ...prev,
        rows:
          res.ok && res.commandType === 'SELECT'
            ? res.rows
            : prev.rows,
        log: [...prev.log.slice(-19), `> ${sql}`, summary],
      });

      if (slot === 'A') setTxASession(updateTarget);
      else setTxBSession(updateTarget);

      if (res.btreeTrace) setBtreeTrace(res.btreeTrace);
      if (res.hnswTrace) setHnswTrace(res.hnswTrace);
      refreshAllFromDb(undefined, undefined, nextTargetTable);
    },
    [txASession, txBSession, mvccTable, refreshAllFromDb]
  );

  const handleSimulateCrash = useCallback(() => {
    const db = dbRef.current;
    if (!db) return;
    const crash = db.simulatePowerFailureCrash();
    const note = `POWER FAILURE SIMULATED · Dropped ${crash.droppedDirtyPageIds.length} dirty RAM page(s) [${crash.droppedDirtyPageIds.join(', ')}] · Active Tx at crash: [${crash.activeTxIdsAtCrash.join(', ')}] · WAL head LSN #${crash.walHeadLsn}`;
    setTxASession((prev) => ({ ...prev, log: [...prev.log.slice(-19), note] }));
    setTxBSession((prev) => ({ ...prev, log: [...prev.log.slice(-19), note] }));
    refreshAllFromDb();
  }, [refreshAllFromDb]);

  const handleRunAriesRecovery = useCallback(() => {
    const db = dbRef.current;
    if (!db) return;
    const report = db.runAriesRecovery();
    const summary = `ARIES RECOVERY COMPLETE · Winners=[${report.winnerTxIds.join(', ')}] Losers=[${report.loserTxIds.join(', ')}] · Redo=${report.recoveredCount} · Undo=${report.undoneCount}`;
    setTxASession((prev) => ({ ...prev, log: [...prev.log.slice(-19), summary] }));
    setTxBSession((prev) => ({ ...prev, log: [...prev.log.slice(-19), summary] }));
    refreshAllFromDb();
  }, [refreshAllFromDb]);

  const handleRunVacuum = useCallback(() => {
    const db = dbRef.current;
    if (!db) return;
    const vac = db.runVacuum();
    setVacuumStats(vac);
    const note = `VACUUM COMPLETE · Reclaimed ${vac.reclaimedTuples} dead tuple(s), ${vac.reclaimedBytes} bytes across pages [${vac.pagesCompacted.join(', ') || 'none'}]`;
    setTxASession((prev) => ({ ...prev, log: [...prev.log.slice(-19), note] }));
    refreshAllFromDb();
  }, [refreshAllFromDb]);

  // Derived Telemetry for Top Bar
  const topTelemetry = useMemo(() => {
    if (!engineSnap) {
      return {
        hitPct: 0,
        cacheHits: 0,
        diskReads: 0,
        dirtyCount: 0,
        evictions: 0,
        walLsn: 0,
      };
    }
    const bp = engineSnap.bufferPool;
    const total = bp.cacheHits + bp.diskReads;
    const hitPct =
      total > 0
        ? (bp.cacheHits / total) * 100
        : bp.hitRatio > 1
          ? bp.hitRatio
          : bp.hitRatio * 100;
    const walLsn =
      engineSnap.walRecords.length > 0
        ? engineSnap.walRecords[engineSnap.walRecords.length - 1].lsn
        : 0;
    return {
      hitPct,
      cacheHits: bp.cacheHits,
      diskReads: bp.diskReads,
      dirtyCount: bp.dirtyCount,
      evictions: bp.evictions,
      walLsn,
    };
  }, [engineSnap]);

  if (!mounted || !engineSnap) {
    return (
      <main className="min-h-screen bg-slate-950 kernel-grid-bg flex items-center justify-center p-6">
        <div className="rounded-xl border border-slate-800 bg-slate-900/90 px-6 py-5 font-mono text-xs text-cyan-300 shadow-2xl flex items-center gap-3">
          <Cpu className="h-5 w-5 animate-pulse text-cyan-400" />
          <span>BOOTING AETHERDB KERNEL ENGINE · 4KB SLOTTED PAGES &amp; HNSW STUDIO...</span>
        </div>
      </main>
    );
  }

  return (
    <div className="min-h-screen bg-slate-950 kernel-grid-bg text-slate-100 flex flex-col">
      {/* Top Hardware/Kernel Telemetry Header */}
      <header className="sticky top-0 z-30 border-b border-slate-800/90 bg-slate-950/90 backdrop-blur-md">
        <div className="mx-auto flex max-w-[1680px] flex-wrap items-center justify-between gap-3 px-4 py-2.5">
          {/* Brand & Engine Status */}
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex items-center gap-2.5">
              <div className="flex h-9 w-9 items-center justify-center rounded-lg border border-cyan-400/40 bg-cyan-500/15 text-cyan-400 shadow-glow-cyan">
                <Database className="h-5 w-5" />
              </div>
              <div>
                <div className="flex items-center gap-2">
                  <h1 className="font-mono text-sm font-bold tracking-tight text-slate-100">
                    AetherDB
                  </h1>
                  <span className="rounded border border-violet-500/40 bg-violet-500/15 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-violet-300">
                    INTERNALS STUDIO
                  </span>
                </div>
                <p className="font-mono text-[10px] text-slate-400">
                  4KB Slotted Pages · B+Tree · HNSW Vector · MVCC · ARIES WAL
                </p>
              </div>
            </div>

            <div
              className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 font-mono text-[11px] font-bold ${
                engineSnap.isCrashed
                  ? 'border-rose-500/60 bg-rose-500/20 text-rose-300 animate-pulse shadow-glow-rose'
                  : 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
              }`}
            >
              <span
                className={`h-2 w-2 rounded-full ${
                  engineSnap.isCrashed ? 'bg-rose-500' : 'bg-emerald-400'
                }`}
              />
              {engineSnap.isCrashed ? 'CRASHED // RECOVERY REQUIRED' : 'ONLINE'}
            </div>
          </div>

          {/* Live Buffer Pool LRU-K & WAL Telemetry Strip */}
          <div className="flex flex-wrap items-center gap-2 font-mono text-[11px]">
            <div className="flex items-center gap-1.5 rounded-lg border border-slate-800 bg-slate-900/90 px-2.5 py-1">
              <span className="text-slate-500">HIT RATIO</span>
              <span className="font-bold text-emerald-400">
                {topTelemetry.hitPct.toFixed(1)}%
              </span>
            </div>
            <div className="flex items-center gap-1.5 rounded-lg border border-slate-800 bg-slate-900/90 px-2.5 py-1">
              <span className="text-slate-500">HITS</span>
              <span className="font-bold text-cyan-300">{topTelemetry.cacheHits}</span>
            </div>
            <div className="flex items-center gap-1.5 rounded-lg border border-slate-800 bg-slate-900/90 px-2.5 py-1">
              <span className="text-slate-500">DISK READS</span>
              <span className="font-bold text-violet-300">{topTelemetry.diskReads}</span>
            </div>
            <div className="flex items-center gap-1.5 rounded-lg border border-slate-800 bg-slate-900/90 px-2.5 py-1">
              <span className="text-slate-500">DIRTY</span>
              <span
                className={`font-bold ${
                  topTelemetry.dirtyCount > 0 ? 'text-amber-300' : 'text-slate-300'
                }`}
              >
                {topTelemetry.dirtyCount}
              </span>
            </div>
            <div className="flex items-center gap-1.5 rounded-lg border border-slate-800 bg-slate-900/90 px-2.5 py-1">
              <span className="text-slate-500">EVICTIONS</span>
              <span className="font-bold text-rose-300">{topTelemetry.evictions}</span>
            </div>
            <div className="flex items-center gap-1.5 rounded-lg border border-slate-800 bg-slate-900/90 px-2.5 py-1">
              <span className="text-slate-500">WAL LSN</span>
              <span className="font-bold text-cyan-400">#{topTelemetry.walLsn}</span>
            </div>

            <button
              type="button"
              onClick={handleResetEngine}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs font-semibold text-slate-200 transition hover:border-cyan-400/50 hover:text-cyan-300"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              <span>Reset Engine</span>
            </button>
          </div>
        </div>
      </header>

      {/* Main Workbench Grid: Left Sidebar + Right SQL & Internals Studio */}
      <div className="mx-auto grid w-full max-w-[1680px] flex-1 grid-cols-1 gap-4 p-4 lg:grid-cols-12">
        {/* Left Sidebar: Schema & Index Explorer */}
        <aside className="flex flex-col gap-4 lg:col-span-3">
          {/* Tables Catalog */}
          <section className="rounded-xl border border-slate-800 bg-slate-900/75 p-3.5 shadow-xl">
            <div className="mb-3 flex items-center justify-between border-b border-slate-800 pb-2 font-mono text-xs">
              <span className="flex items-center gap-1.5 font-semibold text-cyan-300">
                <Table2 className="h-4 w-4" />
                SCHEMA CATALOG
              </span>
              <span className="rounded bg-slate-950 px-1.5 py-0.5 text-[10px] text-slate-400">
                {engineSnap.catalog.tables.length} tables
              </span>
            </div>

            <div className="space-y-3">
              {engineSnap.catalog.tables.map((tbl) => (
                <div
                  key={tbl.name}
                  className="rounded-lg border border-slate-800/90 bg-slate-950/85 p-2.5 font-mono"
                >
                  <div className="flex items-center justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        const previewSql = `SELECT * FROM ${tbl.name} LIMIT 20;`;
                        setSqlInput(previewSql);
                        setActivePresetId(null);
                        executeSqlInWorkbench(previewSql);
                      }}
                      title={`Preview ${tbl.name} rows`}
                      className="flex items-center gap-1.5 text-left text-xs font-bold text-slate-100 hover:text-cyan-300 transition-colors"
                    >
                      <ChevronRight className="h-3.5 w-3.5 text-cyan-400" />
                      <span>{tbl.name}</span>
                    </button>
                    <span className="rounded border border-slate-800 bg-slate-900 px-1.5 py-0.5 text-[10px] text-emerald-300">
                      ~{tbl.rowCountEstimate} rows
                    </span>
                  </div>

                  {/* Columns */}
                  <div className="mt-2 space-y-1 border-t border-slate-800/70 pt-1.5 text-[10px]">
                    {tbl.columns.map((col) => (
                      <div key={col.name} className="flex items-center justify-between gap-2">
                        <span className="truncate text-slate-300">
                          {col.name}
                          {col.primaryKey && (
                            <span className="ml-1 rounded bg-amber-500/15 px-1 text-[9px] text-amber-300">
                              PK
                            </span>
                          )}
                        </span>
                        <span
                          className={`shrink-0 ${
                            col.type === 'VECTOR'
                              ? 'text-violet-400'
                              : col.type === 'INT' || col.type === 'FLOAT'
                                ? 'text-cyan-400'
                                : 'text-slate-500'
                          }`}
                        >
                          {col.type}
                          {col.dimensions ? `(${col.dimensions})` : ''}
                        </span>
                      </div>
                    ))}
                  </div>

                  {/* Heap Page IDs */}
                  <div className="mt-2 flex flex-wrap items-center gap-1 border-t border-slate-800/70 pt-1.5 text-[10px]">
                    <span className="text-slate-500 mr-1">Pages:</span>
                    {tbl.pageIds.length === 0 ? (
                      <span className="text-slate-600">none</span>
                    ) : (
                      tbl.pageIds.map((pid) => (
                        <button
                          key={pid}
                          type="button"
                          onClick={() => {
                            handleSelectPage(pid);
                            setStudioTab('pages');
                          }}
                          title={`Inspect 4KB Slotted Page #${pid}`}
                          className={`rounded border px-1.5 py-0 text-[9px] transition ${
                            selectedPageId === pid && studioTab === 'pages'
                              ? 'border-cyan-400 bg-cyan-500/20 text-cyan-200'
                              : 'border-slate-700 bg-slate-900 text-slate-300 hover:border-cyan-400/50 hover:text-cyan-300'
                          }`}
                        >
                          p#{pid}
                        </button>
                      ))
                    )}
                  </div>
                </div>
              ))}
            </div>
          </section>

          {/* Indexes Catalog */}
          <section className="rounded-xl border border-slate-800 bg-slate-900/75 p-3.5 shadow-xl">
            <div className="mb-3 flex items-center justify-between border-b border-slate-800 pb-2 font-mono text-xs">
              <span className="flex items-center gap-1.5 font-semibold text-violet-300">
                <Layers className="h-4 w-4" />
                INDEX TOPOLOGIES
              </span>
              <span className="rounded bg-slate-950 px-1.5 py-0.5 text-[10px] text-slate-400">
                {engineSnap.catalog.indexes.length} active
              </span>
            </div>

            <div className="space-y-2">
              {engineSnap.catalog.indexes.map((idx) => {
                const isSelected = idx.name === selectedIndexName;
                const isHnsw = idx.type === 'HNSW';
                return (
                  <button
                    key={idx.name}
                    type="button"
                    onClick={() => {
                      handleSelectIndex(idx.name);
                      setStudioTab('canvas');
                    }}
                    className={`w-full rounded-lg border p-2.5 text-left font-mono transition ${
                      isSelected
                        ? isHnsw
                          ? 'border-violet-500/60 bg-violet-500/15 shadow-glow-violet'
                          : 'border-cyan-400/60 bg-cyan-500/10 shadow-glow-cyan'
                        : 'border-slate-800 bg-slate-950/85 hover:border-slate-700'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex items-center gap-1.5 text-xs font-semibold text-slate-100">
                        {isHnsw ? (
                          <Network className="h-3.5 w-3.5 text-violet-400" />
                        ) : (
                          <GitBranch className="h-3.5 w-3.5 text-cyan-400" />
                        )}
                        {idx.name}
                      </span>
                      <span
                        className={`rounded border px-1.5 py-0 text-[9px] font-bold ${
                          isHnsw
                            ? 'border-violet-500/40 bg-violet-500/20 text-violet-300'
                            : 'border-cyan-400/40 bg-cyan-500/15 text-cyan-300'
                        }`}
                      >
                        {idx.type}
                      </span>
                    </div>
                    <div className="mt-1 text-[10px] text-slate-400">
                      {idx.tableName}.{idx.columnName}
                      {idx.order ? ` · order=${idx.order}` : ''}
                      {idx.dimensions ? ` · ${idx.dimensions}D ${idx.metric ?? 'cosine'}` : ''}
                    </div>
                  </button>
                );
              })}
            </div>
          </section>
        </aside>

        {/* Right Main Workbench */}
        <main className="flex flex-col gap-4 lg:col-span-9">
          {/* Crashed Alert Banner */}
          {engineSnap.isCrashed && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-rose-500/60 bg-rose-500/15 px-4 py-3 font-mono text-xs text-rose-200 shadow-glow-rose">
              <div className="flex items-center gap-2.5">
                <ShieldAlert className="h-5 w-5 text-rose-400 shrink-0" />
                <div>
                  <div className="font-bold">KERNEL PANIC // UNFLUSHED BUFFER POOL LOST</div>
                  <div className="text-[11px] text-rose-300/90">
                    SQL execution halted. Boot &amp; Run ARIES WAL Recovery to replay Analysis →
                    Redo → Undo.
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  handleRunAriesRecovery();
                  setStudioTab('mvcc');
                }}
                className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-400/60 bg-emerald-500/20 px-3 py-1.5 font-semibold text-emerald-200 transition hover:bg-emerald-500/30"
              >
                <Zap className="h-3.5 w-3.5" />
                <span>Boot &amp; Run ARIES Recovery</span>
              </button>
            </div>
          )}

          {/* SQL Editor & Preset Chips */}
          <section className="rounded-xl border border-slate-800 bg-slate-900/75 p-4 shadow-xl">
            <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 font-mono text-xs font-semibold text-slate-200">
                <Terminal className="h-4 w-4 text-cyan-400" />
                <span>SQL &amp; VECTOR QUERY WORKBENCH</span>
              </div>
              <span className="font-mono text-[10px] text-slate-500">
                Supports SELECT, JOIN, GROUP BY, VECTOR &lt;-&gt;, DML, EXPLAIN ANALYZE, VACUUM
              </span>
            </div>

            {/* 1-Click Preset Chips */}
            <div className="mb-3 flex flex-wrap gap-1.5">
              {PRESET_QUERIES.map((preset) => {
                const isActive = activePresetId === preset.id;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    title={preset.description}
                    onClick={() => {
                      setSqlInput(preset.sql);
                      setActivePresetId(preset.id);
                      executeSqlInWorkbench(preset.sql, { preset });
                    }}
                    className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 font-mono text-[11px] transition ${
                      isActive
                        ? 'border-cyan-400/60 bg-cyan-500/15 text-cyan-200 shadow-glow-cyan'
                        : 'border-slate-800 bg-slate-950/90 text-slate-300 hover:border-slate-700 hover:text-cyan-300'
                    }`}
                  >
                    <Sparkles className="h-3 w-3 text-cyan-400" />
                    <span>{preset.title}</span>
                  </button>
                );
              })}
            </div>

            {/* SQL Textarea */}
            <div className="rounded-xl border border-slate-800 bg-slate-950 p-2.5 focus-within:border-cyan-400/60">
              <textarea
                value={sqlInput}
                onChange={(e) => {
                  setSqlInput(e.target.value);
                  setActivePresetId(null);
                }}
                onKeyDown={(e) => {
                  if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                    e.preventDefault();
                    executeSqlInWorkbench(sqlInput);
                  }
                }}
                rows={4}
                spellCheck={false}
                placeholder="Enter SQL or hybrid vector query (e.g. SELECT * FROM engineering_docs ORDER BY embedding <-> 'crash recovery' LIMIT 5;)"
                className="w-full resize-y bg-transparent font-mono text-xs leading-relaxed text-slate-100 placeholder-slate-600 focus:outline-none"
              />
              <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-slate-900 pt-2">
                <div className="font-mono text-[10px] text-slate-500">
                  Press <kbd className="rounded border border-slate-700 px-1 py-0.5">Ctrl+Enter</kbd>{' '}
                  to execute
                </div>
                <div className="flex flex-wrap items-center gap-2 font-mono text-xs">
                  <button
                    type="button"
                    onClick={() =>
                      executeSqlInWorkbench(sqlInput, { forceExplainAnalyze: true })
                    }
                    disabled={engineSnap.isCrashed}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-violet-500/50 bg-violet-500/15 px-3 py-1.5 font-semibold text-violet-200 transition hover:bg-violet-500/25 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <FileCode2 className="h-3.5 w-3.5" />
                    <span>Explain Analyze</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => executeSqlInWorkbench(sqlInput)}
                    disabled={engineSnap.isCrashed}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-cyan-400/60 bg-cyan-500/20 px-3.5 py-1.5 font-semibold text-cyan-200 transition hover:bg-cyan-500/30 disabled:cursor-not-allowed disabled:opacity-40 shadow-glow-cyan"
                  >
                    <Play className="h-3.5 w-3.5" />
                    <span>Run SQL (Ctrl+Enter)</span>
                  </button>
                </div>
              </div>
            </div>

            {/* Execution Banner + Results Table + EXPLAIN ANALYZE Tree */}
            {queryResult && (
              <div className="mt-3 space-y-3">
                <div
                  className={`flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 font-mono text-xs ${
                    queryResult.ok
                      ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-200'
                      : 'border-rose-500/50 bg-rose-500/15 text-rose-200'
                  }`}
                >
                  <div className="flex items-center gap-2">
                    {queryResult.ok ? (
                      <CheckCircle2 className="h-4 w-4 text-emerald-400 shrink-0" />
                    ) : (
                      <AlertTriangle className="h-4 w-4 text-rose-400 shrink-0" />
                    )}
                    <span className="font-semibold">[{queryResult.commandType}]</span>
                    <span>{queryResult.message}</span>
                  </div>
                  <div className="flex items-center gap-3 text-[11px] text-slate-300">
                    <span>{queryResult.rowCount} row(s)</span>
                    <span className="rounded bg-slate-950/70 px-2 py-0.5 text-cyan-300">
                      {queryResult.executionTimeUs} µs
                    </span>
                  </div>
                </div>

                {/* Physical EXPLAIN Plan Tree */}
                {queryResult.explainPlan && (
                  <div className="rounded-xl border border-slate-800 bg-slate-900/80 p-3">
                    <div className="mb-2 flex items-center justify-between font-mono text-xs">
                      <span className="flex items-center gap-1.5 font-semibold text-violet-300">
                        <Activity className="h-3.5 w-3.5" />
                        CBO PHYSICAL EXECUTION PLAN (EXPLAIN ANALYZE)
                      </span>
                      <button
                        type="button"
                        onClick={() => setShowExplainTree((v) => !v)}
                        className="text-[10px] text-slate-400 hover:text-slate-200"
                      >
                        {showExplainTree ? 'Collapse' : 'Expand'}
                      </button>
                    </div>
                    {showExplainTree && <ExplainPlanTree node={queryResult.explainPlan} />}
                  </div>
                )}

                {/* Result Rows Table */}
                {queryResult.columns.length > 0 && (
                  <div className="max-h-[260px] overflow-auto rounded-xl border border-slate-800 bg-slate-950">
                    <table className="w-full text-left font-mono text-xs">
                      <thead className="sticky top-0 border-b border-slate-800 bg-slate-900 text-[10px] uppercase tracking-wider text-slate-400">
                        <tr>
                          <th className="w-10 px-3 py-2 text-slate-600">#</th>
                          {queryResult.columns.map((col) => (
                            <th key={col} className="px-3 py-2 whitespace-nowrap">
                              {col}
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-900">
                        {queryResult.rows.length === 0 ? (
                          <tr>
                            <td
                              colSpan={queryResult.columns.length + 1}
                              className="px-3 py-4 text-center text-slate-500"
                            >
                              0 rows returned
                            </td>
                          </tr>
                        ) : (
                          queryResult.rows.map((row, rowIdx) => (
                            <tr key={rowIdx} className="hover:bg-slate-900/60">
                              <td className="px-3 py-1.5 text-[10px] text-slate-600">
                                {rowIdx + 1}
                              </td>
                              {queryResult.columns.map((col) => {
                                const cell = formatResultCell(row[col] ?? null);
                                return (
                                  <td
                                    key={col}
                                    title={cell.title}
                                    className={`px-3 py-1.5 max-w-[320px] truncate ${
                                      cell.isVector
                                        ? 'text-violet-300'
                                        : cell.text === 'NULL'
                                          ? 'text-slate-600 italic'
                                          : 'text-slate-200'
                                    }`}
                                  >
                                    {cell.isVector ? (
                                      <span className="rounded border border-violet-500/35 bg-violet-500/10 px-1.5 py-0.5 text-[10px]">
                                        {cell.text}
                                      </span>
                                    ) : (
                                      cell.text
                                    )}
                                  </td>
                                );
                              })}
                            </tr>
                          ))
                        )}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )}
          </section>

          {/* Internals Studio Tab Switcher */}
          <section className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-800 bg-slate-900/75 p-1.5 font-mono text-xs">
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setStudioTab('canvas')}
                  className={`inline-flex items-center gap-2 rounded-lg px-3.5 py-2 transition ${
                    studioTab === 'canvas'
                      ? 'border border-cyan-400/50 bg-cyan-500/15 text-cyan-200 shadow-glow-cyan'
                      : 'border border-transparent text-slate-400 hover:text-slate-200'
                  }`}
                >
                  <Network className="h-4 w-4 text-cyan-400" />
                  <span>1. B+Tree &amp; HNSW 60fps Canvas</span>
                </button>

                <button
                  type="button"
                  onClick={() => setStudioTab('pages')}
                  className={`inline-flex items-center gap-2 rounded-lg px-3.5 py-2 transition ${
                    studioTab === 'pages'
                      ? 'border border-emerald-400/50 bg-emerald-500/15 text-emerald-200 shadow-glow-emerald'
                      : 'border border-transparent text-slate-400 hover:text-slate-200'
                  }`}
                >
                  <HardDrive className="h-4 w-4 text-emerald-400" />
                  <span>2. 4KB Slotted Page X-Ray</span>
                  <span className="rounded bg-slate-950 px-1.5 py-0 text-[10px] text-slate-400">
                    {engineSnap.pageIds.length}P
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => setStudioTab('mvcc')}
                  className={`inline-flex items-center gap-2 rounded-lg px-3.5 py-2 transition ${
                    studioTab === 'mvcc'
                      ? 'border border-violet-500/50 bg-violet-500/15 text-violet-200 shadow-glow-violet'
                      : 'border border-transparent text-slate-400 hover:text-slate-200'
                  }`}
                >
                  <Cpu className="h-4 w-4 text-violet-400" />
                  <span>3. MVCC &amp; ARIES Crash Lab</span>
                  {engineSnap.isCrashed && (
                    <span className="h-2 w-2 rounded-full bg-rose-500 animate-ping" />
                  )}
                </button>
              </div>
            </div>

            {studioTab === 'canvas' && (
              <BTreeAndHnswCanvas
                btreeSnapshot={btreeSnapshot}
                btreeTrace={btreeTrace}
                hnswSnapshot={hnswSnapshot}
                hnswTrace={hnswTrace}
                activeMode={canvasMode}
                onModeChange={setCanvasMode}
                availableIndexes={engineSnap.catalog.indexes}
                selectedIndexName={selectedIndexName}
                onSelectIndex={handleSelectIndex}
              />
            )}

            {studioTab === 'pages' && (
              <SlottedPageInspector
                pageIds={engineSnap.pageIds}
                selectedPageId={selectedPageId}
                onSelectPage={handleSelectPage}
                inspection={pageInspection}
                bufferPool={engineSnap.bufferPool}
                onFlushAll={handleFlushAllPages}
                onCorruptByteTest={handleCorruptByteTest}
              />
            )}

            {studioTab === 'mvcc' && (
              <MvccAndWalLab
                activeTransactions={engineSnap.transactions}
                walRecords={engineSnap.walRecords}
                lastRecoveryReport={engineSnap.lastRecoveryReport}
                isCrashed={engineSnap.isCrashed}
                txASession={txASession}
                txBSession={txBSession}
                onBeginTx={handleBeginTx}
                onCommitTx={handleCommitTx}
                onRollbackTx={handleRollbackTx}
                onExecuteTxSql={handleExecuteTxSql}
                onSimulateCrash={handleSimulateCrash}
                onRunAriesRecovery={handleRunAriesRecovery}
                onRunVacuum={handleRunVacuum}
                vacuumStats={vacuumStats}
              />
            )}
          </section>
        </main>
      </div>
    </div>
  );
}
