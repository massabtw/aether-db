'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Cpu,
  Database,
  Edit3,
  Eye,
  Flame,
  GitCommitHorizontal,
  HardDrive,
  Layers,
  Play,
  Plus,
  Power,
  PowerOff,
  RotateCcw,
  ScanSearch,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  Trash2,
  Undo2,
  Wrench,
  Zap,
} from 'lucide-react';
import type {
  AriesPhase,
  AriesRecoveryReport,
  AriesRecoveryStep,
  SqlValue,
  TransactionInfo,
  TransactionState,
  TupleId,
  TupleRecord,
  WalRecord,
  WalRecordType,
} from '@/engine/types';

export interface MvccSessionState {
  tx: TransactionInfo | null;
  rows: Record<string, SqlValue>[];
  log: string[];
}

export interface VacuumStats {
  reclaimedTuples: number;
  reclaimedBytes: number;
  pagesCompacted: number[];
}

export interface MvccAndWalLabProps {
  activeTransactions: TransactionInfo[];
  walRecords: WalRecord[];
  lastRecoveryReport: AriesRecoveryReport | null;
  isCrashed: boolean;
  txASession: MvccSessionState;
  txBSession: MvccSessionState;
  onBeginTx: (slot: 'A' | 'B') => void;
  onCommitTx: (slot: 'A' | 'B') => void;
  onRollbackTx: (slot: 'A' | 'B') => void;
  onExecuteTxSql: (slot: 'A' | 'B', sql: string) => void;
  onSimulateCrash: () => void;
  onRunAriesRecovery: () => void;
  onRunVacuum: () => void;
  vacuumStats?: VacuumStats | null;
}

type SessionSlot = 'A' | 'B';
type WalFilter = 'ALL' | 'DML' | 'TX' | 'CLR';
type PhaseFilter = 'ALL' | AriesPhase;

interface SlotTheme {
  label: string;
  subtitle: string;
  border: string;
  glow: string;
  headerBg: string;
  badge: string;
  accentText: string;
  buttonPrimary: string;
  buttonAction: string;
  highlightRow: string;
}

const SLOT_THEMES: Record<SessionSlot, SlotTheme> = {
  A: {
    label: 'Session Tx A',
    subtitle: 'Writer / Isolation Channel 0',
    border: 'border-cyan-500/35',
    glow: 'shadow-[0_0_24px_rgba(34,211,238,0.10)]',
    headerBg: 'bg-cyan-500/10',
    badge: 'bg-cyan-500/15 text-cyan-300 border-cyan-400/40',
    accentText: 'text-cyan-400',
    buttonPrimary:
      'bg-cyan-500/20 hover:bg-cyan-500/30 text-cyan-300 border-cyan-400/50',
    buttonAction:
      'bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-300 border-emerald-400/40',
    highlightRow: 'bg-cyan-500/10 border-l-2 border-l-cyan-400',
  },
  B: {
    label: 'Session Tx B',
    subtitle: 'Concurrent Reader / Channel 1',
    border: 'border-violet-500/35',
    glow: 'shadow-[0_0_24px_rgba(139,92,246,0.10)]',
    headerBg: 'bg-violet-500/10',
    badge: 'bg-violet-500/15 text-violet-300 border-violet-400/40',
    accentText: 'text-violet-400',
    buttonPrimary:
      'bg-violet-500/20 hover:bg-violet-500/30 text-violet-300 border-violet-400/50',
    buttonAction:
      'bg-amber-500/15 hover:bg-amber-500/25 text-amber-300 border-amber-400/40',
    highlightRow: 'bg-violet-500/10 border-l-2 border-l-amber-400',
  },
};

const TX_STATE_BADGES: Record<TransactionState, string> = {
  ACTIVE: 'bg-cyan-500/20 text-cyan-300 border-cyan-400/50',
  COMMITTED: 'bg-emerald-500/20 text-emerald-300 border-emerald-400/50',
  ABORTED: 'bg-rose-500/20 text-rose-300 border-rose-500/50',
};

const WAL_TYPE_BADGES: Record<WalRecordType, string> = {
  BEGIN: 'bg-cyan-500/15 text-cyan-300 border-cyan-400/40',
  INSERT: 'bg-emerald-500/15 text-emerald-300 border-emerald-400/40',
  UPDATE: 'bg-amber-500/15 text-amber-300 border-amber-400/40',
  DELETE: 'bg-rose-500/15 text-rose-300 border-rose-500/40',
  COMMIT: 'bg-emerald-500/25 text-emerald-200 border-emerald-400/60',
  ABORT: 'bg-rose-500/25 text-rose-200 border-rose-500/60',
  CLR: 'bg-violet-500/20 text-violet-300 border-violet-400/50',
};

const PHASE_BADGES: Record<AriesPhase, string> = {
  ANALYSIS: 'bg-amber-500/20 text-amber-300 border-amber-400/50',
  REDO: 'bg-cyan-500/20 text-cyan-300 border-cyan-400/50',
  UNDO: 'bg-rose-500/20 text-rose-300 border-rose-500/50',
};

function sanitizeTableIdentifier(raw: string): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9_]/g, '');
  return cleaned.length > 0 ? cleaned : 'accounts';
}

function formatSqlValue(value: SqlValue): string {
  if (value === null) return 'NULL';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    return Number.isInteger(value) ? String(value) : value.toFixed(2);
  }
  if (Array.isArray(value)) {
    const preview = value
      .slice(0, 3)
      .map((v) => (Number.isInteger(v) ? String(v) : v.toFixed(2)))
      .join(', ');
    return value.length > 3 ? `[${preview}, ...](${value.length}d)` : `[${preview}]`;
  }
  return value;
}

function formatCtid(ctid?: TupleId, pageId?: number): string {
  if (ctid) return `(p${ctid.pageId}:s${ctid.slotIndex})`;
  if (pageId !== undefined) return `(p${pageId}:-)`;
  return '—';
}

function formatTupleData(data: Record<string, SqlValue>): string {
  const entries = Object.entries(data);
  if (entries.length === 0) return '{}';
  return `{ ${entries
    .map(([k, v]) => `${k}: ${typeof v === 'string' ? `'${v}'` : formatSqlValue(v)}`)
    .join(', ')} }`;
}

function formatTupleSummary(tuple: TupleRecord | null | undefined): string {
  if (!tuple) return 'null';
  const xmaxStr = tuple.xmax !== null && tuple.xmax !== 0 ? String(tuple.xmax) : '∞';
  return `[xmin:${tuple.xmin}, xmax:${xmaxStr}] ${formatTupleData(tuple.data)}`;
}

function formatTimestamp(ts?: number): string {
  if (!ts) return '—';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return String(ts);
  return d.toISOString().slice(11, 23);
}

function isInternalColumn(col: string): boolean {
  return col.startsWith('_') || col === 'ctid' || col === 'xmin' || col === 'xmax';
}

function inferSchemaColumns(rows: Record<string, SqlValue>[]): string[] {
  const cols: string[] = [];
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      if (!isInternalColumn(key) && !cols.includes(key)) {
        cols.push(key);
      }
    }
  }
  return cols;
}

