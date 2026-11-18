# AetherDB — Motor de Banco de Dados Relacional e Vetorial HNSW + Estúdio de Kernel a 60fps

> **Documentação Técnica Oficial (Português)**  
> Construído do zero em TypeScript estrito (`src/engine/*`) e Next.js 14 / React 18 / HTML5 Canvas (`src/components/*`, `src/app/*`), sem dependências externas de banco de dados ou APIs de embeddings.

---

## 1. Visão Geral & Arquitetura

O **AetherDB** é um SGBD relacional e vetorial híbrido construído do zero que expõe em tempo real cada camada interna de um motor de banco de dados moderno: páginas binárias de **4 KB** (`SlottedPage` com checksum IEEE CRC32), gerenciador de buffer **LRU-K (`K=2`)**, índices **B+Tree** balanceados com splits/range scans, grafo vetorial **HNSW** multicamada com embeddings semânticos determinísticos de 32 dimensões, isolamento transacional **MVCC** (*Snapshot Isolation*) com compactação **VACUUM**, recuperação pós-falha **ARIES** em 3 fases (*Analysis → Redo → Undo* com registros `CLR`) e um compilador SQL completo (**Lexer → AST → Cost-Based Optimizer → Volcano Executor**).

```mermaid
flowchart TB
  UI["Estúdio Visual 60fps (Next.js / React / Canvas HiDPI)<br/>Editor SQL · Canvas B+Tree e HNSW · Raio-X Página 4KB · Laboratório MVCC e ARIES"]
  DB["Fachada AetherDatabase (src/engine/sqlCompiler.ts e presets.ts)"]

  subgraph SQL["Compilador SQL, Otimizador CBO e Execução Volcano"]
    direction LR
    LEX["Lexer & Parser AST<br/>Descida Recursiva"] --> CBO["Cost-Based Optimizer (CBO)<br/>SeqScan · IndexSeek · IndexRangeScan<br/>HnswVectorScan · HashJoin · NestedLoopJoin"]
    CBO --> VOL["Iteradores Volcano (Pull)<br/>open() / next() / close()<br/>Filter · Aggregate · Sort · Limit · Projection"]
  end

  subgraph IDX["Índices Secundários"]
    direction LR
    BT["Índice B+Tree (src/engine/btree.ts)<br/>Ordem 4..8 · Splits Recursivos<br/>Deleção Borrow/Merge · Folhas Encadeadas"]
    HN["Índice Vetorial HNSW (src/engine/hnswVector.ts)<br/>Embeddings Determinísticos 32-D<br/>Grafo Multicamada · Cosseno / L2 / Dot"]
  end

  subgraph TX["Concorrência & Durabilidade (ACID)"]
    direction LR
    MVCC["MVCC Snapshot Isolation<br/>xmin / xmax · Leitores Não Bloqueantes<br/>VACUUM Preservando CTID"]
    ARIES["WAL & Recuperação ARIES (src/engine/mvccAndWal.ts)<br/>BEGIN / INSERT / UPDATE / DELETE / COMMIT / ABORT / CLR<br/>Analysis -> Redo -> Undo"]
  end

  subgraph STR["Camada de Armazenamento Binário 4KB"]
    direction LR
    BPM["BufferPoolManager (src/engine/bufferPool.ts)<br/>Substituição LRU-K (K=2) · Pin Count · Dirty Pages"]
    SP["SlottedPage (src/engine/slottedPage.ts)<br/>Uint8Array 4096B + DataView Little-Endian · IEEE CRC32"]
    DISK["VirtualDisk<br/>Dispositivo de Blocos 4KB Não Volátil"]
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

## 2. Layout Binário da Página Slotted de 4 KB

Cada página física possui exatamente **4.096 bytes** (`PAGE_SIZE = 4096`) manipulados diretamente via `Uint8Array` e `DataView` (*little-endian*). O diretório de ponteiros de slots cresce para frente a partir do byte `24` (`freeSpaceLower`), enquanto as tuplas MVCC binárias crescem para trás a partir do byte `4096` (`freeSpaceUpper`). Qualquer alteração de **1 único bit** em `[0, 4095]` invalida o `checksumCRC32` imediatamente.

### 2.1 Cabeçalho da Página (`PAGE_HEADER_SIZE = 24` Bytes)

| Byte Offset | Tamanho | Tipo | Campo | Descrição |
| :--- | :--- | :--- | :--- | :--- |
| `0..3` | 4 B | `uint32 LE` | `pageId` | Identificador único da página física |
| `4..7` | 4 B | `uint32 LE` | `lsn` | Log Sequence Number da última mutação aplicada |
| `8..9` | 2 B | `uint16 LE` | `freeSpaceLower` | Limite inferior do espaço livre (inicia em `24`, fim do array de slots) |
| `10..11` | 2 B | `uint16 LE` | `freeSpaceUpper` | Limite superior do espaço livre (inicia em `4096`, menor offset de tupla) |
| `12..13` | 2 B | `uint16 LE` | `slotCount` | Quantidade total de entradas no diretório de slots |
| `14` | 1 B | `uint8` | `pageType` | `1 = Heap`, `2 = BTreeInternal`, `3 = BTreeLeaf` |
| `15` | 1 B | `uint8` | `flags` | Máscara de bits de estado da página |
| `16..19` | 4 B | `uint32 LE` | `nextPageId` | Ponteiro para a próxima página (`0` se não houver) |
| `20..23` | 4 B | `uint32 LE` | `checksumCRC32` | Checksum IEEE 802.3 CRC32 (bytes `20..23` zerados no cálculo) |

### 2.2 Entrada do Diretório de Slots (`SLOT_ENTRY_SIZE = 8` Bytes, a partir do offset `24`)

| Offset Relativo | Tamanho | Tipo | Campo | Descrição |
| :--- | :--- | :--- | :--- | :--- |
| `+0..+1` | 2 B | `uint16 LE` | `offset` | Deslocamento inicial da tupla dentro da página |
| `+2..+3` | 2 B | `uint16 LE` | `length` | Comprimento total da tupla em bytes |
| `+4` | 1 B | `uint8` | `status` | `0 = free` (reutilizável), `1 = live` (viva), `2 = dead` (`xmax` marcado) |
| `+5` | 1 B | `uint8` | `flags` | Flags de controle individuais do slot |
| `+6..+7` | 2 B | `uint16 LE` | `reserved` | Preenchimento de alinhamento para 8 bytes |

### 2.3 Cabeçalho Binário da Tupla MVCC (`TUPLE_HEADER_SIZE = 12` Bytes + Payload UTF-8)

| Offset Relativo | Tamanho | Tipo | Campo | Descrição |
| :--- | :--- | :--- | :--- | :--- |
| `+0..+3` | 4 B | `uint32 LE` | `xmin` | Transaction ID (`txId`) que criou esta versão da linha |
| `+4..+7` | 4 B | `uint32 LE` | `xmax` | Transaction ID (`txId`) que deletou/atualizou (`0` = versão ativa) |
| `+8..+11` | 4 B | `uint32 LE` | `payloadLen` | Tamanho em bytes do payload JSON codificado em UTF-8 |
| `+12..+(12+payloadLen-1)` | `payloadLen` B | `UTF-8` | `data` | Valores das colunas da tupla serializados em JSON UTF-8 |

---

## 3. Algoritmos Internos do Motor

### 3.1 Buffer Pool LRU-K (`K = 2`) ([bufferPool.ts](src/engine/bufferPool.ts))
Mantém o histórico dos últimos $K=2$ ticks de acesso por frame em memória RAM. Frames desfixados (`pinCount === 0`) com menos de $K$ acessos possuem *backward K-distance* infinita ($+\infty$) e são escolhidos primeiro como vítimas de despejo (com desempate pelo primeiro acesso mais antigo); quando todos já atingiram $K$ acessos, é substituído o frame com o menor tick do $K$-ésimo acesso mais recente. Páginas sujas (`isDirty === true`) são gravadas no `VirtualDisk` antes da reutilização do frame.

### 3.2 Índice B+Tree Balanceado ([btree.ts](src/engine/btree.ts))
Implementa B+Tree de ordem configurável entre `4` e `8` (padrão `5`, com `maxKeys = order - 1` e `minKeys = ceil(order / 2) - 1`), comparação consistente para chaves numéricas e strings lexicográficas, e suporte a múltiplos `TupleId[]` por chave:
- **Inserção & Page Split:** Desce da raiz até a folha em $O(\log N)$, divide folhas cheias ao meio promovendo a chave separadora e propaga splits recursivamente até criar nova raiz quando necessário, registrando eventos (`BTreeSplitEvent`) e arestas (`pathEdges`) para animação em 60fps.
- **Range Scan:** Localiza a folha inicial em $O(\log N)$ e caminha horizontalmente pelos ponteiros encadeados `nextLeafId`.
- **Deleção:** Suporta empréstimo de chaves entre irmãos (*borrow*), fusão (*merge*), atualização de separadores internos e colapso da raiz.

### 3.3 Grafo Vetorial HNSW & Embeddings Semânticos 32-D ([hnswVector.ts](src/engine/hnswVector.ts))
- `generateDeterministicEmbedding(text, 32)` gera vetores unitários `Float32Array` L2-normalizados totalmente offline combinando 12 buckets semânticos de domínio (Storage, B+Tree, Vetores/HNSW, MVCC, ARIES WAL, SQL/CBO, Cloud, Segurança, IA/RAG, Analytics, Billing e Sistemas) com projeções FNV-1a SimHash de tokens, bigramas e trigramas.
- Cada nó recebe nível hierárquico probabilístico determinístico via $\text{level} = \lfloor -\ln(\text{rand}) \cdot m_L \rfloor$ com $m_L = 1 / \ln(M)$, com conexões bidirecionais podadas pela heurística de diversidade (`selectNeighborsHeuristic`).
- A busca vetorial (`<->` com distância de Cosseno, L2 ou Produto Escalar) executa descida gulosa da camada máxima até a camada `1` seguida de *beam search* com largura `efSearch` na camada `0`, gerando coordenadas `coords2D`/`coords3D` e traço completo (`HnswSearchTrace`).

### 3.4 MVCC Snapshot Isolation & `VACUUM` ([mvccAndWal.ts](src/engine/mvccAndWal.ts))
Leitores nunca bloqueiam escritores e duas transações simultâneas enxergam versões consistentes distintas da mesma linha. Cada transação captura um snapshot `{ txId, xmin, xmax, activeTxIds }`:
- Uma tupla é visível ao snapshot somente se seu criador (`xmin`) for a própria transação ou estiver `COMMITTED` com `xmin < snapshot.xmax` fora de `activeTxIds`, **e** seu `xmax` for nulo/zero ou pertencer a uma transação ainda invisível ao snapshot.
- `UPDATE` marca a versão anterior como morta (`xmax = txId`) e grava uma nova versão na página; `DELETE` grava apenas `xmax`.
- `runVacuum` remove tuplas criadas por transações `ABORTED` e versões deletadas por transações `COMMITTED` anteriores ao menor `oldestActiveTxId`, compactando os bytes úteis contra o topo (`4096`) sem alterar o `slotIndex` das tuplas vivas (preservando os `CTID`s apontados pelos índices).

### 3.5 Recuperação Pós-Desastre ARIES em 3 Fases ([mvccAndWal.ts](src/engine/mvccAndWal.ts))
1. **ANALYSIS:** Varre o `walLog` cronologicamente, reconstrói a `DirtyPageTable` (`pageId -> recLsn`) e a `ActiveTxTable`, separando transações **Winners** (`COMMITTED`/`ABORTED`) e **Losers** (`ACTIVE` no instante da queda).
2. **REDO (Repeating History):** A partir do menor `recLsn`, reaplica registros `INSERT`, `UPDATE`, `DELETE` e `CLR` nas páginas cujo cabeçalho tenha `page.lsn < record.lsn`.
3. **UNDO:** Reverte transações *Losers* em ordem decrescente de `LSN` seguindo `prevLsn` / `undoNextLsn`, restaurando imagens anteriores e removendo inserções não commitadas enquanto grava registros `CLR` (*Compensation Log Records*) e `ABORT`. Ao final, persiste os buffers recuperados no `VirtualDisk` e sincroniza os índices **B+Tree** e **HNSW** a partir das tuplas vivas recuperadas.

### 3.6 Otimizador Baseado em Custo (CBO) & Executores Volcano ([sqlCompiler.ts](src/engine/sqlCompiler.ts))
O compilador SQL implementa Lexer, Parser AST recursivo, Otimizador Baseado em Custo e iteradores pull no padrão **Volcano** (`open() / next() / close()`):
- Escolhe automaticamente entre `HnswVectorScan` (para `ORDER BY vec_col <-> query [LIMIT k]`), `IndexSeek` (`col = val`), `IndexRangeScan` (`>`, `>=`, `<`, `<=`, `BETWEEN`) e `SeqScan`, além de `HashJoin` / `NestedLoopJoin`.
- Emite a árvore física completa em `EXPLAIN ANALYZE` com `estimatedCost`, `actualRows`, `rowsScanned`, `pagesTouched` e `executionTimeUs`.

---

## 4. Dialeto SQL Suportado

```sql
-- DDL & Índices Secundários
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

