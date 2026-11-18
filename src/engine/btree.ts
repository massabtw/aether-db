import {
  BTreeKey,
  BTreeNodeSnapshot,
  BTreePathEdge,
  BTreeSnapshot,
  BTreeSplitEvent,
  BTreeTraversalTrace,
  TupleId,
} from './types';

interface BTreeNode {
  id: string;
  isLeaf: boolean;
  keys: BTreeKey[];
  /** Parallel to `keys` when `isLeaf === true`; empty otherwise. */
  values: TupleId[][];
  /** Parallel to `keys.length + 1` when `isLeaf === false`; empty otherwise. */
  children: BTreeNode[];
  nextLeafId: string | null;
}

interface DescentStep {
  node: BTreeNode;
  childIndex: number;
}

/**
 * Compares two B+Tree keys consistently: numbers numerically, strings lexicographically.
 */
export function compareBTreeKeys(a: BTreeKey, b: BTreeKey): number {
  if (typeof a === 'number' && typeof b === 'number') {
    if (a < b) return -1;
    if (a > b) return 1;
    return 0;
  }
  if (typeof a === 'string' && typeof b === 'string') {
    if (a < b) return -1;
    if (a > b) return 1;
    return 0;
  }
  return typeof a === 'number' ? -1 : 1;
}

function cloneTupleId(ctid: TupleId): TupleId {
  return { pageId: ctid.pageId, slotIndex: ctid.slotIndex };
}

function sameTupleId(a: TupleId, b: TupleId): boolean {
  return a.pageId === b.pageId && a.slotIndex === b.slotIndex;
}

function formatKeyForTrace(key: BTreeKey): string {
  return typeof key === 'string' ? `"${key}"` : String(key);
}

/**
 * Balanced in-memory B+Tree index supporting configurable order (4..8),
 * duplicate keys via TupleId[], linked leaf horizontal range scans,
 * borrow/merge delete rebalancing, and step-by-step traversal traces.
 */
export class BTreeIndex {
  public readonly name: string;
  public readonly order: number;
  public readonly maxKeys: number;
  public readonly minKeys: number;

  private root: BTreeNode | null = null;
  private nodesById: Map<string, BTreeNode> = new Map();
  private nodeCounter = 0;

  constructor(name: string, order = 5) {
    this.name = name;
    const clampedOrder = Math.max(4, Math.min(8, Math.floor(order)));
    this.order = clampedOrder;
    this.maxKeys = clampedOrder - 1;
    this.minKeys = Math.ceil(clampedOrder / 2) - 1;
  }

  private optionalSnapshotAfter(): BTreeSnapshot | undefined {
    // Avoid O(N^2) full-tree snapshot serialization on every mutation in large trees.
    return this.nodesById.size <= 256 ? this.getSnapshot() : undefined;
  }

  /**
   * Inserts a (key, ctid) entry into the B+Tree, splitting full leaves and
   * internal ancestors recursively as required.
   */
  public insert(key: BTreeKey, ctid: TupleId): BTreeTraversalTrace {
    const visitedNodeIds: string[] = [];
    const pathEdges: BTreePathEdge[] = [];
    const splitEvents: BTreeSplitEvent[] = [];
    const insertedCtid = cloneTupleId(ctid);

    if (this.root === null) {
      const leaf = this.createNode(true);
      leaf.keys.push(key);
      leaf.values.push([insertedCtid]);
      this.root = leaf;
      visitedNodeIds.push(leaf.id);

      return {
        operation: 'insert',
        targetKey: key,
        visitedNodeIds,
        pathEdges,
        splitEvents,
        matchedTupleIds: [cloneTupleId(insertedCtid)],
        snapshotAfter: this.optionalSnapshotAfter(),
      };
    }

    const path = this.descendToLeaf(key, visitedNodeIds, pathEdges);
    const leaf = path[path.length - 1].node;

    const existingIdx = this.binarySearchKey(leaf.keys, key);
    if (existingIdx !== -1) {
      const bucket = leaf.values[existingIdx];
      if (!bucket.some((item) => sameTupleId(item, insertedCtid))) {
        bucket.push(insertedCtid);
      }

      return {
        operation: 'insert',
        targetKey: key,
        visitedNodeIds,
        pathEdges,
        splitEvents,
        matchedTupleIds: [cloneTupleId(insertedCtid)],
        snapshotAfter: this.optionalSnapshotAfter(),
      };
    }

    const insertPos = this.lowerBound(leaf.keys, key);
    leaf.keys.splice(insertPos, 0, key);
    leaf.values.splice(insertPos, 0, [insertedCtid]);

    if (leaf.keys.length > this.maxKeys) {
      this.splitLeafAndPropagate(leaf, path, splitEvents);
    }

    return {
      operation: 'insert',
      targetKey: key,
      visitedNodeIds,
      pathEdges,
      splitEvents,
      matchedTupleIds: [cloneTupleId(insertedCtid)],
      snapshotAfter: this.optionalSnapshotAfter(),
    };
  }

