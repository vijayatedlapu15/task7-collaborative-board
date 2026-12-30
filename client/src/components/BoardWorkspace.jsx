import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { io } from 'socket.io-client';
import {
  AlertTriangle,
  ArrowLeft,
  Circle,
  Download,
  Eraser,
  Hand,
  History,
  Link2,
  Minus,
  MousePointer2,
  Pencil,
  Plus,
  Redo2,
  RotateCcw,
  Square,
  Trash2,
  Type,
  Undo2,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react';
import { SOCKET_URL } from '../config.js';
import { generateUuid, getHistoryApi } from '../api.js';
import {
  drawObject,
  drawSelectionBox,
  exportObjectsAsJpeg,
  findTopObjectAt,
  getObjectBounds,
  getResizeHandleAt,
  screenToWorld,
  simplifyStrokePoints,
  worldToScreen,
} from '../canvasMath.js';
import { MiniPreview } from './MiniPreview.jsx';
import { HistoryDrawer } from './HistoryDrawer.jsx';
import {
  addPendingOp,
  mergeObjectsWithPending,
  reconcilePendingAfterSnapshot,
  removePendingOp,
} from '../optimistic.js';

const STROKE_SWATCHES = ['#0f172a', '#2563eb', '#dc2626', '#059669', '#d97706', '#7c3aed'];
const FILL_SWATCHES = ['transparent', '#ffffff', '#dbeafe', '#fee2e2', '#dcfce7', '#fef3c7', '#ede9fe'];
const STROKE_WIDTHS = [2, 4, 8];

export function BoardWorkspace({ session, boardId, onBack, onAuthExpired }) {
  const [board, setBoard] = useState(null);
  const [pages, setPages] = useState([]);
  const [activePageId, setActivePageId] = useState(null);
  const [serverObjectsById, setServerObjectsById] = useState(() => new Map());
  const [pendingOps, setPendingOps] = useState([]);
  const [participants, setParticipants] = useState([]);
  const [historySummary, setHistorySummary] = useState(null);
  const [connStatus, setConnStatus] = useState('connecting'); // connecting | online | offline
  const [loading, setLoading] = useState(true);
  const [fatalError, setFatalError] = useState('');

  // Drawing tools & style state
  const [tool, setTool] = useState('select');
  const [strokeColor, setStrokeColor] = useState('#0f172a');
  const [fillColor, setFillColor] = useState('#dbeafe');
  const [strokeWidth, setStrokeWidth] = useState(2);
  const [selectedId, setSelectedId] = useState(null);
  const [camera, setCamera] = useState({ panX: 0, panY: 0, zoom: 1 });
  const [spacePressed, setSpacePressed] = useState(false);

  // Overlays & panels
  const [textDraft, setTextDraft] = useState(null); // { wx, wy, sx, sy, value }
  const [conflictBanner, setConflictBanner] = useState(null); // { actionId, title, reason, mode }
  const [toast, setToast] = useState('');
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyEvents, setHistoryEvents] = useState([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [remoteCursors, setRemoteCursors] = useState(() => new Map());
  const [remotePreviews, setRemotePreviews] = useState(() => new Map());
  const [localPreview, setLocalPreview] = useState(null);
  const [canvasSize, setCanvasSize] = useState({ width: 800, height: 600 });

  const objectsById = useMemo(
    () => mergeObjectsWithPending(serverObjectsById, pendingOps),
    [serverObjectsById, pendingOps],
  );

  const stageRef = useRef(null);
  const canvasRef = useRef(null);
  const socketRef = useRef(null);
  const lastSeqRef = useRef(0);
  const activePageIdRef = useRef(null);
  const interactionRef = useRef(null);
  const objectsByIdRef = useRef(objectsById);
  const localPreviewRef = useRef(null);
  const cameraRef = useRef(camera);
  const toolRef = useRef(tool);
  const strokeColorRef = useRef(strokeColor);
  const fillColorRef = useRef(fillColor);
  const strokeWidthRef = useRef(strokeWidth);
  const selectedIdRef = useRef(selectedId);
  const lastCursorEmitRef = useRef(0);
  const lastPreviewEmitRef = useRef(0);
  const toastTimerRef = useRef(null);
  const historyOpenRef = useRef(historyOpen);
  const textAreaRef = useRef(null);
  const textDraftRef = useRef(null);
  const textDraftSettledRef = useRef(false);
  const loadedOnceRef = useRef(false);

  objectsByIdRef.current = objectsById;
  cameraRef.current = camera;
  toolRef.current = tool;
  strokeColorRef.current = strokeColor;
  fillColorRef.current = fillColor;
  strokeWidthRef.current = strokeWidth;
  selectedIdRef.current = selectedId;
  activePageIdRef.current = activePageId;
  historyOpenRef.current = historyOpen;
  textDraftRef.current = textDraft;

  const showToast = useCallback((msg) => {
    setToast(msg);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setToast(''), 2600);
  }, []);

  const applyServerObject = useCallback((obj) => {
    if (!obj) return;
    setServerObjectsById((prev) => {
      const next = new Map(prev);
      if (obj.deleted) {
        next.delete(obj.id);
      } else {
        next.set(obj.id, obj);
      }
      return next;
    });
  }, []);

  const updateLocalPreview = useCallback((preview) => {
    localPreviewRef.current = preview;
    setLocalPreview(preview);
  }, []);

  const loadHistory = useCallback(async () => {
    setHistoryLoading(true);
    try {
      const data = await getHistoryApi(session.sessionToken, boardId, 120);
      setHistoryEvents(data.events || []);
    } catch (err) {
      if (err.status === 401) onAuthExpired();
      showToast(err.message || 'Could not load activity history.');
    } finally {
      setHistoryLoading(false);
    }
  }, [session.sessionToken, boardId, onAuthExpired, showToast]);

  const emitWithAck = useCallback((event, payload) => {
    return new Promise((resolve) => {
      const socket = socketRef.current;
      if (!socket || !socket.connected) {
        resolve({ ok: false, error: 'Not connected to the server. Reconnecting…' });
        return;
      }
      socket.emit(event, payload, (ack) => {
        resolve(ack || { ok: false, error: 'No response from server.' });
      });
    });
  }, []);

  // Connect Socket.IO & join board room
  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setFatalError('');
    setConnStatus('connecting');
    lastSeqRef.current = 0;

    const socket = io(SOCKET_URL, {
      auth: { token: session.sessionToken },
      transports: ['websocket', 'polling'],
      reconnection: true,
      reconnectionAttempts: Infinity,
      reconnectionDelay: 600,
      reconnectionDelayMax: 4000,
    });
    socketRef.current = socket;

    function joinCurrentBoard() {
      socket.emit(
        'board:join',
        { boardId, lastSeq: lastSeqRef.current },
        (ack) => {
          if (cancelled) return;
          if (!ack?.ok) {
            if (ack?.status === 404) {
              setFatalError('Board not found. It may have been removed or the URL is invalid.');
            } else if (ack?.status === 401) {
              onAuthExpired();
              return;
            } else {
              setFatalError(ack?.error || 'Failed to join board.');
            }
            setLoading(false);
            return;
          }

          const { snapshot, participants: liveParticipants } = ack;
          setBoard(snapshot.board);
          setPages(snapshot.pages);
          setActivePageId((prevPage) => {
            if (prevPage && snapshot.pages.some((p) => p.id === prevPage)) return prevPage;
            return snapshot.pages[0]?.id || null;
          });
          const map = new Map();
          for (const obj of snapshot.objects) {
            if (!obj.deleted) map.set(obj.id, obj);
          }
          setServerObjectsById(map);
          setPendingOps((prev) => reconcilePendingAfterSnapshot(prev, snapshot.objects));
          lastSeqRef.current = snapshot.board.currentSeq;
          setHistorySummary(snapshot.historySummary);
          setParticipants(liveParticipants || []);
          setConnStatus('online');
          loadedOnceRef.current = true;
          setLoading(false);
        },
      );
    }

    socket.on('connect', () => {
      if (cancelled) return;
      setConnStatus('online');
      joinCurrentBoard();
    });

    socket.on('disconnect', () => {
      if (cancelled) return;
      setConnStatus('offline');
    });

    socket.on('connect_error', (err) => {
      if (cancelled) return;
      if (/unauthorized/i.test(err.message || '')) {
        onAuthExpired();
        return;
      }
      setConnStatus('offline');
      if (!loadedOnceRef.current) {
        setFatalError('Could not connect to the real-time server. Check your connection.');
        setLoading(false);
      }
    });

    socket.on('board:event', ({ boardId: evBoardId, event, object, clientOpId }) => {
      if (evBoardId !== boardId) return;
      if (event?.seq) {
        lastSeqRef.current = Math.max(lastSeqRef.current, event.seq);
      }
      if (object) {
        applyServerObject(object);
        if (object.deleted && selectedIdRef.current === object.id) {
          setSelectedId(null);
        }
        setRemotePreviews((prev) => {
          let changed = false;
          const next = new Map(prev);
          if (next.delete(object.id)) {
            changed = true;
          }
          return changed ? next : prev;
        });
      }
      if (clientOpId) {
        setPendingOps((prev) => removePendingOp(prev, clientOpId));
      }
      if (historyOpenRef.current && event) {
        setHistoryEvents((prev) => [event, ...prev.filter((e) => e.seq !== event.seq)].slice(0, 120));
      }
    });

    socket.on('history:state', ({ boardId: hBoardId, historySummary: nextSummary }) => {
      if (hBoardId !== boardId) return;
      setHistorySummary(nextSummary);
    });

    socket.on('presence:updated', ({ boardId: pBoardId, participants: nextParticipants }) => {
      if (pBoardId !== boardId) return;
      setParticipants(nextParticipants || []);
    });

    socket.on('page:updated', ({ boardId: pBoardId, pages: nextPages, deletedPageId, event }) => {
      if (pBoardId !== boardId) return;
      setPages(nextPages || []);
      if (event?.seq) lastSeqRef.current = Math.max(lastSeqRef.current, event.seq);
      if (deletedPageId && activePageIdRef.current === deletedPageId) {
        setActivePageId(nextPages[0]?.id || null);
        setSelectedId(null);
      }
      if (historyOpenRef.current && event) {
        setHistoryEvents((prev) => [event, ...prev.filter((e) => e.seq !== event.seq)].slice(0, 120));
      }
    });

    socket.on('cursor:update', (cursor) => {
      setRemoteCursors((prev) => {
        const next = new Map(prev);
        next.set(cursor.actorId, { ...cursor, updatedAt: Date.now() });
        return next;
      });
    });

    socket.on('cursor:remove', ({ actorId }) => {
      setRemoteCursors((prev) => {
        const next = new Map(prev);
        next.delete(actorId);
        return next;
      });
      setRemotePreviews((prev) => {
        let changed = false;
        const next = new Map(prev);
        for (const [previewId, rp] of next.entries()) {
          if (rp.actorId === actorId) {
            next.delete(previewId);
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    });

    socket.on('object:preview', (payload) => {
      const previewId = payload?.object?.id;
      if (!previewId) return;
      setRemotePreviews((prev) => {
        const next = new Map(prev);
        next.set(previewId, payload);
        return next;
      });
    });

    socket.on('object:preview:clear', ({ actorId, previewId }) => {
      setRemotePreviews((prev) => {
        let changed = false;
        const next = new Map(prev);
        if (previewId) {
          changed = next.delete(previewId);
        } else {
          for (const [id, rp] of next.entries()) {
            if (rp.actorId === actorId) {
              next.delete(id);
              changed = true;
            }
          }
        }
        return changed ? next : prev;
      });
    });

    return () => {
      cancelled = true;
      socket.emit('board:leave', { boardId });
      socket.disconnect();
      socketRef.current = null;
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, [boardId, session.sessionToken, applyServerObject, onAuthExpired]);

  // Notify presence when active page changes
  useEffect(() => {
    if (activePageId && socketRef.current?.connected) {
      socketRef.current.emit('page:select', { pageId: activePageId });
    }
  }, [activePageId]);

  // Load combined history when drawer opens
  useEffect(() => {
    if (historyOpen) {
      loadHistory();
    }
  }, [historyOpen, loadHistory]);

  // Track canvas container size with ResizeObserver so viewport changes never distort drawings
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const updateSize = () => {
      const rect = el.getBoundingClientRect();
      setCanvasSize({
        width: Math.max(100, Math.round(rect.width)),
        height: Math.max(100, Math.round(rect.height)),
      });
    };
    updateSize();
    const observer = new ResizeObserver(updateSize);
    observer.observe(el);
    return () => observer.disconnect();
  }, [loading]);

  // Objects visible on current page
  const pageObjects = useMemo(() => {
    if (!activePageId) return [];
    const list = [];
    for (const obj of objectsById.values()) {
      if (!obj.deleted && obj.pageId === activePageId) {
        list.push(obj);
      }
    }
    return list.sort((a, b) => a.createdSeq - b.createdSeq);
  }, [objectsById, activePageId]);

  const objectsByPage = useMemo(() => {
    const map = new Map();
    for (const obj of objectsById.values()) {
      if (obj.deleted) continue;
      const arr = map.get(obj.pageId) || [];
      arr.push(obj);
      map.set(obj.pageId, arr);
    }
    for (const arr of map.values()) {
      arr.sort((a, b) => a.createdSeq - b.createdSeq);
    }
    return map;
  }, [objectsById]);

  const selectedObject = selectedId ? objectsById.get(selectedId) || null : null;

  // Render HiDPI canvas
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(canvasSize.width * dpr);
    canvas.height = Math.round(canvasSize.height * dpr);

    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, canvasSize.width, canvasSize.height);

    ctx.save();
    ctx.translate(camera.panX, camera.panY);
    ctx.scale(camera.zoom, camera.zoom);

    const previewingRemoteIds = new Set();
    for (const rp of remotePreviews.values()) {
      if (rp.pageId === activePageId && rp.object?.id) {
        previewingRemoteIds.add(rp.object.id);
      }
    }

    for (const obj of pageObjects) {
      if (localPreview?.id === obj.id) continue;
      if (previewingRemoteIds.has(obj.id)) continue;
      drawObject(ctx, obj);
    }

    for (const rp of remotePreviews.values()) {
      if (rp.pageId === activePageId && rp.object) {
        drawObject(ctx, rp.object, { isPreview: true });
      }
    }

    if (localPreview) {
      drawObject(ctx, localPreview, { isPreview: true });
    }

    const activeSelection = localPreview?.id === selectedId ? localPreview : selectedObject;
    if (activeSelection && activeSelection.pageId === activePageId) {
      drawSelectionBox(ctx, activeSelection, camera.zoom);
    }

    ctx.restore();
  }, [canvasSize, camera, pageObjects, remotePreviews, localPreview, selectedId, selectedObject, activePageId]);

  // Actions: Undo / Redo / Dismiss / Delete / Style updates
  const handleUndo = useCallback(async () => {
    const ack = await emitWithAck('action:undo', { boardId });
    if (ack.status === 'conflict') {
      setConflictBanner({
        actionId: ack.actionId,
        title: ack.title,
        reason: ack.reason,
        mode: 'undo',
      });
    } else if (ack.status === 'applied') {
      setConflictBanner(null);
      showToast(`Undid: ${ack.title}`);
    } else if (ack.status === 'empty') {
      showToast('Nothing to undo.');
    } else if (!ack.ok) {
      showToast(ack.error || 'Undo failed.');
    }
  }, [emitWithAck, boardId, showToast]);

  const handleRedo = useCallback(async () => {
    const ack = await emitWithAck('action:redo', { boardId });
    if (ack.status === 'conflict') {
      setConflictBanner({
        actionId: ack.actionId,
        title: ack.title,
        reason: ack.reason,
        mode: 'redo',
      });
    } else if (ack.status === 'applied') {
      setConflictBanner(null);
      showToast(`Redid: ${ack.title}`);
    } else if (ack.status === 'empty') {
      showToast('Nothing to redo.');
    } else if (!ack.ok) {
      showToast(ack.error || 'Redo failed.');
    }
  }, [emitWithAck, boardId, showToast]);

  const handleDismissConflict = useCallback(async () => {
    if (!conflictBanner?.actionId) return;
    const ack = await emitWithAck('action:dismiss', {
      boardId,
      actionId: conflictBanner.actionId,
    });
    if (ack.ok) {
      setConflictBanner(null);
      showToast(`Dismissed "${ack.title}" from your undo history.`);
    } else {
      showToast(ack.error || 'Could not dismiss conflict.');
    }
  }, [conflictBanner, emitWithAck, boardId, showToast]);

  const submitOptimisticMutation = useCallback(
    async ({ eventName, payload, pendingOp, finalPreview = null, errorMessage }) => {
      setPendingOps((prev) => addPendingOp(prev, pendingOp));
      if (finalPreview) {
        socketRef.current?.emit('object:preview', {
          boardId,
          pageId: pendingOp.pageId || activePageIdRef.current,
          object: finalPreview,
        });
      }

      const ack = await emitWithAck(eventName, payload);
      setPendingOps((prev) => removePendingOp(prev, pendingOp.clientOpId));

      if (ack.ok) {
        if (ack.object) {
          applyServerObject(ack.object);
        }
        if (ack.historySummary) {
          setHistorySummary(ack.historySummary);
        }
      } else {
        if (finalPreview?.id) {
          socketRef.current?.emit('object:preview:clear', { previewId: finalPreview.id });
        }
        showToast(ack.error || errorMessage || 'Action failed.');
      }
      return ack;
    },
    [boardId, emitWithAck, applyServerObject, showToast],
  );

  const handleDeleteSelected = useCallback(async () => {
    if (!selectedId) return;
    const sel = objectsByIdRef.current.get(selectedId);
    if (sel?.isOptimistic) {
      showToast('Saving shape — try again in a moment.');
      return;
    }
    const clientOpId = generateUuid();
    setSelectedId(null);
    await submitOptimisticMutation({
      eventName: 'object:delete',
      payload: {
        boardId,
        clientOpId,
        objectId: selectedId,
      },
      pendingOp: {
        clientOpId,
        kind: 'delete',
        objectId: selectedId,
      },
      errorMessage: 'Could not delete object.',
    });
  }, [selectedId, submitOptimisticMutation, boardId, showToast]);

  const applyStyleToSelected = useCallback(
    async (patch) => {
      const sel = selectedIdRef.current ? objectsByIdRef.current.get(selectedIdRef.current) : null;
      if (!sel) return;
      if (sel.isOptimistic) {
        showToast('Saving shape — try again in a moment.');
        return;
      }
      const validPatch = {};
      if (sel.type === 'text') {
        if (patch.stroke) validPatch.fill = patch.stroke;
      } else if (sel.type === 'stroke') {
        if (patch.stroke) validPatch.stroke = patch.stroke;
        if (patch.strokeWidth) validPatch.strokeWidth = patch.strokeWidth;
      } else {
        if (patch.stroke) validPatch.stroke = patch.stroke;
        if (patch.fill) validPatch.fill = patch.fill;
        if (patch.strokeWidth) validPatch.strokeWidth = patch.strokeWidth;
      }
      if (Object.keys(validPatch).length === 0) return;
      const clientOpId = generateUuid();
      await submitOptimisticMutation({
        eventName: 'object:update',
        payload: {
          boardId,
          clientOpId,
          objectId: sel.id,
          patch: validPatch,
        },
        pendingOp: {
          clientOpId,
          kind: 'update',
          objectId: sel.id,
          pageId: sel.pageId,
          patch: validPatch,
        },
        finalPreview: {
          id: sel.id,
          type: sel.type,
          props: { ...sel.props, ...validPatch },
        },
        errorMessage: 'Could not update style.',
      });
    },
    [submitOptimisticMutation, boardId, showToast],
  );

  // Keyboard shortcuts
  useEffect(() => {
    function onKeyDown(e) {
      const tag = e.target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;

      if (e.code === 'Space') {
        e.preventDefault();
        setSpacePressed(true);
        return;
      }

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) handleRedo();
        else handleUndo();
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        handleRedo();
        return;
      }
      if (e.key === 'Delete' || e.key === 'Backspace') {
        if (selectedIdRef.current) {
          e.preventDefault();
          handleDeleteSelected();
        }
        return;
      }
      if (e.key === 'Escape') {
        setTextDraft(null);
        setSelectedId(null);
        return;
      }
      const key = e.key.toLowerCase();
      if (!e.metaKey && !e.ctrlKey && !e.altKey) {
        if (key === 'v') setTool('select');
        else if (key === 'h') setTool('hand');
        else if (key === 'r') setTool('rect');
        else if (key === 'c') setTool('circle');
        else if (key === 'p') setTool('stroke');
        else if (key === 't') setTool('text');
        else if (key === 'e') setTool('eraser');
      }
    }
    function onKeyUp(e) {
      if (e.code === 'Space') setSpacePressed(false);
    }
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, [handleUndo, handleRedo, handleDeleteSelected]);

  // Focus text editor reliably on the frame after pointerdown completes
  useEffect(() => {
    if (!textDraft) return;
    textDraftSettledRef.current = false;
    const rafId = window.requestAnimationFrame(() => {
      const el = textAreaRef.current;
      if (el) {
        el.focus();
        const len = el.value.length;
        el.setSelectionRange(len, len);
      }
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [textDraft?.id]);

  function getPointerCoords(e) {
    const rect = canvasRef.current.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    const world = screenToWorld(sx, sy, cameraRef.current);
    return { sx, sy, wx: world.x, wy: world.y };
  }

  function emitPreviewThrottled(previewObj) {
    const now = Date.now();
    if (now - lastPreviewEmitRef.current < 40) return;
    lastPreviewEmitRef.current = now;
    socketRef.current?.emit('object:preview', {
      boardId,
      pageId: activePageIdRef.current,
      object: previewObj,
    });
  }

  function clearRemotePreview(previewId = null) {
    socketRef.current?.emit('object:preview:clear', { previewId });
  }

  function openTextDraft(draft) {
    textDraftSettledRef.current = false;
    const next = { ...draft, id: generateUuid() };
    textDraftRef.current = next;
    setTextDraft(next);
  }

  function cancelTextDraft() {
    if (textDraftSettledRef.current || !textDraftRef.current) return;
    textDraftSettledRef.current = true;
    textDraftRef.current = null;
    setTextDraft(null);
  }

  async function commitTextDraft() {
    if (textDraftSettledRef.current) return;
    const draft = textDraftRef.current;
    if (!draft) return;
    textDraftSettledRef.current = true;
    textDraftRef.current = null;
    setTextDraft(null);

    const trimmed = draft.value.trim();
    if (!trimmed) return;

    if (draft.editingObjectId) {
      if (trimmed === draft.originalText) return;
      const clientOpId = generateUuid();
      await submitOptimisticMutation({
        eventName: 'object:update',
        payload: {
          boardId,
          clientOpId,
          objectId: draft.editingObjectId,
          patch: { text: trimmed },
          title: 'Edit text',
        },
        pendingOp: {
          clientOpId,
          kind: 'update',
          objectId: draft.editingObjectId,
          pageId: draft.pageId,
          patch: { text: trimmed },
        },
        finalPreview: {
          id: draft.editingObjectId,
          type: 'text',
          props: { ...draft.originalProps, text: trimmed },
        },
        errorMessage: 'Could not update text.',
      });
      return;
    }

    const pageId = draft.pageId || activePageIdRef.current;
    const objectId = generateUuid();
    const clientOpId = generateUuid();
    const props = {
      x: Math.round(draft.wx),
      y: Math.round(draft.wy),
      text: trimmed,
      fill: strokeColorRef.current,
      fontSize: 22,
    };
    await submitOptimisticMutation({
      eventName: 'object:create',
      payload: {
        boardId,
        pageId,
        clientOpId,
        objectId,
        type: 'text',
        props,
      },
      pendingOp: {
        clientOpId,
        kind: 'create',
        objectId,
        pageId,
        object: { id: objectId, type: 'text', props },
      },
      finalPreview: { id: objectId, type: 'text', props },
      errorMessage: 'Could not add text.',
    });
  }

  function handleDoubleClick(e) {
    if (!activePageId || toolRef.current !== 'select') return;
    const { wx, wy } = getPointerCoords(e);
    const hit = findTopObjectAt(pageObjects, wx, wy, 10 / cameraRef.current.zoom);
    if (!hit || hit.type !== 'text') return;
    if (hit.isOptimistic) {
      showToast('Saving text — try again in a moment.');
      return;
    }
    const screen = worldToScreen(hit.props.x, hit.props.y, cameraRef.current);
    setSelectedId(hit.id);
    openTextDraft({
      wx: hit.props.x,
      wy: hit.props.y,
      sx: screen.x,
      sy: screen.y,
      value: hit.props.text,
      pageId: hit.pageId,
      editingObjectId: hit.id,
      originalText: hit.props.text,
      originalProps: { ...hit.props },
    });
  }

  function handlePointerDown(e) {
    if (!activePageId) return;
    if (textDraftRef.current) {
      // Allow clicking outside the inline text editor to commit cleanly.
      e.preventDefault();
      commitTextDraft();
      return;
    }
    if (e.button === 1 || toolRef.current === 'hand' || spacePressed) {
      canvasRef.current.setPointerCapture(e.pointerId);
      interactionRef.current = {
        mode: 'pan',
        startX: e.clientX,
        startY: e.clientY,
        originPanX: cameraRef.current.panX,
        originPanY: cameraRef.current.panY,
      };
      return;
    }

    if (e.button !== 0) return;
    const { sx, sy, wx, wy } = getPointerCoords(e);
    const activeTool = toolRef.current;

    if (activeTool === 'text') {
      // Prevent default canvas pointer/mouse focus transfer so the newly mounted
      // textarea keeps focus instead of immediately blurring and closing.
      e.preventDefault();
      openTextDraft({
        wx,
        wy,
        sx,
        sy,
        value: '',
        pageId: activePageIdRef.current,
        editingObjectId: null,
      });
      return;
    }

    canvasRef.current.setPointerCapture(e.pointerId);

    if (activeTool === 'eraser') {
      interactionRef.current = { mode: 'erase', erasedIds: new Set() };
      const target = findTopObjectAt(pageObjects, wx, wy, 10 / cameraRef.current.zoom);
      if (target && !target.isOptimistic) {
        interactionRef.current.erasedIds.add(target.id);
        const clientOpId = generateUuid();
        submitOptimisticMutation({
          eventName: 'object:delete',
          payload: {
            boardId,
            clientOpId,
            objectId: target.id,
            title: `Erase ${target.type === 'rect' ? 'rectangle' : target.type}`,
          },
          pendingOp: {
            clientOpId,
            kind: 'delete',
            objectId: target.id,
          },
          errorMessage: 'Could not erase shape.',
        });
      }
      return;
    }

    if (activeTool === 'select') {
      const currentSelected = selectedIdRef.current
        ? objectsByIdRef.current.get(selectedIdRef.current)
        : null;
      if (currentSelected && currentSelected.pageId === activePageId && !currentSelected.isOptimistic) {
        const handle = getResizeHandleAt(
          currentSelected,
          wx,
          wy,
          12 / cameraRef.current.zoom,
        );
        if (handle) {
          interactionRef.current = {
            mode: 'resize',
            handle,
            object: currentSelected,
            startWx: wx,
            startWy: wy,
            origProps: { ...currentSelected.props },
          };
          return;
        }
      }

      const hit = findTopObjectAt(pageObjects, wx, wy, 10 / cameraRef.current.zoom);
      if (hit) {
        setSelectedId(hit.id);
        if (hit.isOptimistic) {
          interactionRef.current = null;
          showToast('Saving shape…');
          return;
        }
        interactionRef.current = {
          mode: 'move',
          object: hit,
          startWx: wx,
          startWy: wy,
          origProps: { ...hit.props },
          moved: false,
        };
      } else {
        setSelectedId(null);
        interactionRef.current = null;
      }
      return;
    }

    if (activeTool === 'rect') {
      interactionRef.current = {
        mode: 'draw-rect',
        tempId: generateUuid(),
        startWx: wx,
        startWy: wy,
      };
    } else if (activeTool === 'circle') {
      interactionRef.current = {
        mode: 'draw-circle',
        tempId: generateUuid(),
        startWx: wx,
        startWy: wy,
      };
    } else if (activeTool === 'stroke') {
      const points = [{ x: Math.round(wx * 10) / 10, y: Math.round(wy * 10) / 10 }];
      interactionRef.current = {
        mode: 'draw-stroke',
        tempId: generateUuid(),
        points,
      };
    }
  }

  function handlePointerMove(e) {
    const { wx, wy } = getPointerCoords(e);

    // Emit live collaborator cursor (throttled)
    const now = Date.now();
    if (activePageIdRef.current && now - lastCursorEmitRef.current > 50) {
      lastCursorEmitRef.current = now;
      socketRef.current?.emit('cursor:move', {
        pageId: activePageIdRef.current,
        x: Math.round(wx),
        y: Math.round(wy),
      });
    }

    const inter = interactionRef.current;
    if (!inter) return;

    if (inter.mode === 'pan') {
      setCamera((prev) => ({
        ...prev,
        panX: inter.originPanX + (e.clientX - inter.startX),
        panY: inter.originPanY + (e.clientY - inter.startY),
      }));
      return;
    }

    if (inter.mode === 'erase') {
      const target = findTopObjectAt(pageObjects, wx, wy, 10 / cameraRef.current.zoom);
      if (target && !target.isOptimistic && !inter.erasedIds.has(target.id)) {
        inter.erasedIds.add(target.id);
        const clientOpId = generateUuid();
        submitOptimisticMutation({
          eventName: 'object:delete',
          payload: {
            boardId,
            clientOpId,
            objectId: target.id,
            title: `Erase ${target.type === 'rect' ? 'rectangle' : target.type}`,
          },
          pendingOp: {
            clientOpId,
            kind: 'delete',
            objectId: target.id,
          },
          errorMessage: 'Could not erase shape.',
        });
      }
      return;
    }

    if (inter.mode === 'draw-rect') {
      const x = Math.min(inter.startWx, wx);
      const y = Math.min(inter.startWy, wy);
      const w = Math.abs(wx - inter.startWx);
      const h = Math.abs(wy - inter.startWy);
      const preview = {
        id: inter.tempId,
        type: 'rect',
        props: {
          x: Math.round(x),
          y: Math.round(y),
          w: Math.max(1, Math.round(w)),
          h: Math.max(1, Math.round(h)),
          stroke: strokeColorRef.current,
          fill: fillColorRef.current,
          strokeWidth: strokeWidthRef.current,
        },
      };
      updateLocalPreview(preview);
      emitPreviewThrottled(preview);
      return;
    }

    if (inter.mode === 'draw-circle') {
      const r = Math.max(1, Math.round(Math.hypot(wx - inter.startWx, wy - inter.startWy)));
      const preview = {
        id: inter.tempId,
        type: 'circle',
        props: {
          x: Math.round(inter.startWx),
          y: Math.round(inter.startWy),
          r,
          stroke: strokeColorRef.current,
          fill: fillColorRef.current,
          strokeWidth: strokeWidthRef.current,
        },
      };
      updateLocalPreview(preview);
      emitPreviewThrottled(preview);
      return;
    }

    if (inter.mode === 'draw-stroke') {
      inter.points.push({ x: Math.round(wx * 10) / 10, y: Math.round(wy * 10) / 10 });
      const preview = {
        id: inter.tempId,
        type: 'stroke',
        props: {
          points: simplifyStrokePoints(inter.points, 2, 1200),
          stroke: strokeColorRef.current,
          strokeWidth: strokeWidthRef.current,
          offsetX: 0,
          offsetY: 0,
        },
      };
      updateLocalPreview(preview);
      emitPreviewThrottled(preview);
      return;
    }

    if (inter.mode === 'move') {
      const dx = Math.round(wx - inter.startWx);
      const dy = Math.round(wy - inter.startWy);
      if (Math.abs(dx) < 2 && Math.abs(dy) < 2 && !inter.moved) return;
      inter.moved = true;
      const nextProps = { ...inter.origProps };
      if (inter.object.type === 'stroke') {
        nextProps.offsetX = (inter.origProps.offsetX || 0) + dx;
        nextProps.offsetY = (inter.origProps.offsetY || 0) + dy;
      } else {
        nextProps.x = inter.origProps.x + dx;
        nextProps.y = inter.origProps.y + dy;
      }
      const preview = { ...inter.object, props: nextProps };
      inter.lastProps = nextProps;
      updateLocalPreview(preview);
      emitPreviewThrottled({ id: preview.id, type: preview.type, props: preview.props });
      return;
    }

    if (inter.mode === 'resize') {
      const orig = inter.origProps;
      const nextProps = { ...orig };
      if (inter.object.type === 'rect') {
        const right = orig.x + orig.w;
        const bottom = orig.y + orig.h;
        let x1 = orig.x;
        let y1 = orig.y;
        let x2 = right;
        let y2 = bottom;
        if (inter.handle.includes('w')) x1 = wx;
        if (inter.handle.includes('e')) x2 = wx;
        if (inter.handle.includes('n')) y1 = wy;
        if (inter.handle.includes('s')) y2 = wy;
        nextProps.x = Math.round(Math.min(x1, x2));
        nextProps.y = Math.round(Math.min(y1, y2));
        nextProps.w = Math.max(8, Math.round(Math.abs(x2 - x1)));
        nextProps.h = Math.max(8, Math.round(Math.abs(y2 - y1)));
      } else if (inter.object.type === 'circle') {
        const dist = Math.hypot(wx - orig.x, wy - orig.y);
        nextProps.r = Math.max(6, Math.round(dist));
      }
      const preview = { ...inter.object, props: nextProps };
      inter.lastProps = nextProps;
      updateLocalPreview(preview);
      emitPreviewThrottled({ id: preview.id, type: preview.type, props: preview.props });
    }
  }

  async function handlePointerUp() {
    const inter = interactionRef.current;
    interactionRef.current = null;
    if (!inter) return;

    const previewSnapshot = localPreviewRef.current;
    updateLocalPreview(null);

    if (inter.mode === 'draw-rect') {
      if (!previewSnapshot || previewSnapshot.props.w < 6 || previewSnapshot.props.h < 6) {
        clearRemotePreview(inter.tempId);
        return;
      }
      const pageId = activePageIdRef.current;
      const clientOpId = generateUuid();
      await submitOptimisticMutation({
        eventName: 'object:create',
        payload: {
          boardId,
          pageId,
          clientOpId,
          objectId: inter.tempId,
          type: 'rect',
          props: previewSnapshot.props,
        },
        pendingOp: {
          clientOpId,
          kind: 'create',
          objectId: inter.tempId,
          pageId,
          object: { id: inter.tempId, type: 'rect', props: previewSnapshot.props },
        },
        finalPreview: { id: inter.tempId, type: 'rect', props: previewSnapshot.props },
        errorMessage: 'Could not add rectangle.',
      });
      return;
    }

    if (inter.mode === 'draw-circle') {
      if (!previewSnapshot || previewSnapshot.props.r < 5) {
        clearRemotePreview(inter.tempId);
        return;
      }
      const pageId = activePageIdRef.current;
      const clientOpId = generateUuid();
      await submitOptimisticMutation({
        eventName: 'object:create',
        payload: {
          boardId,
          pageId,
          clientOpId,
          objectId: inter.tempId,
          type: 'circle',
          props: previewSnapshot.props,
        },
        pendingOp: {
          clientOpId,
          kind: 'create',
          objectId: inter.tempId,
          pageId,
          object: { id: inter.tempId, type: 'circle', props: previewSnapshot.props },
        },
        finalPreview: { id: inter.tempId, type: 'circle', props: previewSnapshot.props },
        errorMessage: 'Could not add circle.',
      });
      return;
    }

    if (inter.mode === 'draw-stroke') {
      const simplified = simplifyStrokePoints(inter.points, 2, 1200);
      if (simplified.length < 2) {
        clearRemotePreview(inter.tempId);
        return;
      }
      const pageId = activePageIdRef.current;
      const clientOpId = generateUuid();
      const props = {
        points: simplified,
        stroke: strokeColorRef.current,
        strokeWidth: strokeWidthRef.current,
        offsetX: 0,
        offsetY: 0,
      };
      await submitOptimisticMutation({
        eventName: 'object:create',
        payload: {
          boardId,
          pageId,
          clientOpId,
          objectId: inter.tempId,
          type: 'stroke',
          props,
        },
        pendingOp: {
          clientOpId,
          kind: 'create',
          objectId: inter.tempId,
          pageId,
          object: { id: inter.tempId, type: 'stroke', props },
        },
        finalPreview: { id: inter.tempId, type: 'stroke', props },
        errorMessage: 'Could not save stroke.',
      });
      return;
    }

    if (inter.mode === 'move' && inter.moved && inter.lastProps) {
      const patch =
        inter.object.type === 'stroke'
          ? { offsetX: inter.lastProps.offsetX, offsetY: inter.lastProps.offsetY }
          : { x: inter.lastProps.x, y: inter.lastProps.y };
      const clientOpId = generateUuid();
      await submitOptimisticMutation({
        eventName: 'object:update',
        payload: {
          boardId,
          clientOpId,
          objectId: inter.object.id,
          patch,
        },
        pendingOp: {
          clientOpId,
          kind: 'update',
          objectId: inter.object.id,
          patch,
        },
        finalPreview: {
          id: inter.object.id,
          type: inter.object.type,
          props: inter.lastProps,
        },
        errorMessage: 'Could not move shape.',
      });
      return;
    }

    if (inter.mode === 'resize' && inter.lastProps) {
      const patch =
        inter.object.type === 'circle'
          ? { r: inter.lastProps.r }
          : {
              x: inter.lastProps.x,
              y: inter.lastProps.y,
              w: inter.lastProps.w,
              h: inter.lastProps.h,
            };
      const clientOpId = generateUuid();
      await submitOptimisticMutation({
        eventName: 'object:update',
        payload: {
          boardId,
          clientOpId,
          objectId: inter.object.id,
          patch,
        },
        pendingOp: {
          clientOpId,
          kind: 'update',
          objectId: inter.object.id,
          patch,
        },
        finalPreview: {
          id: inter.object.id,
          type: inter.object.type,
          props: inter.lastProps,
        },
        errorMessage: 'Could not resize shape.',
      });
    } else {
      clearRemotePreview();
    }
  }

  function handleWheel(e) {
    e.preventDefault();
    const rect = canvasRef.current.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    const factor = e.deltaY < 0 ? 1.1 : 0.9;
    setCamera((prev) => {
      const nextZoom = Math.min(3, Math.max(0.25, prev.zoom * factor));
      const wx = (sx - prev.panX) / prev.zoom;
      const wy = (sy - prev.panY) / prev.zoom;
      return {
        zoom: nextZoom,
        panX: sx - wx * nextZoom,
        panY: sy - wy * nextZoom,
      };
    });
  }

  function adjustZoom(delta) {
    setCamera((prev) => {
      const nextZoom = Math.min(3, Math.max(0.25, Math.round((prev.zoom + delta) * 100) / 100));
      const cx = canvasSize.width / 2;
      const cy = canvasSize.height / 2;
      const wx = (cx - prev.panX) / prev.zoom;
      const wy = (cy - prev.panY) / prev.zoom;
      return {
        zoom: nextZoom,
        panX: cx - wx * nextZoom,
        panY: cy - wy * nextZoom,
      };
    });
  }

  function resetView() {
    if (pageObjects.length === 0) {
      setCamera({ panX: 0, panY: 0, zoom: 1 });
      return;
    }
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const obj of pageObjects) {
      const b = getObjectBounds(obj);
      minX = Math.min(minX, b.x);
      minY = Math.min(minY, b.y);
      maxX = Math.max(maxX, b.x + b.w);
      maxY = Math.max(maxY, b.y + b.h);
    }
    const bw = Math.max(200, maxX - minX + 120);
    const bh = Math.max(160, maxY - minY + 120);
    const zoom = Math.min(1.5, Math.max(0.3, Math.min(canvasSize.width / bw, canvasSize.height / bh)));
    const panX = canvasSize.width / 2 - ((minX + maxX) / 2) * zoom;
    const panY = canvasSize.height / 2 - ((minY + maxY) / 2) * zoom;
    setCamera({ panX, panY, zoom });
  }

  async function handleAddPage() {
    const ack = await emitWithAck('page:create', { boardId });
    if (ack.ok && ack.page) {
      setPages(ack.pages);
      setActivePageId(ack.page.id);
      setSelectedId(null);
      showToast(`Added ${ack.page.title}`);
    } else {
      showToast(ack.error || 'Could not add page.');
    }
  }

  async function handleDeletePage(page) {
    if (pages.length <= 1) return;
    if (!window.confirm(`Remove "${page.title}" from this board?`)) return;
    const ack = await emitWithAck('page:delete', { boardId, pageId: page.id });
    if (ack.ok) {
      setPages(ack.pages);
      if (activePageId === page.id) {
        setActivePageId(ack.pages[0]?.id || null);
      }
      showToast(`Removed ${page.title}`);
    } else {
      showToast(ack.error || 'Could not remove page.');
    }
  }

  function handleExportJpeg() {
    const currentPage = pages.find((p) => p.id === activePageId);
    const safeBoard = (board?.title || 'board').toLowerCase().replace(/[^a-z0-9]+/g, '-');
    const safePage = (currentPage?.title || 'page').toLowerCase().replace(/[^a-z0-9]+/g, '-');
    exportObjectsAsJpeg(pageObjects, `${safeBoard}-${safePage}.jpg`);
    showToast('Exported current page as JPEG.');
  }

  async function handleCopyLink() {
    try {
      await navigator.clipboard.writeText(window.location.href);
      showToast('Board link copied — share it to collaborate!');
    } catch {
      showToast('Copy the URL from your browser address bar.');
    }
  }

  const cursorStyle =
    spacePressed || tool === 'hand'
      ? 'grab'
      : tool === 'select'
        ? 'default'
        : tool === 'text'
          ? 'text'
          : tool === 'eraser'
            ? 'cell'
            : 'crosshair';

  if (loading) {
    return (
      <div className="fullscreen-center">
        <div style={{ textAlign: 'center' }}>
          <div className="spinner" style={{ margin: '0 auto 12px' }} />
          <p style={{ margin: 0, color: '#475569' }}>Joining board…</p>
        </div>
      </div>
    );
  }

  if (fatalError) {
    return (
      <div className="fullscreen-center">
        <div className="entry-card" style={{ textAlign: 'center' }}>
          <AlertTriangle size={34} style={{ color: '#dc2626', marginBottom: 10 }} />
          <h1 style={{ fontSize: '1.25rem' }}>Unable to open board</h1>
          <p className="entry-subtitle">{fatalError}</p>
          <button type="button" className="btn btn-primary" onClick={onBack}>
            <ArrowLeft size={16} />
            Back to Boards
          </button>
        </div>
      </div>
    );
  }

  const nextUndo = historySummary?.nextUndo;
  const nextRedo = historySummary?.nextRedo;
  const visibleCursors = Array.from(remoteCursors.values()).filter(
    (c) => c.pageId === activePageId && Date.now() - c.updatedAt < 10_000,
  );

  return (
    <div className="workspace">
      {/* Top Bar */}
      <header className="ws-header">
        <div className="ws-header-left">
          <button
            type="button"
            className="btn btn-ghost btn-icon"
            onClick={onBack}
            aria-label="Back to boards"
            title="Back to boards"
          >
            <ArrowLeft size={17} />
          </button>
          <span className="ws-board-title" title={board?.title}>
            {board?.title}
          </span>
          <span
            className={`conn-pill ${
              connStatus === 'online'
                ? 'conn-online'
                : connStatus === 'connecting'
                  ? 'conn-connecting'
                  : 'conn-offline'
            }`}
            aria-live="polite"
          >
            {connStatus === 'online' ? <Wifi size={12} /> : <WifiOff size={12} />}
            <span className="btn-text-hide-sm">
              {connStatus === 'online' ? 'Live' : connStatus === 'connecting' ? 'Syncing' : 'Offline'}
            </span>
          </span>
        </div>

        <div className="ws-header-center">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={handleUndo}
            disabled={!historySummary?.canUndo}
            title={
              nextUndo
                ? nextUndo.hasConflict
                  ? `Conflict: ${nextUndo.conflictReason}`
                  : `Undo: ${nextUndo.title} (Ctrl+Z)`
                : 'Nothing to undo'
            }
            aria-label={nextUndo ? `Undo ${nextUndo.title}` : 'Undo'}
          >
            <Undo2 size={15} />
            {nextUndo?.hasConflict && <span className="conflict-dot" aria-hidden="true" />}
            <span className="history-btn-label">
              {nextUndo ? nextUndo.title : 'Undo'}
            </span>
          </button>

          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={handleRedo}
            disabled={!historySummary?.canRedo}
            title={
              nextRedo
                ? nextRedo.hasConflict
                  ? `Conflict: ${nextRedo.conflictReason}`
                  : `Redo: ${nextRedo.title} (Ctrl+Shift+Z)`
                : 'Nothing to redo'
            }
            aria-label={nextRedo ? `Redo ${nextRedo.title}` : 'Redo'}
          >
            <Redo2 size={15} />
            {nextRedo?.hasConflict && <span className="conflict-dot" aria-hidden="true" />}
            <span className="history-btn-label">
              {nextRedo ? nextRedo.title : 'Redo'}
            </span>
          </button>
        </div>

        <div className="ws-header-right">
          <div className="presence-row" aria-label="Online participants">
            {participants.slice(0, 5).map((p) => (
              <span
                key={p.actorId}
                className="presence-avatar"
                style={{ backgroundColor: p.color }}
                title={`${p.nickname}${p.actorId === session.sessionId ? ' (You)' : ''} • #${p.actorId.slice(0, 6)}`}
              >
                {p.nickname.charAt(0).toUpperCase()}
              </span>
            ))}
            {participants.length > 0 && (
              <span className="presence-count-chip">
                {participants.length} online
              </span>
            )}
          </div>

          <button
            type="button"
            className="btn btn-ghost btn-icon"
            onClick={handleCopyLink}
            aria-label="Copy board link"
            title="Copy shareable board link"
          >
            <Link2 size={16} />
          </button>

          <button
            type="button"
            className="btn btn-ghost btn-icon"
            onClick={handleExportJpeg}
            aria-label="Export page as JPEG"
            title="Export current page as JPEG"
          >
            <Download size={16} />
          </button>

          <button
            type="button"
            className={`btn btn-sm ${historyOpen ? 'btn-primary' : 'btn-secondary'}`}
            onClick={() => setHistoryOpen((v) => !v)}
            aria-label="Toggle combined activity history"
          >
            <History size={15} />
            <span className="btn-text-hide-sm">History</span>
          </button>
        </div>
      </header>

      {/* Main Canvas + Drawers */}
      <div className="ws-body">
        <div
          className="canvas-stage"
          ref={stageRef}
          style={{ cursor: cursorStyle }}
        >
          <canvas
            ref={canvasRef}
            className="canvas-el"
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerUp}
            onDoubleClick={handleDoubleClick}
            onMouseDown={(e) => {
              if (toolRef.current === 'text') e.preventDefault();
            }}
            onWheel={handleWheel}
          />

          {/* Remote live cursors */}
          {visibleCursors.map((c) => {
            const screen = worldToScreen(c.x, c.y, camera);
            return (
              <div
                key={c.actorId}
                className="remote-cursor"
                style={{ left: screen.x, top: screen.y }}
                aria-hidden="true"
              >
                <svg width="16" height="16" viewBox="0 0 16 16" fill="none">
                  <path
                    d="M2 2L13 6.5L7.5 8.5L5.5 14L2 2Z"
                    fill={c.color}
                    stroke="#fff"
                    strokeWidth="1.2"
                  />
                </svg>
                <span className="remote-cursor-tag" style={{ backgroundColor: c.color }}>
                  {c.nickname}
                </span>
              </div>
            );
          })}

          {/* Inline Text Tool Input */}
          {textDraft && (
            <textarea
              key={textDraft.id}
              ref={textAreaRef}
              className="inline-text-editor"
              rows={2}
              maxLength={500}
              placeholder="Type text… (Enter to place, Esc to cancel)"
              aria-label={textDraft.editingObjectId ? 'Edit text' : 'New text'}
              value={textDraft.value}
              style={{
                left: Math.max(8, Math.min(textDraft.sx, Math.max(8, canvasSize.width - 190))),
                top: Math.max(8, Math.min(textDraft.sy, Math.max(8, canvasSize.height - 96))),
                color: textDraft.editingObjectId ? textDraft.originalProps?.fill || strokeColor : strokeColor,
                fontSize: `${Math.max(14, Math.min(28, (textDraft.originalProps?.fontSize || 22) * camera.zoom))}px`,
              }}
              onPointerDown={(e) => e.stopPropagation()}
              onMouseDown={(e) => e.stopPropagation()}
              onChange={(e) => {
                const value = e.target.value;
                setTextDraft((prev) => {
                  if (!prev) return prev;
                  const next = { ...prev, value };
                  textDraftRef.current = next;
                  return next;
                });
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  e.stopPropagation();
                  commitTextDraft();
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  e.stopPropagation();
                  cancelTextDraft();
                }
              }}
              onBlur={commitTextDraft}
            />
          )}

          {/* Tool Rail */}
          <div className="tool-rail" role="toolbar" aria-label="Drawing tools">
            <div className="tool-group">
              {[
                { id: 'select', label: 'Select & Move (V)', Icon: MousePointer2 },
                { id: 'hand', label: 'Pan Canvas (H / Space)', Icon: Hand },
                { id: 'rect', label: 'Rectangle (R)', Icon: Square },
                { id: 'circle', label: 'Circle (C)', Icon: Circle },
                { id: 'stroke', label: 'Freehand Pen (P)', Icon: Pencil },
                { id: 'text', label: 'Text (T)', Icon: Type },
                { id: 'eraser', label: 'Eraser (E)', Icon: Eraser },
              ].map(({ id, label, Icon }) => (
                <button
                  key={id}
                  type="button"
                  className={`tool-btn ${tool === id ? 'active' : ''}`}
                  onClick={() => setTool(id)}
                  title={label}
                  aria-label={label}
                  aria-pressed={tool === id}
                >
                  <Icon size={18} />
                </button>
              ))}
            </div>
            {selectedId && (
              <>
                <div className="tool-divider" />
                <button
                  type="button"
                  className="tool-btn"
                  onClick={handleDeleteSelected}
                  title="Delete selected (Del)"
                  aria-label="Delete selected shape"
                  style={{ color: '#dc2626' }}
                >
                  <Trash2 size={18} />
                </button>
              </>
            )}
          </div>

          {/* Style Controls */}
          <div className="style-bar" aria-label="Stroke and fill controls">
            <div className="style-section">
              <span className="style-label">Stroke</span>
              {STROKE_SWATCHES.map((hex) => (
                <button
                  key={hex}
                  type="button"
                  className={`swatch ${strokeColor === hex ? 'active' : ''}`}
                  style={{ backgroundColor: hex }}
                  aria-label={`Stroke color ${hex}`}
                  onClick={() => {
                    setStrokeColor(hex);
                    applyStyleToSelected({ stroke: hex });
                  }}
                />
              ))}
              <input
                type="color"
                className="color-input"
                aria-label="Custom stroke color"
                value={strokeColor}
                onChange={(e) => {
                  setStrokeColor(e.target.value);
                  applyStyleToSelected({ stroke: e.target.value });
                }}
              />
            </div>

            <div className="style-section">
              <span className="style-label">Fill</span>
              {FILL_SWATCHES.map((hex) => (
                <button
                  key={hex}
                  type="button"
                  className={`swatch ${hex === 'transparent' ? 'swatch-transparent' : ''} ${
                    fillColor === hex ? 'active' : ''
                  }`}
                  style={hex === 'transparent' ? undefined : { backgroundColor: hex }}
                  aria-label={`Fill color ${hex}`}
                  onClick={() => {
                    setFillColor(hex);
                    applyStyleToSelected({ fill: hex });
                  }}
                />
              ))}
            </div>

            <div className="style-section">
              <span className="style-label">Size</span>
              {STROKE_WIDTHS.map((w) => (
                <button
                  key={w}
                  type="button"
                  className={`width-btn ${strokeWidth === w ? 'active' : ''}`}
                  aria-label={`Stroke width ${w}px`}
                  onClick={() => {
                    setStrokeWidth(w);
                    applyStyleToSelected({ strokeWidth: w });
                  }}
                >
                  {w}
                </button>
              ))}
            </div>
          </div>

          {/* Conflict Banner (Strict Undo/Redo UX) */}
          {conflictBanner && (
            <div className="conflict-banner" role="alert">
              <div className="conflict-banner-top">
                <AlertTriangle size={18} style={{ flexShrink: 0, marginTop: 2 }} />
                <div>
                  <strong>{conflictBanner.mode === 'redo' ? 'Redo' : 'Undo'} blocked to protect newer changes</strong>
                  <div style={{ marginTop: 2 }}>{conflictBanner.reason}</div>
                  <div style={{ fontSize: '0.78rem', marginTop: 4, opacity: 0.9 }}>
                    Your board was left unchanged. You can ask your collaborator to undo their change, make a new edit, or explicitly dismiss this history item.
                  </div>
                </div>
              </div>
              <div className="conflict-banner-actions">
                <button
                  type="button"
                  className="btn btn-warning btn-sm"
                  onClick={handleDismissConflict}
                >
                  Dismiss from my history
                </button>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => setConflictBanner(null)}
                >
                  <X size={14} />
                  Close
                </button>
              </div>
            </div>
          )}

          {/* Zoom Controls */}
          <div className="zoom-controls" aria-label="Zoom controls">
            <button
              type="button"
              className="btn btn-ghost btn-icon"
              onClick={() => adjustZoom(-0.15)}
              aria-label="Zoom out"
              title="Zoom out"
            >
              <Minus size={15} />
            </button>
            <span className="zoom-label">{Math.round(camera.zoom * 100)}%</span>
            <button
              type="button"
              className="btn btn-ghost btn-icon"
              onClick={() => adjustZoom(0.15)}
              aria-label="Zoom in"
              title="Zoom in"
            >
              <Plus size={15} />
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-icon"
              onClick={resetView}
              aria-label="Fit view to content"
              title="Fit view to content"
            >
              <RotateCcw size={14} />
            </button>
          </div>

          {toast && (
            <div className="toast" role="status" aria-live="polite">
              {toast}
            </div>
          )}
        </div>

        {/* Combined History Drawer */}
        {historyOpen && (
          <HistoryDrawer
            events={historyEvents}
            loading={historyLoading}
            currentActorId={session.sessionId}
            onRefresh={loadHistory}
            onClose={() => setHistoryOpen(false)}
          />
        )}
      </div>

      {/* Multi-Page Strip with Live Previews */}
      <footer className="page-strip" aria-label="Board pages">
        {pages.map((page) => {
          const isActive = page.id === activePageId;
          return (
            <div
              key={page.id}
              className={`page-tab ${isActive ? 'active' : ''}`}
              role="button"
              tabIndex={0}
              onClick={() => {
                setActivePageId(page.id);
                setSelectedId(null);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  setActivePageId(page.id);
                  setSelectedId(null);
                }
              }}
              aria-pressed={isActive}
            >
              <div className="page-mini-canvas">
                <MiniPreview
                  objects={objectsByPage.get(page.id) || []}
                  width={68}
                  height={42}
                />
              </div>
              <span>{page.title}</span>
              <button
                type="button"
                className="page-delete-btn"
                disabled={pages.length <= 1}
                aria-label={`Remove ${page.title}`}
                title={pages.length <= 1 ? 'Board must keep at least one page' : `Remove ${page.title}`}
                onClick={(e) => {
                  e.stopPropagation();
                  handleDeletePage(page);
                }}
              >
                <X size={13} />
              </button>
            </div>
          );
        })}

        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={handleAddPage}
          style={{ flexShrink: 0 }}
        >
          <Plus size={14} />
          Add Page
        </button>
      </footer>
    </div>
  );
}
