import assert from 'node:assert/strict';
import { BTreeIndex, compareBTreeKeys } from './src/engine/btree';
import { createPresetDatabase } from './src/engine/presets';
import { SlottedPage, TUPLE_HEADER_SIZE } from './src/engine/slottedPage';
import { AetherDatabase } from './src/engine/sqlCompiler';
import {
  type BTreeNodeSnapshot,
  type BTreeSnapshot,
  type ExplainNode,
  type ExplainOperator,
  PAGE_HEADER_SIZE,
  PAGE_SIZE,
  PageType,
  type TupleId,
} from './src/engine/types';

function collectExplainOperators(node: ExplainNode, out: ExplainNode[] = []): ExplainNode[] {
  out.push(node);
  for (const child of node.children) {
    collectExplainOperators(child, out);
  }
  return out;
}

function findOperatorNode(node: ExplainNode, op: ExplainOperator): ExplainNode | undefined {
  return collectExplainOperators(node).find((n) => n.operator === op);
}

function assertBTreeStructuralInvariants(snapshot: BTreeSnapshot, minKeys: number, maxKeys: number): void {
  assert.ok(snapshot.rootId !== null, 'B+Tree rootId must be non-null');
  const byId = new Map(snapshot.nodes.map((n) => [n.id, n]));
  const leafDepths = new Set<number>();

  const validateSubtree = (
    nodeId: string,
    depth: number,
    lowerBound: number | string | null,
    upperBound: number | string | null
  ): void => {
    const node = byId.get(nodeId);
    assert.ok(node, `Missing B+Tree node ${nodeId}`);

    for (let i = 1; i < node.keys.length; i++) {
      assert.ok(
        compareBTreeKeys(node.keys[i - 1], node.keys[i]) < 0,
        `Node ${node.id} keys not strictly sorted: ${node.keys[i - 1]} >= ${node.keys[i]}`
      );
    }

    for (const k of node.keys) {
      if (lowerBound !== null) {
        assert.ok(
          compareBTreeKeys(k, lowerBound) >= 0,
          `Key ${k} in ${node.id} violates lower bound ${lowerBound}`
        );
      }
      if (upperBound !== null) {
        assert.ok(
          compareBTreeKeys(k, upperBound) < 0,
          `Key ${k} in ${node.id} violates upper bound ${upperBound}`
        );
      }
    }

    if (node.id !== snapshot.rootId) {
      assert.ok(
        node.keys.length >= minKeys && node.keys.length <= maxKeys,
        `Non-root node ${node.id} key count ${node.keys.length} outside [${minKeys}, ${maxKeys}]`
      );
    } else {
      assert.ok(
        node.keys.length <= maxKeys,
        `Root node ${node.id} key count ${node.keys.length} exceeds maxKeys ${maxKeys}`
      );
    }

    if (node.isLeaf) {
      leafDepths.add(depth);
      return;
    }

    const childrenIds = node.childrenIds ?? [];
    assert.equal(
      childrenIds.length,
      node.keys.length + 1,
      `Internal node ${node.id} children count mismatch`
    );

    for (let i = 0; i < childrenIds.length; i++) {
      const childLower = i === 0 ? lowerBound : node.keys[i - 1];
      const childUpper = i === node.keys.length ? upperBound : node.keys[i];
      validateSubtree(childrenIds[i], depth + 1, childLower, childUpper);
    }
  };

  validateSubtree(snapshot.rootId, 0, null, null);
  assert.equal(leafDepths.size, 1, 'All B+Tree leaves must lie at identical depth');
  assert.equal([...leafDepths][0] + 1, snapshot.height, 'Reported height must match leaf depth + 1');
}