-- INSERT multi-linha com geração automática de embedding 32-D a partir do texto
INSERT INTO engineering_docs (id, title, category, body, priority)
VALUES (1, '4KB Slotted Pages', 'Storage', 'IEEE CRC32 and line pointers.', 3);

-- Busca Híbrida SQL + Vetorial (CBO escolhe HnswVectorScan + Filter + Limit)
SELECT id, title, category, embedding <-> 'slotted page checksum buffer pool' AS distance
FROM engineering_docs
WHERE priority >= 2
ORDER BY embedding <-> 'slotted page checksum buffer pool' ASC
LIMIT 5;

-- Range Scan em B+Tree com EXPLAIN ANALYZE
EXPLAIN ANALYZE
SELECT id, service, region, amount_cents, latency_ms, status
FROM cloud_transactions
WHERE id BETWEEN 18 AND 38
ORDER BY id ASC;

-- JOIN Relacional + Agregação GROUP BY
SELECT d.category, COUNT(*) AS tx_count, AVG(t.latency_ms) AS avg_latency_ms
FROM cloud_transactions t
INNER JOIN engineering_docs d ON t.doc_id = d.id
GROUP BY d.category
ORDER BY avg_latency_ms DESC;

-- Transações Explícitas, DML MVCC e Compactação
BEGIN;
UPDATE accounts SET balance = 1500 WHERE id = 1;
ROLLBACK;
VACUUM cloud_transactions;
CHECKPOINT;
```

---

## 5. Verificação & Provas Matemáticas ACID

Todas as garantias binárias, algorítmicas e ACID foram verificadas por `npx tsc --noEmit --noUnusedLocals --noUnusedParameters` (`0` erros), `npm run build` (`0` erros) e pela suíte `test-aether.ts` (`npm run verify`):

```text
> aether-db@1.0.0 verify
> npx tsx test-aether.ts

