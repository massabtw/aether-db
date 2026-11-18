/**
 * AetherDB Preset Datasets & 1-Click Showcase SQL Queries
 *
 * Pre-populates:
 * - `engineering_docs` (20 systems/database docs + 32-D embeddings + B+Tree & HNSW indexes)
 * - `cloud_transactions` (68 rows spanning multiple 4KB slotted pages + order-5 multi-level
 *   B+Tree index `idx_tx_id`, with initial MVCC UPDATE/DELETE dead tuples visible & vacuumable)
 * - `accounts` (5 rows + B+Tree index for immediate MVCC Dual-Session Lab experimentation)
 */

import { AetherDatabase } from './sqlCompiler';

export interface PresetQuery {
  id: string;
  title: string;
  category:
    | 'Vector + SQL'
    | 'B+Tree Index'
    | 'Optimizer'
    | 'Relational Join'
    | 'B+Tree Splits'
    | 'MVCC & Vacuum';
  description: string;
  sql: string;
  highlightPanel: 'btree' | 'hnsw' | 'page' | 'mvcc' | 'explain';
}

export const PRESET_QUERIES: PresetQuery[] = [
  {
    id: 'hybrid-vector-sql',
    title: 'Hybrid Vector + SQL Search',
    category: 'Vector + SQL',
    description:
      'Combines HNSW 32-D cosine similarity (`<->`) with a relational `WHERE priority >= 2` predicate and `LIMIT 5`.',
    sql: `SELECT id, title, category, priority, embedding <-> 'slotted page checksum buffer pool' AS distance
FROM engineering_docs
WHERE priority >= 2
ORDER BY embedding <-> 'slotted page checksum buffer pool' ASC
LIMIT 5;`,
    highlightPanel: 'hnsw',
  },
  {
    id: 'btree-range-explain',
    title: 'B+Tree Range Scan (EXPLAIN ANALYZE)',
    category: 'B+Tree Index',
    description:
      'Descends the order-5 B+Tree `idx_tx_id` to leaf 18 and walks linked `nextLeafId` pointers horizontally through 38.',
    sql: `EXPLAIN ANALYZE
SELECT id, service, region, amount_cents, latency_ms, status
FROM cloud_transactions
WHERE id BETWEEN 18 AND 38
ORDER BY id ASC;`,
    highlightPanel: 'btree',
  },
  {
    id: 'index-seek-point',
    title: 'IndexSeek O(log N) Point Lookup',
    category: 'Optimizer',
    description:
      'CBO selects `IndexSeek` via `idx_tx_id` for `id = 42`, touching only the B+Tree path and 1 heap slotted page.',
    sql: `EXPLAIN ANALYZE
SELECT id, doc_id, service, region, amount_cents, latency_ms, status
FROM cloud_transactions
WHERE id = 42;`,
    highlightPanel: 'explain',
  },
  {
    id: 'seq-scan-baseline',
    title: 'SeqScan Comparison (Unindexed Filter)',
    category: 'Optimizer',
    description:
      'Contrasts full-table `SeqScan` across every 4KB heap page (`status = \'DEGRADED\'`) against `IndexSeek` cost & pages touched.',
    sql: `EXPLAIN ANALYZE
SELECT id, service, region, amount_cents, latency_ms, status
FROM cloud_transactions
WHERE status = 'DEGRADED' AND latency_ms >= 150;`,
    highlightPanel: 'explain',
  },
  {
    id: 'join-aggregate',
    title: 'Multi-Table JOIN + Aggregation',
    category: 'Relational Join',
    description:
      'Executes a Volcano `HashJoin` between `cloud_transactions` and `engineering_docs`, then computes `COUNT`, `AVG`, and `SUM` per category.',
    sql: `SELECT d.category, COUNT(*) AS tx_count, AVG(t.latency_ms) AS avg_latency_ms, SUM(t.amount_cents) AS total_cents
FROM cloud_transactions t
INNER JOIN engineering_docs d ON t.doc_id = d.id
GROUP BY d.category
ORDER BY avg_latency_ms DESC;`,
    highlightPanel: 'explain',
  },
  {
    id: 'btree-live-splits',
    title: 'Batch INSERT Triggering B+Tree Splits',
    category: 'B+Tree Splits',
    description:
      'Inserts 6 new high-ID transactions into `cloud_transactions`, overflowing leaf nodes and animating live B+Tree page splits.',
    sql: `INSERT INTO cloud_transactions (id, doc_id, service, region, amount_cents, latency_ms, status)
VALUES
  (201, 1, 'storage-gateway', 'us-east-1', 4200, 14, 'OK'),
  (202, 2, 'buffer-cache', 'us-west-2', 3100, 11, 'OK'),
  (203, 5, 'vector-router', 'eu-central-1', 8900, 29, 'OK'),
  (204, 8, 'wal-replicator', 'ap-northeast-1', 5400, 22, 'OK'),
  (205, 11, 'query-planner', 'us-east-1', 6750, 18, 'OK'),
  (206, 14, 'mvcc-sweeper', 'eu-west-1', 2950, 16, 'OK');`,
    highlightPanel: 'btree',
  },
  {
    id: 'mvcc-update-vacuum',
    title: 'MVCC UPDATE (Dead Tuples) + VACUUM',
    category: 'MVCC & Vacuum',
    description:
      'Updates rows 5..8 to generate MVCC dead tuple versions (`xmax`), then runs `VACUUM` to reclaim bytes and compact 4KB pages.',
    sql: `UPDATE cloud_transactions
SET status = 'RETRYING', latency_ms = 240
WHERE id BETWEEN 5 AND 8;
VACUUM cloud_transactions;`,
    highlightPanel: 'page',
  },
];

