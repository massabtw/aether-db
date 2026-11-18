# AetherDB — Relational & HNSW Vector Database Engine + 60fps Internals Studio

> **Português / English Bilingual Technical Documentation**  
> Built from scratch in strict TypeScript (`src/engine/*`) and Next.js 14 / React 18 / HTML5 Canvas (`src/components/*`, `src/app/*`) with zero external database or embedding dependencies.

---

## 1. Visão Geral & Arquitetura / Architecture Overview

**PT:** O **AetherDB** é um SGBD relacional e vetorial construído do zero que expõe em tempo real cada camada interna de um kernel de banco de dados moderno: páginas binárias de **4 KB** (`SlottedPage` com checksum IEEE CRC32), gerenciador de buffer **LRU-K (K=2)**, índices **B+Tree** balanceados com splits/range scans, grafo vetorial **HNSW** multi-camada com embeddings semânticos determinísticos de 32 dimensões, isolamento transacional **MVCC** com compactação **VACUUM**, recuperação pós-falha **ARIES** em 3 fases (*Analysis → Redo → Undo* com registros `CLR`) e um compilador SQL completo (**Lexer → AST → Cost-Based Optimizer → Volcano Executor**).

**EN:** **AetherDB** is a from-scratch relational and vector database engine paired with an interactive **60fps Internals Studio**. Every SQL statement, transaction, page eviction, index traversal, MVCC version chain, and ARIES crash recovery step operates directly over real **4,096-byte binary buffers**, **LRU-K (K=2)** buffer pool frames, **B+Tree** leaf/internal nodes, **HNSW** proximity graphs, and **Write-Ahead Log (WAL)** records.

```mermaid
flowchart TB
  UI["60fps Internals Studio (Next.js / React / HiDPI Canvas)<br/>SQL Workbench · B+Tree & HNSW Canvas · 4KB Slotted Page X-Ray · MVCC & ARIES Lab"]
  DB["AetherDatabase Facade (src/engine/sqlCompiler.ts & presets.ts)"]

  subgraph SQL["SQL Compiler, CBO & Volcano Execution"]
    direction LR
    LEX["Lexer & Recursive-Descent<br/>AST Parser"] --> CBO["Cost-Based Optimizer<br/>SeqScan · IndexSeek · IndexRangeScan<br/>HnswVectorScan · HashJoin · NestedLoopJoin"]
    CBO --> VOL["Volcano Pull Iterators<br/>open() / next() / close()<br/>Filter · Aggregate · Sort · Limit · Projection"]
  end

  subgraph IDX["Secondary Indexes"]
    direction LR
    BT["B+Tree Index (src/engine/btree.ts)<br/>Order 4..8 · Recursive Splits<br/>Borrow/Merge Delete · Linked Leaves"]
    HN["HNSW Vector Index (src/engine/hnswVector.ts)<br/>32-D Deterministic Embeddings<br/>Multi-Layer Graph · Cosine/L2/Dot"]
  end

  subgraph TX["Concurrency & Durability"]
    direction LR
    MVCC["MVCC Snapshot Isolation<br/>xmin / xmax · Non-Blocking Readers<br/>CTID-Preserving VACUUM"]
    ARIES["ARIES WAL & Recovery (src/engine/mvccAndWal.ts)<br/>BEGIN / INSERT / UPDATE / DELETE / COMMIT / ABORT / CLR<br/>Analysis -> Redo -> Undo"]
  end

  subgraph STR["4KB Binary Storage Engine"]
    direction LR
    BPM["BufferPoolManager (src/engine/bufferPool.ts)<br/>LRU-K (K=2) Replacement · Pin Count · Dirty Tracking"]
    SP["SlottedPage (src/engine/slottedPage.ts)<br/>4096B Uint8Array + Little-Endian DataView · IEEE CRC32"]
    DISK["VirtualDisk<br/>Non-Volatile 4KB Block Device"]
    BPM <--> SP
    BPM <--> DISK
  end

  UI --> DB
  DB --> SQL
  VOL --> IDX
  VOL --> TX
  TX --> STR
  IDX -.->|"CTID (pageId, slotIndex)"| SP
```

---

## 2. Layout Binário da Página Slotted de 4 KB / 4KB Slotted Page Binary Layout

