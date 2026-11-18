/**
 * AetherDB Shared Engine & Internals Studio Type Contract
 *
 * Pure TypeScript definitions shared across the storage layer (4KB slotted pages,
 * buffer pool), indexes (B+Tree, HNSW), MVCC/ARIES WAL recovery, SQL compiler/CBO,
 * and the 60fps Internals Studio UI.
 */

// ============================================================================
// 1. Page Constants & Slotted Page Layout
// ============================================================================

/** Fixed 4KB hardware page size in bytes. */
export const PAGE_SIZE = 4096;

/** Fixed 24-byte slotted page header size in bytes. */
export const PAGE_HEADER_SIZE = 24;

/** Discriminator stored inside the 24-byte page header. */
export enum PageType {
  Heap = 1,
  BTreeInternal = 2,
  BTreeLeaf = 3,
}

/** String name helper corresponding to {@link PageType}. */
export type PageTypeName = keyof typeof PageType;

/** Physical tuple identifier (CTID) pointing to a page and slot index. */
export interface TupleId {
  pageId: number;
  slotIndex: number;
}

/** Lifecycle status of an individual slot pointer inside a slotted page. */
export type SlotStatus = 'live' | 'dead' | 'free';

/** Fixed-width slot directory entry pointing into the page's upper tuple region. */
export interface SlotPointer {
  slotIndex: number;
  offset: number;
  length: number;
  status: SlotStatus;
  /** Optional raw bitmask flags stored in the on-page slot entry. */
  flags?: number;
}

/** Semantic byte classification used by the 4KB page hex/region inspector. */
export type PageRegionMap =
  | 'header'
  | 'slots'
  | 'free'
  | 'dead_tuple'
  | 'live_tuple';

/** Contiguous byte range annotation for rendering a 4KB slotted page layout. */
export interface PageByteAnnotation {
  startOffset: number;
  /** Exclusive end byte offset within [0, PAGE_SIZE]. */
  endOffset: number;
  region: PageRegionMap;
  label: string;
  slotIndex?: number;
  txMin?: number;
  txMax?: number;
  detail?: string;
}

/** Summary metadata for a tuple stored inside an inspected page. */
export interface PageTupleSummary {
  slotIndex: number;
  ctid: TupleId;
  offset: number;
  length: number;
  status: SlotStatus;
  xmin?: number;
  xmax?: number | null;
  preview?: string;
}

/** Decoded 24-byte slotted page header fields. */
export interface PageHeaderInfo {
  pageId: number;
  lsn: number;
  freeSpaceLower: number;
  freeSpaceUpper: number;
  slotCount: number;
  pageType: PageType;
  checksumCRC32: number;
}

/** Full inspection report for a single 4KB page in memory or on disk. */
export interface PageInspectionReport {
  pageId: number;
  lsn: number;
  freeSpaceLower: number;
  freeSpaceUpper: number;
  freeBytes: number;
  slotCount: number;
  pageType: PageType;
  checksumCRC32: number;
  checksumValid: boolean;
  /** Annotated byte ranges covering [0, PAGE_SIZE). */
  regions: PageByteAnnotation[];
  /** Optional 4096-entry per-byte region classification map. */
  byteRegions?: PageRegionMap[];
  /** Raw 4096-byte page buffer (number[] for JSON transport or Uint8Array in-engine). */
  bytes: number[] | Uint8Array;
  slots: SlotPointer[];
  tuples: PageTupleSummary[];
  relationName?: string;
}

// ============================================================================
// 2. Buffer Pool Types
// ============================================================================

/** Runtime metadata for a single frame inside the Buffer Pool. */
export interface BufferFrameMeta {
  frameId: number;
  pageId: number | null;
  pageType?: PageType;
  pinCount: number;
  isDirty: boolean;
  /** Clock / second-chance reference bit. */
  refBit: boolean;
  lastAccessTick: number;
  lsn: number;
  relationName?: string;
}

/** Aggregate Buffer Pool telemetry and per-frame status snapshot. */
export interface BufferPoolMetrics {
  poolCapacity: number;
  frameCount: number;
  cacheHits: number;
  diskReads: number;
  diskWrites?: number;
  dirtyCount: number;
  evictions: number;
  hitRatio: number;
  clockHand?: number;
  frames: BufferFrameMeta[];
}

// ============================================================================
// 3. B+Tree Index Types
// ============================================================================

/** Comparable scalar key type supported by the B+Tree index. */
export type BTreeKey = number | string;

/** Structural snapshot of a single B+Tree internal or leaf node. */
export interface BTreeNodeSnapshot {
  id: string;
  pageId?: number;
  isLeaf: boolean;
  keys: BTreeKey[];
  childrenIds?: string[];
  nextLeafId?: string | null;
  valuesCount: number;
  level?: number;
}

/** Complete B+Tree structural snapshot for rendering and diagnostics. */
export interface BTreeSnapshot {
  indexName?: string;
  rootId: string | null;
  order: number;
  height: number;
  totalKeys: number;
  nodes: BTreeNodeSnapshot[];
}