[Proof 1] 4KB SlottedPage & CRC32 PASS (6861 us) | tuples=5, freeLower=64B, freeUpper=3744B, freeBytes=3672B, crc32=0x8dda61db, 1-byte corruptions detected=5/5
[Proof 2] B+Tree Invariants & Range Scan PASS (6519 us) | order=5, keys=120, height=4, nodes=57, splits=53 (rootSplits=3), rangeScan(25..75)=51 sorted entries
[Proof 3] MVCC Snapshot Isolation & VACUUM PASS (11360 us) | tx1=2, tx2=3, reclaimedTuples=1, reclaimedBytes=51B, pageFreeBytes=3830B->3889B
[Proof 4] ARIES 3-Phase Crash Recovery PASS (5492 us) | droppedDirtyPages=[1], winners=[1,2], losers=[3], redoCount=5, undoCount=3, btreeKeys=4
[Proof 5] CBO Optimizer & HNSW Vector Search PASS (28808 us) | SeqScanCost=20.5 -> IndexSeekCost=1.35, HNSW Top-3 Storage Docs=[1(0.0949), 2(0.1016), 20(0.1954)]
Total verification suite time: 60.91 ms
[PASS] ALL 5 ACID, BINARY STORAGE & VECTOR ENGINE PROOFS VERIFIED
```

---

## 6. Como Executar Localmente

```bash
# 1. Instalar dependências
npm install --no-audit --no-fund