**PT:** Cada página física possui exatamente **4.096 bytes** (`PAGE_SIZE = 4096`) manipulados via `Uint8Array` + `DataView` (*little-endian*). O diretório de slots cresce para frente a partir do byte `24`, enquanto as tuplas MVCC crescem para trás a partir do byte `4096`. Qualquer alteração de **1 único bit** na página invalida o `checksumCRC32`.

**EN:** Every heap page is a fixed **4,096-byte** binary buffer (`PAGE_SIZE = 4096`) backed by `Uint8Array` and little-endian `DataView`. The slot directory grows forward from byte `24` (`freeSpaceLower`), while MVCC tuples grow backward from byte `4096` (`freeSpaceUpper`). Flipping any single byte in `[0, 4095]` causes `verifyChecksum()` to return `false`.

### 2.1 Cabeçalho da Página (24 Bytes) / Page Header (`PAGE_HEADER_SIZE = 24`)

| Byte Offset | Tamanho / Size | Tipo / Type | Campo / Field | Descrição / Description |
| :--- | :--- | :--- | :--- | :--- |
| `0..3` | 4 B | `uint32 LE` | `pageId` | Identificador único da página / Unique page ID |
| `4..7` | 4 B | `uint32 LE` | `lsn` | Log Sequence Number da última mutação / Last modifying WAL LSN |
| `8..9` | 2 B | `uint16 LE` | `freeSpaceLower` | Limite inferior do espaço livre (inicia em `24`) / Slot directory end offset |
| `10..11` | 2 B | `uint16 LE` | `freeSpaceUpper` | Limite superior do espaço livre (inicia em `4096`) / Lowest tuple byte offset |
| `12..13` | 2 B | `uint16 LE` | `slotCount` | Quantidade de entradas no diretório de slots / Total slot entries |
| `14` | 1 B | `uint8` | `pageType` | `1 = Heap`, `2 = BTreeInternal`, `3 = BTreeLeaf` |
| `15` | 1 B | `uint8` | `flags` | Bitmask de flags da página / Page-level bitmask flags |
| `16..19` | 4 B | `uint32 LE` | `nextPageId` | Ponteiro para próxima página (`0` se não houver) / Next linked page ID |
| `20..23` | 4 B | `uint32 LE` | `checksumCRC32` | IEEE 802.3 CRC32 (bytes `20..23` zerados no cálculo) / Page integrity checksum |

### 2.2 Entrada do Diretório de Slots (`SLOT_ENTRY_SIZE = 8` Bytes, a partir do offset `24`)

| Offset Relativo | Tamanho / Size | Tipo / Type | Campo / Field | Descrição / Description |
| :--- | :--- | :--- | :--- | :--- |
| `+0..+1` | 2 B | `uint16 LE` | `offset` | Deslocamento inicial da tupla na página / Tuple byte offset |
| `+2..+3` | 2 B | `uint16 LE` | `length` | Comprimento total da tupla em bytes / Tuple length in bytes |
| `+4` | 1 B | `uint8` | `status` | `0 = free` (reutilizável), `1 = live`, `2 = dead` (`xmax` ativo) |
| `+5` | 1 B | `uint8` | `flags` | Flags por slot / Per-slot flags |
| `+6..+7` | 2 B | `uint16 LE` | `reserved` | Alinhamento de 8 bytes / Reserved alignment |

### 2.3 Cabeçalho Binário da Tupla MVCC (`TUPLE_HEADER_SIZE = 12` Bytes + Payload UTF-8)

| Offset Relativo | Tamanho / Size | Tipo / Type | Campo / Field | Descrição / Description |
| :--- | :--- | :--- | :--- | :--- |
| `+0..+3` | 4 B | `uint32 LE` | `xmin` | Transaction ID que criou esta versão / Creating `txId` |
| `+4..+7` | 4 B | `uint32 LE` | `xmax` | Transaction ID que deletou/atualizou (`0` = ativa) / Deleting `txId` (`0` = live) |
| `+8..+11` | 4 B | `uint32 LE` | `payloadLen` | Tamanho do payload JSON em UTF-8 / UTF-8 JSON payload byte length |
| `+12..+(12+payloadLen-1)` | `payloadLen` B | `UTF-8` | `data` | Colunas da linha serializadas em JSON / Serialized row JSON payload |

---

## 3. Algoritmos Implementados / Core Engine Algorithms