interface SeedDoc {
  id: number;
  title: string;
  category: string;
  body: string;
  priority: number;
}

const SEED_ENGINEERING_DOCS: SeedDoc[] = [
  {
    id: 1,
    title: '4KB Slotted Pages and IEEE CRC32 Checksum Integrity',
    category: 'Storage',
    body: 'Implements PostgreSQL-style 4096-byte binary slotted pages with 24-byte page headers, line pointer slot arrays, backward-growing MVCC tuples, and per-page CRC32 verification.',
    priority: 3,
  },
  {
    id: 2,
    title: 'Buffer Pool Manager with LRU-K Page Replacement',
    category: 'Storage',
    body: 'Manages in-memory 4KB buffer frames using K=2 backward distance eviction, pin counts, dirty flags, and VirtualDisk flush synchronization.',
    priority: 3,
  },
  {
    id: 3,
    title: 'Balanced B+Tree Indexing and Leaf Range Scans',
    category: 'Indexing',
    body: 'Order-5 B+Tree index supporting recursive leaf and internal node splits, key promotion, and linked nextLeafId horizontal range scans.',
    priority: 3,
  },
  {
    id: 4,
    title: 'B+Tree Delete Rebalancing via Sibling Borrow and Merge',
    category: 'Indexing',
    body: 'Handles B+Tree underflow during key deletion through sibling redistribution, node coalescing, separator updates, and root collapse.',
    priority: 2,
  },
  {
    id: 5,
    title: 'HNSW Multi-Layer Small World Vector Similarity Graph',
    category: 'VectorSearch',
    body: 'Hierarchical Navigable Small World approximate nearest neighbor vector search using cosine distance, greedy upper-layer descent, and efSearch beam exploration.',
    priority: 3,
  },
  {
    id: 6,
    title: 'Deterministic 32D Semantic Embeddings for Hybrid RAG',
    category: 'VectorSearch',
    body: 'Generates L2-normalized 32-dimensional embeddings combining semantic concept buckets with hashed word, bigram, and character trigram projections.',
    priority: 2,
  },
  {
    id: 7,
    title: 'MVCC Snapshot Isolation with Non-Blocking Readers',
    category: 'Concurrency',
    body: 'Multi-version concurrency control tracks tuple xmin and xmax transaction stamps against active snapshot horizons without read locks.',
    priority: 3,
  },
  {
    id: 8,
    title: 'ARIES 3-Phase Write-Ahead Log Crash Recovery',
    category: 'Recovery',
    body: 'Write-Ahead Logging supports Analysis, Redo repeating history by page LSN, and Undo rollback with Compensation Log Records after power failure.',
    priority: 3,
  },
  {
    id: 9,
    title: 'Dead Tuple VACUUM Compaction and CTID Stability',
    category: 'Recovery',
    body: 'Reclaims dead MVCC tuple versions older than the active transaction horizon and defragments 4KB slotted pages while preserving live slot indices.',
    priority: 2,
  },
  {
    id: 10,
    title: 'Cost-Based Query Optimizer and Plan Selection',
    category: 'QueryEngine',
    body: 'Evaluates SeqScan, IndexSeek, IndexRangeScan, and HnswVectorScan costs to pick low-I/O physical execution trees.',
    priority: 3,
  },
  {
    id: 11,
    title: 'Volcano Pull-Based Iterator Execution Pipeline',
    category: 'QueryEngine',
    body: 'Streams tuples across Scan, Filter, HashJoin, NestedLoopJoin, HashAggregate, Sort, Limit, and Projection operators.',
    priority: 2,
  },
  {
    id: 12,
    title: 'Multi-Region Cloud Storage Latency Optimization',
    category: 'CloudInfra',
    body: 'Reduces p99 RPC tail latency across distributed NVMe shards, regional replicas, and Raft consensus groups.',
    priority: 2,
  },
  {
    id: 13,
    title: 'GPU Inference Cluster Scheduling and Vector Routing',
    category: 'CloudInfra',
    body: 'Routes low-latency tensor inference batches and distributed vector similarity queries across multi-region GPU nodes.',
    priority: 1,
  },
  {
    id: 14,
    title: 'Zero-Trust TLS Authentication and Audit Logging',
    category: 'Security',
    body: 'Enforces mutual TLS certificates, RBAC permissions, KMS envelope encryption, and immutable security compliance audit trails.',
    priority: 2,
  },
  {
    id: 15,
    title: 'Usage-Based Billing Ledger and Quota Enforcement',
    category: 'Billing',
    body: 'Tracks enterprise customer invoices, subscription tiers, usage metering, and transactional payment ledger integrity.',
    priority: 1,
  },
  {
    id: 16,
    title: 'Real-Time Streaming Telemetry and Observability',
    category: 'Observability',
    body: 'Ingests Kafka telemetry streams, columnar OLAP rollups, Prometheus p99 latency histograms, and distributed tracing spans.',
    priority: 2,
  },
  {
    id: 17,
    title: 'Hybrid Lexical and Vector Reranking for AI Agents',
    category: 'VectorSearch',
    body: 'Combines SQL metadata filtering with HNSW vector similarity search for grounded retrieval-augmented generation workflows.',
    priority: 3,
  },
  {
    id: 18,
    title: 'Checkpointing and Dirty Page Table Flushing',
    category: 'Recovery',
    body: 'Flushes dirty buffer pool frames to persistent VirtualDisk and advances flushedLsn to bound ARIES redo recovery time.',
    priority: 2,
  },
  {
    id: 19,
    title: 'Hash Join Build-Probe Memory Management',
    category: 'QueryEngine',
    body: 'Builds in-memory hash buckets on join keys to accelerate inner and left equi-joins over multi-page relations.',
    priority: 1,
  },
  {
    id: 20,
    title: 'Slotted Page Defragmentation and Space Reclamation',
    category: 'Storage',
    body: 'Eliminates fragmented byte holes between tuples on 4KB pages, restoring contiguous free space between freeSpaceLower and freeSpaceUpper.',
    priority: 2,
  },
];