function runProof1SlottedPageAndCrc32(): void {
  const start = performance.now();
  const page = new SlottedPage(7, PageType.Heap);

  const sampleRecords = [
    { xmin: 1, xmax: null, data: { id: 1, owner: 'Alice_Kernel', balance: 1200, active: true } },
    { xmin: 1, xmax: null, data: { id: 2, owner: 'Bob_Storage', balance: 950, active: true } },
    { xmin: 2, xmax: null, data: { id: 3, owner: 'Carol_Vector', balance: 2400, active: false } },
    { xmin: 3, xmax: null, data: { id: 4, owner: 'Dave_Ledger', balance: 500, active: true } },
    { xmin: 4, xmax: null, data: { id: 5, owner: 'Eve_Wal', balance: 1800, active: true } },
  ];

  const assignedSlots: number[] = [];
  for (let i = 0; i < sampleRecords.length; i++) {
    const slotIdx = page.insertTuple(sampleRecords[i], 100 + i);
    assert.equal(slotIdx, i, `Expected sequential slot index ${i}`);
    assignedSlots.push(slotIdx);
  }

  const serialized: Uint8Array = page.serialize();
  assert.ok(serialized instanceof Uint8Array, 'serialize() must return Uint8Array');
  assert.equal(serialized.byteLength, PAGE_SIZE, 'Serialized page must be exactly 4096 bytes');

  const restored = SlottedPage.deserialize(serialized);
  assert.equal(restored.verifyChecksum(), true, 'Deserialized 4KB page checksum must be valid');

  const report = restored.inspectHexAndMap('proof1_heap');
  assert.equal(report.pageId, 7);
  assert.equal(report.lsn, 104);
  assert.equal(report.slotCount, sampleRecords.length);
  assert.equal(report.checksumValid, true);
  assert.equal(report.freeSpaceLower, PAGE_HEADER_SIZE + sampleRecords.length * 8);
  assert.ok(report.freeSpaceUpper > report.freeSpaceLower);
  assert.equal(report.freeBytes, restored.getFreeBytes());

  const decodedTuples = restored.getAllTuples();
  assert.equal(decodedTuples.length, sampleRecords.length);
  for (let i = 0; i < sampleRecords.length; i++) {
    const tup = restored.readTuple(assignedSlots[i]);
    assert.ok(tup !== null);
    assert.deepEqual(tup.data, sampleRecords[i].data);
    assert.equal(tup.xmin, sampleRecords[i].xmin);
    assert.equal(tup.xmax, null);
  }

  // Test 1-byte bit-flip corruption across header, slot directory, free space, and tuple payload
  const headerOffset = 4; // LSN field inside 24-byte page header
  const checksumOffset = 20; // CRC32 field itself
  const slotDirOffset = PAGE_HEADER_SIZE + 2; // Inside slot #0 pointer
  const freeSpaceOffset = Math.floor((report.freeSpaceLower + report.freeSpaceUpper) / 2);
  const firstSlot = report.slots[0];
  const tuplePayloadOffset = firstSlot.offset + TUPLE_HEADER_SIZE + 2;

  assert.equal(report.byteRegions?.[headerOffset], 'header');
  assert.equal(report.byteRegions?.[slotDirOffset], 'slots');
  assert.equal(report.byteRegions?.[freeSpaceOffset], 'free');
  assert.equal(report.byteRegions?.[tuplePayloadOffset], 'live_tuple');

  const corruptionTargets = [
    { label: 'header(lsn)', offset: headerOffset },
    { label: 'header(crc32)', offset: checksumOffset },
    { label: 'slot_dir', offset: slotDirOffset },
    { label: 'free_space', offset: freeSpaceOffset },
    { label: 'tuple_payload', offset: tuplePayloadOffset },
  ];

  for (const target of corruptionTargets) {
    const corruptedBytes = new Uint8Array(serialized);
    corruptedBytes[target.offset] = (corruptedBytes[target.offset] ^ 0x01) & 0xff;
    const corruptedPage = SlottedPage.deserialize(corruptedBytes);
    assert.equal(
      corruptedPage.verifyChecksum(),
      false,
      `1-byte corruption at ${target.label} (offset ${target.offset}) must invalidate CRC32`
    );
    assert.equal(corruptedPage.inspectHexAndMap().checksumValid, false);

    // Flipping the same bit back restores valid checksum
    corruptedBytes[target.offset] = (corruptedBytes[target.offset] ^ 0x01) & 0xff;
    assert.equal(SlottedPage.deserialize(corruptedBytes).verifyChecksum(), true);
  }

  const elapsedUs = Math.round((performance.now() - start) * 1000);
  console.log(
    `[Proof 1] 4KB SlottedPage & CRC32 PASS (${elapsedUs} us) | tuples=${sampleRecords.length}, ` +
      `freeLower=${report.freeSpaceLower}B, freeUpper=${report.freeSpaceUpper}B, freeBytes=${report.freeBytes}B, ` +
      `crc32=0x${report.checksumCRC32.toString(16).padStart(8, '0')}, 1-byte corruptions detected=${corruptionTargets.length}/${corruptionTargets.length}`
  );
}

