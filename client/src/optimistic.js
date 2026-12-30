/**
 * Pure client-side optimistic operation reconciliation helpers.
 * Keeps drawing instantaneous on pointer release without duplicating shapes
 * or weakening server-authoritative persistence, ordering, or Undo/Redo.
 */

export function addPendingOp(pendingOps, op) {
  if (pendingOps.some((existing) => existing.clientOpId === op.clientOpId)) {
    return pendingOps;
  }
  return [...pendingOps, op];
}

export function removePendingOp(pendingOps, clientOpId) {
  if (!clientOpId) return pendingOps;
  const next = pendingOps.filter((op) => op.clientOpId !== clientOpId);
  return next.length === pendingOps.length ? pendingOps : next;
}

export function reconcilePendingAfterSnapshot(pendingOps, snapshotObjects) {
  const serverIds = new Set();
  for (const obj of snapshotObjects || []) {
    if (obj?.id) serverIds.add(obj.id);
  }
  // Drop optimistic creates whose objectId is already present in the authoritative snapshot.
  // Keep in-flight updates/deletes so an active drag/delete ack can settle cleanly.
  const next = pendingOps.filter((op) => {
    if (op.kind === 'create' && serverIds.has(op.objectId)) return false;
    return true;
  });
  return next.length === pendingOps.length ? pendingOps : next;
}

export function mergeObjectsWithPending(serverObjectsMap, pendingOps) {
  if (!pendingOps || pendingOps.length === 0) {
    return serverObjectsMap;
  }

  const merged = new Map(serverObjectsMap);

  for (const op of pendingOps) {
    if (op.kind === 'create') {
      // Never duplicate if the canonical server object with the same UUID is already present.
      if (!merged.has(op.objectId) && op.object) {
        merged.set(op.objectId, {
          ...op.object,
          id: op.objectId,
          pageId: op.pageId,
          deleted: false,
          createdSeq: Number.MAX_SAFE_INTEGER,
          isOptimistic: true,
        });
      }
    } else if (op.kind === 'update') {
      const existing = merged.get(op.objectId);
      if (existing && !existing.deleted && op.patch) {
        merged.set(op.objectId, {
          ...existing,
          props: {
            ...existing.props,
            ...op.patch,
          },
          hasPendingUpdate: true,
        });
      }
    } else if (op.kind === 'delete') {
      merged.delete(op.objectId);
    }
  }

  return merged;
}