### 3.1 Buffer Pool LRU-K (`K = 2`) (`src/engine/bufferPool.ts`)
- **PT:** Mantém um histórico dos últimos $K=2$ ticks de acesso por frame. Frames não fixados (`pinCount === 0`) com menos de $K$ acessos possuem backward $K$-distance $+\infty$ e são escolhidos prioritariamente para despejo (desempatados pelo primeiro acesso mais antigo); caso todos possuam $K$ acessos, vence o menor tick do $K$-ésimo acesso mais recente. Páginas sujas (`isDirty === true`) são persistidas no `VirtualDisk` antes da substituição.
- **EN:** Tracks the last $K=2$ access ticks per frame. Unpinned frames (`pinCount === 0`) with fewer than $K$ accesses have infinite backward $K$-distance and are evicted first (tie-broken by oldest first access); otherwise, the frame with the smallest $K$-th most recent access tick is evicted. Dirty pages are flushed to `VirtualDisk` before frame reuse.

### 3.2 Índice B+Tree Balanceado (`src/engine/btree.ts`)
- **PT:** Suporta ordem configurável `4..8` (padrão `5`: `maxKeys = order - 1`, `minKeys = ceil(order / 2) - 1`), chaves numéricas/string e múltiplos `TupleId[]` por chave. Inserções dividem folhas e nós internos recursivamente até a raiz (`splitEvents`); deleções realizam empréstimo entre irmãos (*borrow*), fusão (*merge*), atualização de separadores e colapso de raiz; `rangeScan` desce em $O(\log N)$ até a folha inicial e percorre horizontalmente os ponteiros `nextLeafId`.
- **EN:** Configurable order `4..8` (default `5`), consistent numeric and lexicographical string comparisons, and duplicate-safe `TupleId[]` buckets. Supports recursive leaf/internal splits with `BTreeTraversalTrace` (`visitedNodeIds`, `pathEdges`, `splitEvents`), sibling borrow/merge deletion rebalancing, and horizontal `nextLeafId` leaf-chain range scans.

### 3.3 Grafo Vetorial HNSW & Embeddings 32-D (`src/engine/hnswVector.ts`)
- **PT:** `generateDeterministicEmbedding(text, 32)` constrói vetores unitários L2-normalizados combinando 12 buckets semânticos de domínio (Storage, B+Tree, Vector/HNSW, MVCC, ARIES WAL, SQL/CBO, Cloud, Security, AI/RAG, Analytics, Billing, Systems) com projeções FNV-1a SimHash de tokens, bigramas e trigramas. Cada nó recebe camada determinística $\text{level} = \lfloor -\ln(\text{rand}) \cdot m_L \rfloor$ com $m_L = 1 / \ln(M)$. A busca executa descida gulosa da camada máxima até a camada `1` e *beam search* com `efSearch` na camada `0` usando o operador SQL `<->` (`cosine`, `l2` ou `dot`), gerando projeções `coords2D` / `coords3D` e traço passo a passo (`HnswSearchTrace`).
- **EN:** Computes 32-D L2-normalized semantic embeddings offline without external APIs, assigns hierarchical levels via $\lfloor -\ln(\text{rand}) \cdot m_L \rfloor$ ($m_L = 1/\ln(M)$), links bidirectional heuristic-pruned neighbors (`selectNeighborsHeuristic`), and runs greedy descent + layer-0 beam search for `<->` similarity queries with full path telemetry.

### 3.4 MVCC Snapshot Isolation & `VACUUM` (`src/engine/mvccAndWal.ts`)
- **PT:** Leitores nunca bloqueiam escritores. Cada transação captura um snapshot `{ txId, xmin, xmax, activeTxIds }`: uma tupla só é visível se seu criador (`xmin`) for a própria transação ou estiver `COMMITTED` com `xmin < snapshot.xmax` fora de `activeTxIds`, **e** seu removedor (`xmax`) for nulo, a própria transação não o tenha deletado, ou pertença a transação não commitada / fora do horizonte. `VACUUM` recupera tuplas de criadores `ABORTED` e versões deletadas por transações `COMMITTED` anteriores ao menor `oldestActiveTxId`, compactando a página em `4096` bytes sem alterar o `slotIndex` das tuplas vivas (preservando os `CTID`s nos índices).
- **EN:** Non-blocking Snapshot Isolation evaluates `xmin` and `xmax` against each transaction's snapshot horizon. `UPDATE` marks the old tuple dead (`xmax = txId`) and appends a new version; `DELETE` stamps `xmax` in place. `runVacuum` reclaims obsolete dead tuples below `oldestActiveTxId`, compacts heap space toward byte `4096` while preserving live `slotIndex` CTIDs, and prunes stale B+Tree/HNSW entries.