  /**
   * Searches for an exact key in O(log N) time and returns matching TupleIds
   * along with the traversal trace.
   */
  public searchKey(key: BTreeKey): {
    found: boolean;
    ctids: TupleId[];
    trace: BTreeTraversalTrace;
  } {
    const visitedNodeIds: string[] = [];
    const pathEdges: BTreePathEdge[] = [];

    if (this.root === null) {
      return {
        found: false,
        ctids: [],
        trace: {
          operation: 'search',
          targetKey: key,
          visitedNodeIds,
          pathEdges,
          splitEvents: [],
          matchedTupleIds: [],
          snapshotAfter: this.optionalSnapshotAfter(),
        },
      };
    }

    const path = this.descendToLeaf(key, visitedNodeIds, pathEdges);
    const leaf = path[path.length - 1].node;
    const idx = this.binarySearchKey(leaf.keys, key);

    if (idx === -1) {
      return {
        found: false,
        ctids: [],
        trace: {
          operation: 'search',
          targetKey: key,
          visitedNodeIds,
          pathEdges,
          splitEvents: [],
          matchedTupleIds: [],
          snapshotAfter: this.optionalSnapshotAfter(),
        },
      };
    }

    const ctids = leaf.values[idx].map(cloneTupleId);
    return {
      found: true,
      ctids,
      trace: {
        operation: 'search',
        targetKey: key,
        visitedNodeIds,
        pathEdges,
        splitEvents: [],
        matchedTupleIds: ctids.map(cloneTupleId),
        snapshotAfter: this.optionalSnapshotAfter(),
      },
    };
  }

  /**
   * Descends to the leaf for minKey, then walks linked nextLeafId pointers
   * horizontally across leaves until keys exceed maxKey.
   */
  public rangeScan(
    minKey: BTreeKey,
    maxKey: BTreeKey,
    inclusiveMin = true,
    inclusiveMax = true
  ): {
    entries: Array<{ key: BTreeKey; ctids: TupleId[] }>;
    trace: BTreeTraversalTrace;
  } {
    const visitedNodeIds: string[] = [];
    const pathEdges: BTreePathEdge[] = [];
    const entries: Array<{ key: BTreeKey; ctids: TupleId[] }> = [];
    const matchedTupleIds: TupleId[] = [];

    const orderCheck = compareBTreeKeys(minKey, maxKey);
    if (
      this.root === null ||
      orderCheck > 0 ||
      (orderCheck === 0 && (!inclusiveMin || !inclusiveMax))
    ) {
      return {
        entries,
        trace: {
          operation: 'range',
          targetKey: minKey,
          rangeEndKey: maxKey,
          visitedNodeIds,
          pathEdges,
          splitEvents: [],
          matchedTupleIds,
          snapshotAfter: this.optionalSnapshotAfter(),
        },
      };
    }

    const path = this.descendToLeaf(minKey, visitedNodeIds, pathEdges);
    let currentLeaf: BTreeNode | null = path[path.length - 1].node;
    let stepIndex = pathEdges.length;

    while (currentLeaf !== null) {
      let exceededUpperBound = false;

      for (let i = 0; i < currentLeaf.keys.length; i++) {
        const k = currentLeaf.keys[i];
        const cmpMin = compareBTreeKeys(k, minKey);
        if (cmpMin < 0 || (!inclusiveMin && cmpMin === 0)) {
          continue;
        }

        const cmpMax = compareBTreeKeys(k, maxKey);
        if (cmpMax > 0 || (!inclusiveMax && cmpMax === 0)) {
          exceededUpperBound = true;
          break;
        }

        const ctids = currentLeaf.values[i].map(cloneTupleId);
        entries.push({ key: k, ctids });
        for (const ctid of ctids) {
          matchedTupleIds.push(cloneTupleId(ctid));
        }

        if (cmpMax === 0) {
          // Keys in B+Tree leaves are distinct, so any subsequent leaf is > maxKey.
          exceededUpperBound = true;
          break;
        }
      }

      if (exceededUpperBound || currentLeaf.nextLeafId === null) {
        break;
      }

      const nextLeaf: BTreeNode | null =
        this.nodesById.get(currentLeaf.nextLeafId) ?? null;
      if (nextLeaf === null) {
        break;
      }

      pathEdges.push({
        fromId: currentLeaf.id,
        toId: nextLeaf.id,
        stepIndex: stepIndex++,
        comparisonDetail: `nextLeaf <= ${formatKeyForTrace(maxKey)}`,
      });
      visitedNodeIds.push(nextLeaf.id);
      currentLeaf = nextLeaf;
    }

    return {
      entries,
      trace: {
        operation: 'range',
        targetKey: minKey,
        rangeEndKey: maxKey,
        visitedNodeIds,
        pathEdges,
        splitEvents: [],
        matchedTupleIds,
        snapshotAfter: this.optionalSnapshotAfter(),
      },
    };
  }

