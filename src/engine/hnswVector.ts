import {
  HnswDistanceEntry,
  HnswNodeSnapshot,
  HnswPathStep,
  HnswSearchResult,
  HnswSearchTrace,
  HnswSnapshot,
  TupleId,
  VectorDistanceMetric,
} from './types';

/** Default embedding dimensionality used by AetherDB HNSW vector indexes. */
export const DEFAULT_VECTOR_DIM = 32;

interface ConceptBucket {
  exactTerms: ReadonlySet<string>;
  stemPrefixes: readonly string[];
  phrases: readonly string[];
}

const CONCEPT_BUCKETS: readonly ConceptBucket[] = [
  // 0: Storage, Slotted Pages, Binary Layout, Checksums & Buffer Pool
  {
    exactTerms: new Set([
      'storage',
      'slotted',
      'page',
      'pages',
      '4kb',
      '4096',
      'crc32',
      'checksum',
      'checksums',
      'buffer',
      'pool',
      'lru',
      'frame',
      'frames',
      'evict',
      'eviction',
      'dirty',
      'pin',
      'unpin',
      'disk',
      'heap',
      'slot',
      'slots',
      'offset',
      'hex',
      'byte',
      'bytes',
      'defrag',
      'compact',
      'compaction',
      'block',
      'header',
      'dataview',
      'uint8array',
    ]),
    stemPrefixes: ['slotted', 'checksum', 'evict', 'defrag', 'buffer'],
    phrases: ['slotted page', 'buffer pool', 'free space', 'line pointer', 'lru k'],
  },
  // 1: B+Tree & Indexing
  {
    exactTerms: new Set([
      'btree',
      'tree',
      'index',
      'indexes',
      'indices',
      'range',
      'scan',
      'split',
      'splits',
      'leaf',
      'leaves',
      'internal',
      'separator',
      'promote',
      'promoted',
      'borrow',
      'merge',
      'key',
      'keys',
      'seek',
      'order',
      'balanced',
      'sibling',
      'siblings',
      'nextleafid',
      'ctid',
    ]),
    stemPrefixes: ['btree', 'separat', 'promot', 'balanc', 'sibl'],
    phrases: ['b tree', 'range scan', 'leaf split', 'index seek', 'root split'],
  },
  // 2: Vector Search, HNSW & Embeddings
  {
    exactTerms: new Set([
      'vector',
      'vectors',
      'hnsw',
      'graph',
      'graphs',
      'embedding',
      'embeddings',
      'cosine',
      'similarity',
      'semantic',
      'ann',
      'nearest',
      'neighbor',
      'neighbors',
      'hierarchical',
      'navigable',
      'small',
      'world',
      'layer',
      'layers',
      'efsearch',
      'efconstruction',
      'euclidean',
      'l2',
      'dot',
      'distance',
      'knn',
      'topk',
      'dimensional',
      '32d',
    ]),
    stemPrefixes: ['vector', 'embed', 'similar', 'semant', 'hierarch', 'navig', 'neighbor'],
    phrases: [
      'small world',
      'nearest neighbor',
      'vector similarity',
      'cosine distance',
      'similarity graph',
      'top k',
    ],
  },
  // 3: MVCC, Snapshot Isolation & VACUUM
  {
    exactTerms: new Set([
      'mvcc',
      'snapshot',
      'snapshots',
      'isolation',
      'vacuum',
      'tuple',
      'tuples',
      'xmin',
      'xmax',
      'visibility',
      'visible',
      'dead',
      'live',
      'version',
      'versioning',
      'concurrency',
      'transaction',
      'transactions',
      'tx',
      'serializable',
      'repeatable',
      'phantom',
      'reclaim',
      'reclaimed',
      'gc',
      'garbage',
    ]),
    stemPrefixes: ['mvcc', 'snapshot', 'isolat', 'vacuum', 'visib', 'reclaim', 'concurr'],
    phrases: [
      'snapshot isolation',
      'dead tuple',
      'dead tuples',
      'garbage collection',
      'version chain',
    ],
  },
  // 4: WAL, ARIES Crash Recovery, Redo/Undo & LSN
  {
    exactTerms: new Set([
      'wal',
      'aries',
      'crash',
      'crashed',
      'recovery',
      'recover',
      'redo',
      'undo',
      'lsn',
      'log',
      'logs',
      'logging',
      'clr',
      'compensation',
      'checkpoint',
      'dpt',
      'att',
      'winner',
      'winners',
      'loser',
      'losers',
      'durability',
      'atomicity',
      'flush',
      'flushed',
      'power',
      'failure',
      'abort',
      'aborted',
      'commit',
      'committed',
      'rollback',
      'analysis',
      'prevlsn',
    ]),
    stemPrefixes: ['recover', 'aries', 'checkpoint', 'durabil', 'compensat', 'rollback'],
    phrases: [
      'crash recovery',
      'write ahead',
      'redo undo',
      'dirty page',
      'active transaction',
      'power failure',
    ],
  },
  // 5: SQL Compiler, Catalog & Cost-Based Optimizer (CBO)
  {
    exactTerms: new Set([
      'sql',
      'query',
      'queries',
      'optimizer',
      'optimize',
      'cbo',
      'cost',
      'join',
      'joins',
      'hash',
      'nested',
      'loop',
      'volcano',
      'iterator',
      'pipeline',
      'explain',
      'plan',
      'planner',
      'parser',
      'ast',
      'filter',
      'aggregate',
      'sort',
      'projection',
      'select',
      'insert',
      'update',
      'delete',
      'catalog',
      'schema',
      'table',
      'tables',
      'seqscan',
      'where',
      'group',
      'limit',
    ]),
    stemPrefixes: ['optimiz', 'compil', 'aggregat', 'project', 'seqscan', 'volcano'],
    phrases: [
      'cost based',
      'hash join',
      'nested loop',
      'query plan',
      'execution plan',
      'volcano iterator',
    ],
  },
  // 6: Cloud, Distributed Systems, GPU & Hardware
  {
    exactTerms: new Set([
      'cloud',
      'latency',
      'gpu',
      'gpus',
      'cuda',
      'tensor',
      'distributed',
      'region',
      'regions',
      'cluster',
      'clusters',
      'shard',
      'sharding',
      'replica',
      'replication',
      'raft',
      'consensus',
      'node',
      'nodes',
      'throughput',
      'iops',
      'nvme',
      'ssd',
      'memory',
      'ram',
      'cache',
      'serverless',
      'scale',
      'scaling',
      'network',
      'rpc',
      'grpc',
      'edge',
      'multiregion',
    ]),
    stemPrefixes: ['distribut', 'replic', 'shard', 'cluster', 'server', 'latenc', 'throughp'],
    phrases: ['multi region', 'low latency', 'gpu cluster', 'distributed consensus'],
  },
  // 7: Security, Auth, Encryption & Compliance
  {
    exactTerms: new Set([
      'security',
      'secure',
      'audit',
      'auth',
      'authentication',
      'authorization',
      'tls',
      'ssl',
      'encrypt',
      'encrypted',
      'encryption',
      'rbac',
      'role',
      'roles',
      'permission',
      'permissions',
      'token',
      'jwt',
      'oauth',
      'compliance',
      'hipaa',
      'soc2',
      'gdpr',
      'firewall',
      'zerotrust',
      'secret',
      'secrets',
      'kms',
      'certificate',
      'mfa',
    ]),
    stemPrefixes: ['secur', 'authent', 'authoriz', 'encrypt', 'complian', 'permiss'],
    phrases: ['zero trust', 'access control', 'audit log', 'role based'],
  },
  // 8: AI, LLM, RAG & Agents
  {
    exactTerms: new Set([
      'ai',
      'ml',
      'llm',
      'llms',
      'rag',
      'retrieval',
      'augmented',
      'generation',
      'transformer',
      'attention',
      'neural',
      'model',
      'models',
      'inference',
      'prompt',
      'prompts',
      'context',
      'chunk',
      'chunks',
      'chunking',
      'hybrid',
      'rerank',
      'agent',
      'agents',
      'knowledge',
      'document',
      'documents',
      'corpus',
    ]),
    stemPrefixes: ['retriev', 'inferen', 'transform', 'generat', 'rerank', 'chunk'],
    phrases: ['retrieval augmented', 'hybrid search', 'vector database', 'knowledge base'],
  },
  // 9: Analytics, Streaming, Telemetry & Observability
  {
    exactTerms: new Set([
      'analytics',
      'olap',
      'oltp',
      'stream',
      'streaming',
      'kafka',
      'telemetry',
      'metrics',
      'trace',
      'tracing',
      'monitor',
      'monitoring',
      'alert',
      'alerts',
      'dashboard',
      'p99',
      'p95',
      'prometheus',
      'histogram',
      'batch',
      'etl',
      'warehouse',
      'parquet',
      'columnar',
      'observability',
    ]),
    stemPrefixes: ['analyt', 'telemetr', 'observ', 'stream', 'monitor', 'columnar'],
    phrases: ['real time', 'time series', 'p99 latency', 'data warehouse'],
  },
  // 10: Billing, Finance, SaaS & Commerce
  {
    exactTerms: new Set([
      'payment',
      'payments',
      'invoice',
      'invoices',
      'billing',
      'subscription',
      'subscriptions',
      'customer',
      'customers',
      'revenue',
      'price',
      'pricing',
      'tier',
      'enterprise',
      'account',
      'accounts',
      'ledger',
      'fraud',
      'checkout',
      'cart',
      'quota',
      'usage',
    ]),
    stemPrefixes: ['bill', 'subscrib', 'invoic', 'pay', 'pric', 'custom'],
    phrases: ['usage billing', 'credit card', 'payment gateway', 'enterprise tier'],
  },
  // 11: Architecture, Systems Engineering & Protocols
  {
    exactTerms: new Set([
      'api',
      'rest',
      'graphql',
      'sdk',
      'typescript',
      'rust',
      'engine',
      'kernel',
      'async',
      'thread',
      'threads',
      'lock',
      'locks',
      'mutex',
      'latch',
      'protocol',
      'binary',
      'serialization',
      'serialize',
      'json',
      'utf8',
      'interface',
      'architecture',
      'runtime',
    ]),
    stemPrefixes: ['serializ', 'architect', 'protocol', 'concurr', 'thread'],
    phrases: ['binary protocol', 'memory layout', 'systems engine', 'zero copy'],
  },
];