# 2. Executar as 5 provas ACID, SlottedPage, B+Tree, MVCC/ARIES e HNSW
npm run verify

# 3. Iniciar o Estúdio 60fps em modo de desenvolvimento
npm run dev

# 4. Gerar build de produção
npm run build
```

---

## 7. Estrutura do Projeto

- `src/engine/types.ts` — Contratos TypeScript compartilhados entre motor e interface (constantes de `4096B`, B+Tree, HNSW, MVCC, ARIES WAL, `ExplainNode`).
- `src/engine/slottedPage.ts` — Página binária `SlottedPage` de 4KB, checksum IEEE CRC32, cabeçalhos MVCC e `vacuumCompact` preservando `CTID`.
- `src/engine/bufferPool.ts` — Disco virtual (`VirtualDisk`) e `BufferPoolManager` com política de substituição LRU-K (`K=2`) e simulação de falha de energia.
- `src/engine/btree.ts` — Índice B+Tree balanceado (ordem `4..8`), splits recursivos, deleção com borrow/merge e varredura de intervalo encadeada.
- `src/engine/hnswVector.ts` — Embeddings semânticos determinísticos de 32 dimensões (`generateDeterministicEmbedding`) e grafo multicamada HNSW.
- `src/engine/mvccAndWal.ts` — `TransactionAndRecoveryManager` (Snapshot Isolation, registro WAL, `VACUUM`, recuperação ARIES em 3 fases).
- `src/engine/sqlCompiler.ts` — Lexer, Parser AST recursivo, Otimizador Baseado em Custo (CBO), executor Volcano e fachada `AetherDatabase`.
- `src/engine/presets.ts` — Carga inicial do banco (`engineering_docs`, `cloud_transactions`, `accounts`) e 7 consultas SQL de demonstração em 1 clique.
- `src/components/BTreeAndHnswCanvas.tsx` — Visualizador HTML5 `<canvas>` HiDPI a 60fps para splits/buscas na B+Tree e camadas 3D do grafo HNSW.
- `src/components/SlottedPageInspector.tsx` — Mapa de memória 4KB interativo, matriz 64×64 de bytes, Hex Dump 16B/linha e telemetria do Buffer Pool.
- `src/components/MvccAndWalLab.tsx` — Simulador dual-session MVCC (`Tx A` vs `Tx B`), falha elétrica simulada, inspetor das 3 fases ARIES e stream WAL.
- `src/app/page.tsx` — Workbench estilo DataGrip + Raio-X de Kernel integrando editor SQL, `EXPLAIN ANALYZE`, Schema Explorer e abas do estúdio.
- `test-aether.ts` — Suíte automatizada com `node:assert/strict` validando as 5 provas matemáticas do motor.