function inferRowSignature(row: Record<string, SqlValue>): string {
  const keys = Object.keys(row)
    .filter((k) => !isInternalColumn(k))
    .sort();
  return JSON.stringify(
    keys.map((k) => [k, row[k]])
  );
}

function buildPresetSql(
  kind: 'select' | 'update' | 'insert' | 'delete',
  tableName: string,
  slot: SessionSlot,
  referenceRows: Record<string, SqlValue>[],
  insertId: number
): string {
  const table = sanitizeTableIdentifier(tableName);
  if (kind === 'select') {
    return `SELECT * FROM ${table}`;
  }

  const cols = inferSchemaColumns(referenceRows);
  const sampleRow =
    slot === 'B' && referenceRows.length > 1
      ? referenceRows[1]
      : referenceRows[0];

  const pkCol =
    cols.find((c) => c.toLowerCase() === 'id') ??
    cols.find((c) => typeof sampleRow?.[c] === 'number') ??
    'id';

  const pkRaw = sampleRow?.[pkCol];
  const targetPkLiteral =
    typeof pkRaw === 'number'
      ? String(pkRaw)
      : typeof pkRaw === 'string'
      ? `'${pkRaw.replace(/'/g, "''")}'`
      : '1';

  if (kind === 'delete') {
    const lastRow =
      referenceRows.length > 0 ? referenceRows[referenceRows.length - 1] : undefined;
    const delVal = lastRow?.[pkCol];
    const delLiteral =
      typeof delVal === 'number'
        ? String(delVal)
        : typeof delVal === 'string'
        ? `'${delVal.replace(/'/g, "''")}'`
        : '1';
    return `DELETE FROM ${table} WHERE ${pkCol} = ${delLiteral}`;
  }

  if (kind === 'update') {
    const preferredNumericCols = [
      'balance',
      'amount',
      'price',
      'stock',
      'score',
      'credits',
      'value',
      'count',
    ];
    const numericCol =
      cols.find(
        (c) =>
          preferredNumericCols.includes(c.toLowerCase()) &&
          typeof sampleRow?.[c] === 'number'
      ) ??
      cols.find((c) => c !== pkCol && typeof sampleRow?.[c] === 'number');

    if (numericCol && sampleRow && typeof sampleRow[numericCol] === 'number') {
      const currentVal = sampleRow[numericCol] as number;
      const delta = slot === 'A' ? 250 : -100;
      const nextVal = Number.isInteger(currentVal)
        ? currentVal + delta
        : Number((currentVal + delta).toFixed(2));
      return `UPDATE ${table} SET ${numericCol} = ${nextVal} WHERE ${pkCol} = ${targetPkLiteral}`;
    }

    const stringCol = cols.find(
      (c) => c !== pkCol && typeof sampleRow?.[c] === 'string'
    );
    if (stringCol) {
      return `UPDATE ${table} SET ${stringCol} = 'Tx${slot}_v${insertId}' WHERE ${pkCol} = ${targetPkLiteral}`;
    }

    return `UPDATE ${table} SET balance = ${slot === 'A' ? 1500 : 850} WHERE id = 1`;
  }

  // kind === 'insert'
  if (cols.length > 0 && sampleRow) {
    const insertCols: string[] = [];
    const insertVals: string[] = [];

    for (const col of cols) {
      const sample = sampleRow[col];
      if (Array.isArray(sample)) {
        // Keep vector column compatible if table includes a vector column
        insertCols.push(col);
        insertVals.push(
          `[${sample
            .map((_, idx) => Number((((insertId + idx) % 7) * 0.14).toFixed(2)))
            .join(', ')}]`
        );
      } else if (col === pkCol && typeof sample === 'number') {
        insertCols.push(col);
        insertVals.push(String(insertId));
      } else if (typeof sample === 'number') {
        insertCols.push(col);
        const val = Number.isInteger(sample)
          ? slot === 'A'
            ? 750 + insertId
            : 420 + insertId
          : Number(((slot === 'A' ? 75.5 : 42.25) + insertId * 0.1).toFixed(2));
        insertVals.push(String(val));
      } else if (typeof sample === 'boolean') {
        insertCols.push(col);
        insertVals.push(slot === 'A' ? 'true' : 'false');
      } else {
        insertCols.push(col);
        insertVals.push(`'Tx${slot}_Node_${insertId}'`);
      }
    }

    return `INSERT INTO ${table} (${insertCols.join(', ')}) VALUES (${insertVals.join(', ')})`;
  }

  return `INSERT INTO ${table} (id, owner, balance) VALUES (${insertId}, 'Tx${slot}_Node_${insertId}', ${
    slot === 'A' ? 750 : 420
  })`;
}

interface SessionPanelProps {
  slot: SessionSlot;
  session: MvccSessionState;
  peerRows: Record<string, SqlValue>[];
  referenceRows: Record<string, SqlValue>[];
  tableName: string;
  isCrashed: boolean;
  onBeginTx: (slot: SessionSlot) => void;
  onCommitTx: (slot: SessionSlot) => void;
  onRollbackTx: (slot: SessionSlot) => void;
  onExecuteTxSql: (slot: SessionSlot, sql: string) => void;
  allocateInsertId: () => number;
}