function fnv1a32(input: string, seed = 0x811c9dc5): number {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

function splitmix32(seed: number): number {
  let z = (seed + 0x9e3779b9) >>> 0;
  z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0;
  z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0;
  return (z ^ (z >>> 16)) >>> 0;
}

function l2NormalizeInPlace(vec: Float32Array): Float32Array {
  let normSq = 0;
  for (let i = 0; i < vec.length; i++) {
    normSq += vec[i] * vec[i];
  }
  if (normSq > 1e-12) {
    const invNorm = 1 / Math.sqrt(normSq);
    for (let i = 0; i < vec.length; i++) {
      vec[i] *= invNorm;
    }
  } else if (vec.length > 0) {
    vec[0] = 1;
  }
  return vec;
}

function tokenizeForEmbedding(text: string): {
  normalizedText: string;
  tokens: string[];
  bigrams: string[];
} {
  const lower = text.toLowerCase();
  const normalizedText = lower
    .replace(/b\+tree/g, 'btree')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

  if (normalizedText.length === 0) {
    return { normalizedText: '', tokens: [], bigrams: [] };
  }

  const rawTokens = normalizedText.split(/\s+/);
  const tokens: string[] = [];
  for (const tok of rawTokens) {
    if (tok.length > 0) {
      tokens.push(tok);
    }
  }

  const bigrams: string[] = [];
  for (let i = 0; i < tokens.length - 1; i++) {
    bigrams.push(`${tokens[i]} ${tokens[i + 1]}`);
  }

  return { normalizedText, tokens, bigrams };
}

/**
 * Generates a deterministic, L2-normalized semantic embedding vector without
 * external API calls by combining domain concept buckets with hashed word-token
 * and character-trigram projections.
 */
export function generateDeterministicEmbedding(
  text: string,
  dim = DEFAULT_VECTOR_DIM
): Float32Array {
  const targetDim = Math.max(1, Math.floor(dim));
  const vec = new Float32Array(targetDim);
  const { normalizedText, tokens, bigrams } = tokenizeForEmbedding(text);

  if (tokens.length === 0) {
    // Deterministic fallback for empty input
    const fallbackHash = fnv1a32(text);
    vec[fallbackHash % targetDim] = 1;
    return l2NormalizeInPlace(vec);
  }

  const bucketCount = CONCEPT_BUCKETS.length;
  const hasDedicatedConceptSpace = targetDim >= 20;
  const projStart = hasDedicatedConceptSpace ? bucketCount : 0;
  const projSpan = targetDim - projStart;

  // 1. Weighted semantic domain concept bucket activation
  for (let b = 0; b < bucketCount; b++) {
    const bucket = CONCEPT_BUCKETS[b];
    let score = 0;

    for (const token of tokens) {
      if (bucket.exactTerms.has(token)) {
        score += 2.4;
      } else if (token.length >= 4) {
        for (const stem of bucket.stemPrefixes) {
          if (token.startsWith(stem)) {
            score += 1.5;
            break;
          }
        }
      }
    }

    for (const phrase of bucket.phrases) {
      if (normalizedText.includes(phrase)) {
        score += 2.6;
      }
    }

    if (score > 0) {
      const targetIdx = hasDedicatedConceptSpace ? b : b % targetDim;
      vec[targetIdx] += score;
    }
  }

  // 2. Hashed word token projections (signed multi-probe SimHash style)
  for (const token of tokens) {
    if (token.length < 2) continue;
    const h1 = fnv1a32(token, 0x811c9dc5);
    const h2 = fnv1a32(token, 0x9e3779b1);
    const idx1 = projStart + (h1 % projSpan);
    const idx2 = projStart + (h2 % projSpan);
    const sign1 = (h1 & 1) === 0 ? 1 : -1;
    const sign2 = (h2 & 1) === 0 ? 1 : -1;

    vec[idx1] += sign1 * 0.95;
    vec[idx2] += sign2 * 0.65;
  }

  // 3. Hashed bigram projections for phrase structure
  for (const bigram of bigrams) {
    const hb = fnv1a32(bigram, 0x517cc1b7);
    const idx = projStart + (hb % projSpan);
    const sign = (hb & 1) === 0 ? 1 : -1;
    vec[idx] += sign * 0.7;
  }

  // 4. Character trigram projections for morphological & out-of-vocabulary similarity
  for (const token of tokens) {
    const padded = `_${token}_`;
    for (let i = 0; i <= padded.length - 3; i++) {
      const trigram = padded.slice(i, i + 3);
      const ht = fnv1a32(trigram, 0x27d4eb2f);
      const idx = projStart + (ht % projSpan);
      const sign = (ht & 1) === 0 ? 1 : -1;
      vec[idx] += sign * 0.35;
    }
  }

  return l2NormalizeInPlace(vec);
}

/**
 * Computes the inner (dot) product of two equal-length vectors.
 */
export function dotProduct(
  a: Float32Array | number[],
  b: Float32Array | number[]
): number {
  if (a.length !== b.length) {
    throw new Error(`Vector dimension mismatch: ${a.length} !== ${b.length}`);
  }
  let sum = 0;
  for (let i = 0; i < a.length; i++) {
    sum += a[i] * b[i];
  }
  return sum;
}

/**
 * Computes cosine distance `1 - cosineSimilarity(a, b)` in [0, 2].
 */
export function cosineDistance(
  a: Float32Array | number[],
  b: Float32Array | number[]
): number {
  if (a.length !== b.length) {
    throw new Error(`Vector dimension mismatch: ${a.length} !== ${b.length}`);
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const va = a[i];
    const vb = b[i];
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  if (normA <= 1e-12 || normB <= 1e-12) {
    return 1;
  }
  const similarity = Math.max(-1, Math.min(1, dot / Math.sqrt(normA * normB)));
  return 1 - similarity;
}

/**
 * Computes Euclidean (L2) distance between two equal-length vectors.
 */
export function l2Distance(
  a: Float32Array | number[],
  b: Float32Array | number[]
): number {
  if (a.length !== b.length) {
    throw new Error(`Vector dimension mismatch: ${a.length} !== ${b.length}`);
  }
  let sumSq = 0;
  for (let i = 0; i < a.length; i++) {
    const diff = a[i] - b[i];
    sumSq += diff * diff;
  }
  return Math.sqrt(sumSq);
}

interface HnswNode {
  id: string;
  docId: number | string;
  label: string;
  level: number;
  vector: Float32Array;
  vectorPreview: number[];
  coords2D: [number, number];
  coords3D: [number, number, number];
  ctid?: TupleId;
  neighborsByLayer: Record<number, Set<string>>;
}

interface ScoredCandidate {
  id: string;
  dist: number;
}

function docKeyOf(docId: number | string): string {
  return `${typeof docId}:${String(docId)}`;
}

function buildProjectionBasis(dim: number): {
  bx: Float32Array;
  by: Float32Array;
  bz: Float32Array;
} {
  const bx = new Float32Array(dim);
  const by = new Float32Array(dim);
  const bz = new Float32Array(dim);
  const goldenAngle = 2.399963229728653;

  for (let d = 0; d < dim; d++) {
    const angle = d * goldenAngle;
    const weight = d < 12 ? 1.2 : 0.85;
    bx[d] = Math.cos(angle) * weight;
    by[d] = Math.sin(angle) * weight;
    bz[d] = Math.cos(angle * 1.61803398875 + 0.85) * weight;
  }

  // Gram-Schmidt orthonormalization across bx, by, bz (fallback safe for small dim)
  l2NormalizeInPlace(bx);
  if (dim >= 2) {
    let dotXY = 0;
    for (let d = 0; d < dim; d++) dotXY += by[d] * bx[d];
    for (let d = 0; d < dim; d++) by[d] -= dotXY * bx[d];
    l2NormalizeInPlace(by);
  }
  if (dim >= 3) {
    let dotZX = 0;
    let dotZY = 0;
    for (let d = 0; d < dim; d++) {
      dotZX += bz[d] * bx[d];
      dotZY += bz[d] * by[d];
    }
    for (let d = 0; d < dim; d++) {
      bz[d] -= dotZX * bx[d] + dotZY * by[d];
    }
    l2NormalizeInPlace(bz);
  }

  return { bx, by, bz };
}

/**
 * Multi-layer Hierarchical Navigable Small World (HNSW) Approximate Nearest
 * Neighbor vector index with deterministic level generation, diversity-pruned
 * bidirectional edges, and step-by-step search trace telemetry.
 */
export class HnswVectorIndex {
  public readonly name: string;
  public readonly dimensions: number;
  public readonly m: number;
  public readonly mMax0: number;
  public readonly efConstruction: number;
  public readonly metric: VectorDistanceMetric;
  public readonly mL: number;

  private nodes: Map<string, HnswNode> = new Map();
  private docKeyToNodeId: Map<string, string> = new Map();
  private entryPointId: string | null = null;
  private maxLevel = 0;
  private nodeCounter = 0;

  private readonly basisX: Float32Array;
  private readonly basisY: Float32Array;
  private readonly basisZ: Float32Array;

  constructor(
    name: string,
    dimensions = DEFAULT_VECTOR_DIM,
    m = 6,
    efConstruction = 24,
    metric: VectorDistanceMetric = 'cosine'
  ) {
    this.name = name;
    this.dimensions = Math.max(1, Math.floor(dimensions));
    this.m = Math.max(2, Math.floor(m));
    this.mMax0 = this.m * 2;
    this.efConstruction = Math.max(this.m, Math.floor(efConstruction));
    this.metric = metric;
    this.mL = 1 / Math.log(this.m);

    const basis = buildProjectionBasis(this.dimensions);
    this.basisX = basis.bx;
    this.basisY = basis.by;
    this.basisZ = basis.bz;
  }

  /**
   * Inserts a document vector into the multi-layer HNSW proximity graph.
   * Re-inserting an existing docId replaces the previous node cleanly.
   */
  public insert(
    docId: number | string,
    label: string,
    vector: Float32Array | number[],
    ctid?: TupleId
  ): void {
    const vec = this.toValidatedVector(vector);
    const key = docKeyOf(docId);
    if (this.docKeyToNodeId.has(key)) {
      this.deleteByDocId(docId);
    }

    const level = this.assignDeterministicLevel(docId);
    const { coords2D, coords3D } = this.projectCoordinates(vec);
    const nodeId = `hnsw_${++this.nodeCounter}`;

    const neighborsByLayer: Record<number, Set<string>> = {};
    for (let l = 0; l <= level; l++) {
      neighborsByLayer[l] = new Set<string>();
    }

    const newNode: HnswNode = {
      id: nodeId,
      docId,
      label,
      level,
      vector: vec,
      vectorPreview: Array.from(vec.slice(0, Math.min(8, vec.length))).map((v) =>
        Number(v.toFixed(4))
      ),
      coords2D,
      coords3D,
      ctid: ctid ? { pageId: ctid.pageId, slotIndex: ctid.slotIndex } : undefined,
      neighborsByLayer,
    };

    this.nodes.set(nodeId, newNode);
    this.docKeyToNodeId.set(key, nodeId);

    if (this.entryPointId === null) {
      this.entryPointId = nodeId;
      this.maxLevel = level;
      return;
    }

    let currObj = this.entryPointId;
    let currDist = this.computeDistance(vec, this.nodes.get(currObj)!.vector);
    const topLevel = this.maxLevel;

    // Phase 1: Greedy descent from topLevel down to level + 1
    for (let lc = topLevel; lc > level; lc--) {
      let changed = true;
      while (changed) {
        changed = false;
        const currNode = this.nodes.get(currObj);
        if (!currNode) break;
        const neighbors = currNode.neighborsByLayer[lc];
        if (!neighbors) break;

        for (const nbId of neighbors) {
          const nbNode = this.nodes.get(nbId);
          if (!nbNode) continue;
          const d = this.computeDistance(vec, nbNode.vector);
          if (d < currDist) {
            currDist = d;
            currObj = nbId;
            changed = true;
          }
        }
      }
    }

    // Phase 2: efConstruction beam search & bidirectional M-pruned linking down to layer 0
    const startLayer = Math.min(level, topLevel);
    for (let lc = startLayer; lc >= 0; lc--) {
      const candidates = this.searchLayer(vec, currObj, this.efConstruction, lc);
      const maxConns = lc === 0 ? this.mMax0 : this.m;
      const selected = this.selectNeighborsHeuristic(vec, candidates, maxConns);

      for (const nb of selected) {
        const nbNode = this.nodes.get(nb.id);
        if (!nbNode) continue;

        newNode.neighborsByLayer[lc].add(nb.id);
        if (!nbNode.neighborsByLayer[lc]) {
          nbNode.neighborsByLayer[lc] = new Set<string>();
        }
        nbNode.neighborsByLayer[lc].add(nodeId);

        if (nbNode.neighborsByLayer[lc].size > maxConns) {
          const existingScored: ScoredCandidate[] = [];
          for (const otherId of nbNode.neighborsByLayer[lc]) {
            const otherNode = this.nodes.get(otherId);
            if (!otherNode) continue;
            existingScored.push({
              id: otherId,
              dist: this.computeDistance(nbNode.vector, otherNode.vector),
            });
          }
          existingScored.sort((a, b) => a.dist - b.dist);
          const pruned = this.selectNeighborsHeuristic(
            nbNode.vector,
            existingScored,
            maxConns
          );
          nbNode.neighborsByLayer[lc] = new Set(pruned.map((p) => p.id));
        }
      }

      if (candidates.length > 0) {
        currObj = candidates[0].id;
      }
    }

    if (level > this.maxLevel) {
      this.maxLevel = level;
      this.entryPointId = nodeId;
    }
  }

  /**
   * Removes a document node from all HNSW graph layers, repairs neighbor
   * connectivity where needed, and updates the entry point if removed.
   */
  public deleteByDocId(docId: number | string): void {
    const key = docKeyOf(docId);
    const targetId = this.docKeyToNodeId.get(key);
    if (!targetId) return;

    const target = this.nodes.get(targetId);
    this.docKeyToNodeId.delete(key);
    this.nodes.delete(targetId);

    if (!target) return;

    // Collect neighbors per layer before purging edges, then repair connectivity.
    for (let lc = 0; lc <= target.level; lc++) {
      const displacedNeighbors = Array.from(target.neighborsByLayer[lc] ?? []).filter(
        (id) => this.nodes.has(id)
      );

      // Remove all references to targetId across the layer (handles asymmetric pruned edges).
      for (const node of this.nodes.values()) {
        node.neighborsByLayer[lc]?.delete(targetId);
      }

      const maxConns = lc === 0 ? this.mMax0 : this.m;
      for (const uId of displacedNeighbors) {
        const uNode = this.nodes.get(uId);
        if (!uNode || !uNode.neighborsByLayer[lc]) continue;
        if (uNode.neighborsByLayer[lc].size >= maxConns) continue;

        const candidates: ScoredCandidate[] = [];
        for (const vId of displacedNeighbors) {
          if (vId === uId || uNode.neighborsByLayer[lc].has(vId)) continue;
          const vNode = this.nodes.get(vId);
          if (!vNode) continue;
          candidates.push({
            id: vId,
            dist: this.computeDistance(uNode.vector, vNode.vector),
          });
        }
        candidates.sort((a, b) => a.dist - b.dist);

        for (const cand of candidates) {
          if (uNode.neighborsByLayer[lc].size >= maxConns) break;
          const vNode = this.nodes.get(cand.id);
          if (!vNode || !vNode.neighborsByLayer[lc]) continue;
          uNode.neighborsByLayer[lc].add(cand.id);
          if (vNode.neighborsByLayer[lc].size < maxConns) {
            vNode.neighborsByLayer[lc].add(uId);
          }
        }
      }
    }

    if (this.entryPointId === targetId) {
      if (this.nodes.size === 0) {
        this.entryPointId = null;
        this.maxLevel = 0;
        return;
      }

      let bestNode: HnswNode | null = null;
      for (const node of this.nodes.values()) {
        if (bestNode === null || node.level > bestNode.level) {
          bestNode = node;
        }
      }
      this.entryPointId = bestNode ? bestNode.id : null;
      this.maxLevel = bestNode ? bestNode.level : 0;
    }
  }

  /**
   * Executes multi-layer HNSW ANN search: greedy descent down to layer 1,
   * followed by efSearch beam search at layer 0, returning a full visual trace.
   */
  public search(
    queryVector: Float32Array | number[],
    k = 5,
    efSearch = 24
  ): HnswSearchTrace {
    const q = this.toValidatedVector(queryVector);
    const { coords2D: queryCoords2D, coords3D: queryCoords3D } =
      this.projectCoordinates(q);

    const visitedByLayer: Record<number, string[]> = {};
    const pathNodes: HnswPathStep[] = [];
    const candidateDistances: HnswDistanceEntry[] = [];

    if (this.entryPointId === null || this.nodes.size === 0 || k <= 0) {
      return {
        queryVector: Array.from(q),
        queryCoords2D,
        queryCoords3D,
        k,
        efSearch,
        visitedByLayer,
        pathNodes,
        candidateDistances,
        topResults: [],
      };
    }

    const effectiveEf = Math.max(k, Math.floor(efSearch));
    let stepIndex = 0;

    let currObj = this.entryPointId;
    let currNode = this.nodes.get(currObj)!;
    let currDist = this.computeDistance(q, currNode.vector);

    visitedByLayer[this.maxLevel] = [currObj];
    pathNodes.push({
      layer: this.maxLevel,
      fromId: null,
      toId: currObj,
      distance: currDist,
      accepted: true,
      stepIndex: stepIndex++,
    });
    candidateDistances.push({
      nodeId: currObj,
      docId: currNode.docId,
      label: currNode.label,
      distance: currDist,
      layer: this.maxLevel,
    });

    // 1. Greedy descent from maxLevel down to layer 1
    for (let lc = this.maxLevel; lc >= 1; lc--) {
      if (!visitedByLayer[lc]) {
        visitedByLayer[lc] = [currObj];
        pathNodes.push({
          layer: lc,
          fromId: currObj,
          toId: currObj,
          distance: currDist,
          accepted: true,
          stepIndex: stepIndex++,
        });
      }
      const visitedInLayer = new Set<string>(visitedByLayer[lc]);

      while (true) {
        const neighbors = currNode.neighborsByLayer[lc];
        if (!neighbors || neighbors.size === 0) break;

        let bestNeighborId = currObj;
        let bestDist = currDist;
        const inspectedWorse: Array<{ id: string; dist: number }> = [];

        for (const nbId of neighbors) {
          if (visitedInLayer.has(nbId)) continue;
          const nbNode = this.nodes.get(nbId);
          if (!nbNode) continue;

          visitedInLayer.add(nbId);
          visitedByLayer[lc].push(nbId);

          const d = this.computeDistance(q, nbNode.vector);
          candidateDistances.push({
            nodeId: nbId,
            docId: nbNode.docId,
            label: nbNode.label,
            distance: d,
            layer: lc,
          });

          if (d < bestDist) {
            if (bestNeighborId !== currObj) {
              inspectedWorse.push({ id: bestNeighborId, dist: bestDist });
            }
            bestDist = d;
            bestNeighborId = nbId;
          } else {
            inspectedWorse.push({ id: nbId, dist: d });
          }
        }

        for (const rejected of inspectedWorse) {
          pathNodes.push({
            layer: lc,
            fromId: currObj,
            toId: rejected.id,
            distance: rejected.dist,
            accepted: false,
            stepIndex: stepIndex++,
          });
        }

        if (bestNeighborId !== currObj) {
          pathNodes.push({
            layer: lc,
            fromId: currObj,
            toId: bestNeighborId,
            distance: bestDist,
            accepted: true,
            stepIndex: stepIndex++,
          });
          currObj = bestNeighborId;
          currNode = this.nodes.get(currObj)!;
          currDist = bestDist;
        } else {
          break;
        }
      }
    }

    // 2. Beam search (efSearch) at layer 0
    if (this.maxLevel > 0) {
      pathNodes.push({
        layer: 0,
        fromId: currObj,
        toId: currObj,
        distance: currDist,
        accepted: true,
        stepIndex: stepIndex++,
      });
    }

    const visited0 = new Set<string>([currObj]);
    if (!visitedByLayer[0]) {
      visitedByLayer[0] = [currObj];
    } else if (!visitedByLayer[0].includes(currObj)) {
      visitedByLayer[0].push(currObj);
    }

    if (this.maxLevel === 0) {
      // Already recorded at maxLevel === 0 above; ensure no duplicate entry in candidateDistances
    } else {
      candidateDistances.push({
        nodeId: currObj,
        docId: currNode.docId,
        label: currNode.label,
        distance: currDist,
        layer: 0,
      });
    }

    const candidates: ScoredCandidate[] = [{ id: currObj, dist: currDist }];
    const results: ScoredCandidate[] = [{ id: currObj, dist: currDist }];

    while (candidates.length > 0) {
      const current = candidates.shift()!;
      const furthestResult = results[results.length - 1];
      if (current.dist > furthestResult.dist && results.length >= effectiveEf) {
        break;
      }

      const currentNode = this.nodes.get(current.id);
      if (!currentNode) continue;
      const neighbors0 = currentNode.neighborsByLayer[0];
      if (!neighbors0) continue;

      for (const nbId of neighbors0) {
        if (visited0.has(nbId)) continue;
        const nbNode = this.nodes.get(nbId);
        if (!nbNode) continue;

        visited0.add(nbId);
        visitedByLayer[0].push(nbId);

        const d = this.computeDistance(q, nbNode.vector);
        candidateDistances.push({
          nodeId: nbId,
          docId: nbNode.docId,
          label: nbNode.label,
          distance: d,
          layer: 0,
        });

        const worstDist = results[results.length - 1].dist;
        const accepted = results.length < effectiveEf || d < worstDist;

        pathNodes.push({
          layer: 0,
          fromId: current.id,
          toId: nbId,
          distance: d,
          accepted,
          stepIndex: stepIndex++,
        });

        if (accepted) {
          this.insertSortedCandidate(candidates, { id: nbId, dist: d });
          this.insertSortedCandidate(results, { id: nbId, dist: d });
          if (results.length > effectiveEf) {
            results.pop();
          }
        }
      }
    }

    const topResults: HnswSearchResult[] = results.slice(0, k).map((entry) => {
      const node = this.nodes.get(entry.id)!;
      return {
        nodeId: node.id,
        docId: node.docId,
        label: node.label,
        distance: entry.dist,
        similarity: this.computeSimilarity(entry.dist),
        ctid: node.ctid ? { ...node.ctid } : undefined,
        vectorPreview: [...node.vectorPreview],
      };
    });

    return {
      queryVector: Array.from(q),
      queryCoords2D,
      queryCoords3D,
      k,
      efSearch,
      visitedByLayer,
      pathNodes,
      candidateDistances,
      topResults,
    };
  }

  /**
   * Returns a complete structural snapshot of all layers and nodes for rendering.
   */
  public getSnapshot(): HnswSnapshot {
    const nodes: HnswNodeSnapshot[] = [];
    for (const node of this.nodes.values()) {
      const neighborsByLayer: Record<number, string[]> = {};
      for (let l = 0; l <= node.level; l++) {
        neighborsByLayer[l] = Array.from(node.neighborsByLayer[l] ?? []);
      }
      nodes.push({
        id: node.id,
        docId: node.docId,
        label: node.label,
        level: node.level,
        vectorPreview: [...node.vectorPreview],
        coords2D: [node.coords2D[0], node.coords2D[1]],
        coords3D: [node.coords3D[0], node.coords3D[1], node.coords3D[2]],
        neighborsByLayer,
      });
    }

    return {
      indexName: this.name,
      entryPointId: this.entryPointId,
      maxLevel: this.maxLevel,
      totalNodes: this.nodes.size,
      dimensions: this.dimensions,
      metric: this.metric,
      m: this.m,
      efConstruction: this.efConstruction,
      nodes,
    };
  }

  /**
   * Removes all indexed vectors and resets the HNSW graph.
   */
  public clear(): void {
    this.nodes.clear();
    this.docKeyToNodeId.clear();
    this.entryPointId = null;
    this.maxLevel = 0;
    this.nodeCounter = 0;
  }

  private toValidatedVector(vector: Float32Array | number[]): Float32Array {
    if (vector.length !== this.dimensions) {
      throw new Error(
        `HNSW index "${this.name}" expects ${this.dimensions}D vector, got ${vector.length}D`
      );
    }
    const out = vector instanceof Float32Array
      ? new Float32Array(vector)
      : Float32Array.from(vector);
    for (let i = 0; i < out.length; i++) {
      if (!Number.isFinite(out[i])) {
        throw new Error(
          `HNSW index "${this.name}" requires finite vector components (index ${i})`
        );
      }
    }
    return out;
  }

  private computeDistance(a: Float32Array, b: Float32Array): number {
    switch (this.metric) {
      case 'l2':
        return l2Distance(a, b);
      case 'dot':
        return -dotProduct(a, b);
      case 'cosine':
      default:
        return cosineDistance(a, b);
    }
  }

  private computeSimilarity(distance: number): number {
    switch (this.metric) {
      case 'l2':
        return 1 / (1 + Math.max(0, distance));
      case 'dot':
        return -distance;
      case 'cosine':
      default:
        return 1 - distance;
    }
  }

  private assignDeterministicLevel(docId: number | string): number {
    const baseSeed = fnv1a32(`${this.name}:${docKeyOf(docId)}`, 0x811c9dc5);
    const mixed = splitmix32(baseSeed);
    // Strictly inside (0, 1) so Math.log is finite and negative.
    const rand = (mixed + 0.5) / 4294967296;
    return Math.min(12, Math.floor(-Math.log(rand) * this.mL));
  }

  private projectCoordinates(vec: Float32Array): {
    coords2D: [number, number];
    coords3D: [number, number, number];
  } {
    let normSq = 0;
    for (let i = 0; i < vec.length; i++) {
      normSq += vec[i] * vec[i];
    }
    if (normSq <= 1e-12) {
      return {
        coords2D: [0.5, 0.5],
        coords3D: [0.5, 0.5, 0.5],
      };
    }
    const invNorm = 1 / Math.sqrt(normSq);
    let dx = 0;
    let dy = 0;
    let dz = 0;
    for (let i = 0; i < vec.length; i++) {
      const u = vec[i] * invNorm;
      dx += u * this.basisX[i];
      dy += u * this.basisY[i];
      dz += u * this.basisZ[i];
    }
    const x = Number((0.5 + 0.44 * Math.tanh(2.4 * dx)).toFixed(4));
    const y = Number((0.5 + 0.44 * Math.tanh(2.4 * dy)).toFixed(4));
    const z = Number((0.5 + 0.44 * Math.tanh(2.4 * dz)).toFixed(4));
    return {
      coords2D: [x, y],
      coords3D: [x, y, z],
    };
  }

  private searchLayer(
    query: Float32Array,
    entryId: string,
    ef: number,
    layer: number
  ): ScoredCandidate[] {
    const entryNode = this.nodes.get(entryId);
    if (!entryNode) return [];

    const entryDist = this.computeDistance(query, entryNode.vector);
    const visited = new Set<string>([entryId]);
    const candidates: ScoredCandidate[] = [{ id: entryId, dist: entryDist }];
    const results: ScoredCandidate[] = [{ id: entryId, dist: entryDist }];

    while (candidates.length > 0) {
      const current = candidates.shift()!;
      const furthest = results[results.length - 1];
      if (current.dist > furthest.dist && results.length >= ef) {
        break;
      }

      const currentNode = this.nodes.get(current.id);
      if (!currentNode) continue;
      const neighbors = currentNode.neighborsByLayer[layer];
      if (!neighbors) continue;

      for (const nbId of neighbors) {
        if (visited.has(nbId)) continue;
        const nbNode = this.nodes.get(nbId);
        if (!nbNode) continue;

        visited.add(nbId);
        const d = this.computeDistance(query, nbNode.vector);
        const worstDist = results[results.length - 1].dist;

        if (results.length < ef || d < worstDist) {
          this.insertSortedCandidate(candidates, { id: nbId, dist: d });
          this.insertSortedCandidate(results, { id: nbId, dist: d });
          if (results.length > ef) {
            results.pop();
          }
        }
      }
    }

    return results;
  }

  /**
   * HNSW diversity-preserving neighbor selection (Algorithm 4 with pruned backfill).
   */
  private selectNeighborsHeuristic(
    targetVector: Float32Array,
    candidates: ScoredCandidate[],
    maxCount: number
  ): ScoredCandidate[] {
    if (candidates.length <= maxCount) {
      return [...candidates];
    }

    const sorted = [...candidates].sort((a, b) => a.dist - b.dist);
    const selected: ScoredCandidate[] = [];
    const discarded: ScoredCandidate[] = [];

    for (const cand of sorted) {
      if (selected.length >= maxCount) break;
      const candNode = this.nodes.get(cand.id);
      if (!candNode) continue;

      const distToTarget =
        cand.dist >= 0
          ? cand.dist
          : this.computeDistance(targetVector, candNode.vector);

      let closerToSelected = false;
      for (const sel of selected) {
        const selNode = this.nodes.get(sel.id);
        if (!selNode) continue;
        const distBetween = this.computeDistance(candNode.vector, selNode.vector);
        if (distBetween < distToTarget) {
          closerToSelected = true;
          break;
        }
      }

      if (!closerToSelected) {
        selected.push(cand);
      } else {
        discarded.push(cand);
      }
    }

    for (const back of discarded) {
      if (selected.length >= maxCount) break;
      selected.push(back);
    }

    return selected;
  }

  private insertSortedCandidate(
    arr: ScoredCandidate[],
    item: ScoredCandidate
  ): void {
    let low = 0;
    let high = arr.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (arr[mid].dist <= item.dist) {
        low = mid + 1;
      } else {
        high = mid;
      }
    }
    arr.splice(low, 0, item);
  }
}