function runProof2BTreeInvariantsAndRangeScan(): void {
  const start = performance.now();
  const order = 5;
  const btree = new BTreeIndex('proof2_idx', order);
  const totalKeys = 120;

  // Deterministic out-of-order permutation covering [1..120] bijectively (gcd(73, 120) === 1)
  const shuffledKeys: number[] = [];
  for (let i = 0; i < totalKeys; i++) {
    shuffledKeys.push(((i * 73) % totalKeys) + 1);
  }
  assert.equal(new Set(shuffledKeys).size, totalKeys, 'Permutation must contain all 120 unique keys');

  const expectedCtids = new Map<number, TupleId>();
  let splitEventCount = 0;
  let rootSplitCount = 0;

  for (const key of shuffledKeys) {
    const ctid: TupleId = {
      pageId: Math.floor((key - 1) / 20) + 1,
      slotIndex: (key - 1) % 20,
    };
    expectedCtids.set(key, ctid);
    const trace = btree.insert(key, ctid);
    splitEventCount += trace.splitEvents.length;
    rootSplitCount += trace.splitEvents.filter((e) => e.isRootSplit).length;
  }

  assert.ok(splitEventCount > 0, 'Out-of-order 120-key insert must trigger node splits');
  assert.ok(rootSplitCount >= 2, `Expected multiple root splits, observed ${rootSplitCount}`);

  const snapshot = btree.getSnapshot();
  assert.ok(snapshot.height > 1, `Expected tree height > 1, got ${snapshot.height}`);
  assert.ok(
    snapshot.nodes.filter((n) => !n.isLeaf).length > 1,
    'Expected internal node splits creating multiple internal nodes'
  );
  assert.equal(snapshot.totalKeys, totalKeys);
  assertBTreeStructuralInvariants(snapshot, btree.minKeys, btree.maxKeys);

  // Verify linked leaf list spans all 120 keys in strictly sorted order
  const nodeById = new Map<string, BTreeNodeSnapshot>(snapshot.nodes.map((n) => [n.id, n]));
  let leftMost: BTreeNodeSnapshot = nodeById.get(snapshot.rootId!)!;
  while (!leftMost.isLeaf) {
    leftMost = nodeById.get(leftMost.childrenIds![0])!;
  }
  const chainedLeafKeys: number[] = [];
  let cursorId: string | null | undefined = leftMost.id;
  while (cursorId) {
    const leaf: BTreeNodeSnapshot | undefined = nodeById.get(cursorId);
    assert.ok(leaf, `Missing leaf node ${cursorId} in linked leaf chain`);
    for (const k of leaf.keys) {
      chainedLeafKeys.push(Number(k));
    }
    cursorId = leaf.nextLeafId;
  }
  assert.deepEqual(
    chainedLeafKeys,
    Array.from({ length: totalKeys }, (_, idx) => idx + 1),
    'Linked leaf chain must yield [1..120] in strict ascending order'
  );

  // Prove all 120 keys are found in exact O(log N) height hops
  for (let key = 1; key <= totalKeys; key++) {
    const res = btree.searchKey(key);
    assert.equal(res.found, true, `Key ${key} missing in B+Tree`);
    assert.equal(res.ctids.length, 1);
    assert.deepEqual(res.ctids[0], expectedCtids.get(key));
    assert.equal(
      res.trace.visitedNodeIds.length,
      snapshot.height,
      `O(log N) search for key ${key} must visit exact tree height (${snapshot.height}) nodes`
    );
  }

  // Range scan [25..75]
  const rangeRes = btree.rangeScan(25, 75);
  const expectedRangeKeys = Array.from({ length: 51 }, (_, i) => 25 + i);
  assert.equal(rangeRes.entries.length, expectedRangeKeys.length);
  assert.deepEqual(
    rangeRes.entries.map((e) => e.key),
    expectedRangeKeys,
    'rangeScan(25, 75) must return strictly sorted keys [25..75]'
  );
  for (const entry of rangeRes.entries) {
    assert.deepEqual(entry.ctids[0], expectedCtids.get(Number(entry.key)));
  }
  assert.ok(
    rangeRes.trace.pathEdges.some((e) => e.comparisonDetail?.includes('nextLeaf')),
    'rangeScan(25, 75) must traverse linked leaf nextLeafId pointers'
  );

  const elapsedUs = Math.round((performance.now() - start) * 1000);
  console.log(
    `[Proof 2] B+Tree Invariants & Range Scan PASS (${elapsedUs} us) | order=${order}, keys=${totalKeys}, ` +
      `height=${snapshot.height}, nodes=${snapshot.nodes.length}, splits=${splitEventCount} (rootSplits=${rootSplitCount}), ` +
      `rangeScan(25..75)=${rangeRes.entries.length} sorted entries`
  );
}

