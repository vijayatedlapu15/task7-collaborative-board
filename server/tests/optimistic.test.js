import test from 'node:test';
import assert from 'node:assert/strict';
import {
  addPendingOp,
  mergeObjectsWithPending,
  reconcilePendingAfterSnapshot,
  removePendingOp,
} from '../../client/src/optimistic.js';

test('optimistic create renders immediately and never duplicates once server confirms same UUID', () => {
  const serverMap = new Map();
  const rectObj = {
    id: 'obj-1',
    type: 'rect',
    props: { x: 10, y: 20, w: 100, h: 60, stroke: '#0f172a', fill: '#dbeafe', strokeWidth: 2 },
  };

  const pending = addPendingOp([], {
    clientOpId: 'op-1',
    kind: 'create',
    objectId: 'obj-1',
    pageId: 'page-1',
    object: rectObj,
  });

  // Immediately visible before server responds
  const optimisticView = mergeObjectsWithPending(serverMap, pending);
  assert.equal(optimisticView.size, 1);
  assert.equal(optimisticView.get('obj-1').isOptimistic, true);
  assert.equal(optimisticView.get('obj-1').props.w, 100);

  // Server broadcasts canonical object with same ID BEFORE ack clears pendingOp -> STILL size 1, canonical wins
  const withServer = new Map([['obj-1', { ...rectObj, pageId: 'page-1', createdSeq: 5, deleted: false }]]);
  const mergedBoth = mergeObjectsWithPending(withServer, pending);
  assert.equal(mergedBoth.size, 1);
  assert.equal(mergedBoth.get('obj-1').createdSeq, 5);
  assert.equal(mergedBoth.get('obj-1').isOptimistic, undefined);

  // Removing settled op leaves canonical object cleanly
  const cleared = removePendingOp(pending, 'op-1');
  assert.equal(cleared.length, 0);
  assert.equal(mergeObjectsWithPending(withServer, cleared).size, 1);
});

test('optimistic update, delete, rollback on failure, and snapshot reconciliation behave cleanly', () => {
  const serverMap = new Map([
    [
      'obj-1',
      {
        id: 'obj-1',
        pageId: 'page-1',
        type: 'rect',
        props: { x: 10, y: 20, w: 80, h: 50, stroke: '#0f172a', fill: '#dbeafe', strokeWidth: 2 },
        createdSeq: 2,
        deleted: false,
      },
    ],
  ]);

  let pending = addPendingOp([], {
    clientOpId: 'op-move',
    kind: 'update',
    objectId: 'obj-1',
    patch: { x: 240, y: 180 },
  });
  const movedView = mergeObjectsWithPending(serverMap, pending);
  assert.equal(movedView.get('obj-1').props.x, 240);
  assert.equal(movedView.get('obj-1').props.y, 180);

  // Rejected update rolls back cleanly to server position
  pending = removePendingOp(pending, 'op-move');
  assert.equal(mergeObjectsWithPending(serverMap, pending).get('obj-1').props.x, 10);

  // Optimistic delete hides immediately, rolls back if rejected
  pending = addPendingOp(pending, {
    clientOpId: 'op-del',
    kind: 'delete',
    objectId: 'obj-1',
  });
  assert.equal(mergeObjectsWithPending(serverMap, pending).size, 0);
  pending = removePendingOp(pending, 'op-del');
  assert.equal(mergeObjectsWithPending(serverMap, pending).size, 1);

  // Snapshot reconciliation drops already-persisted create ops without duplicating
  const pendingCreate = addPendingOp([], {
    clientOpId: 'op-c',
    kind: 'create',
    objectId: 'obj-1',
    pageId: 'page-1',
    object: serverMap.get('obj-1'),
  });
  assert.equal(reconcilePendingAfterSnapshot(pendingCreate, [serverMap.get('obj-1')]).length, 0);
});