  /**
   * Deletes a matching ctid (or all ctids if omitted) for `key` and rebalances
   * via borrow-from-sibling, sibling merge, separator update, and root collapse.
   */
  public deleteKey(key: BTreeKey, ctid?: TupleId): BTreeTraversalTrace {
    const visitedNodeIds: string[] = [];
    const pathEdges: BTreePathEdge[] = [];
    const matchedTupleIds: TupleId[] = [];

    if (this.root === null) {
      return {
        operation: 'delete',
        targetKey: key,
        visitedNodeIds,
        pathEdges,
        splitEvents: [],
        matchedTupleIds,
        snapshotAfter: this.optionalSnapshotAfter(),
      };
    }

    const path = this.descendToLeaf(key, visitedNodeIds, pathEdges);
    const leaf = path[path.length - 1].node;
    const keyIdx = this.binarySearchKey(leaf.keys, key);

    if (keyIdx === -1) {
      return {
        operation: 'delete',
        targetKey: key,
        visitedNodeIds,
        pathEdges,
        splitEvents: [],
        matchedTupleIds,
        snapshotAfter: this.optionalSnapshotAfter(),
      };
    }

    if (ctid !== undefined) {
      const bucket = leaf.values[keyIdx];
      const matchIdx = bucket.findIndex((item) => sameTupleId(item, ctid));
      if (matchIdx === -1) {
        return {
          operation: 'delete',
          targetKey: key,
          visitedNodeIds,
          pathEdges,
          splitEvents: [],
          matchedTupleIds,
          snapshotAfter: this.optionalSnapshotAfter(),
        };
      }
      matchedTupleIds.push(cloneTupleId(bucket[matchIdx]));
      bucket.splice(matchIdx, 1);

      if (bucket.length > 0) {
        return {
          operation: 'delete',
          targetKey: key,
          visitedNodeIds,
          pathEdges,
          splitEvents: [],
          matchedTupleIds,
          snapshotAfter: this.optionalSnapshotAfter(),
        };
      }
    } else {
      for (const item of leaf.values[keyIdx]) {
        matchedTupleIds.push(cloneTupleId(item));
      }
    }

    const oldFirstKey = leaf.keys[0];
    leaf.keys.splice(keyIdx, 1);
    leaf.values.splice(keyIdx, 1);

    if (leaf === this.root) {
      if (leaf.keys.length === 0) {
        this.nodesById.delete(leaf.id);
        this.root = null;
      }

      return {
        operation: 'delete',
        targetKey: key,
        visitedNodeIds,
        pathEdges,
        splitEvents: [],
        matchedTupleIds,
        snapshotAfter: this.optionalSnapshotAfter(),
      };
    }

    if (leaf.keys.length >= this.minKeys) {
      if (keyIdx === 0 && compareBTreeKeys(oldFirstKey, leaf.keys[0]) !== 0) {
        this.refreshAncestorSeparator(path, leaf.keys[0]);
      }
    } else {
      this.rebalanceAfterLeafDelete(leaf, path, keyIdx === 0);
    }

    return {
      operation: 'delete',
      targetKey: key,
      visitedNodeIds,
      pathEdges,
      splitEvents: [],
      matchedTupleIds,
      snapshotAfter: this.optionalSnapshotAfter(),
    };
  }