function runProof3MvccSnapshotAndVacuum(): void {
  const start = performance.now();
  const db = new AetherDatabase(48);

  const setup = db.execute(`
    CREATE TABLE mvcc_accounts (
      id INT PRIMARY KEY,
      owner TEXT NOT NULL,
      balance INT NOT NULL
    );
    CREATE UNIQUE INDEX idx_mvcc_accounts_id ON mvcc_accounts (id) USING BTREE;
    INSERT INTO mvcc_accounts (id, owner, balance) VALUES
      (1, 'Alice', 1000),
      (2, 'Bob', 2000),
      (3, 'Carol', 3000);
  `);
  assert.equal(setup.ok, true, setup.error ?? setup.message);

  const pageIds = db.getCatalogSnapshot().tables[0].pageIds;
  assert.equal(pageIds.length, 1);
  const pageId = pageIds[0];

  // Start Tx1 and Tx2 simultaneously
  const tx1 = db.beginTransaction();
  const tx2 = db.beginTransaction();
  assert.equal(tx1.state, 'ACTIVE');
  assert.equal(tx2.state, 'ACTIVE');

  // Tx1 updates row id=1 without committing
  const tx1Update = db.execute('UPDATE mvcc_accounts SET balance = 7777 WHERE id = 1', tx1.txId);
  assert.equal(tx1Update.ok, true, tx1Update.error ?? tx1Update.message);
  assert.equal(tx1Update.rowCount, 1);

  // Tx1 sees its own uncommitted value
  const tx1Read = db.execute('SELECT balance FROM mvcc_accounts WHERE id = 1', tx1.txId);
  assert.equal(tx1Read.ok, true);
  assert.equal(tx1Read.rows[0].balance, 7777);

  // Tx2 still reads the old committed value (1000) without blocking (both IndexSeek and SeqScan)
  const tx2IndexRead = db.execute('SELECT balance FROM mvcc_accounts WHERE id = 1', tx2.txId);
  assert.equal(tx2IndexRead.ok, true);
  assert.equal(tx2IndexRead.rowCount, 1);
  assert.equal(tx2IndexRead.rows[0].balance, 1000, 'Tx2 must read old committed balance=1000 via index');

  const tx2SeqRead = db.execute(
    "SELECT id, balance FROM mvcc_accounts WHERE owner = 'Alice'",
    tx2.txId
  );
  assert.equal(tx2SeqRead.ok, true);
  assert.equal(tx2SeqRead.rows[0].balance, 1000, 'Tx2 must read old committed balance=1000 via SeqScan');

  // Commit Tx1 while Tx2 remains open; Tx2 snapshot must STILL isolate against Tx1's commit
  db.commitTransaction(tx1.txId);
  const tx2AfterTx1Commit = db.execute('SELECT balance FROM mvcc_accounts WHERE id = 1', tx2.txId);
  assert.equal(
    tx2AfterTx1Commit.rows[0].balance,
    1000,
    'Active Tx2 snapshot must continue seeing balance=1000 after Tx1 commits'
  );

  // While Tx2 is still active, VACUUM must NOT reclaim the old version needed by Tx2's snapshot
  const vacWhileTx2Active = db.runVacuum('mvcc_accounts');
  assert.equal(
    vacWhileTx2Active.reclaimedTuples,
    0,
    'VACUUM must preserve dead tuple needed by open Tx2 snapshot'
  );

  // Fresh auto-commit reader sees Tx1's committed value (7777)
  const freshRead = db.execute('SELECT balance FROM mvcc_accounts WHERE id = 1');
  assert.equal(freshRead.rows[0].balance, 7777);

  const pageBeforeVacuum = db.inspectPage(pageId);
  assert.ok(pageBeforeVacuum !== null);
  assert.ok(
    pageBeforeVacuum.tuples.some((t) => t.status === 'dead' && t.xmax === tx1.txId),
    'Old version must be marked dead with xmax=tx1.txId before VACUUM'
  );

  // End Tx2, then run VACUUM
  db.commitTransaction(tx2.txId);
  const vacResult = db.runVacuum('mvcc_accounts');
  assert.ok(vacResult.reclaimedTuples > 0, 'VACUUM must reclaim at least 1 dead tuple');
  assert.ok(vacResult.reclaimedBytes > 0, 'VACUUM must reclaim positive byte count');
  assert.ok(vacResult.pagesCompacted.includes(pageId));

  const pageAfterVacuum = db.inspectPage(pageId);
  assert.ok(pageAfterVacuum !== null);
  assert.equal(pageAfterVacuum.checksumValid, true);
  assert.ok(
    pageAfterVacuum.freeBytes > pageBeforeVacuum.freeBytes,
    `Expected freeBytes after VACUUM (${pageAfterVacuum.freeBytes}) > before (${pageBeforeVacuum.freeBytes})`
  );
  assert.equal(
    pageAfterVacuum.tuples.some((t) => t.status === 'dead'),
    false,
    'All reclaimable dead tuples must be cleared after VACUUM'
  );

  const postVacuumRead = db.execute('SELECT id, balance FROM mvcc_accounts ORDER BY id ASC');
  assert.equal(postVacuumRead.rowCount, 3);
  assert.equal(postVacuumRead.rows[0].balance, 7777);

  const elapsedUs = Math.round((performance.now() - start) * 1000);
  console.log(
    `[Proof 3] MVCC Snapshot Isolation & VACUUM PASS (${elapsedUs} us) | tx1=${tx1.txId}, tx2=${tx2.txId}, ` +
      `reclaimedTuples=${vacResult.reclaimedTuples}, reclaimedBytes=${vacResult.reclaimedBytes}B, ` +
      `pageFreeBytes=${pageBeforeVacuum.freeBytes}B->${pageAfterVacuum.freeBytes}B`
  );
}