/** Directed traversal edge followed during a B+Tree operation. */
export interface BTreePathEdge {
  fromId: string;
  toId: string;
  stepIndex: number;
  comparisonDetail?: string;
}

/** Node split event emitted during B+Tree insertion. */
export interface BTreeSplitEvent {
  sourceNodeId: string;
  newRightNodeId: string;
  promotedKey: BTreeKey;
  parentNodeId: string | null;
  isRootSplit: boolean;
  timestampUs?: number;
}

/** Kind of B+Tree operation recorded in a traversal trace. */
export type BTreeOperation = 'search' | 'range' | 'insert' | 'delete';

/** Step-by-step trace of a B+Tree search, range scan, insert, or delete. */
export interface BTreeTraversalTrace {
  operation: BTreeOperation;
  targetKey?: BTreeKey;
  rangeEndKey?: BTreeKey;
  visitedNodeIds: string[];
  pathEdges: BTreePathEdge[];
  splitEvents: BTreeSplitEvent[];
  matchedTupleIds?: TupleId[];
  snapshotAfter?: BTreeSnapshot;
}

// ============================================================================
// 4. HNSW Vector Index Types
// ============================================================================

/** Distance metric supported by the HNSW vector index. */
export type VectorDistanceMetric = 'cosine' | 'l2' | 'dot';

/** Node snapshot within the multi-layer HNSW proximity graph. */
export interface HnswNodeSnapshot {
  id: string;
  docId: number | string;
  label: string;
  level: number;
  vectorPreview: number[];
  coords2D: [number, number];
  coords3D?: [number, number, number];
  /** Adjacency lists keyed by layer index (0..level). */
  neighborsByLayer: Record<number, string[]>;
}

/** Full HNSW index graph snapshot for topology visualization. */
export interface HnswSnapshot {
  indexName?: string;
  entryPointId: string | null;
  maxLevel: number;
  totalNodes: number;
  dimensions: number;
  metric?: VectorDistanceMetric;
  m?: number;
  efConstruction?: number;
  nodes: HnswNodeSnapshot[];
}

/** Single hop evaluated during greedy / beam search across HNSW layers. */
export interface HnswPathStep {
  layer: number;
  fromId: string | null;
  toId: string;
  distance: number;
  accepted: boolean;
  stepIndex: number;
}

/** Distance evaluation recorded for a candidate node during HNSW search. */
export interface HnswDistanceEntry {
  nodeId: string;
  docId: number | string;
  label: string;
  distance: number;
  layer: number;
}

/** Ranked k-NN search hit returned by an HNSW query. */
export interface HnswSearchResult {
  nodeId: string;
  docId: number | string;
  label: string;
  distance: number;
  similarity: number;
  ctid?: TupleId;
  vectorPreview?: number[];
}

/** Complete multi-layer search trace for HNSW query animation. */
export interface HnswSearchTrace {
  queryVector?: number[];
  queryCoords2D?: [number, number];
  queryCoords3D?: [number, number, number];
  k?: number;
  efSearch?: number;
  visitedByLayer: Record<number, string[]>;
  pathNodes: HnswPathStep[];
  candidateDistances: HnswDistanceEntry[];
  topResults: HnswSearchResult[];
}

// ============================================================================
// 5. MVCC & ARIES WAL Recovery Types
// ============================================================================

/** Primitive or vector SQL column value. */
export type SqlValue = number | string | boolean | number[] | null;

/** MVCC versioned tuple record stored on a heap slotted page. */
export interface TupleRecord {
  ctid: TupleId;
  /** Creating transaction ID. */
  xmin: number;
  /** Deleting/updating transaction ID, or null (or 0) if tuple is live. */
  xmax: number | null;
  data: Record<string, SqlValue>;
}

/** MVCC transaction isolation snapshot. */
export interface Snapshot {
  txId: number;
  /** Lowest active transaction ID at snapshot creation time. */
  xmin: number;
  /** Next transaction ID to be assigned when the snapshot was taken. */
  xmax: number;
  /** Transaction IDs still active at snapshot creation time. */
  activeTxIds: number[];
}

/** Lifecycle state of a transaction in the transaction table. */
export type TransactionState = 'ACTIVE' | 'COMMITTED' | 'ABORTED';

/** Summary metadata for an active or recently completed transaction. */
export interface TransactionInfo {
  txId: number;
  state: TransactionState;
  snapshot: Snapshot;
  startLsn: number;
  lastLsn: number;
  startedAt: number;
}

/** ARIES Write-Ahead Log record discriminant. */
export type WalRecordType =
  | 'BEGIN'
  | 'INSERT'
  | 'UPDATE'
  | 'DELETE'
  | 'COMMIT'
  | 'ABORT'
  | 'CLR';