  /**
   * Produces a structural snapshot of all B+Tree nodes ordered top-down BFS.
   */
  public getSnapshot(): BTreeSnapshot {
    if (this.root === null) {
      return {
        indexName: this.name,
        rootId: null,
        order: this.order,
        height: 0,
        totalKeys: 0,
        nodes: [],
      };
    }

    const nodes: BTreeNodeSnapshot[] = [];
    const queue: Array<{ node: BTreeNode; level: number }> = [
      { node: this.root, level: 0 },
    ];

    let maxLevel = 0;
    let totalKeys = 0;
    let head = 0;

    while (head < queue.length) {
      const current = queue[head++];
      const { node, level } = current;
      if (level > maxLevel) {
        maxLevel = level;
      }

      if (node.isLeaf) {
        totalKeys += node.keys.length;
      } else {
        for (const child of node.children) {
          queue.push({ node: child, level: level + 1 });
        }
      }

      const valuesCount = node.isLeaf
        ? node.values.reduce((sum, bucket) => sum + bucket.length, 0)
        : 0;

      nodes.push({
        id: node.id,
        isLeaf: node.isLeaf,
        keys: [...node.keys],
        childrenIds: node.isLeaf ? undefined : node.children.map((c) => c.id),
        nextLeafId: node.isLeaf ? node.nextLeafId : undefined,
        valuesCount,
        level,
      });
    }

    return {
      indexName: this.name,
      rootId: this.root.id,
      order: this.order,
      height: maxLevel + 1,
      totalKeys,
      nodes,
    };
  }

  /**
   * Clears all nodes and resets the tree to empty.
   */
  public clear(): void {
    this.root = null;
    this.nodesById.clear();
    this.nodeCounter = 0;
  }

  private createNode(isLeaf: boolean): BTreeNode {
    const id = `bt_${++this.nodeCounter}`;
    const node: BTreeNode = {
      id,
      isLeaf,
      keys: [],
      values: [],
      children: [],
      nextLeafId: null,
    };
    this.nodesById.set(id, node);
    return node;
  }

  private descendToLeaf(
    key: BTreeKey,
    visitedNodeIds: string[],
    pathEdges: BTreePathEdge[]
  ): DescentStep[] {
    const path: DescentStep[] = [];
    let current = this.root!;
    let stepIndex = pathEdges.length;

    while (!current.isLeaf) {
      visitedNodeIds.push(current.id);
      const childIdx = this.findChildIndex(current.keys, key);
      path.push({ node: current, childIndex: childIdx });

      const nextNode = current.children[childIdx];
      let comparisonDetail: string;
      if (childIdx === 0) {
        comparisonDetail = `${formatKeyForTrace(key)} < ${formatKeyForTrace(current.keys[0])} -> child[0]`;
      } else if (childIdx === current.keys.length) {
        comparisonDetail = `${formatKeyForTrace(key)} >= ${formatKeyForTrace(current.keys[current.keys.length - 1])} -> child[${childIdx}]`;
      } else {
        comparisonDetail = `${formatKeyForTrace(current.keys[childIdx - 1])} <= ${formatKeyForTrace(key)} < ${formatKeyForTrace(current.keys[childIdx])} -> child[${childIdx}]`;
      }

      pathEdges.push({
        fromId: current.id,
        toId: nextNode.id,
        stepIndex: stepIndex++,
        comparisonDetail,
      });

      current = nextNode;
    }

    visitedNodeIds.push(current.id);
    path.push({ node: current, childIndex: -1 });
    return path;
  }