### 3.5 Recuperação ARIES em 3 Fases (`src/engine/mvccAndWal.ts`)
1. **ANALYSIS:** Varre o `walLog` cronologicamente, reconstrói a `DirtyPageTable` (`pageId -> recLsn`) e a `ActiveTxTable`, classificando transações em **Winners** (`COMMITTED`/`ABORTED`) e **Losers** (`ACTIVE` no momento da queda).
2. **REDO (Repeating History):** A partir do menor `recLsn`, reaplica registros `INSERT`, `UPDATE`, `DELETE` e `CLR` em todas as páginas da `DirtyPageTable` cujo cabeçalho satisfaça `page.lsn < record.lsn`.
3. **UNDO:** Reverte transações *Losers* em ordem decrescente de `LSN` seguindo `prevLsn` / `undoNextLsn`, restaurando versões antigas e removendo inserções não commitadas enquanto grava registros `CLR` (Compensation Log Records) e `ABORT`. Ao final, todos os frames recuperados são persistidos no `VirtualDisk` e os índices **B+Tree** e **HNSW** são reconstruídos a partir das tuplas vivas recuperadas.

### 3.6 Cost-Based Optimizer (CBO) & Executores Volcano (`src/engine/sqlCompiler.ts`)
- **PT:** O CBO estima custos de acesso por tabela e escolhe `HnswVectorScan` (para `ORDER BY vec_col <-> query [LIMIT k]`), `IndexSeek` (`col = val`), `IndexRangeScan` (`>`, `>=`, `<`, `<=`, `BETWEEN`) ou `SeqScan`, além de `HashJoin` para *equi-joins* e `NestedLoopJoin` para *non-equi joins*. A execução segue o modelo iterador pull **Volcano** (`open() / next() / close()`), contabilizando `estimatedCost`, `actualRows`, `rowsScanned`, `pagesTouched` e `executionTimeUs` para `EXPLAIN [ANALYZE]`.
- **EN:** The CBO evaluates scan and join costs to choose `HnswVectorScan`, `IndexSeek`, `IndexRangeScan`, `SeqScan`, `HashJoin`, and `NestedLoopJoin`, composing pull-based Volcano iterators (`Filter`, `Aggregate`, `Sort`, `Limit`, `Projection`) with full per-operator runtime telemetry for `EXPLAIN [ANALYZE]`.

---

## 4. Dialeto SQL Suportado / Supported SQL Dialect

```sql
-- DDL & Indexes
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

-- Multi-row INSERT with automatic deterministic 32-D embedding from text columns
INSERT INTO engineering_docs (id, title, category, body, priority)
VALUES (1, '4KB Slotted Pages', 'Storage', 'IEEE CRC32 and line pointers.', 3);

-- Hybrid Vector + SQL Search (CBO selects HnswVectorScan + Filter + Limit)
SELECT id, title, category, embedding <-> 'slotted page checksum buffer pool' AS distance
FROM engineering_docs
WHERE priority >= 2
ORDER BY embedding <-> 'slotted page checksum buffer pool' ASC
LIMIT 5;

-- B+Tree Range Scan with EXPLAIN ANALYZE
EXPLAIN ANALYZE
SELECT id, service, region, amount_cents, latency_ms, status
FROM cloud_transactions
WHERE id BETWEEN 18 AND 38
ORDER BY id ASC;

-- Multi-Table HashJoin + GROUP BY Aggregation
SELECT d.category, COUNT(*) AS tx_count, AVG(t.latency_ms) AS avg_latency_ms
FROM cloud_transactions t
INNER JOIN engineering_docs d ON t.doc_id = d.id
GROUP BY d.category
ORDER BY avg_latency_ms DESC;

-- Explicit Transactions, MVCC DML & Compaction
BEGIN;
UPDATE accounts SET balance = 1500 WHERE id = 1;
ROLLBACK;
VACUUM cloud_transactions;
CHECKPOINT;
```

---

## 5. Verificação & Provas Matemáticas / Verification & ACID Proofs