function SessionPanel({
  slot,
  session,
  peerRows,
  referenceRows,
  tableName,
  isCrashed,
  onBeginTx,
  onCommitTx,
  onRollbackTx,
  onExecuteTxSql,
  allocateInsertId,
}: SessionPanelProps) {
  const theme = SLOT_THEMES[slot];
  const defaultSelectSql = `SELECT * FROM ${sanitizeTableIdentifier(tableName)}`;
  const [customSql, setCustomSql] = useState<string>(defaultSelectSql);
  const prevDefaultRef = useRef<string>(defaultSelectSql);

  useEffect(() => {
    if (customSql.trim() === prevDefaultRef.current) {
      setCustomSql(defaultSelectSql);
    }
    prevDefaultRef.current = defaultSelectSql;
  }, [defaultSelectSql, customSql]);

  const tx = session.tx;
  const isActive = tx?.state === 'ACTIVE';

  const columns = useMemo(() => {
    const keys: string[] = [];
    for (const row of session.rows) {
      for (const k of Object.keys(row)) {
        if (!keys.includes(k)) keys.push(k);
      }
    }
    return keys;
  }, [session.rows]);

  // Compute set of row signatures present in peerRows to spotlight Snapshot Isolation divergence
  const peerSignatures = useMemo(() => {
    const map = new Map<string, string>();
    peerRows.forEach((row, idx) => {
      const idKey = row.id !== undefined ? `id:${String(row.id)}` : `idx:${idx}`;
      map.set(idKey, inferRowSignature(row));
    });
    return map;
  }, [peerRows]);

  const hasDivergence = useMemo(() => {
    if (session.rows.length === 0 && peerRows.length === 0) return false;
    if (session.rows.length !== peerRows.length) return true;
    return session.rows.some((row, idx) => {
      const idKey = row.id !== undefined ? `id:${String(row.id)}` : `idx:${idx}`;
      return peerSignatures.get(idKey) !== inferRowSignature(row);
    });
  }, [session.rows, peerRows, peerSignatures]);

  const handlePresetClick = (kind: 'select' | 'update' | 'insert' | 'delete') => {
    if (isCrashed) return;
    const rowsForInference =
      session.rows.length > 0 ? session.rows : referenceRows;
    const id = kind === 'insert' ? allocateInsertId() : 1;
    const sql = buildPresetSql(kind, tableName, slot, rowsForInference, id);
    setCustomSql(sql);
    onExecuteTxSql(slot, sql);
  };

  const handleCustomSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = customSql.trim();
    if (!trimmed || isCrashed) return;
    onExecuteTxSql(slot, trimmed);
  };

  return (
    <section
      className={`rounded-xl border ${theme.border} ${theme.glow} bg-slate-900/75 backdrop-blur-sm flex flex-col overflow-hidden`}
    >
      {/* Panel Header */}
      <div
        className={`px-4 py-3 border-b border-slate-800 ${theme.headerBg} flex flex-wrap items-center justify-between gap-2`}
      >
        <div className="flex items-center gap-2.5">
          <span
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border text-xs font-mono font-semibold uppercase tracking-wider ${theme.badge}`}
          >
            <Terminal className="w-3.5 h-3.5" />
            {theme.label}
          </span>
          <span className="text-[11px] font-mono text-slate-400 hidden sm:inline">
            {theme.subtitle}
          </span>
        </div>

        <div className="flex items-center gap-2 font-mono text-xs">
          {tx ? (
            <>
              <span className="px-2 py-0.5 rounded bg-slate-950/90 border border-slate-700 text-slate-200 tabular-nums">
                TxID #{tx.txId}
              </span>
              <span
                className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded border font-semibold ${
                  TX_STATE_BADGES[tx.state]
                }`}
              >
                {tx.state === 'ACTIVE' && (
                  <span className="w-1.5 h-1.5 rounded-full bg-current animate-pulse" />
                )}
                {tx.state}
              </span>
            </>
          ) : (
            <span className="px-2 py-0.5 rounded bg-slate-950/80 border border-slate-800 text-slate-500">
              NO TRANSACTION
            </span>
          )}
        </div>
      </div>

      <div className="p-4 flex flex-col gap-3.5 flex-1">
        {/* MVCC Snapshot Isolation Metadata */}
        <div className="rounded-lg bg-slate-950/90 border border-slate-800/90 p-3 font-mono">
          <div className="flex items-center justify-between gap-2 mb-2">
            <span className="text-[11px] uppercase tracking-wider text-slate-400 flex items-center gap-1.5">
              <Eye className={`w-3.5 h-3.5 ${theme.accentText}`} />
              MVCC Snapshot Descriptor
            </span>
            {tx ? (
              <span className="text-[11px] text-slate-500 tabular-nums">
                startLSN:{tx.startLsn} · lastLSN:{tx.lastLsn}
              </span>
            ) : (
              <span className="text-[11px] text-slate-600">
                Click BEGIN to pin isolation snapshot
              </span>
            )}
          </div>

          <div className="grid grid-cols-3 gap-2 text-xs">
            <div className="rounded bg-slate-900/90 border border-slate-800 px-2.5 py-1.5">
              <div className="text-[10px] text-slate-500 uppercase">xmin</div>
              <div className={`font-semibold tabular-nums ${theme.accentText}`}>
                {tx ? tx.snapshot.xmin : '—'}
              </div>
            </div>
            <div className="rounded bg-slate-900/90 border border-slate-800 px-2.5 py-1.5">
              <div className="text-[10px] text-slate-500 uppercase">xmax</div>
              <div className="font-semibold tabular-nums text-emerald-400">
                {tx ? tx.snapshot.xmax : '—'}
              </div>
            </div>
            <div className="rounded bg-slate-900/90 border border-slate-800 px-2.5 py-1.5">
              <div className="text-[10px] text-slate-500 uppercase">
                activeTxIds
              </div>
              <div className="font-semibold tabular-nums text-amber-400 truncate">
                {tx
                  ? `[${
                      tx.snapshot.activeTxIds.length > 0
                        ? tx.snapshot.activeTxIds.join(', ')
                        : '∅'
                    }]`
                  : '—'}
              </div>
            </div>
          </div>

          {tx && (
            <div className="mt-2 text-[11px] text-slate-400 leading-relaxed">
              Visibility rule: own writes (<span className="text-slate-200">xmin={tx.txId}</span>) or
              committed with <span className="text-emerald-400">xmin &lt; {tx.snapshot.xmax}</span>{' '}
              and <span className="text-amber-400">xmin ∉ activeTxIds</span>.
            </div>
          )}
        </div>

        {/* Transaction Lifecycle Controls */}
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => onBeginTx(slot)}
            disabled={isCrashed || isActive}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border text-xs font-mono font-semibold transition-all disabled:opacity-40 disabled:cursor-not-allowed ${theme.buttonPrimary}`}
          >
            <Play className="w-3.5 h-3.5" />
            BEGIN
          </button>

          <button
            type="button"
            onClick={() => onCommitTx(slot)}
            disabled={isCrashed || !isActive}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-emerald-400/50 bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-300 text-xs font-mono font-semibold transition-all disabled:opacity-40 disabled:cursor-not-allowed"
          >
            <CheckCircle2 className="w-3.5 h-3.5" />
            COMMIT
          </button>

          <button
            type="button"
            onClick={() => onRollbackTx(slot)}
            disabled={isCrashed || !isActive}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-rose-500/50 bg-rose-500/15 hover:bg-rose-500/25 text-rose-300 text-xs font-mono font-semibold transition-all disabled:opacity-40 disabled:cursor-not-allowed"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            ROLLBACK
          </button>

          {!isActive && !isCrashed && (
            <span className="text-[11px] font-mono text-amber-400/90 ml-auto">
              Start BEGIN for isolated Tx
            </span>
          )}
        </div>

        {/* 1-Click MVCC SQL Actions */}
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[10px] font-mono uppercase tracking-wider text-slate-500 mr-1">
            1-Click SQL:
          </span>
          <button
            type="button"
            onClick={() => handlePresetClick('select')}
            disabled={isCrashed}
            title={`SELECT * FROM ${sanitizeTableIdentifier(tableName)}`}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-slate-700 bg-slate-950 hover:bg-slate-800 text-slate-200 text-xs font-mono transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
          >
            <ScanSearch className="w-3 h-3 text-cyan-400" />
            SELECT row
          </button>

          <button
            type="button"
            onClick={() => handlePresetClick('update')}
            disabled={isCrashed}
            title="Execute uncommitted UPDATE inside this session"
            className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md border text-xs font-mono transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${theme.buttonAction}`}
          >
            <Edit3 className="w-3 h-3" />
            UPDATE row (uncommitted)
          </button>

          <button
            type="button"
            onClick={() => handlePresetClick('insert')}
            disabled={isCrashed}
            title="Insert new tuple visible only to this Tx until COMMIT"
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-slate-700 bg-slate-950 hover:bg-slate-800 text-emerald-300 text-xs font-mono transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
          >
            <Plus className="w-3 h-3" />
            INSERT row
          </button>

          <button
            type="button"
            onClick={() => handlePresetClick('delete')}
            disabled={isCrashed}
            title="Mark tuple xmax in this transaction"
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-slate-700 bg-slate-950 hover:bg-slate-800 text-rose-300 text-xs font-mono transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
          >
            <Trash2 className="w-3 h-3" />
            DELETE row
          </button>
        </div>

        {/* Custom SQL Input */}
        <form onSubmit={handleCustomSubmit} className="flex items-center gap-2">
          <div className="flex-1 flex items-center rounded-lg border border-slate-800 bg-slate-950 px-2.5 py-1.5 focus-within:border-cyan-400/60">
            <span className={`text-xs font-mono mr-2 select-none ${theme.accentText}`}>
              tx{slot}&gt;
            </span>
            <input
              type="text"
              value={customSql}
              onChange={(e) => setCustomSql(e.target.value)}
              disabled={isCrashed}
              placeholder={`SELECT * FROM ${sanitizeTableIdentifier(tableName)}`}
              aria-label={`Custom SQL input for Session Tx ${slot}`}
              className="w-full bg-transparent text-xs font-mono text-slate-100 placeholder-slate-600 focus:outline-none disabled:opacity-50"
            />
          </div>
          <button
            type="submit"
            disabled={isCrashed || customSql.trim().length === 0}
            className="px-3 py-1.5 rounded-lg border border-slate-700 bg-slate-800 hover:bg-slate-700 text-xs font-mono font-semibold text-slate-100 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
          >
            Run SQL
          </button>
        </form>

        {/* Live Visible Rows Table */}
        <div className="rounded-lg border border-slate-800 bg-slate-950/90 overflow-hidden">
          <div className="px-3 py-2 border-b border-slate-800 flex items-center justify-between gap-2">
            <span className="text-[11px] font-mono uppercase tracking-wider text-slate-400 flex items-center gap-1.5">
              <Database className={`w-3.5 h-3.5 ${theme.accentText}`} />
              Visible Rows ({session.rows.length})
            </span>
            {hasDivergence && (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-amber-500/15 border border-amber-400/40 text-amber-300 text-[10px] font-mono">
                <Activity className="w-3 h-3" />
                Snapshot Divergence Active
              </span>
            )}
          </div>

          <div className="max-h-48 overflow-auto">
            {session.rows.length === 0 ? (
              <div className="px-3 py-5 text-center text-xs font-mono text-slate-500">
                No rows loaded in Session {slot}. Click{' '}
                <span className="text-slate-300">SELECT row</span> to read snapshot.
              </div>
            ) : (
              <table className="w-full text-left border-collapse font-mono text-xs">
                <thead className="bg-slate-900/95 sticky top-0 border-b border-slate-800">
                  <tr>
                    {columns.map((col) => (
                      <th
                        key={col}
                        className="px-3 py-1.5 text-[10px] uppercase tracking-wider text-slate-400 font-semibold whitespace-nowrap"
                      >
                        {col}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {session.rows.map((row, idx) => {
                    const idKey =
                      row.id !== undefined ? `id:${String(row.id)}` : `idx:${idx}`;
                    const peerSig = peerSignatures.get(idKey);
                    const differsFromPeer =
                      peerRows.length > 0 &&
                      (peerSig === undefined || peerSig !== inferRowSignature(row));

                    return (
                      <tr
                        key={`${idKey}-${idx}`}
                        className={`transition-colors ${
                          differsFromPeer ? theme.highlightRow : 'hover:bg-slate-900/60'
                        }`}
                      >
                        {columns.map((col) => {
                          const val = row[col];
                          return (
                            <td
                              key={col}
                              title={
                                val === null || val === undefined
                                  ? 'NULL'
                                  : Array.isArray(val)
                                  ? `[${val.join(', ')}]`
                                  : String(val)
                              }
                              className={`px-3 py-1.5 whitespace-nowrap tabular-nums ${
                                val === null
                                  ? 'text-slate-500 italic'
                                  : typeof val === 'number'
                                  ? 'text-cyan-300'
                                  : typeof val === 'boolean'
                                  ? val
                                    ? 'text-emerald-400'
                                    : 'text-rose-400'
                                  : 'text-slate-200'
                              }`}
                            >
                              {formatSqlValue(val ?? null)}
                            </td>
                          );
                        })}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
        </div>

        {/* Session Log */}
        <div className="rounded-lg border border-slate-800/80 bg-slate-950 p-2.5 font-mono text-[11px]">
          <div className="text-[10px] uppercase tracking-wider text-slate-500 mb-1.5 flex items-center justify-between">
            <span>Session {slot} Trace Log</span>
            <span className="tabular-nums">{session.log.length} entries</span>
          </div>
          <div className="max-h-24 overflow-y-auto space-y-1">
            {session.log.length === 0 ? (
              <div className="text-slate-600">Waiting for session commands...</div>
            ) : (
              session.log.map((entry, idx) => (
                <div
                  key={idx}
                  className="text-slate-300 leading-snug break-words flex items-start gap-1.5"
                >
                  <span className="text-slate-600 select-none shrink-0 tabular-nums">
                    {String(idx + 1).padStart(2, '0')}
                  </span>
                  <span>{entry}</span>
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </section>
  );
}

export function MvccAndWalLab({
  activeTransactions,
  walRecords,
  lastRecoveryReport,
  isCrashed,
  txASession,
  txBSession,
  onBeginTx,
  onCommitTx,
  onRollbackTx,
  onExecuteTxSql,
  onSimulateCrash,
  onRunAriesRecovery,
  onRunVacuum,
  vacuumStats,
}: MvccAndWalLabProps) {
  const [targetTable, setTargetTable] = useState<string>('accounts');
  const [walFilter, setWalFilter] = useState<WalFilter>('ALL');
  const [reverseWal, setReverseWal] = useState<boolean>(true);
  const [expandedLsn, setExpandedLsn] = useState<number | null>(null);
  const [phaseFilter, setPhaseFilter] = useState<PhaseFilter>('ALL');

  // Monotonic client-side insert ID allocator to keep 1-click inserts collision-free
  const nextInsertIdRef = useRef<number>(100);
  const allocateInsertId = (): number => {
    const allRows = [...txASession.rows, ...txBSession.rows];
    let maxExistingId = 0;
    for (const row of allRows) {
      if (typeof row.id === 'number' && row.id > maxExistingId) {
        maxExistingId = row.id;
      }
    }
    const nextId = Math.max(nextInsertIdRef.current + 1, maxExistingId + 1);
    nextInsertIdRef.current = nextId;
    return nextId;
  };

  const activeOnly = useMemo(
    () => activeTransactions.filter((t) => t.state === 'ACTIVE'),
    [activeTransactions]
  );

  const walHeadLsn = useMemo(
    () => (walRecords.length > 0 ? Math.max(...walRecords.map((r) => r.lsn)) : 0),
    [walRecords]
  );

  const combinedReferenceRows = useMemo(
    () => (txASession.rows.length > 0 ? txASession.rows : txBSession.rows),
    [txASession.rows, txBSession.rows]
  );

  const filteredWalRecords = useMemo(() => {
    const base = walRecords.filter((rec) => {
      if (walFilter === 'ALL') return true;
      if (walFilter === 'DML') {
        return rec.type === 'INSERT' || rec.type === 'UPDATE' || rec.type === 'DELETE';
      }
      if (walFilter === 'TX') {
        return rec.type === 'BEGIN' || rec.type === 'COMMIT' || rec.type === 'ABORT';
      }
      return rec.type === 'CLR';
    });
    const sorted = [...base].sort((a, b) => a.lsn - b.lsn);
    return reverseWal ? sorted.reverse() : sorted;
  }, [walRecords, walFilter, reverseWal]);

  const phaseCounts = useMemo(() => {
    const counts: Record<AriesPhase, number> = {
      ANALYSIS: 0,
      REDO: 0,
      UNDO: 0,
    };
    if (!lastRecoveryReport) return counts;
    for (const step of lastRecoveryReport.steps) {
      counts[step.phase] += 1;
    }
    return counts;
  }, [lastRecoveryReport]);

  const filteredRecoverySteps = useMemo(() => {
    if (!lastRecoveryReport) return [];
    if (phaseFilter === 'ALL') return lastRecoveryReport.steps;
    return lastRecoveryReport.steps.filter((s) => s.phase === phaseFilter);
  }, [lastRecoveryReport, phaseFilter]);

  return (
    <div className="w-full space-y-5 text-slate-100">
      {/* Top Kernel Telemetry & Power-Loss Banner */}
      <div className="rounded-xl border border-slate-800 bg-slate-900/80 p-4 flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div
              className={`p-2 rounded-lg border ${
                isCrashed
                  ? 'bg-rose-500/20 border-rose-500/60 text-rose-400 animate-pulse'
                  : 'bg-cyan-500/15 border-cyan-400/40 text-cyan-400'
              }`}
            >
              {isCrashed ? (
                <PowerOff className="w-5 h-5" />
              ) : (
                <Cpu className="w-5 h-5" />
              )}
            </div>
            <div>
              <h2 className="text-sm sm:text-base font-mono font-bold tracking-tight text-slate-100">
                MVCC Snapshot Isolation &amp; ARIES Crash Recovery Lab
              </h2>
              <p className="text-xs font-mono text-slate-400">
                Non-blocking multi-version concurrency · Write-Ahead Logging · 3-phase ARIES recovery · VACUUM
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 font-mono text-xs">
            <span
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border font-semibold ${
                isCrashed
                  ? 'bg-rose-500/20 border-rose-500/60 text-rose-300'
                  : 'bg-emerald-500/15 border-emerald-400/40 text-emerald-300'
              }`}
            >
              <span
                className={`w-2 h-2 rounded-full ${
                  isCrashed ? 'bg-rose-500 animate-ping' : 'bg-emerald-400'
                }`}
              />
              {isCrashed ? 'POWER LOSS // HALTED' : 'ENGINE ONLINE'}
            </span>

            <span className="px-2.5 py-1 rounded-md border border-slate-800 bg-slate-950 text-slate-300 tabular-nums">
              Active Tx: <strong className="text-cyan-400">{activeOnly.length}</strong>
            </span>

            <span className="px-2.5 py-1 rounded-md border border-slate-800 bg-slate-950 text-slate-300 tabular-nums">
              WAL Head LSN: <strong className="text-emerald-400">{walHeadLsn}</strong>
            </span>

            <label className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-slate-800 bg-slate-950 text-slate-400">
              <span>Table:</span>
              <input
                type="text"
                value={targetTable}
                onChange={(e) => setTargetTable(e.target.value)}
                aria-label="Target table for 1-click MVCC actions"
                className="w-24 bg-transparent text-amber-300 font-semibold focus:outline-none"
              />
            </label>
          </div>
        </div>

        {/* Active Transaction Registry Pills */}
        {activeTransactions.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 pt-2 border-t border-slate-800/80 font-mono text-[11px]">
            <span className="text-slate-500 uppercase tracking-wider mr-1">
              Tx Table:
            </span>
            {activeTransactions.slice(-8).map((tx) => (
              <span
                key={tx.txId}
                className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded border tabular-nums ${
                  TX_STATE_BADGES[tx.state]
                }`}
              >
                <span>Tx#{tx.txId}</span>
                <span className="opacity-75">{tx.state}</span>
                <span className="text-[10px] opacity-80">
                  [{tx.snapshot.xmin}..{tx.snapshot.xmax})
                </span>
              </span>
            ))}
          </div>
        )}

        {/* Sudden Crash Alert Banner */}
        {isCrashed && (
          <div className="rounded-lg border border-rose-500/60 bg-rose-500/15 px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2.5 text-xs font-mono text-rose-200">
              <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
              <span>
                <strong>SUDDEN POWER FAILURE:</strong> Dirty 4KB buffer pool pages in RAM were lost.
                VirtualDisk and durable WAL records remain intact. Boot ARIES to reconstruct state.
              </span>
            </div>
            <button
              type="button"
              onClick={onRunAriesRecovery}
              className="inline-flex items-center gap-1.5 px-3 py-1 rounded-md border border-emerald-400/60 bg-emerald-500/25 hover:bg-emerald-500/35 text-emerald-200 text-xs font-mono font-semibold"
            >
              <Power className="w-3.5 h-3.5" />
              Boot &amp; Recover Now
            </button>
          </div>
        )}
      </div>

      {/* 1. Side-by-Side Dual Session Panels */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <SessionPanel
          slot="A"
          session={txASession}
          peerRows={txBSession.rows}
          referenceRows={combinedReferenceRows}
          tableName={targetTable}
          isCrashed={isCrashed}
          onBeginTx={onBeginTx}
          onCommitTx={onCommitTx}
          onRollbackTx={onRollbackTx}
          onExecuteTxSql={onExecuteTxSql}
          allocateInsertId={allocateInsertId}
        />
        <SessionPanel
          slot="B"
          session={txBSession}
          peerRows={txASession.rows}
          referenceRows={combinedReferenceRows}
          tableName={targetTable}
          isCrashed={isCrashed}
          onBeginTx={onBeginTx}
          onCommitTx={onCommitTx}
          onRollbackTx={onRollbackTx}
          onExecuteTxSql={onExecuteTxSql}
          allocateInsertId={allocateInsertId}
        />
      </div>

      {/* 2. Hardware Failure, ARIES Recovery & VACUUM Action Bar */}
      <section className="rounded-xl border border-slate-800 bg-slate-900/80 p-4">
        <div className="flex flex-col xl:flex-row xl:items-center justify-between gap-4">
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              onClick={onSimulateCrash}
              disabled={isCrashed}
              className="inline-flex items-center gap-2 px-4 py-2.5 rounded-lg border border-rose-500/70 bg-rose-500/20 hover:bg-rose-500/30 text-rose-200 text-xs sm:text-sm font-mono font-bold shadow-[0_0_20px_rgba(244,63,94,0.22)] transition-all disabled:opacity-45 disabled:cursor-not-allowed"
            >
              <Zap className="w-4 h-4 text-rose-400" />
              Pull the Power Plug (Simulate Sudden Crash)
            </button>

            <button
              type="button"
              onClick={onRunAriesRecovery}
              className={`inline-flex items-center gap-2 px-4 py-2.5 rounded-lg border border-emerald-400/70 bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-200 text-xs sm:text-sm font-mono font-bold transition-all ${
                isCrashed
                  ? 'shadow-[0_0_24px_rgba(52,211,153,0.35)] ring-1 ring-emerald-400/60'
                  : 'shadow-[0_0_16px_rgba(52,211,153,0.14)]'
              }`}
            >
              <ShieldCheck className="w-4 h-4 text-emerald-400" />
              Boot &amp; Run ARIES WAL Recovery
            </button>

            <button
              type="button"
              onClick={onRunVacuum}
              disabled={isCrashed}
              className="inline-flex items-center gap-2 px-4 py-2.5 rounded-lg border border-amber-400/60 bg-amber-500/15 hover:bg-amber-500/25 text-amber-200 text-xs sm:text-sm font-mono font-bold shadow-[0_0_16px_rgba(251,191,36,0.12)] transition-all disabled:opacity-45 disabled:cursor-not-allowed"
            >
              <Wrench className="w-4 h-4 text-amber-400" />
              Run VACUUM Engine
            </button>
          </div>

          {/* VACUUM Telemetry Readout */}
          <div className="flex flex-wrap items-center gap-2.5 font-mono text-xs">
            <div className="rounded-lg border border-slate-800 bg-slate-950 px-3 py-1.5 flex items-center gap-2">
              <Trash2 className="w-3.5 h-3.5 text-amber-400" />
              <span className="text-slate-400">Reclaimed Tuples:</span>
              <span className="font-bold text-amber-300 tabular-nums">
                {vacuumStats ? vacuumStats.reclaimedTuples : '—'}
              </span>
            </div>

            <div className="rounded-lg border border-slate-800 bg-slate-950 px-3 py-1.5 flex items-center gap-2">
              <HardDrive className="w-3.5 h-3.5 text-emerald-400" />
              <span className="text-slate-400">Freed 4KB Bytes:</span>
              <span className="font-bold text-emerald-300 tabular-nums">
                {vacuumStats ? `${vacuumStats.reclaimedBytes} B` : '—'}
              </span>
            </div>

            <div className="rounded-lg border border-slate-800 bg-slate-950 px-3 py-1.5 flex items-center gap-2">
              <Layers className="w-3.5 h-3.5 text-cyan-400" />
              <span className="text-slate-400">Pages Compacted:</span>
              <span className="font-bold text-cyan-300 tabular-nums">
                {vacuumStats
                  ? vacuumStats.pagesCompacted.length > 0
                    ? `[${vacuumStats.pagesCompacted.join(', ')}]`
                    : '0'
                  : '—'}
              </span>
            </div>
          </div>
        </div>
      </section>

      {/* 3. ARIES 3-Phase Recovery Inspector & 4. Live WAL Stream */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-4">
        {/* 3. ARIES 3-Phase Recovery Inspector */}
        <section className="xl:col-span-6 rounded-xl border border-slate-800 bg-slate-900/75 flex flex-col overflow-hidden">
          <div className="px-4 py-3 border-b border-slate-800 bg-slate-950/70 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <ShieldAlert className="w-4 h-4 text-emerald-400" />
              <h3 className="text-xs sm:text-sm font-mono font-bold uppercase tracking-wider text-slate-100">
                ARIES 3-Phase Recovery Inspector
              </h3>
            </div>

            <div className="flex items-center gap-1.5 text-[11px] font-mono">
              <span className="px-2 py-0.5 rounded border border-amber-400/40 bg-amber-500/10 text-amber-300">
                ANALYSIS ({phaseCounts.ANALYSIS})
              </span>
              <ArrowRight className="w-3 h-3 text-slate-600" />
              <span className="px-2 py-0.5 rounded border border-cyan-400/40 bg-cyan-500/10 text-cyan-300">
                REDO ({phaseCounts.REDO})
              </span>
              <ArrowRight className="w-3 h-3 text-slate-600" />
              <span className="px-2 py-0.5 rounded border border-rose-500/40 bg-rose-500/10 text-rose-300">
                UNDO ({phaseCounts.UNDO})
              </span>
            </div>
          </div>

          {!lastRecoveryReport ? (
            <div className="p-6 flex flex-col items-center justify-center text-center gap-2 flex-1 min-h-[300px]">
              <Flame className="w-8 h-8 text-slate-700" />
              <p className="text-xs font-mono text-slate-400 max-w-md">
                No ARIES recovery report yet. Run uncommitted + committed writes across Session A &amp; B,
                click <span className="text-rose-400">Pull the Power Plug</span>, then click{' '}
                <span className="text-emerald-400">Boot &amp; Run ARIES WAL Recovery</span>.
              </p>
            </div>
          ) : (
            <div className="p-4 space-y-4 flex-1 flex flex-col">
              {/* Recovery Metrics Summary */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 font-mono text-xs">
                <div className="rounded-lg border border-slate-800 bg-slate-950 p-2.5">
                  <div className="text-[10px] text-slate-500 uppercase">Redone Ops</div>
                  <div className="text-base font-bold text-cyan-400 tabular-nums">
                    {lastRecoveryReport.recoveredCount}
                  </div>
                </div>
                <div className="rounded-lg border border-slate-800 bg-slate-950 p-2.5">
                  <div className="text-[10px] text-slate-500 uppercase">Undone Ops</div>
                  <div className="text-base font-bold text-rose-400 tabular-nums">
                    {lastRecoveryReport.undoneCount}
                  </div>
                </div>
                <div className="rounded-lg border border-slate-800 bg-slate-950 p-2.5">
                  <div className="text-[10px] text-slate-500 uppercase">Repaired Pages</div>
                  <div className="text-base font-bold text-emerald-400 tabular-nums">
                    {lastRecoveryReport.repairedPages
                      ? lastRecoveryReport.repairedPages.length
                      : lastRecoveryReport.dirtyPageTable.length}
                  </div>
                </div>
                <div className="rounded-lg border border-slate-800 bg-slate-950 p-2.5">
                  <div className="text-[10px] text-slate-500 uppercase">Flushed LSN</div>
                  <div className="text-base font-bold text-amber-400 tabular-nums">
                    {lastRecoveryReport.finalFlushedLsn ?? walHeadLsn}
                  </div>
                </div>
              </div>

              {/* Winners vs Losers */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 font-mono text-xs">
                <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/5 p-2.5">
                  <div className="text-[10px] uppercase tracking-wider text-emerald-400 mb-1.5 flex items-center gap-1">
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    Winner TxIDs (Committed — Redone)
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {lastRecoveryReport.winnerTxIds.length === 0 ? (
                      <span className="text-slate-500 text-[11px]">None</span>
                    ) : (
                      lastRecoveryReport.winnerTxIds.map((id) => (
                        <span
                          key={id}
                          className="px-2 py-0.5 rounded bg-emerald-500/20 border border-emerald-400/40 text-emerald-200 tabular-nums"
                        >
                          Tx#{id}
                        </span>
                      ))
                    )}
                  </div>
                </div>

                <div className="rounded-lg border border-rose-500/30 bg-rose-500/5 p-2.5">
                  <div className="text-[10px] uppercase tracking-wider text-rose-400 mb-1.5 flex items-center gap-1">
                    <Undo2 className="w-3.5 h-3.5" />
                    Loser TxIDs (In-Flight — Rolled Back via CLR)
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {lastRecoveryReport.loserTxIds.length === 0 ? (
                      <span className="text-slate-500 text-[11px]">None</span>
                    ) : (
                      lastRecoveryReport.loserTxIds.map((id) => (
                        <span
                          key={id}
                          className="px-2 py-0.5 rounded bg-rose-500/20 border border-rose-500/40 text-rose-200 tabular-nums"
                        >
                          Tx#{id}
                        </span>
                      ))
                    )}
                  </div>
                </div>
              </div>

              {/* DirtyPageTable & ActiveTxTable */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 font-mono text-xs">
                <div className="rounded-lg border border-slate-800 bg-slate-950 p-2.5">
                  <div className="text-[10px] uppercase tracking-wider text-amber-400 mb-1.5">
                    DirtyPageTable (DPT · {lastRecoveryReport.dirtyPageTable.length})
                  </div>
                  {lastRecoveryReport.dirtyPageTable.length === 0 ? (
                    <div className="text-[11px] text-slate-500">Clean (0 dirty pages)</div>
                  ) : (
                    <div className="max-h-24 overflow-y-auto space-y-1">
                      {lastRecoveryReport.dirtyPageTable.map((entry) => (
                        <div
                          key={entry.pageId}
                          className="flex items-center justify-between px-2 py-1 rounded bg-slate-900 text-[11px] tabular-nums"
                        >
                          <span className="text-slate-200">Page #{entry.pageId}</span>
                          <span className="text-amber-300">recLSN: {entry.recLsn}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div className="rounded-lg border border-slate-800 bg-slate-950 p-2.5">
                  <div className="text-[10px] uppercase tracking-wider text-cyan-400 mb-1.5">
                    ActiveTxTable (ATT · {lastRecoveryReport.activeTxTable.length})
                  </div>
                  {lastRecoveryReport.activeTxTable.length === 0 ? (
                    <div className="text-[11px] text-slate-500">Empty ATT at crash</div>
                  ) : (
                    <div className="max-h-24 overflow-y-auto space-y-1">
                      {lastRecoveryReport.activeTxTable.map((entry) => (
                        <div
                          key={entry.txId}
                          className="flex items-center justify-between gap-2 px-2 py-1 rounded bg-slate-900 text-[11px] tabular-nums"
                        >
                          <span className="text-slate-200">
                            Tx#{entry.txId}{' '}
                            <span
                              className={
                                entry.state === 'ACTIVE'
                                  ? 'text-rose-400'
                                  : 'text-emerald-400'
                              }
                            >
                              {entry.state}
                            </span>
                          </span>
                          <span className="text-slate-400">
                            last:{entry.lastLsn} undo:{entry.undoNextLsn ?? '∅'}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              {/* Phase Filter & Step-by-Step Timeline */}
              <div className="rounded-lg border border-slate-800 bg-slate-950 flex flex-col overflow-hidden flex-1">
                <div className="px-3 py-2 border-b border-slate-800 flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[11px] font-mono uppercase tracking-wider text-slate-400 flex items-center gap-1.5">
                    <Clock className="w-3.5 h-3.5 text-cyan-400" />
                    Recovery Step Timeline ({filteredRecoverySteps.length})
                  </span>
                  <div className="flex items-center gap-1 font-mono text-[10px]">
                    {(['ALL', 'ANALYSIS', 'REDO', 'UNDO'] as PhaseFilter[]).map(
                      (phase) => (
                        <button
                          key={phase}
                          type="button"
                          onClick={() => setPhaseFilter(phase)}
                          className={`px-2 py-0.5 rounded border transition-colors ${
                            phaseFilter === phase
                              ? 'bg-slate-800 border-cyan-400/60 text-cyan-300 font-semibold'
                              : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200'
                          }`}
                        >
                          {phase}
                        </button>
                      )
                    )}
                  </div>
                </div>

                <div className="max-h-64 overflow-y-auto divide-y divide-slate-800/70 font-mono text-xs">
                  {filteredRecoverySteps.length === 0 ? (
                    <div className="p-4 text-center text-slate-500">
                      No steps recorded for {phaseFilter} phase.
                    </div>
                  ) : (
                    filteredRecoverySteps.map((step: AriesRecoveryStep, idx) => (
                      <div
                        key={`${step.phase}-${step.lsn}-${step.txId}-${idx}`}
                        className="px-3 py-2 hover:bg-slate-900/60 space-y-1"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-slate-600 tabular-nums text-[10px]">
                              #{idx + 1}
                            </span>
                            <span
                              className={`px-1.5 py-0.5 rounded border text-[10px] font-semibold ${
                                PHASE_BADGES[step.phase]
                              }`}
                            >
                              {step.phase}
                            </span>
                            <span className="px-1.5 py-0.5 rounded bg-slate-900 border border-slate-700 text-slate-300 text-[10px] tabular-nums">
                              LSN {step.lsn}
                            </span>
                            <span className="px-1.5 py-0.5 rounded bg-slate-900 border border-slate-800 text-cyan-300 text-[10px] tabular-nums">
                              Tx#{step.txId}
                            </span>
                            {(step.ctid || step.pageId !== undefined) && (
                              <span className="text-[10px] text-amber-300 tabular-nums">
                                {formatCtid(step.ctid, step.pageId)}
                              </span>
                            )}
                          </div>
                          <span className="text-[11px] font-semibold text-slate-100">
                            {step.action}
                          </span>
                        </div>
                        <div className="text-[11px] text-slate-400 leading-snug">
                          {step.detail}
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </div>
            </div>
          )}
        </section>

        {/* 4. Live Write-Ahead Log (WAL) Stream Viewer */}
        <section className="xl:col-span-6 rounded-xl border border-slate-800 bg-slate-900/75 flex flex-col overflow-hidden">
          <div className="px-4 py-3 border-b border-slate-800 bg-slate-950/70 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <GitCommitHorizontal className="w-4 h-4 text-violet-400" />
              <h3 className="text-xs sm:text-sm font-mono font-bold uppercase tracking-wider text-slate-100">
                Live Write-Ahead Log (WAL) Stream
              </h3>
              <span className="px-2 py-0.5 rounded bg-slate-900 border border-slate-800 text-[11px] font-mono text-slate-400 tabular-nums">
                {walRecords.length} records
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10px]">
              {(['ALL', 'DML', 'TX', 'CLR'] as WalFilter[]).map((f) => (
                <button
                  key={f}
                  type="button"
                  onClick={() => setWalFilter(f)}
                  className={`px-2 py-0.5 rounded border transition-colors ${
                    walFilter === f
                      ? 'bg-slate-800 border-violet-400/60 text-violet-300 font-semibold'
                      : 'bg-slate-900 border-slate-800 text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {f}
                </button>
              ))}

              <button
                type="button"
                onClick={() => setReverseWal((prev) => !prev)}
                className="px-2 py-0.5 rounded border border-slate-700 bg-slate-950 text-slate-300 hover:bg-slate-800"
                title="Toggle WAL chronological sort order"
              >
                {reverseWal ? 'Newest ↓' : 'Oldest ↑'}
              </button>
            </div>
          </div>

          <div className="flex-1 max-h-[480px] overflow-auto bg-slate-950/70">
            {filteredWalRecords.length === 0 ? (
              <div className="p-8 text-center text-xs font-mono text-slate-500">
                WAL buffer is empty. Begin a transaction and execute SQL mutations to emit WAL records.
              </div>
            ) : (
              <table className="w-full text-left border-collapse font-mono text-xs">
                <thead className="bg-slate-900 sticky top-0 border-b border-slate-800 z-10">
                  <tr>
                    <th className="px-3 py-2 text-[10px] uppercase tracking-wider text-slate-400">
                      LSN / Prev
                    </th>
                    <th className="px-2.5 py-2 text-[10px] uppercase tracking-wider text-slate-400">
                      TxID
                    </th>
                    <th className="px-2.5 py-2 text-[10px] uppercase tracking-wider text-slate-400">
                      Type
                    </th>
                    <th className="px-2.5 py-2 text-[10px] uppercase tracking-wider text-slate-400">
                      Target / CTID
                    </th>
                    <th className="px-3 py-2 text-[10px] uppercase tracking-wider text-slate-400">
                      Before / After Image
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/70">
                  {filteredWalRecords.map((rec) => {
                    const isTxA = txASession.tx?.txId === rec.txId;
                    const isTxB = txBSession.tx?.txId === rec.txId;
                    const isExpanded = expandedLsn === rec.lsn;

                    return (
                      <React.Fragment key={rec.lsn}>
                        <tr
                          onClick={() =>
                            setExpandedLsn(isExpanded ? null : rec.lsn)
                          }
                          className="hover:bg-slate-900/75 cursor-pointer transition-colors align-top"
                        >
                          <td className="px-3 py-2 whitespace-nowrap tabular-nums">
                            <div className="flex items-center gap-1.5">
                              {isExpanded ? (
                                <ChevronDown className="w-3 h-3 text-slate-500" />
                              ) : (
                                <ChevronRight className="w-3 h-3 text-slate-600" />
                              )}
                              <span className="font-bold text-slate-100">
                                {String(rec.lsn).padStart(4, '0')}
                              </span>
                            </div>
                            <div className="text-[10px] text-slate-500 pl-4">
                              prev:{' '}
                              {rec.prevLsn !== null
                                ? String(rec.prevLsn).padStart(4, '0')
                                : 'NULL'}
                              {rec.type === 'CLR' &&
                                rec.undoNextLsn !== undefined && (
                                  <span className="text-violet-400 ml-1">
                                    →undo:{rec.undoNextLsn ?? '∅'}
                                  </span>
                                )}
                            </div>
                          </td>

                          <td className="px-2.5 py-2 whitespace-nowrap tabular-nums">
                            <span
                              className={`px-1.5 py-0.5 rounded border text-[11px] font-semibold ${
                                isTxA
                                  ? 'bg-cyan-500/15 border-cyan-400/50 text-cyan-300'
                                  : isTxB
                                  ? 'bg-violet-500/15 border-violet-400/50 text-violet-300'
                                  : 'bg-slate-900 border-slate-700 text-slate-300'
                              }`}
                            >
                              Tx#{rec.txId}
                              {isTxA ? ' (A)' : isTxB ? ' (B)' : ''}
                            </span>
                          </td>

                          <td className="px-2.5 py-2 whitespace-nowrap">
                            <span
                              className={`inline-block px-2 py-0.5 rounded border text-[10px] font-bold tracking-wider ${
                                WAL_TYPE_BADGES[rec.type]
                              }`}
                            >
                              {rec.type}
                            </span>
                          </td>

                          <td className="px-2.5 py-2 whitespace-nowrap tabular-nums">
                            <div className="text-slate-200">
                              {rec.tableName ?? '—'}
                            </div>
                            <div className="text-[10px] text-amber-300/90">
                              {formatCtid(rec.ctid, rec.pageId)}
                            </div>
                          </td>

                          <td className="px-3 py-2 text-[11px] max-w-[260px]">
                            {rec.beforeImage || rec.afterImage ? (
                              <div className="space-y-0.5">
                                {rec.beforeImage && (
                                  <div className="text-rose-300/90 truncate">
                                    <span className="text-slate-500">before: </span>
                                    {formatTupleData(rec.beforeImage.data)}
                                  </div>
                                )}
                                {rec.afterImage && (
                                  <div className="text-emerald-300/90 truncate">
                                    <span className="text-slate-500">after: </span>
                                    {formatTupleData(rec.afterImage.data)}
                                  </div>
                                )}
                              </div>
                            ) : (
                              <span className="text-slate-500">
                                {rec.type === 'BEGIN' && 'Transaction started'}
                                {rec.type === 'COMMIT' && 'Durable WAL flush & commit'}
                                {rec.type === 'ABORT' && 'Transaction aborted'}
                                {rec.type === 'CLR' &&
                                  `Compensation record (undoNextLsn=${
                                    rec.undoNextLsn ?? 'null'
                                  })`}
                              </span>
                            )}
                          </td>
                        </tr>

                        {isExpanded && (
                          <tr className="bg-slate-950">
                            <td colSpan={5} className="px-4 py-3 border-t border-slate-800/80">
                              <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-[11px]">
                                <div className="rounded border border-slate-800 bg-slate-900/70 p-2">
                                  <div className="text-[10px] uppercase text-rose-400 mb-1">
                                    Before Image
                                  </div>
                                  <div className="text-slate-300 break-all">
                                    {formatTupleSummary(rec.beforeImage)}
                                  </div>
                                </div>
                                <div className="rounded border border-slate-800 bg-slate-900/70 p-2">
                                  <div className="text-[10px] uppercase text-emerald-400 mb-1">
                                    After Image
                                  </div>
                                  <div className="text-slate-300 break-all">
                                    {formatTupleSummary(rec.afterImage)}
                                  </div>
                                </div>
                              </div>
                              <div className="mt-2 flex flex-wrap items-center gap-4 text-[10px] text-slate-500">
                                <span>Timestamp: {formatTimestamp(rec.timestamp)}</span>
                                <span>Page ID: {rec.pageId ?? rec.ctid?.pageId ?? '—'}</span>
                                <span>
                                  Slot Index: {rec.ctid?.slotIndex ?? '—'}
                                </span>
                                <span>
                                  undoNextLsn: {rec.undoNextLsn ?? 'null'}
                                </span>
                              </div>
                            </td>
                          </tr>
                        )}
                      </React.Fragment>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}

export default MvccAndWalLab;