  private findChildIndex(keys: BTreeKey[], key: BTreeKey): number {
    let low = 0;
    let high = keys.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (compareBTreeKeys(key, keys[mid]) >= 0) {
        low = mid + 1;
      } else {
        high = mid;
      }
    }
    return low;
  }

  private binarySearchKey(keys: BTreeKey[], key: BTreeKey): number {
    let low = 0;
    let high = keys.length - 1;
    while (low <= high) {
      const mid = (low + high) >>> 1;
      const cmp = compareBTreeKeys(keys[mid], key);
      if (cmp === 0) return mid;
      if (cmp < 0) low = mid + 1;
      else high = mid - 1;
    }
    return -1;
  }

  private lowerBound(keys: BTreeKey[], key: BTreeKey): number {
    let low = 0;
    let high = keys.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (compareBTreeKeys(keys[mid], key) < 0) {
        low = mid + 1;
      } else {
        high = mid;
      }
    }
    return low;
  }

  private splitLeafAndPropagate(
    leaf: BTreeNode,
    path: DescentStep[],
    splitEvents: BTreeSplitEvent[]
  ): void {
    const splitIdx = Math.ceil(leaf.keys.length / 2);
    const rightLeaf = this.createNode(true);

    rightLeaf.keys = leaf.keys.splice(splitIdx);
    rightLeaf.values = leaf.values.splice(splitIdx);
    rightLeaf.nextLeafId = leaf.nextLeafId;
    leaf.nextLeafId = rightLeaf.id;

    let promotedKey = rightLeaf.keys[0];
    let leftChild: BTreeNode = leaf;
    let rightChild: BTreeNode = rightLeaf;

    // Walk up internal parents from leaf's parent to root.
    for (let depth = path.length - 2; depth >= 0; depth--) {
      const { node: parent, childIndex } = path[depth];

      parent.keys.splice(childIndex, 0, promotedKey);
      parent.children.splice(childIndex + 1, 0, rightChild);

      splitEvents.push({
        sourceNodeId: leftChild.id,
        newRightNodeId: rightChild.id,
        promotedKey,
        parentNodeId: parent.id,
        isRootSplit: false,
      });

      if (parent.keys.length <= this.maxKeys) {
        return;
      }

      // Split overflowing internal node, pushing middle key upward.
      const internalMid = Math.floor(parent.keys.length / 2);
      const nextPromotedKey = parent.keys[internalMid];
      const rightInternal = this.createNode(false);

      rightInternal.keys = parent.keys.splice(internalMid + 1);
      parent.keys.pop(); // Remove nextPromotedKey from left internal node
      rightInternal.children = parent.children.splice(internalMid + 1);

      promotedKey = nextPromotedKey;
      leftChild = parent;
      rightChild = rightInternal;
    }

    // Root split: create a new root internal node above leftChild and rightChild.
    const newRoot = this.createNode(false);
    newRoot.keys = [promotedKey];
    newRoot.children = [leftChild, rightChild];
    this.root = newRoot;

    splitEvents.push({
      sourceNodeId: leftChild.id,
      newRightNodeId: rightChild.id,
      promotedKey,
      parentNodeId: newRoot.id,
      isRootSplit: true,
    });
  }

  private refreshAncestorSeparator(
    path: DescentStep[],
    newFirstKey: BTreeKey
  ): void {
    // Walk up from leaf's parent; update the first ancestor where descent took childIndex > 0.
    for (let depth = path.length - 2; depth >= 0; depth--) {
      const { node, childIndex } = path[depth];
      if (childIndex > 0) {
        node.keys[childIndex - 1] = newFirstKey;
        return;
      }
    }
  }

  private rebalanceAfterLeafDelete(
    leaf: BTreeNode,
    path: DescentStep[],
    deletedFirstKey: boolean
  ): void {
    const parentStep = path[path.length - 2];
    const parent = parentStep.node;
    const idx = parentStep.childIndex;

    const leftSibling = idx > 0 ? parent.children[idx - 1] : null;
    const rightSibling =
      idx < parent.children.length - 1 ? parent.children[idx + 1] : null;

    // 1. Try borrowing from left sibling
    if (leftSibling !== null && leftSibling.keys.length > this.minKeys) {
      const borrowedKey = leftSibling.keys.pop()!;
      const borrowedVal = leftSibling.values.pop()!;
      leaf.keys.unshift(borrowedKey);
      leaf.values.unshift(borrowedVal);
      parent.keys[idx - 1] = leaf.keys[0];
      return;
    }

    // 2. Try borrowing from right sibling
    if (rightSibling !== null && rightSibling.keys.length > this.minKeys) {
      const borrowedKey = rightSibling.keys.shift()!;
      const borrowedVal = rightSibling.values.shift()!;
      leaf.keys.push(borrowedKey);
      leaf.values.push(borrowedVal);
      parent.keys[idx] = rightSibling.keys[0];
      if (deletedFirstKey) {
        this.refreshAncestorSeparator(path, leaf.keys[0]);
      }
      return;
    }

    // 3. Merge with left sibling (left absorbs leaf)
    if (leftSibling !== null) {
      leftSibling.keys.push(...leaf.keys);
      leftSibling.values.push(...leaf.values);
      leftSibling.nextLeafId = leaf.nextLeafId;

      parent.keys.splice(idx - 1, 1);
      parent.children.splice(idx, 1);
      this.nodesById.delete(leaf.id);
    } else if (rightSibling !== null) {
      // 4. Merge with right sibling (leaf absorbs rightSibling)
      leaf.keys.push(...rightSibling.keys);
      leaf.values.push(...rightSibling.values);
      leaf.nextLeafId = rightSibling.nextLeafId;

      parent.keys.splice(idx, 1);
      parent.children.splice(idx + 1, 1);
      this.nodesById.delete(rightSibling.id);

      if (deletedFirstKey && leaf.keys.length > 0) {
        this.refreshAncestorSeparator(path, leaf.keys[0]);
      }
    }

    // Rebalance internal nodes upward from leaf's parent.
    this.rebalanceInternalUpward(path, path.length - 2);
  }

  private rebalanceInternalUpward(
    path: DescentStep[],
    startDepth: number
  ): void {
    for (let depth = startDepth; depth >= 0; depth--) {
      const node = path[depth].node;

      if (node === this.root) {
        if (node.keys.length === 0 && node.children.length === 1) {
          this.root = node.children[0];
          this.nodesById.delete(node.id);
        }
        return;
      }

      if (node.keys.length >= this.minKeys) {
        return;
      }

      const parentStep = path[depth - 1];
      const parent = parentStep.node;
      const idx = parentStep.childIndex;

      const leftSibling = idx > 0 ? parent.children[idx - 1] : null;
      const rightSibling =
        idx < parent.children.length - 1 ? parent.children[idx + 1] : null;

      // 1. Borrow from left internal sibling
      if (leftSibling !== null && leftSibling.keys.length > this.minKeys) {
        const separatorFromParent = parent.keys[idx - 1];
        const movedKeyUp = leftSibling.keys.pop()!;
        const movedChild = leftSibling.children.pop()!;

        node.keys.unshift(separatorFromParent);
        node.children.unshift(movedChild);
        parent.keys[idx - 1] = movedKeyUp;
        return;
      }

      // 2. Borrow from right internal sibling
      if (rightSibling !== null && rightSibling.keys.length > this.minKeys) {
        const separatorFromParent = parent.keys[idx];
        const movedKeyUp = rightSibling.keys.shift()!;
        const movedChild = rightSibling.children.shift()!;

        node.keys.push(separatorFromParent);
        node.children.push(movedChild);
        parent.keys[idx] = movedKeyUp;
        return;
      }

      // 3. Merge with left internal sibling
      if (leftSibling !== null) {
        const separatorFromParent = parent.keys[idx - 1];
        leftSibling.keys.push(separatorFromParent, ...node.keys);
        leftSibling.children.push(...node.children);

        parent.keys.splice(idx - 1, 1);
        parent.children.splice(idx, 1);
        this.nodesById.delete(node.id);
      } else if (rightSibling !== null) {
        // 4. Merge with right internal sibling
        const separatorFromParent = parent.keys[idx];
        node.keys.push(separatorFromParent, ...rightSibling.keys);
        node.children.push(...rightSibling.children);

        parent.keys.splice(idx, 1);
        parent.children.splice(idx + 1, 1);
        this.nodesById.delete(rightSibling.id);
      }
    }
  }
}