/** Physical-logical Write-Ahead Log record supporting ARIES recovery. */
export interface WalRecord {
  lsn: number;
  prevLsn: number | null;
  txId: number;
  type: WalRecordType;
  tableName?: string;
  ctid?: TupleId;
  pageId?: number;
  beforeImage?: TupleRecord | null;
  afterImage?: TupleRecord | null;
  /** Next LSN to undo when this record is a Compensation Log Record (CLR). */
  undoNextLsn?: number | null;
  timestamp?: number;
}

/** Three phases of the ARIES crash recovery protocol. */
export type AriesPhase = 'ANALYSIS' | 'REDO' | 'UNDO';

/** Individual logged step performed during ARIES crash recovery. */
export interface AriesRecoveryStep {
  phase: AriesPhase;
  lsn: number;
  txId: number;
  action: string;
  detail: string;
  pageId?: number;
  ctid?: TupleId;
}

/** Dirty Page Table (DPT) entry reconstructed during ARIES Analysis. */
export interface DirtyPageEntry {
  pageId: number;
  recLsn: number;
}

/** Active Transaction Table (ATT) entry reconstructed during ARIES Analysis. */
export interface ActiveTxEntry {
  txId: number;
  state: TransactionState;
  lastLsn: number;
  undoNextLsn: number | null;
}

/** Complete diagnostic report produced by ARIES crash recovery. */
export interface AriesRecoveryReport {
  crashedAt: number;
  dirtyPageTable: DirtyPageEntry[];
  activeTxTable: ActiveTxEntry[];
  winnerTxIds: number[];
  loserTxIds: number[];
  steps: AriesRecoveryStep[];
  recoveredCount: number;
  undoneCount: number;
  repairedPages?: number[];
  finalFlushedLsn?: number;
}

// ============================================================================
// 6. SQL Compiler, Catalog & Cost-Based Optimizer (CBO) Types
// ============================================================================

/** Supported SQL column data types. */
export type ColumnType = 'INT' | 'FLOAT' | 'TEXT' | 'BOOLEAN' | 'VECTOR';

/** Schema definition for a single table column. */
export interface ColumnDef {
  name: string;
  type: ColumnType;
  nullable?: boolean;
  primaryKey?: boolean;
  /** Vector dimensionality when type is 'VECTOR'. */
  dimensions?: number;
  defaultValue?: SqlValue;
}

/** Catalog metadata for a relational table backed by heap slotted pages. */
export interface TableSchema {
  name: string;
  columns: ColumnDef[];
  primaryKey?: string;
  pageIds: number[];
  rowCountEstimate: number;
  createdAtLsn?: number;
}

/** Index implementation strategy supported by the catalog and CBO. */
export type IndexType = 'BTREE' | 'HNSW';

/** Catalog metadata for a secondary B+Tree or HNSW vector index. */
export interface IndexDef {
  name: string;
  tableName: string;
  columnName: string;
  type: IndexType;
  unique?: boolean;
  order?: number;
  dimensions?: number;
  m?: number;
  efConstruction?: number;
  metric?: VectorDistanceMetric;
}

/** Snapshot of all catalog tables and indexes. */
export interface CatalogSnapshot {
  tables: TableSchema[];
  indexes: IndexDef[];
}

/** Physical execution operator emitted by the Cost-Based Optimizer. */
export type ExplainOperator =
  | 'SeqScan'
  | 'IndexSeek'
  | 'IndexRangeScan'
  | 'HnswVectorScan'
  | 'HashJoin'
  | 'NestedLoopJoin'
  | 'Filter'
  | 'Aggregate'
  | 'Sort'
  | 'Limit'
  | 'Projection'
  | 'Insert'
  | 'Update'
  | 'Delete';

/** Node in the physical query execution plan with estimated & actual metrics. */
export interface ExplainNode {
  operator: ExplainOperator;
  relation?: string;
  indexName?: string;
  estimatedCost: number;
  actualRows: number;
  rowsScanned: number;
  pagesTouched: number;
  executionTimeUs: number;
  detail?: string;
  children: ExplainNode[];
}

/** Classified top-level SQL command kind. */
export type SqlCommandType =
  | 'SELECT'
  | 'INSERT'
  | 'UPDATE'
  | 'DELETE'
  | 'CREATE_TABLE'
  | 'DROP_TABLE'
  | 'CREATE_INDEX'
  | 'BEGIN'
  | 'COMMIT'
  | 'ROLLBACK'
  | 'EXPLAIN'
  | 'VACUUM'
  | 'CHECKPOINT'
  | 'SYSTEM';

/** Unified result returned by SQL execution, EXPLAIN, and studio API calls. */
export interface QueryExecutionResult {
  ok: boolean;
  commandType: SqlCommandType;
  columns: string[];
  rows: Record<string, SqlValue>[];
  rowCount: number;
  message: string;
  explainPlan?: ExplainNode;
  btreeTrace?: BTreeTraversalTrace;
  hnswTrace?: HnswSearchTrace;
  executionTimeUs: number;
  snapshotTxId?: number;
  error?: string;
}