function runProof4AriesCrashRecovery(): void {
  const start = performance.now();
  const db = new AetherDatabase(48);

  const setup = db.execute(`
    CREATE TABLE crash_ledger (
      id INT PRIMARY KEY,
      label TEXT NOT NULL,
      balance INT NOT NULL
    );
    CREATE UNIQUE INDEX idx_crash_ledger_id ON crash_ledger (id) USING BTREE;
    INSERT INTO crash_ledger (id, label, balance) VALUES
      (1, 'Baseline_1', 100),
      (2, 'Baseline_2', 200),
      (3, 'Baseline_3', 300);
    CHECKPOINT;
  `);
  assert.equal(setup.ok, true, setup.error ?? setup.message);
  assert.equal(db.getBufferPoolMetrics().dirtyCount, 0, 'CHECKPOINT must flush all dirty pages');

  const pageIds = db.getCatalogSnapshot().tables[0].pageIds;
  assert.ok(pageIds.length >= 1);

  // TxA: WAL committed ONLY (BufferPool pages remain dirty in RAM, NOT flushed to VirtualDisk)
  const txA = db.beginTransaction();
  assert.equal(
    db.execute("INSERT INTO crash_ledger (id, label, balance) VALUES (10, 'TxA_Inserted', 1000)", txA.txId).ok,
    true
  );
  assert.equal(
    db.execute("UPDATE crash_ledger SET label = 'TxA_Updated', balance = 1111 WHERE id = 1", txA.txId).ok,
    true
  );
  db.commitTransaction(txA.txId);

  // Confirm VirtualDisk has NOT received TxA's dirty pages yet
  assert.ok(db.getBufferPoolMetrics().dirtyCount > 0, 'BufferPool must hold un-flushed dirty pages');
  const preCrashDiskRows = new Map<number, number>();
  for (const pid of pageIds) {
    const diskPage = SlottedPage.deserialize(db.disk.readPage(pid));
    for (const tup of diskPage.getAllTuples(false)) {
      preCrashDiskRows.set(Number(tup.data.id), Number(tup.data.balance));
    }
  }
  assert.equal(preCrashDiskRows.has(10), false, 'VirtualDisk must NOT have TxA row 10 prior to crash');
  assert.equal(preCrashDiskRows.get(1), 100, 'VirtualDisk must still hold pre-TxA balance=100 for id=1');

  // TxB: Uncommitted mutations (INSERT, UPDATE, DELETE) left OPEN when power fails
  const txB = db.beginTransaction();
  assert.equal(
    db.execute("INSERT INTO crash_ledger (id, label, balance) VALUES (20, 'TxB_Ghost', 9999)", txB.txId).ok,
    true
  );
  assert.equal(
    db.execute("UPDATE crash_ledger SET label = 'TxB_Corrupt', balance = -500 WHERE id = 2", txB.txId).ok,
    true
  );
  assert.equal(db.execute('DELETE FROM crash_ledger WHERE id = 3', txB.txId).ok, true);

  // Simulate power failure crash: drop all dirty RAM frames
  const crash = db.simulatePowerFailureCrash();
  assert.equal(db.getIsCrashed(), true);
  assert.ok(crash.droppedDirtyPageIds.length > 0);
  assert.ok(crash.activeTxIdsAtCrash.includes(txB.txId));
  assert.equal(
    db.execute('SELECT * FROM crash_ledger').ok,
    false,
    'Queries must be blocked until ARIES recovery completes'
  );

  // Run 3-phase ARIES crash recovery (Analysis -> Redo -> Undo)
  const report = db.runAriesRecovery();
  assert.equal(db.getIsCrashed(), false);
  assert.ok(report.winnerTxIds.includes(txA.txId), 'TxA must be classified as ARIES winner');
  assert.ok(report.loserTxIds.includes(txB.txId), 'TxB must be classified as ARIES loser');
  assert.ok(report.recoveredCount > 0, 'ARIES Phase 2 REDO must replay committed WAL operations');
  assert.ok(report.undoneCount > 0, 'ARIES Phase 3 UNDO must revert uncommitted TxB operations');
  assert.ok(report.steps.some((s) => s.phase === 'ANALYSIS'));
  assert.ok(report.steps.some((s) => s.phase === 'REDO'));
  assert.ok(report.steps.some((s) => s.phase === 'UNDO'));

  const walRecords = db.getWalRecords();
  assert.ok(walRecords.some((r) => r.txId === txB.txId && r.type === 'CLR'));
  assert.ok(walRecords.some((r) => r.txId === txB.txId && r.type === 'ABORT'));

  // 1. Verify raw VirtualDisk 4KB heap pages directly
  const recoveredDiskRows = new Map<number, { label: string; balance: number }>();
  for (const pid of pageIds) {
    const diskPage = SlottedPage.deserialize(db.disk.readPage(pid));
    assert.equal(diskPage.verifyChecksum(), true, `Recovered disk page ${pid} must pass CRC32`);
    for (const tup of diskPage.getAllTuples(false)) {
      const id = Number(tup.data.id);
      assert.notEqual(id, 20, 'TxB uncommitted INSERT (id=20) must be removed from heap page');
      recoveredDiskRows.set(id, {
        label: String(tup.data.label),
        balance: Number(tup.data.balance),
      });
    }
  }
  assert.deepEqual(
    Array.from(recoveredDiskRows.keys()).sort((a, b) => a - b),
    [1, 2, 3, 10],
    'Recovered heap pages must contain exact live keys [1, 2, 3, 10]'
  );
  assert.deepEqual(recoveredDiskRows.get(1), { label: 'TxA_Updated', balance: 1111 });
  assert.deepEqual(recoveredDiskRows.get(2), { label: 'Baseline_2', balance: 200 });
  assert.deepEqual(recoveredDiskRows.get(3), { label: 'Baseline_3', balance: 300 });
  assert.deepEqual(recoveredDiskRows.get(10), { label: 'TxA_Inserted', balance: 1000 });

  // 2. Verify SQL queries & B+Tree index consistency
  const fullSelect = db.execute('SELECT id, label, balance FROM crash_ledger ORDER BY id ASC');
  assert.equal(fullSelect.ok, true);
  assert.deepEqual(fullSelect.rows, [
    { id: 1, label: 'TxA_Updated', balance: 1111 },
    { id: 2, label: 'Baseline_2', balance: 200 },
    { id: 3, label: 'Baseline_3', balance: 300 },
    { id: 10, label: 'TxA_Inserted', balance: 1000 },
  ]);

  const btreeSnap = db.getBTreeSnapshot('idx_crash_ledger_id');
  assert.ok(btreeSnap !== null);
  assert.equal(btreeSnap.totalKeys, 4, 'Rebuilt B+Tree index must hold exact 4 live keys');

  for (const [id, expectedBalance] of [
    [1, 1111],
    [2, 200],
    [3, 300],
    [10, 1000],
  ] as const) {
    const seek = db.execute(`EXPLAIN ANALYZE SELECT id, balance FROM crash_ledger WHERE id = ${id}`);
    assert.equal(seek.ok, true);
    assert.ok(findOperatorNode(seek.explainPlan!, 'IndexSeek'), `Expected IndexSeek for id=${id}`);
    assert.equal(seek.rowCount, 1);
    assert.equal(seek.rows[0].balance, expectedBalance);
  }

  const ghostSeek = db.execute('EXPLAIN ANALYZE SELECT id FROM crash_ledger WHERE id = 20');
  assert.equal(ghostSeek.ok, true);
  assert.ok(findOperatorNode(ghostSeek.explainPlan!, 'IndexSeek'));
  assert.equal(ghostSeek.rowCount, 0, 'Uncommitted TxB key id=20 must be absent from B+Tree index');

  const elapsedUs = Math.round((performance.now() - start) * 1000);
  console.log(
    `[Proof 4] ARIES 3-Phase Crash Recovery PASS (${elapsedUs} us) | droppedDirtyPages=[${crash.droppedDirtyPageIds.join(',')}], ` +
      `winners=[${report.winnerTxIds.join(',')}], losers=[${report.loserTxIds.join(',')}], ` +
      `redoCount=${report.recoveredCount}, undoCount=${report.undoneCount}, btreeKeys=${btreeSnap.totalKeys}`
  );
}