const SERVICES = [
  'storage-gateway',
  'buffer-cache',
  'btree-indexer',
  'hnsw-router',
  'wal-replicator',
  'query-planner',
  'auth-proxy',
  'billing-ledger',
];

const REGIONS = [
  'us-east-1',
  'us-west-2',
  'eu-central-1',
  'eu-west-1',
  'ap-northeast-1',
  'ap-south-1',
];

const STATUSES = ['OK', 'OK', 'OK', 'OK', 'DEGRADED', 'RETRYING'];

function sqlStr(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function buildTransactionSeedRows(count: number): string[] {
  const rows: string[] = [];
  for (let id = 1; id <= count; id++) {
    const docId = ((id - 1) % SEED_ENGINEERING_DOCS.length) + 1;
    const service = SERVICES[(id * 3) % SERVICES.length];
    const region = REGIONS[(id * 5) % REGIONS.length];
    const amountCents = 1200 + ((id * 379) % 8800);
    const baseLatency = 8 + ((id * 29) % 140);
    const status = STATUSES[(id * 7) % STATUSES.length];
    const latencyMs = status === 'DEGRADED' ? Math.max(165, baseLatency + 110) : baseLatency;

    rows.push(
      `(${id}, ${docId}, ${sqlStr(service)}, ${sqlStr(region)}, ${amountCents}, ${latencyMs}, ${sqlStr(status)})`
    );
  }
  return rows;
}

/**
 * Seeds `db` cleanly with default preset schemas, multi-page data, B+Tree/HNSW indexes,
 * and dead MVCC tuple versions ready for Slotted Page X-Ray & VACUUM inspection.
 */
export function seedPresetDatabase(db: AetherDatabase): void {
  db.resetEngine();

  // 1. engineering_docs table + B+Tree + HNSW indexes
  const docValues = SEED_ENGINEERING_DOCS.map(
    (d) =>
      `(${d.id}, ${sqlStr(d.title)}, ${sqlStr(d.category)}, ${sqlStr(d.body)}, ${d.priority})`
  ).join(',\n');

  const docsSetupSql = `
    CREATE TABLE engineering_docs (
      id INT PRIMARY KEY,
      title TEXT NOT NULL,
      category TEXT NOT NULL,
      body TEXT NOT NULL,
      priority INT NOT NULL,
      embedding VECTOR(32)
    );
    CREATE UNIQUE INDEX idx_docs_id ON engineering_docs (id) USING BTREE;
    CREATE INDEX idx_docs_embedding ON engineering_docs (embedding) USING HNSW;
    INSERT INTO engineering_docs (id, title, category, body, priority) VALUES
    ${docValues};
  `;
  const docsRes = db.execute(docsSetupSql);
  if (!docsRes.ok) {
    throw new Error(`Failed seeding engineering_docs: ${docsRes.error ?? docsRes.message}`);
  }

  // 2. cloud_transactions table (68 rows spanning multiple 4KB pages + multi-level order-5 B+Tree)
  const txValues = buildTransactionSeedRows(68).join(',\n');
  const txSetupSql = `
    CREATE TABLE cloud_transactions (
      id INT PRIMARY KEY,
      doc_id INT NOT NULL,
      service TEXT NOT NULL,
      region TEXT NOT NULL,
      amount_cents INT NOT NULL,
      latency_ms INT NOT NULL,
      status TEXT NOT NULL
    );
    CREATE UNIQUE INDEX idx_tx_id ON cloud_transactions (id) USING BTREE ORDER 5;
    INSERT INTO cloud_transactions (id, doc_id, service, region, amount_cents, latency_ms, status) VALUES
    ${txValues};
  `;
  const txRes = db.execute(txSetupSql);
  if (!txRes.ok) {
    throw new Error(`Failed seeding cloud_transactions: ${txRes.error ?? txRes.message}`);
  }

  // 3. Generate initial MVCC dead tuples (xmax set) for immediate Slotted Page Inspector & VACUUM visibility
  const mvccDeadOps = `
    UPDATE cloud_transactions SET status = 'OK', latency_ms = 42 WHERE id = 3;
    UPDATE cloud_transactions SET amount_cents = 5990, status = 'OK' WHERE id = 14;
    UPDATE cloud_transactions SET latency_ms = 31, status = 'OK' WHERE id = 29;
    DELETE FROM cloud_transactions WHERE id = 66;
    DELETE FROM cloud_transactions WHERE id = 67;
  `;
  const deadRes = db.execute(mvccDeadOps);
  if (!deadRes.ok) {
    throw new Error(`Failed generating MVCC dead tuples: ${deadRes.error ?? deadRes.message}`);
  }

  // 4. accounts table for MvccAndWalLab default dual-session experiments
  const accountsSql = `
    CREATE TABLE accounts (
      id INT PRIMARY KEY,
      owner TEXT NOT NULL,
      balance INT NOT NULL
    );
    CREATE UNIQUE INDEX idx_accounts_id ON accounts (id) USING BTREE;
    INSERT INTO accounts (id, owner, balance) VALUES
      (1, 'Alice_Kernel', 1200),
      (2, 'Bob_Storage', 950),
      (3, 'Carol_Vector', 2400),
      (4, 'Dave_Ledger', 500),
      (5, 'Eve_Wal', 1800);
    CHECKPOINT;
  `;
  const accRes = db.execute(accountsSql);
  if (!accRes.ok) {
    throw new Error(`Failed seeding accounts: ${accRes.error ?? accRes.message}`);
  }
}

/**
 * Instantiates a ready-to-query `AetherDatabase` populated with preset tables,
 * multi-level B+Tree & HNSW indexes, 4KB slotted pages, and dead MVCC tuples.
 */
export function createPresetDatabase(): AetherDatabase {
  const db = new AetherDatabase(48);
  seedPresetDatabase(db);
  db.resetToDefault = () => {
    seedPresetDatabase(db);
  };
  return db;
}