Todas as garantias binárias, algorítmicas e ACID foram verificadas por `npx tsc --noEmit --noUnusedLocals --noUnusedParameters` e pela suíte `test-aether.ts` (`npm run verify`):

```text
> aether-db@1.0.0 verify
> npx tsx test-aether.ts

[Proof 1] 4KB SlottedPage & CRC32 PASS (5733 us) | tuples=5, freeLower=64B, freeUpper=3744B, freeBytes=3672B, crc32=0x8dda61db, 1-byte corruptions detected=5/5
[Proof 2] B+Tree Invariants & Range Scan PASS (6308 us) | order=5, keys=120, height=4, nodes=57, splits=53 (rootSplits=3), rangeScan(25..75)=51 sorted entries
[Proof 3] MVCC Snapshot Isolation & VACUUM PASS (12398 us) | tx1=2, tx2=3, reclaimedTuples=1, reclaimedBytes=51B, pageFreeBytes=3830B->3889B
[Proof 4] ARIES 3-Phase Crash Recovery PASS (8006 us) | droppedDirtyPages=[1], winners=[1,2], losers=[3], redoCount=5, undoCount=3, btreeKeys=4
[Proof 5] CBO Optimizer & HNSW Vector Search PASS (37612 us) | SeqScanCost=20.5 -> IndexSeekCost=1.35, HNSW Top-3 Storage Docs=[1(0.0949), 2(0.1016), 20(0.1954)]
Total verification suite time: 72.04 ms
[PASS] ALL 5 ACID, BINARY STORAGE & VECTOR ENGINE PROOFS VERIFIED
```

---

## 6. Como Executar Localmente / Running Locally

```bash
# 1. Instalar dependências / Install dependencies
npm install --no-audit --no-fund

# 2. Rodar as 5 provas ACID, SlottedPage, B+Tree, MVCC/ARIES e HNSW / Run verification suite
npm run verify

# 3. Iniciar o 60fps Internals Studio em desenvolvimento / Start development server
npm run dev

# 4. Gerar build de produção / Production build
npm run build
```

---

## 7. Estrutura do Projeto / Project Structure

- `src/engine/types.ts` — Shared engine & UI TypeScript contracts (`4096B` page constants, B+Tree, HNSW, MVCC, ARIES WAL, CBO `ExplainNode`)
- `src/engine/slottedPage.ts` — 4KB binary `SlottedPage`, IEEE CRC32 integrity verification, MVCC tuple headers, CTID-preserving `vacuumCompact`
- `src/engine/bufferPool.ts` — `VirtualDisk` block device and `BufferPoolManager` with LRU-K (`K=2`) replacement & crash simulation
- `src/engine/btree.ts` — Balanced B+Tree index (order `4..8`), recursive splits, sibling borrow/merge delete, horizontal leaf range scans
- `src/engine/hnswVector.ts` — 32-D deterministic semantic embeddings (`generateDeterministicEmbedding`) and multi-layer HNSW proximity graph
- `src/engine/mvccAndWal.ts` — `TransactionAndRecoveryManager` (Snapshot Isolation, WAL logging, `VACUUM`, 3-phase ARIES Recovery)
- `src/engine/sqlCompiler.ts` — SQL Lexer, Recursive-Descent Parser, Cost-Based Optimizer, Volcano Iterator Executor, and `AetherDatabase`
- `src/engine/presets.ts` — Default database seed (`engineering_docs`, `cloud_transactions`, `accounts`) and 7 1-click showcase SQL presets
- `src/components/BTreeAndHnswCanvas.tsx` — 60fps HiDPI HTML5 `<canvas>` visualizer for animated B+Tree splits/scans & 3D-isometric HNSW traversals
- `src/components/SlottedPageInspector.tsx` — Interactive 4KB memory map, 64×64 byte matrix, 16B/row hex+ASCII X-Ray, and Buffer Pool telemetry
- `src/components/MvccAndWalLab.tsx` — Dual-session MVCC simulator, sudden power-failure simulator, ARIES 3-phase step inspector, and WAL viewer
- `src/app/page.tsx` — DataGrip + Kernel X-Ray Workbench uniting SQL execution, `EXPLAIN ANALYZE`, Schema Explorer, and Internals Studio tabs
- `test-aether.ts` — Automated verification suite covering all 5 engine proofs