function runProof5CboAndHnswVectorSearch(): void {
  const start = performance.now();
  const db = new AetherDatabase(48);

  // Fresh unindexed table
  const createRes = db.execute(`
    CREATE TABLE cbo_telemetry (
      id INT NOT NULL,
      service TEXT NOT NULL,
      latency_ms INT NOT NULL
    );
  `);
  assert.equal(createRes.ok, true);

  const valueTuples = Array.from({ length: 60 }, (_, idx) => {
    const id = idx + 1;
    const svc = id % 2 === 0 ? 'storage-gateway' : 'query-planner';
    const lat = 10 + ((id * 17) % 120);
    return `(${id}, '${svc}', ${lat})`;
  }).join(', ');
  const insertRes = db.execute(`INSERT INTO cbo_telemetry (id, service, latency_ms) VALUES ${valueTuples};`);
  assert.equal(insertRes.ok, true);
  assert.equal(insertRes.rowCount, 60);

  // Before index: EXPLAIN ANALYZE must choose SeqScan
  const unindexedExplain = db.execute(
    'EXPLAIN ANALYZE SELECT id, service, latency_ms FROM cbo_telemetry WHERE id = 42;'
  );
  assert.equal(unindexedExplain.ok, true);
  assert.ok(unindexedExplain.explainPlan);
  const seqNode = findOperatorNode(unindexedExplain.explainPlan, 'SeqScan');
  assert.ok(seqNode, 'Unindexed table query must use SeqScan');
  assert.equal(findOperatorNode(unindexedExplain.explainPlan, 'IndexSeek'), undefined);
  assert.equal(unindexedExplain.rows[0].id, 42);

  // Create B+Tree index, then verify CBO switches to IndexSeek & IndexRangeScan
  const idxRes = db.execute('CREATE UNIQUE INDEX idx_cbo_id ON cbo_telemetry (id) USING BTREE ORDER 5;');
  assert.equal(idxRes.ok, true);

  const indexedSeekExplain = db.execute(
    'EXPLAIN ANALYZE SELECT id, service, latency_ms FROM cbo_telemetry WHERE id = 42;'
  );
  assert.equal(indexedSeekExplain.ok, true);
  assert.ok(indexedSeekExplain.explainPlan);
  const seekNode = findOperatorNode(indexedSeekExplain.explainPlan, 'IndexSeek');
  assert.ok(seekNode, 'Indexed equality query must switch CBO to IndexSeek');
  assert.equal(seekNode.indexName, 'idx_cbo_id');
  assert.equal(findOperatorNode(indexedSeekExplain.explainPlan, 'SeqScan'), undefined);
  assert.ok(
    seekNode.estimatedCost < seqNode.estimatedCost,
    `Expected IndexSeek cost (${seekNode.estimatedCost}) < SeqScan cost (${seqNode.estimatedCost})`
  );
  assert.deepEqual(indexedSeekExplain.rows, unindexedExplain.rows);

  const rangeExplain = db.execute(
    'EXPLAIN ANALYZE SELECT id, service, latency_ms FROM cbo_telemetry WHERE id BETWEEN 18 AND 24 ORDER BY id ASC;'
  );
  assert.equal(rangeExplain.ok, true);
  assert.ok(findOperatorNode(rangeExplain.explainPlan!, 'IndexRangeScan'), 'Range predicate must use IndexRangeScan');
  assert.deepEqual(
    rangeExplain.rows.map((r) => r.id),
    [18, 19, 20, 21, 22, 23, 24]
  );

  // HNSW Vector Search + Hybrid SQL query on preset engineering_docs
  const presetDb = createPresetDatabase();
  const vectorQuery = `
    EXPLAIN ANALYZE
    SELECT id, title, category, embedding <-> '4KB slotted page CRC32 checksum buffer pool' AS distance
    FROM engineering_docs
    ORDER BY embedding <-> '4KB slotted page CRC32 checksum buffer pool'
    LIMIT 3;
  `;
  const vecRes = presetDb.execute(vectorQuery);
  assert.equal(vecRes.ok, true, vecRes.error ?? vecRes.message);
  assert.equal(vecRes.rowCount, 3);
  assert.ok(vecRes.explainPlan);
  const hnswNode = findOperatorNode(vecRes.explainPlan, 'HnswVectorScan');
  assert.ok(hnswNode, 'Vector ORDER BY <-> LIMIT 3 must select HnswVectorScan');
  assert.equal(hnswNode.indexName, 'idx_docs_embedding');
  assert.ok(vecRes.hnswTrace, 'HNSW query must produce hnswTrace');
  assert.equal(vecRes.hnswTrace.topResults.length, 3);
  assert.ok(vecRes.hnswTrace.pathNodes.length > 0);

  const distances = vecRes.rows.map((r) => Number(r.distance));
  assert.ok(
    distances[0] <= distances[1] && distances[1] <= distances[2],
    `Vector distances must be non-decreasing: ${distances.join(', ')}`
  );
  for (const row of vecRes.rows) {
    assert.equal(
      row.category,
      'Storage',
      `Expected top-3 semantic match for slotted page/CRC32/buffer pool query to be in 'Storage' category, got '${String(row.category)}' (${String(row.title)})`
    );
  }

  // Hybrid SQL WHERE + HNSW vector search
  const hybridRes = presetDb.execute(`
    SELECT id, title, category, priority, embedding <-> 'write ahead log crash recovery redo undo' AS distance
    FROM engineering_docs
    WHERE priority >= 2
    ORDER BY embedding <-> 'write ahead log crash recovery redo undo'
    LIMIT 3;
  `);
  assert.equal(hybridRes.ok, true);
  assert.equal(hybridRes.rowCount, 3);
  assert.ok(findOperatorNode(hybridRes.explainPlan!, 'HnswVectorScan'));
  assert.ok(findOperatorNode(hybridRes.explainPlan!, 'Filter'));
  assert.equal(hybridRes.rows[0].id, 8, 'Top match for WAL/ARIES recovery query must be Doc #8');
  for (const row of hybridRes.rows) {
    assert.ok(Number(row.priority) >= 2);
  }

  const elapsedUs = Math.round((performance.now() - start) * 1000);
  const topIds = vecRes.rows.map((r) => `${String(r.id)}(${Number(r.distance).toFixed(4)})`).join(', ');
  console.log(
    `[Proof 5] CBO Optimizer & HNSW Vector Search PASS (${elapsedUs} us) | SeqScanCost=${seqNode.estimatedCost} -> ` +
      `IndexSeekCost=${seekNode.estimatedCost}, HNSW Top-3 Storage Docs=[${topIds}]`
  );
}

function main(): void {
  const suiteStart = performance.now();

  runProof1SlottedPageAndCrc32();
  runProof2BTreeInvariantsAndRangeScan();
  runProof3MvccSnapshotAndVacuum();
  runProof4AriesCrashRecovery();
  runProof5CboAndHnswVectorSearch();

  const totalMs = (performance.now() - suiteStart).toFixed(2);
  console.log(`Total verification suite time: ${totalMs} ms`);
  console.log('[PASS] ALL 5 ACID, BINARY STORAGE & VECTOR ENGINE PROOFS VERIFIED');
}

main();
