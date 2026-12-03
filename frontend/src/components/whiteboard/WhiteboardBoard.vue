<script setup lang="ts">
import { t } from '../../i18n';
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, shallowRef, watch } from 'vue';
import * as fabric from 'fabric';
import { getDownloadURL, ref as storageRef, uploadBytes } from 'firebase/storage';
import {
  Circle, Download, Eraser, Globe, Hand, Image as ImageIcon, Lock, Minus, MousePointer2, PenLine, Plus, Redo2,
  Send, Sparkles, Square, StickyNote as StickyIcon, Trash2, Type, Undo2, Wand2, X, ArrowUpToLine, ArrowDownToLine,
  MoveUpRight, Group as GroupIcon, Ungroup, LockOpen
} from 'lucide-vue-next';
import { storage } from '../../firebase/config';
import { useAuthStore } from '../../stores/auth';
import { useRoomStore } from '../../stores/room';
import { useRoomAi } from '../../composables/useRoomAi';
import { isOwnBoard } from '../../utils/chat';
import { generateSvgForWhiteboard, sketchFromBoard } from '../../services/ai';
import {
  STICKY_COLORS, StickyNote, assignBoardIdentity, createImage, createShape, createSticky, createText, enliven,
  isBoardObject, normalizeTextScale, resizeShape, serialize, svgToDataUrl, type BoardObject, type ShapeKind
} from '../../whiteboard/objects';
import { clipFor, setClip, type BoardClip } from '../../whiteboard/clipboard';
import { createBoardSync, type AiPendingFrame, type BoardSync, type ObjectDoc, type PresenceDoc, type RemoteChange } from '../../whiteboard/sync';
import { createHistory, type ObjectState } from '../../whiteboard/history';
import { downscaleImage, renderObjects, renderSnapshot, renderThumbnail } from '../../whiteboard/exporting';
import { convertLegacyBoard } from '../../whiteboard/legacy';
import { Connector, attachTargetAt, createConnector, distToSegment, dragEnd, layoutConnector, setConnectorLookup } from '../../whiteboard/connectors';
import { recognizeStroke, type QuickShape } from '../../whiteboard/quickshape';
import { attachPinchZoom } from '../../whiteboard/touch';
import { logEvent } from '../../services/researchLog';

const props = defineProps<{ roomId: string; boardId: string }>();
const emit = defineEmits<{ (e: 'close'): void; (e: 'share', file: File): void }>();

const authStore = useAuthStore();
const roomStore = useRoomStore();
const { aiModules, aiName } = useRoomAi();

// ---------- board identity & privacy ----------
const board = computed(() => roomStore.currentRoom?.messages.find(m => m.id === props.boardId));
const isMine = computed(() => !board.value || isOwnBoard(board.value, authStore.uid));
const isPrivate = computed(() => board.value?.metadata?.isPrivate ?? true);
const creatorName = computed(() => board.value?.metadata?.creatorName || board.value?.senderName || authStore.displayName || t('wb.my'));
const showWhiteboardAi = computed(() => aiModules.value.enableWhiteboardAi);
const showSketch = computed(() => aiModules.value.enableSketch !== false);

// ---------- tools ----------
type Tool = 'select' | 'hand' | 'pen' | 'eraser' | 'sticky' | 'text' | 'rect' | 'ellipse' | 'arrow';
const tool = ref<Tool>('select');
watch(tool, (next, prev) => logEvent('whiteboard_tool', { boardId: props.boardId, tool: next, previous: prev }));
const COLORS = ['#0f172a', '#ef4444', '#f97316', '#eab308', '#22c55e', '#0ea5e9', '#6366f1', '#a855f7', '#ec4899', '#ffffff'];
const color = ref(COLORS[0]);
const PEN_WIDTHS = [
  { value: 2, dot: 4, label: 'wb.widthS' },
  { value: 4, dot: 6, label: 'wb.widthM' },
  { value: 8, dot: 9, label: 'wb.widthL' }
] as const;
const penWidth = ref<number>(4);
const shapeFilled = ref(false);
const stickyColor = ref(STICKY_COLORS[0]);
const isolated = shallowRef<(fabric.Group & BoardObject) | null>(null); // group being edited from inside
const zoomPct = ref(100);
const isLoading = ref(true);
const loadError = ref('');
const selection = shallowRef<BoardObject[]>([]);
const canUndo = ref(false);
const canRedo = ref(false);
const others = ref<PresenceDoc[]>([]);
const ai = reactive({ open: false, prompt: '', busy: false, error: '' });
const toast = ref('');
let toastTimer: ReturnType<typeof setTimeout> | undefined;
/** `sticky` keeps the toast until the next showToast (for progress messages). */
const showToast = (text: string, sticky = false) => {
  toast.value = text;
  clearTimeout(toastTimer);
  if (!sticky) toastTimer = setTimeout(() => (toast.value = ''), 2500);
};

const containerRef = ref<HTMLDivElement | null>(null);
const canvasEl = ref<HTMLCanvasElement | null>(null);
const overlayEl = ref<HTMLCanvasElement | null>(null);
const fileInput = ref<HTMLInputElement | null>(null);

let canvas: fabric.Canvas | null = null;
let sync: BoardSync | null = null;
const objects = new Map<string, BoardObject>();
let maxZ = 0;
const nextZ = () => ++maxZ;

const CURSOR_COLORS = ['#ef4444', '#f97316', '#22c55e', '#0ea5e9', '#6366f1', '#a855f7', '#ec4899', '#14b8a6'];
const colorFor = (uid: string) => CURSOR_COLORS[[...uid].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % CURSOR_COLORS.length];

// ---------- serialization in scene coordinates ----------
/** Absolute state of an object, also when it is inside the active multi-selection. */
function stateOf(obj: BoardObject): { z: number; fabric: Record<string, any> } {
  const json = serialize(obj);
  // Group isolation is a local editing mode, never stored
  if (obj instanceof fabric.Group) Object.assign(json, { interactive: false, subTargetCheck: false });
  if (obj.group) {
    const d = fabric.util.qrDecompose(obj.calcTransformMatrix());
    Object.assign(json, { left: d.translateX, top: d.translateY, angle: d.angle, scaleX: d.scaleX, scaleY: d.scaleY, skewX: d.skewX, skewY: 0 });
  }
  return { z: obj.z, fabric: json };
}

/** Objects restored from older data may use other origins; the board works in center origin everywhere. */
function centerOrigin(obj: fabric.FabricObject) {
  if (obj.originX === 'center' && obj.originY === 'center') return;
  const c = obj.getCenterPoint();
  obj.set({ originX: 'center', originY: 'center' });
  obj.setPositionByOrigin(c, 'center', 'center');
}

/** Locked objects can be selected (to unlock them) but not moved, resized, rotated or edited. */
function applyLock(obj: fabric.FabricObject) {
  const l = Boolean((obj as BoardObject).locked);
  obj.set({ lockMovementX: l, lockMovementY: l, lockRotation: l, lockScalingX: l, lockScalingY: l, hasControls: !l, hoverCursor: l ? 'default' : null } as any);
  if (obj instanceof fabric.IText) obj.editable = !l;
}

/** The stored board object an object belongs to (itself, or the outermost group around it). */
function topOf(obj: fabric.FabricObject): fabric.FabricObject {
  let t = obj;
  while ((t as any).parent) t = (t as any).parent;
  return t;
}
const topsOf = (list: fabric.FabricObject[]) =>
  [...new Set(list.map(topOf))].filter((o): o is BoardObject => isBoardObject(o) && objects.has(o.id));

function prepare(obj: BoardObject) {
  centerOrigin(obj);
  obj.set({ lockScalingFlip: true, borderColor: '#6366f1', cornerColor: '#ffffff', cornerStrokeColor: '#6366f1', transparentCorners: false, cornerSize: 10 });
  if (obj instanceof fabric.Path) obj.set({ perPixelTargetFind: true });
  applyLock(obj);
  if (obj instanceof fabric.FabricImage) {
    const el = obj.getElement() as HTMLImageElement;
    if (el && !el.complete) el.addEventListener('load', () => canvas?.requestRenderAll(), { once: true });
  }
  maxZ = Math.max(maxZ, obj.z || 0);
  return obj;
}

/** Inserts keeping canvas order = z order. */
function insertByZ(obj: BoardObject) {
  if (!canvas) return;
  const list = canvas.getObjects() as BoardObject[];
  let index = list.findIndex(o => (o.z || 0) > (obj.z || 0));
  if (index === -1) index = list.length;
  canvas.insertAt(index, obj);
  objects.set(obj.id, obj);
}

function removeLocal(id: string) {
  const obj = objects.get(id);
  if (!obj || !canvas) return;
  if (canvas.getActiveObjects().includes(obj)) canvas.discardActiveObject();
  canvas.remove(obj);
  objects.delete(id);
}

// ---------- connectors ----------
const findObject = (id: string) => objects.get(id);
setConnectorLookup(findObject);

/** Top-level connectors with an end attached to one of `ids` (connectors inside a selection move with it). */
const connectorsAttachedTo = (ids: Set<string>) =>
  (canvas?.getObjects() || []).filter(
    (o): o is Connector & BoardObject => o instanceof Connector && !o.group && ((!!o.startId && ids.has(o.startId)) || (!!o.endId && ids.has(o.endId)))
  );

/** Re-places connectors attached to `ids`; returns those that moved. */
function relayoutConnectors(ids: Set<string>) {
  return connectorsAttachedTo(ids).filter(c => layoutConnector(c, findObject));
}

// ---------- remote changes ----------
const PATCH_SKIP = new Set(['type', 'version', 'path', 'src', 'objects', 'filters', 'resizeFilter', 'clipPath', 'id']);
const pendingRemote = new Map<string, ObjectDoc | null>();

const isBusyLocally = (obj: BoardObject) =>
  Boolean(canvas && ((canvas as any)._currentTransform && canvas.getActiveObjects().some(o => topOf(o) === obj))) ||
  (obj instanceof fabric.IText && obj.isEditing) ||
  obj === isolated.value;

function canPatch(obj: BoardObject, data: Record<string, any>) {
  if (obj.type !== data.type) return false;
  if (obj instanceof fabric.Path) return JSON.stringify(obj.path) === data.path;
  if (obj instanceof fabric.FabricImage) return obj.getSrc() === data.src;
  if (obj instanceof fabric.Group) return false;
  return true;
}

async function applyDoc(id: string, data: ObjectDoc | null) {
  if (!canvas) return;
  const existing = objects.get(id);
  if (!data) return removeLocal(id);
  if (existing && isBusyLocally(existing)) {
    pendingRemote.set(id, data);
    return;
  }
  const json = { ...data.fabric, z: data.z, id };
  if (existing && canPatch(existing, json)) {
    const patch = Object.fromEntries(Object.entries(json).filter(([k]) => !PATCH_SKIP.has(k)));
    existing.set(patch);
    if (existing instanceof fabric.Textbox) existing.initDimensions();
    if (existing instanceof Connector) existing.syncSize();
    applyLock(existing);
    existing.setCoords();
    if ((existing.z || 0) !== data.z) {
      canvas.remove(existing);
      insertByZ(existing);
    }
    maxZ = Math.max(maxZ, data.z);
  } else {
    const obj = await enliven(json);
    if (!obj || !canvas) return;
    prepare(obj);
    if (objects.has(id)) removeLocal(id);
    insertByZ(obj);
  }
  // Every client derives attached connector geometry itself, so a moved object never needs extra writes
  const placed = objects.get(id);
  if (placed instanceof Connector) layoutConnector(placed, findObject);
  relayoutConnectors(new Set([id]));
}

async function applyRemote(changes: RemoteChange[]) {
  for (const c of changes) await applyDoc(c.id, c.type === 'removed' ? null : c.data!);
  canvas?.requestRenderAll();
}

function flushPendingRemote() {
  if (!pendingRemote.size) return;
  const entries = [...pendingRemote.entries()];
  pendingRemote.clear();
  entries.forEach(([id, data]) => applyDoc(id, data));
  canvas?.requestRenderAll();
}

// ---------- local writes ----------
let created = false;
async function ensureBoard() {
  if (created || board.value) return (created = true);
  await roomStore.createBoard(props.boardId);
  created = true;
}

async function persist(objs: BoardObject[], deletes: string[] = []) {
  if (!sync) return;
  // Our write is newer than any remote version held back while we were busy with the object
  objs.forEach(o => pendingRemote.delete(o.id));
  deletes.forEach(id => pendingRemote.delete(id));
  await ensureBoard();
  await sync.commit(objs.map(o => ({ id: o.id, ...stateOf(o) })), deletes);
  scheduleThumbnail();
}

const snapshotStates = (ids: string[]) => new Map<string, ObjectState>(ids.map(id => [id, objects.has(id) ? stateOf(objects.get(id)!) : null]));

const history = createHistory(async states => {
  canvas?.discardActiveObject();
  const writes: BoardObject[] = [];
  const deletes: string[] = [];
  for (const [id, state] of states) {
    if (!state) {
      removeLocal(id);
      deletes.push(id);
      continue;
    }
    await applyDoc(id, { ...state, updatedBy: authStore.uid, updatedAt: Date.now() });
    const obj = objects.get(id);
    if (obj) writes.push(obj);
  }
  canvas?.requestRenderAll();
  await persist(writes, deletes);
  refreshHistoryFlags();
});
const refreshHistoryFlags = () => {
  canUndo.value = history.canUndo();
  canRedo.value = history.canRedo();
};
const record = (before: Map<string, ObjectState>, ids: string[]) => {
  history.record(before, snapshotStates(ids));
  refreshHistoryFlags();
};

/** Adds new objects (already given ids) as one undoable step. */
async function addObjects(list: BoardObject[], { select = true } = {}) {
  if (!canvas) return;
  const before = new Map<string, ObjectState>(list.map(o => [o.id, null]));
  list.forEach(o => insertByZ(prepare(o)));
  record(before, list.map(o => o.id));
  if (select && list.length === 1) canvas.setActiveObject(list[0]);
  canvas.requestRenderAll();
  await persist(list);
}

async function deleteObjects(list: BoardObject[]) {
  if (!canvas || !list.length) return;
  if (list.some(o => (topOf(o) as BoardObject).locked)) {
    showToast(t('wb.unlockFirst'));
    list = list.filter(o => !(topOf(o) as BoardObject).locked);
    if (!list.length) return;
  }
  // Inside an isolated group: remove the children from their group, which stays one stored object
  const children = list.filter(o => !objects.has(o.id) && (o as any).parent);
  if (children.length) {
    const groups = topsOf(children);
    const before = snapshotStates(groups.map(g => g.id));
    canvas.discardActiveObject();
    children.forEach(c => ((c as any).parent as fabric.Group).remove(c));
    groups.forEach(g => g.setCoords());
    record(before, groups.map(g => g.id));
    canvas.requestRenderAll();
    await persist(groups);
    list = list.filter(o => objects.has(o.id));
    if (!list.length) return;
  }
  const ids = list.map(o => o.id);
  const before = snapshotStates(ids);
  canvas.discardActiveObject();
  ids.forEach(removeLocal);
  record(before, ids);
  canvas.requestRenderAll();
  await persist([], ids);
}

// ---------- thumbnail & AI snapshot ----------
let thumbTimer: ReturnType<typeof setTimeout> | undefined;
let thumbDirty = false;
const THUMB_DEBOUNCE_MS = 2500;

function scheduleThumbnail() {
  thumbDirty = true;
  clearTimeout(thumbTimer);
  thumbTimer = setTimeout(writeThumbnail, THUMB_DEBOUNCE_MS);
}

async function writeThumbnail() {
  clearTimeout(thumbTimer);
  if (!thumbDirty || !canvas || !board.value) return;
  thumbDirty = false;
  const list = canvas.getObjects();
  try {
    const thumb = await renderThumbnail(list);
    await roomStore.updateBoardThumbnail(props.boardId, thumb);
    if (!isPrivate.value && list.length) {
      const snap = await renderObjects(list, { maxW: 1024, maxH: 768, format: 'jpeg' });
      roomStore.recordWhiteboardSnapshotMemory(snap, props.boardId);
    }
  } catch (e) {
    console.warn('[whiteboard] thumbnail failed', e);
  }
}

// ---------- canvas setup ----------
let resizeObserver: ResizeObserver | null = null;
// Narrow boards (phones, portrait tablets, a squeezed split) move the tools to a bottom bar
const boardWidth = ref(1000);
const compact = computed(() => boardWidth.value < 640);

function setupCanvas() {
  const el = canvasEl.value!;
  const box = containerRef.value!.getBoundingClientRect();
  canvas = new fabric.Canvas(el, {
    width: box.width,
    height: box.height,
    preserveObjectStacking: true,
    selectionColor: 'rgba(99,102,241,0.08)',
    selectionBorderColor: '#6366f1',
    selectionLineWidth: 1,
    stopContextMenu: true,
    fireMiddleClick: true,
    fireRightClick: true
  });
  canvas.freeDrawingBrush = new fabric.PencilBrush(canvas);
  if (import.meta.env.DEV) (window as any).__wb = { canvas, objects };
  applyTool();

  resizeObserver = new ResizeObserver(() => {
    const r = containerRef.value?.getBoundingClientRect();
    if (!r || !canvas) return;
    boardWidth.value = r.width || boardWidth.value;
    // Hidden behind the Chat tab on phones (display: none): keep the last size until it shows again
    if (!r.width || !r.height) return;
    if (r.width === canvas.width && r.height === canvas.height) return;
    canvas.setDimensions({ width: r.width, height: r.height });
    // Resizing clears the bitmap; render now (before paint) instead of next frame to avoid a blank flash
    canvas.renderAll();
    sizeOverlay();
    drawOverlay();
  });
  resizeObserver.observe(containerRef.value!);
  sizeOverlay();

  canvas.on('selection:created', updateSelection);
  canvas.on('selection:updated', updateSelection);
  canvas.on('selection:cleared', updateSelection);
  canvas.on('mouse:dblclick', onDoubleClick);
  canvas.on('mouse:down', onMouseDown);
  canvas.on('mouse:move', onMouseMove);
  canvas.on('mouse:up', onMouseUp);
  canvas.on('mouse:wheel', onWheel);
  canvas.on('path:created', onPathCreated as any);
  canvas.on('before:transform', onBeforeTransform);
  canvas.on('object:moving', onLiveTransform);
  canvas.on('object:scaling', onLiveTransform);
  canvas.on('object:rotating', onLiveTransform);
  canvas.on('object:modified', onModified);
  canvas.on('text:editing:entered', onEditingEntered as any);
  canvas.on('text:editing:exited', onEditingExited as any);
  canvas.on('after:render', drawOverlay);
}

function sizeOverlay() {
  const r = containerRef.value?.getBoundingClientRect();
  const o = overlayEl.value;
  if (!r || !o) return;
  const dpr = window.devicePixelRatio || 1;
  o.width = r.width * dpr;
  o.height = r.height * dpr;
  o.style.width = `${r.width}px`;
  o.style.height = `${r.height}px`;
}

// ---------- tool cursors ----------
const ERASER_RADIUS = 10; // screen pixels; the eraser cursor shows exactly this circle
const svgCursor = (svg: string, x: number, y: number, fallback: string) =>
  `url("data:image/svg+xml;utf8,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" ${svg}</svg>`)}") ${x} ${y}, ${fallback}`;
const PENCIL = 'M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497zM15 5l4 4';
const D = ERASER_RADIUS * 2 + 4;
const CURSORS: Record<Tool, string> = {
  select: 'default',
  hand: 'grab',
  // Pencil whose tip is the drawing point (white halo keeps it visible on dark strokes)
  pen: svgCursor(`width="24" height="24" viewBox="0 0 24 24" fill="none" stroke-linecap="round" stroke-linejoin="round"><path d="${PENCIL}" stroke="white" stroke-width="4"/><path d="${PENCIL}" stroke="#0f172a" stroke-width="1.75"/>`, 2, 22, 'crosshair'),
  eraser: svgCursor(`width="${D}" height="${D}"><circle cx="${D / 2}" cy="${D / 2}" r="${ERASER_RADIUS}" fill="rgba(255,255,255,0.5)" stroke="white" stroke-width="3"/><circle cx="${D / 2}" cy="${D / 2}" r="${ERASER_RADIUS}" fill="none" stroke="#0f172a" stroke-width="1.25"/>`, D / 2, D / 2, 'cell'),
  text: 'text',
  sticky: svgCursor(`width="24" height="24" viewBox="0 0 24 24"><rect x="2" y="2" width="15" height="15" rx="2" fill="#fde68a" stroke="#0f172a" stroke-width="1.25"/><path d="M19 15v6M16 18h6" stroke="#0f172a" stroke-width="1.5" stroke-linecap="round"/>`, 2, 2, 'copy'),
  rect: 'crosshair',
  ellipse: 'crosshair',
  arrow: 'crosshair'
};

function applyTool() {
  if (!canvas) return;
  const t = tool.value;
  canvas.isDrawingMode = t === 'pen';
  canvas.selection = t === 'select';
  canvas.skipTargetFind = t !== 'select';
  canvas.defaultCursor = CURSORS[t];
  canvas.freeDrawingCursor = CURSORS.pen;
  canvas.hoverCursor = t === 'select' ? 'move' : canvas.defaultCursor;
  canvas.setCursor(canvas.defaultCursor);
  if (t !== 'select') canvas.discardActiveObject();
  const brush = canvas.freeDrawingBrush as fabric.PencilBrush;
  brush.color = color.value === '#ffffff' ? '#0f172a' : color.value;
  brush.width = penWidth.value;
  canvas.requestRenderAll();
}
watch([tool, color, penWidth], applyTool);

function updateSelection() {
  const active = canvas?.getActiveObject();
  // A multi-selection containing a locked object does not move as a whole
  if (active instanceof fabric.ActiveSelection) {
    (active as any).locked = active.getObjects().some(o => (o as BoardObject).locked);
    applyLock(active);
  }
  selection.value = (canvas?.getActiveObjects() || []).filter(isBoardObject);
}

// ---------- pointer handling ----------
let panning: { x: number; y: number } | null = null;
let spaceDown = false;
let drawingShape: { obj: BoardObject; start: fabric.Point } | null = null;
let erasing: { ids: Set<string>; before: Map<string, ObjectState>; last?: fabric.Point } | null = null;
let transformBefore: Map<string, ObjectState> | null = null;
let liveWriteAt = 0;
// A new note/text starts editing only after the click's mouseup, which would otherwise end the editing
let pendingEdit: { obj: BoardObject; selectAll: boolean } | null = null;
let drawingConnector: (Connector & BoardObject) | null = null;
// A second finger turned the touch into a pinch: whatever the first finger started is dropped
let gestureCancelled = false;
// QuickShape: holding the pen still at the end of a stroke turns it into a clean shape
// Long enough that a short pause mid-sketch does not straighten the stroke by accident
const QUICK_HOLD_MS = 900;
let quickTimer: ReturnType<typeof setTimeout> | undefined;
let quickAnchor: { x: number; y: number } | null = null;
let quick: { shape: QuickShape; preview: fabric.FabricObject } | null = null;

const scenePoint = (e: fabric.TPointerEvent) => canvas!.getScenePoint(e);
const clientXY = (e: fabric.TPointerEvent) => ('touches' in e && e.touches[0] ? e.touches[0] : (e as MouseEvent));
const inkColor = () => (color.value === '#ffffff' ? '#0f172a' : color.value);

function onMouseDown(opt: fabric.TPointerEventInfo) {
  if (!canvas) return;
  const e = opt.e as MouseEvent;
  // Clicking anywhere outside the isolated group leaves it
  if (isolated.value && (!opt.target || topOf(opt.target) !== isolated.value)) exitGroup();
  // Hand tool, Space, or dragging with the middle or right mouse button pans the canvas
  if (tool.value === 'hand' || spaceDown || e.button === 1 || e.button === 2) {
    const p = clientXY(opt.e);
    panning = { x: p.clientX, y: p.clientY };
    canvas.setCursor('grabbing');
    return;
  }
  const p = scenePoint(opt.e);
  if (tool.value === 'rect' || tool.value === 'ellipse') {
    const obj = createShape(tool.value as ShapeKind, p, color.value, shapeFilled.value ? color.value : 'transparent', nextZ());
    prepare(obj);
    obj.set({ selectable: false, evented: false });
    canvas.add(obj);
    drawingShape = { obj, start: p };
  } else if (tool.value === 'arrow') {
    const from = attachTargetAt(canvas, p) as BoardObject | undefined;
    const conn = createConnector(p, inkColor(), 3, nextZ(), from?.id ?? null);
    prepare(conn);
    conn.set({ selectable: false, evented: false });
    canvas.add(conn);
    drawingConnector = conn;
  } else if (tool.value === 'sticky') {
    const note = createSticky(p, stickyColor.value, nextZ());
    tool.value = 'select';
    addObjects([note]);
    pendingEdit = { obj: note, selectAll: false };
  } else if (tool.value === 'text') {
    const text = createText(p, color.value === '#ffffff' ? '#0f172a' : color.value, nextZ());
    tool.value = 'select';
    addObjects([text]);
    pendingEdit = { obj: text, selectAll: true };
  } else if (tool.value === 'eraser') {
    erasing = { ids: new Set(), before: new Map() };
    eraseAt(opt);
  }
}

function onMouseMove(opt: fabric.TPointerEventInfo) {
  if (!canvas) return;
  const p = scenePoint(opt.e);
  if (panning) {
    const c = clientXY(opt.e);
    canvas.relativePan(new fabric.Point(c.clientX - panning.x, c.clientY - panning.y));
    panning = { x: c.clientX, y: c.clientY };
    return;
  }
  if (drawingShape) {
    resizeShape(drawingShape.obj, drawingShape.start, p, (opt.e as MouseEvent).shiftKey);
    canvas.requestRenderAll();
  } else if (drawingConnector) {
    dragEnd(drawingConnector, 1, p, findObject);
    canvas.requestRenderAll();
  } else if (erasing) {
    eraseAt(opt);
  }
  // Cursor and the stroke being drawn are broadcast to everyone on the board
  const brush = canvas.freeDrawingBrush as any;
  const drawing = canvas.isDrawingMode && brush?._points?.length > 1 && !gestureCancelled;
  if (drawing) watchPenHold(canvas.getViewportPoint(opt.e));
  sync?.updatePresence({
    x: p.x,
    y: p.y,
    live: drawing && !quick ? { points: flattenPoints(brush._points), color: brush.color, width: brush.width } : null
  });
}

// ---------- QuickShape ----------
function watchPenHold(vp: fabric.Point) {
  if (quick) return drawQuickPreview(); // the brush just repainted its stroke; keep showing the shape instead
  if (quickAnchor && Math.hypot(vp.x - quickAnchor.x, vp.y - quickAnchor.y) < 4) return;
  quickAnchor = { x: vp.x, y: vp.y };
  clearTimeout(quickTimer);
  quickTimer = setTimeout(recognizeHeldStroke, QUICK_HOLD_MS);
}

function recognizeHeldStroke() {
  const brush = canvas?.freeDrawingBrush as any;
  if (!canvas || !canvas.isDrawingMode || !(brush?._points?.length > 1) || gestureCancelled) return;
  const shape = recognizeStroke(brush._points);
  if (!shape) return;
  quick = { shape, preview: buildQuickShape(shape, brush.color, brush.width, 0, false) };
  drawQuickPreview();
  sync?.updatePresence({ live: null }, true);
}

function drawQuickPreview() {
  if (!canvas || !quick) return;
  const ctx = canvas.contextTop;
  canvas.clearContext(ctx);
  ctx.save();
  const v = canvas.viewportTransform;
  ctx.transform(v[0], v[1], v[2], v[3], v[4], v[5]);
  quick.preview.render(ctx);
  ctx.restore();
}

function resetQuickShape() {
  clearTimeout(quickTimer);
  quickTimer = undefined;
  quickAnchor = null;
  quick = null;
}

/** Turns a recognised stroke into a board object (lines and arrows become connectors that can attach). */
function buildQuickShape(shape: QuickShape, stroke: string, width: number, z: number, attach: boolean): BoardObject {
  if (shape.kind === 'line' || shape.kind === 'arrow') {
    const from = attach && canvas ? (attachTargetAt(canvas, shape.a) as BoardObject | undefined) : undefined;
    const conn = createConnector(shape.a, stroke, width, z, from?.id ?? null);
    conn.arrowEnd = shape.kind === 'arrow';
    conn.setEnds(shape.a, shape.b);
    if (attach && canvas) {
      canvas.add(conn); // dragEnd looks for attach targets through conn.canvas
      dragEnd(conn, 1, shape.b, findObject);
      canvas.remove(conn);
    }
    return conn;
  }
  if (shape.kind === 'polygon') {
    return assignBoardIdentity(new fabric.Polygon(shape.points, { stroke, strokeWidth: width, fill: 'transparent', strokeUniform: true, strokeLineJoin: 'round' }), z);
  }
  const obj = createShape(shape.kind, new fabric.Point(shape.left, shape.top), stroke, 'transparent', z);
  obj.set({ strokeWidth: width });
  resizeShape(obj, new fabric.Point(shape.left, shape.top), new fabric.Point(shape.left + shape.width, shape.top + shape.height), false);
  return obj;
}

function onMouseUp() {
  if (!canvas) return;
  clearTimeout(quickTimer);
  if (gestureCancelled) {
    gestureCancelled = false;
    resetQuickShape();
    canvas.clearContext(canvas.contextTop);
    canvas.requestRenderAll();
  }
  if (pendingEdit) {
    const { obj, selectAll } = pendingEdit;
    pendingEdit = null;
    setTimeout(() => startEditing(obj, selectAll));
  }
  if (panning) {
    panning = null;
    canvas.setCursor(CURSORS[tool.value]);
    return;
  }
  if (drawingShape) {
    const { obj, start } = drawingShape;
    drawingShape = null;
    canvas.remove(obj);
    if (obj.width * obj.scaleX < 6 && obj.height * obj.scaleY < 6) resizeShape(obj, new fabric.Point(start.x - 60, start.y - 45), new fabric.Point(start.x + 60, start.y + 45), false);
    obj.set({ selectable: true, evented: true });
    tool.value = 'select';
    addObjects([obj]);
  }
  if (drawingConnector) {
    const conn = drawingConnector;
    drawingConnector = null;
    canvas.remove(conn);
    // A plain click makes a default-length arrow
    if (Math.hypot(conn.dx, conn.dy) < 8 && !conn.endId) {
      const a = conn.getEnd(0);
      conn.setEnds(a, new fabric.Point(a.x + 140, a.y));
      layoutConnector(conn, findObject);
    }
    conn.set({ selectable: true, evented: true });
    tool.value = 'select';
    addObjects([conn]);
  }
  if (erasing) {
    const { ids, before } = erasing;
    erasing = null;
    if (ids.size) {
      history.record(before, new Map([...ids].map(id => [id, null])));
      refreshHistoryFlags();
      persist([], [...ids]);
    }
  }
  flushPendingRemote();
}

/**
 * The eraser is a circle (ERASER_RADIUS screen pixels, shown as the cursor) swept along the pointer's path,
 * so fast strokes and tiny objects are still caught. Strokes are hit-tested against their actual line,
 * not their bounding box.
 */
function eraseAt(opt: fabric.TPointerEventInfo) {
  if (!canvas || !erasing) return;
  const p = scenePoint(opt.e);
  const r = ERASER_RADIUS / canvas.getZoom();
  const from = erasing.last || p;
  erasing.last = p;
  const steps = Math.max(1, Math.ceil(Math.hypot(p.x - from.x, p.y - from.y) / (r / 2)));
  const samples = Array.from({ length: steps + 1 }, (_, i) => new fabric.Point(from.x + ((p.x - from.x) * i) / steps, from.y + ((p.y - from.y) * i) / steps));
  let removed = false;
  for (const obj of [...canvas.getObjects()] as BoardObject[]) {
    if (!isBoardObject(obj) || erasing.ids.has(obj.id) || obj.locked) continue;
    if (!samples.some(q => eraserHits(obj, q, r))) continue;
    erasing.before.set(obj.id, stateOf(obj));
    erasing.ids.add(obj.id);
    removeLocal(obj.id);
    removed = true;
  }
  if (removed) canvas.requestRenderAll();
}

function eraserHits(obj: BoardObject, q: fabric.Point, r: number) {
  const box = obj.getBoundingRect(); // scene coordinates in Fabric v7
  if (q.x < box.left - r || q.x > box.left + box.width + r || q.y < box.top - r || q.y > box.top + box.height + r) return false;
  if (obj instanceof Connector) return distToSegment(q, obj.getEnd(0), obj.getEnd(1)) <= r + obj.strokeWidth / 2;
  const outline = strokeOutline(obj);
  if (!outline) return true; // notes, text, images, shapes, groups: anywhere on their box
  const reach = r + ((obj.strokeWidth || 1) * Math.max(obj.scaleX || 1, obj.scaleY || 1)) / 2;
  if (outline.length === 1) return Math.hypot(q.x - outline[0].x, q.y - outline[0].y) <= reach;
  for (let i = 1; i < outline.length; i++) if (distToSegment(q, outline[i - 1], outline[i]) <= reach) return true;
  return false;
}

/** Scene-space points along a freehand stroke or quick-shape polygon (null for other objects). */
function strokeOutline(obj: BoardObject): fabric.Point[] | null {
  const m = obj.calcTransformMatrix();
  const off = (obj as any).pathOffset || { x: 0, y: 0 };
  const toScene = (x: number, y: number) => new fabric.Point(x - off.x, y - off.y).transform(m);
  if (obj instanceof fabric.Polygon) {
    const pts = obj.points.map(pt => toScene(pt.x, pt.y));
    return pts.length ? [...pts, pts[0]] : null;
  }
  if (obj instanceof fabric.Path) {
    const pts: fabric.Point[] = [];
    for (const cmd of obj.path as any[]) {
      for (let i = 1; i + 1 < cmd.length; i += 2) pts.push(toScene(cmd[i], cmd[i + 1]));
    }
    return pts.length ? pts : null;
  }
  return null;
}

function flattenPoints(points: fabric.Point[]) {
  const step = Math.max(1, Math.ceil(points.length / 400));
  const out: number[] = [];
  for (let i = 0; i < points.length; i += step) out.push(Math.round(points[i].x * 10) / 10, Math.round(points[i].y * 10) / 10);
  return out;
}

function onPathCreated({ path }: { path: fabric.Path }) {
  if (!canvas) return;
  canvas.remove(path);
  const shape = quick?.shape;
  resetQuickShape();
  sync?.updatePresence({ live: null }, true);
  if (gestureCancelled) return;
  const stroke = path.stroke as string;
  const obj = shape ? buildQuickShape(shape, stroke, path.strokeWidth, nextZ(), true) : assignBoardIdentity(path, nextZ());
  addObjects([obj], { select: false });
}

/** A second finger landed: drop the stroke, shape or arrow the first finger was making. */
function cancelGesture() {
  if (!canvas) return;
  gestureCancelled = true;
  resetQuickShape();
  for (const d of [drawingShape?.obj, drawingConnector]) if (d) canvas.remove(d);
  drawingShape = null;
  drawingConnector = null;
  canvas.clearContext(canvas.contextTop);
  canvas.requestRenderAll();
}

function onWheel(opt: fabric.TPointerEventInfo<WheelEvent>) {
  if (!canvas) return;
  const e = opt.e;
  e.preventDefault();
  e.stopPropagation();
  if (e.ctrlKey || e.metaKey) {
    const zoom = Math.min(8, Math.max(0.1, canvas.getZoom() * 0.999 ** e.deltaY));
    canvas.zoomToPoint(canvas.getViewportPoint(e), zoom);
    zoomPct.value = Math.round(zoom * 100);
  } else if (e.altKey) {
    // Alt + wheel: sideways
    canvas.relativePan(new fabric.Point(-(e.deltaX || e.deltaY), 0));
  } else {
    canvas.relativePan(new fabric.Point(-e.deltaX, -e.deltaY));
  }
}

function zoomBy(factor: number) {
  if (!canvas) return;
  const zoom = Math.min(8, Math.max(0.1, canvas.getZoom() * factor));
  canvas.zoomToPoint(new fabric.Point(canvas.width / 2, canvas.height / 2), zoom);
  zoomPct.value = Math.round(zoom * 100);
}

function zoomToFit() {
  if (!canvas) return;
  const list = canvas.getObjects();
  if (!list.length) {
    canvas.setViewportTransform([1, 0, 0, 1, 0, 0]);
    zoomPct.value = 100;
    return;
  }
  const rects = list.map(o => o.getBoundingRect());
  // getBoundingRect is in scene coordinates in Fabric v7
  const minX = Math.min(...rects.map(r => r.left)), minY = Math.min(...rects.map(r => r.top));
  const maxX = Math.max(...rects.map(r => r.left + r.width)), maxY = Math.max(...rects.map(r => r.top + r.height));
  const pad = 60;
  const zoom = Math.min(2, Math.max(0.1, Math.min(canvas.width / (maxX - minX + pad * 2), canvas.height / (maxY - minY + pad * 2))));
  canvas.setViewportTransform([zoom, 0, 0, zoom, canvas.width / 2 - ((minX + maxX) / 2) * zoom, canvas.height / 2 - ((minY + maxY) / 2) * zoom]);
  zoomPct.value = Math.round(zoom * 100);
}

const viewportCenter = () => {
  const inv = fabric.util.invertTransform(canvas!.viewportTransform);
  return new fabric.Point(canvas!.width / 2, canvas!.height / 2).transform(inv);
};

// ---------- transforms & text editing ----------
/** Stored objects affected by transforming `t`, plus the connectors attached to them. */
function transformScope(t: fabric.FabricObject) {
  const list = topsOf(t instanceof fabric.ActiveSelection ? t.getObjects() : [t]);
  const ids = new Set(list.map(o => o.id));
  return { list, connectors: connectorsAttachedTo(ids).filter(c => !ids.has(c.id)) };
}

function onBeforeTransform(opt: { transform: fabric.Transform }) {
  const { list, connectors } = transformScope(opt.transform.target);
  transformBefore = snapshotStates([...list, ...connectors].map(o => o.id));
  sync?.updatePresence({ editing: list.map(o => o.id) });
}

function onLiveTransform(opt: { target: fabric.FabricObject }) {
  const { list } = transformScope(opt.target);
  const moved = relayoutConnectors(new Set(list.map(o => o.id)));
  if (!sync || Date.now() - liveWriteAt < 120) return;
  liveWriteAt = Date.now();
  // Objects inside a multi-selection are only written when the drag ends
  if (!(opt.target instanceof fabric.ActiveSelection)) list.forEach(o => sync!.writeObject(o.id, o.z, stateOf(o).fabric));
  moved.forEach(c => sync!.writeObject(c.id, c.z, stateOf(c).fabric));
}

function onModified(opt: { target: fabric.FabricObject }) {
  const t = opt.target;
  if (!(t instanceof fabric.ActiveSelection)) normalizeTextScale(t);
  if (isolated.value) isolated.value.triggerLayout();
  const { list, connectors } = transformScope(t);
  relayoutConnectors(new Set(list.map(o => o.id)));
  const changed = [...list, ...connectors];
  const before = transformBefore || snapshotStates(changed.map(o => o.id));
  transformBefore = null;
  record(before, changed.map(o => o.id));
  persist(changed);
  sync?.updatePresence({ editing: [] });
  canvas?.requestRenderAll();
}

// ---------- groups ----------
async function groupSelection() {
  const list = topsOf(selection.value).filter(o => !o.locked);
  if (!canvas || list.length < 2) return;
  const ids = list.map(o => o.id);
  canvas.discardActiveObject();
  const sorted = [...list].sort((a, b) => (a.z || 0) - (b.z || 0));
  // Connectors outside the group that pointed at its members now point at the group
  const outside = connectorsAttachedTo(new Set(ids)).filter(c => !ids.includes(c.id));
  const before = snapshotStates([...ids, ...outside.map(c => c.id)]);
  sorted.forEach(o => {
    canvas!.remove(o);
    objects.delete(o.id);
  });
  const group = assignBoardIdentity(new fabric.Group(sorted), Math.max(...sorted.map(o => o.z || 0))) as fabric.Group & BoardObject;
  before.set(group.id, null);
  insertByZ(prepare(group));
  outside.forEach(c => {
    if (c.startId && ids.includes(c.startId)) c.startId = group.id;
    if (c.endId && ids.includes(c.endId)) c.endId = group.id;
    layoutConnector(c, findObject);
  });
  record(before, [...ids, group.id, ...outside.map(c => c.id)]);
  canvas.setActiveObject(group);
  canvas.requestRenderAll();
  await persist([group, ...outside], ids);
}

async function ungroupSelection() {
  const groups = topsOf(selection.value).filter((o): o is fabric.Group & BoardObject => o instanceof fabric.Group && !o.locked);
  if (!canvas || !groups.length) return;
  if (isolated.value) exitGroup();
  canvas.discardActiveObject();
  const freed: BoardObject[] = [];
  const before = snapshotStates(groups.map(g => g.id));
  for (const g of groups) {
    removeLocal(g.id);
    for (const child of g.removeAll() as BoardObject[]) {
      if (!child.id) assignBoardIdentity(child, 0);
      child.z = nextZ();
      before.set(child.id, null);
      insertByZ(prepare(child));
      freed.push(child);
    }
  }
  record(before, [...groups.map(g => g.id), ...freed.map(o => o.id)]);
  if (freed.length > 1) canvas.setActiveObject(new fabric.ActiveSelection(freed, { canvas }));
  canvas.requestRenderAll();
  await persist(freed, groups.map(g => g.id));
}

/** Double-clicking a group edits its children in place until Esc or a click outside it. */
function onDoubleClick(opt: fabric.TPointerEventInfo) {
  const target = opt.target && topOf(opt.target);
  if (tool.value !== 'select' || !(target instanceof fabric.Group) || !isBoardObject(target) || target.locked || isolated.value === target) return;
  enterGroup(target as fabric.Group & BoardObject);
}

function enterGroup(group: fabric.Group & BoardObject) {
  if (!canvas) return;
  canvas.discardActiveObject();
  isolated.value = group;
  group.set({ interactive: true, subTargetCheck: true });
  // Children's hit areas are only refreshed on demand; the group may have moved since they were computed
  group.getObjects().forEach(o => o.setCoords());
  canvas.getObjects().forEach(o => o !== group && o.set({ evented: false }));
  canvas.requestRenderAll();
}

function exitGroup() {
  const group = isolated.value;
  if (!canvas || !group) return;
  isolated.value = null;
  canvas.discardActiveObject();
  group.set({ interactive: false, subTargetCheck: false });
  group.triggerLayout();
  group.setCoords();
  canvas.getObjects().forEach(o => o.set({ evented: true }));
  canvas.requestRenderAll();
  flushPendingRemote();
}

// ---------- lock ----------
const selectionLocked = computed(() => topsOf(selection.value).some(o => o.locked));
async function toggleLock() {
  const list = topsOf(selection.value);
  if (!canvas || !list.length) return;
  const lock = !selectionLocked.value;
  const before = snapshotStates(list.map(o => o.id));
  list.forEach(o => {
    o.locked = lock;
    applyLock(o);
  });
  updateSelection();
  record(before, list.map(o => o.id));
  canvas.requestRenderAll();
  await persist(list);
}

let editingBefore: Map<string, ObjectState> | null = null;
function startEditing(obj: BoardObject, selectAll = false) {
  if (!canvas || !(obj instanceof fabric.IText)) return;
  canvas.setActiveObject(obj);
  obj.enterEditing();
  if (selectAll) obj.selectAll();
  canvas.requestRenderAll();
}

// Text inside an isolated group is stored as part of the group
const storedOf = (target: BoardObject) => (topOf(target) as BoardObject);

function onEditingEntered({ target }: { target: BoardObject }) {
  editingBefore = snapshotStates([storedOf(target).id]);
  sync?.updatePresence({ editing: [storedOf(target).id] });
}

function onEditingExited({ target }: { target: BoardObject }) {
  const before = editingBefore;
  editingBefore = null;
  sync?.updatePresence({ editing: [] });
  // An empty plain text box is removed; an empty sticky note stays (it is still a card)
  if (!(target instanceof StickyNote) && !(target as any).text?.trim()) {
    deleteObjects([target]);
    return;
  }
  const stored = storedOf(target);
  if (stored instanceof fabric.Group) stored.triggerLayout();
  if (before) record(before, [stored.id]);
  persist([stored]);
  flushPendingRemote();
}

// ---------- selection actions ----------
const selectionKinds = computed(() => {
  const s = selection.value;
  return {
    sticky: s.length > 0 && s.every(o => o instanceof StickyNote),
    any: s.length > 0,
    sketchable: s.some(o => !(o instanceof fabric.Textbox)),
    connector: s.length > 0 && s.every(o => o instanceof Connector),
    fillable: s.some(o => isFillable(o)),
    groupable: !isolated.value && topsOf(s).length > 1,
    group: !isolated.value && topsOf(s).some(o => o instanceof fabric.Group)
  };
});
const isFillable = (o: fabric.FabricObject) => o instanceof fabric.Rect || o instanceof fabric.Ellipse || o instanceof fabric.Polygon;

/** Changes the selected objects as one undoable step (children of an isolated group are stored via the group). */
async function mutateSelection(fn: (o: BoardObject) => void) {
  const list = selection.value.filter(o => !(topOf(o) as BoardObject).locked);
  if (!list.length || !canvas) return;
  const stored = topsOf(list);
  const ids = stored.map(o => o.id);
  const before = snapshotStates(ids);
  list.forEach(fn);
  canvas.requestRenderAll();
  record(before, ids);
  await persist(stored);
}

const applyColor = (c: string) => {
  color.value = c;
  mutateSelection(o => {
    if (o instanceof StickyNote) return;
    if (o instanceof fabric.Textbox) o.set('fill', c);
    else if (o instanceof fabric.Path || o instanceof Connector) o.set('stroke', c);
    else if (isFillable(o)) o.set({ stroke: c, ...(o.fill && o.fill !== 'transparent' ? { fill: c } : {}) });
  });
};
const toggleArrowHead = (which: 'arrowStart' | 'arrowEnd') => {
  const on = !selection.value.every(o => (o as any)[which]);
  mutateSelection(o => o instanceof Connector && o.set(which, on));
};
const applyStickyColor = (c: string) => {
  stickyColor.value = c;
  mutateSelection(o => o instanceof StickyNote && o.set('backgroundColor', c));
};
const toggleFill = () => {
  shapeFilled.value = !shapeFilled.value;
  mutateSelection(o => {
    if (isFillable(o)) o.set('fill', shapeFilled.value ? o.stroke : 'transparent');
  });
};
const bringToFront = () => mutateSelection(o => (o.z = nextZ())).then(restack);
const sendToBack = () => {
  const minZ = Math.min(0, ...[...objects.values()].map(o => o.z || 0));
  let z = minZ - selection.value.length;
  return mutateSelection(o => (o.z = z++)).then(restack);
};
function restack() {
  if (!canvas) return;
  const sorted = [...canvas.getObjects()].sort((a: any, b: any) => (a.z || 0) - (b.z || 0));
  sorted.forEach((o, i) => canvas!.moveObjectTo(o, i));
  canvas.requestRenderAll();
}
const deleteSelection = () => deleteObjects(selection.value);

// ---------- images ----------
// The image appears at once from the local file; it is stored (and shared) when the upload finishes.
// Its stored src is the Storage link, so the shared copy never reloads it here.
async function insertImageFile(file: File, at?: fabric.Point) {
  if (!file.type.startsWith('image/') || !canvas) return;
  let img: BoardObject | null = null;
  let localUrl = '';
  try {
    const blob = await downscaleImage(file);
    localUrl = URL.createObjectURL(blob);
    const upload = (async () => {
      await ensureBoard();
      const ext = blob.type === 'image/png' ? 'png' : 'jpg';
      const path = `rooms/${props.roomId}/boards/${props.boardId}/${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}.${ext}`;
      const snap = await uploadBytes(storageRef(storage, path), blob, { contentType: blob.type });
      return getDownloadURL(snap.ref);
    })();
    img = await createImage(localUrl, at || viewportCenter(), 480, nextZ());
    insertByZ(prepare(img));
    canvas.setActiveObject(img);
    canvas.requestRenderAll();
    showToast(t('wb.uploadingImage'), true);
    const url = await upload;
    (img as any).getSrc = () => url;
    record(new Map([[img.id, null]]), [img.id]);
    await persist([img]);
    showToast(t('wb.imageAdded'));
  } catch (e) {
    console.error('[whiteboard] image upload failed', e);
    if (img) removeLocal(img.id);
    canvas?.requestRenderAll();
    showToast(t('wb.imageFailed'));
  }
}
/** An image by URL (AI sketch from the chat), in the middle of the view. */
async function insertImageUrl(url: string) {
  try {
    await ensureBoard();
    await addObjects([await createImage(url, viewportCenter(), 480, nextZ())]);
    showToast(t('wb.imageAdded'));
  } catch (e) {
    console.error('[whiteboard] image insert failed', e);
    showToast(t('wb.imageFailed'));
  }
}
const onFilePicked = (e: Event) => {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  if (file) insertImageFile(file);
  input.value = '';
};
// ---------- copy / cut / paste (Ctrl/Cmd + C / X / V) ----------
/** Copies the selected objects (absolute positions); the system clipboard gets a marker so paste knows they are ours. */
const onCopy = (e: ClipboardEvent, cut = false) => {
  if (isTyping(e) || !boardFocused || !canvas) return;
  const tops = topsOf(selection.value);
  if (!tops.length || !e.clipboardData) return;
  e.preventDefault();
  const items = tops.sort((a, b) => a.z - b.z).map(o => stateOf(o));
  e.clipboardData.setData('text/plain', setClip(items));
  if (cut) deleteSelection();
};
const onCut = (e: ClipboardEvent) => onCopy(e, true);

/** Gives a pasted object (and every object inside a pasted group) a new identity. */
function freshIdentity(obj: fabric.FabricObject, z: number) {
  assignBoardIdentity(obj, z);
  if (obj instanceof fabric.Group) obj.getObjects().forEach(child => isBoardObject(child) && freshIdentity(child, child.z ?? 0));
}

/** Pastes copied objects a little down-right of the originals (further on each paste), selected, as one undo step. */
async function pasteObjects(clip: BoardClip) {
  if (!canvas) return;
  clip.pastes += 1;
  const offset = 24 * clip.pastes;
  const idMap = new Map<string, string>();
  const pasted: BoardObject[] = [];
  for (const item of clip.items) {
    const obj = await enliven({ ...item.fabric, locked: false });
    if (!obj) continue;
    const oldId = obj.id;
    freshIdentity(obj, nextZ());
    idMap.set(oldId, obj.id);
    obj.set({ left: (obj.left || 0) + offset, top: (obj.top || 0) + offset });
    obj.setCoords();
    pasted.push(obj);
  }
  // Arrows keep their attachments only to objects pasted with them; other ends stay where they are
  pasted.forEach(o => {
    if (!(o instanceof Connector)) return;
    o.startId = o.startId ? idMap.get(o.startId) ?? null : null;
    o.endId = o.endId ? idMap.get(o.endId) ?? null : null;
  });
  if (!pasted.length) return;
  if (isolated.value) exitGroup();
  tool.value = 'select';
  await addObjects(pasted, { select: false });
  canvas.discardActiveObject();
  canvas.setActiveObject(pasted.length === 1 ? pasted[0] : new fabric.ActiveSelection(pasted, { canvas }));
  canvas.requestRenderAll();
}

const onPaste = (e: ClipboardEvent) => {
  if (isTyping(e)) return;
  const clip = clipFor(e.clipboardData?.getData('text/plain') || '');
  if (clip) {
    e.preventDefault();
    pasteObjects(clip);
    return;
  }
  const file = [...(e.clipboardData?.items || [])].find(i => i.type.startsWith('image/'))?.getAsFile();
  if (file) {
    e.preventDefault();
    insertImageFile(file);
  }
};
const onDrop = (e: DragEvent) => {
  const file = e.dataTransfer?.files?.[0];
  if (!file || !canvas) return;
  e.preventDefault();
  insertImageFile(file, canvas.getScenePoint(e as any));
};

// ---------- AI ----------
/** Gives an SVG intrinsic width/height (from its viewBox) so it loads as an image with a real size. */
function sizedSvg(svg: string, fallback = 512) {
  const open = svg.match(/<svg\b[^>]*>/i)?.[0];
  if (!open) return svg;
  if (/\swidth=/.test(open) && /\sheight=/.test(open)) return svg;
  const vb = open.match(/viewBox=["']([^"']+)["']/i)?.[1]?.split(/[\s,]+/).map(Number);
  const [w, h] = vb && vb.length === 4 ? [vb[2], vb[3]] : [fallback, fallback];
  return svg.replace(open, open.replace(/<svg\b/i, `<svg width="${w}" height="${h}"`));
}

async function svgObject(svg: string, center: fabric.Point, maxSide: number) {
  const img = await createImage(svgToDataUrl(sizedSvg(svg)), center, maxSide, nextZ());
  return img;
}

// While the AI works, a frame with a calm animation (and the request in light text) marks where the result will land.
// The frames travel in presence, so everyone on the board sees them (gone with the presence doc if the tab closes).
const aiPending = ref<AiPendingFrame[]>([]);
let pendingSeq = 0;
const sharePending = () => sync?.updatePresence({ aiPending: aiPending.value.map(p => ({ ...p })) }, true);
const addPending = (center: fabric.Point, w: number, h: number, prompt: string) => {
  const id = ++pendingSeq;
  aiPending.value.push({ id, x: center.x, y: center.y, w, h, prompt });
  sharePending();
  return () => {
    aiPending.value = aiPending.value.filter(p => p.id !== id);
    sharePending();
  };
};
const shownPending = computed(() => [
  ...aiPending.value.map(p => ({ ...p, key: `me_${p.id}` })),
  ...others.value.flatMap(o => (o.aiPending || []).map(p => ({ ...p, key: `${o.uid}_${p.id}` })))
]);
const pendingStyle = (p: AiPendingFrame) => {
  void viewTick.value;
  const v = canvas?.viewportTransform;
  if (!v) return { display: 'none' };
  const z = v[0];
  return { left: `${(p.x - p.w / 2) * z + v[4]}px`, top: `${(p.y - p.h / 2) * z + v[5]}px`, width: `${p.w * z}px`, height: `${p.h * z}px` };
};

async function generateSvg() {
  const prompt = ai.prompt.trim();
  if (!prompt) return;
  ai.error = '';
  ai.prompt = '';
  ai.open = false;
  const center = viewportCenter();
  const done = addPending(center, 360, 360, prompt);
  try {
    const svg = await generateSvgForWhiteboard(prompt);
    await addObjects([await svgObject(svg, center, 360)]);
  } catch (e: any) {
    // The request comes back into the box with the reason
    ai.prompt = prompt;
    ai.error = e?.title || e?.message || t('wb.generationFailed');
    ai.open = true;
  } finally {
    done();
  }
}

/**
 * Selected drawing -> 3 professional design sketches (refine) or 3 realistic product images (render), fal.ai
 * image-to-image. Three frames appear to the right of the drawing at once (shared with everyone on the board),
 * and the images land in them in the drawing's own proportions; the server also posts them to the chat.
 */
async function boardToImages(mode: 'refine' | 'render') {
  const list = selection.value.filter(o => !(o instanceof fabric.Textbox));
  if (!list.length || ai.busy || !canvas) return;
  ai.busy = true;
  const notes = selection.value.filter(o => o instanceof fabric.Textbox).map(o => (o as fabric.Textbox).text || '').join(' ').slice(0, 300);
  const rects = list.map(o => o.getBoundingRect());
  const minX = Math.min(...rects.map(r => r.left)), minY = Math.min(...rects.map(r => r.top));
  const maxX = Math.max(...rects.map(r => r.left + r.width)), maxY = Math.max(...rects.map(r => r.top + r.height));
  // Frames in the drawing's proportions: height 200-360, width at most 480
  const ratio = Math.max(maxX - minX, 1) / Math.max(maxY - minY, 1);
  let fh = Math.min(Math.max(maxY - minY, 200), 360);
  let fw = fh * ratio;
  if (fw > 480) {
    fw = 480;
    fh = fw / ratio;
  }
  const GAP = 24;
  const centers = [0, 1, 2].map(i => new fabric.Point(maxX + 40 + fw / 2 + i * (fw + GAP), (minY + maxY) / 2));
  const label = t(mode === 'render' ? 'wb.renderPending' : 'wb.refinePending');
  const dones = centers.map(c => addPending(c, fw, fh, label));
  try {
    const png = await renderObjects(list, { maxW: 1024, maxH: 1024, format: 'png', background: '#ffffff', maxUpscale: 8 });
    const urls = await sketchFromBoard(png, mode, notes);
    const images = await Promise.all(urls.slice(0, 3).map((url, i) => createImage(url, centers[i], Math.max(fw, fh), nextZ())));
    // Fit each image inside its frame (the result keeps the drawing's proportions, give or take a few pixels)
    images.forEach(img => {
      const s = Math.min(fw / (img.width || fw), fh / (img.height || fh));
      img.set({ scaleX: s, scaleY: s });
      img.setCoords();
    });
    if (!images.length) throw new Error('no images');
    await addObjects(images, { select: false });
    showToast(t(mode === 'render' ? 'wb.renderDone' : 'wb.refineDone'));
  } catch (e) {
    console.error('[whiteboard] board images failed', e);
    showToast(t('wb.sketchGenFailed'));
  } finally {
    dones.forEach(d => d());
    ai.busy = false;
  }
}

// ---------- sharing ----------
async function shareToChat() {
  if (!canvas) return;
  await ensureBoard();
  const thumb = await renderThumbnail(canvas.getObjects()).catch(() => '');
  await roomStore.setBoardPrivacy(props.boardId, false, thumb);
  showToast(t('wb.sharedToast'));
}
async function makePrivate() {
  if (!window.confirm(t('wb.makePrivateConfirm'))) return;
  await roomStore.setBoardPrivacy(props.boardId, true);
  showToast(t('wb.nowPrivate'));
}
async function sendAsImage() {
  if (!canvas?.getObjects().length) return showToast(t('wb.empty'));
  const url = await renderSnapshot(canvas.getObjects());
  const blob = await (await fetch(url)).blob();
  emit('share', new File([blob], `whiteboard_${Date.now()}.png`, { type: 'image/png' }));
}
async function downloadPng() {
  if (!canvas?.getObjects().length) return showToast(t('wb.empty'));
  const a = document.createElement('a');
  a.href = await renderSnapshot(canvas.getObjects());
  a.download = `whiteboard_${Date.now()}.png`;
  a.click();
}

// ---------- keyboard ----------
const isTyping = (e: Event) => {
  const el = e.target as HTMLElement | null;
  if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable)) return true;
  return canvas?.getActiveObjects().some(o => o instanceof fabric.IText && o.isEditing) ?? false;
};
const SHORTCUTS: Record<string, Tool> = { v: 'select', h: 'hand', p: 'pen', e: 'eraser', n: 'sticky', t: 'text', r: 'rect', o: 'ellipse', a: 'arrow' };

// Ctrl/Cmd+A belongs to the board only when the user last clicked or tapped inside it (the chat sits beside it)
const rootEl = ref<HTMLElement | null>(null);
let boardFocused = true; // a board that was just opened is where the user is working
const trackFocus = (e: PointerEvent) => (boardFocused = Boolean(rootEl.value?.contains(e.target as Node)));

/** Selects every object on the board that can be selected (not locked, not being moved by someone else). */
async function selectAllObjects() {
  if (!canvas) return;
  if (isolated.value) exitGroup();
  if (tool.value !== 'select') {
    tool.value = 'select';
    await nextTick();
  }
  window.getSelection()?.removeAllRanges();
  const list = canvas.getObjects().filter(o => isBoardObject(o) && o.selectable !== false && !(o as BoardObject).locked);
  canvas.discardActiveObject();
  if (list.length === 1) canvas.setActiveObject(list[0]);
  else if (list.length > 1) canvas.setActiveObject(new fabric.ActiveSelection(list, { canvas }));
  canvas.requestRenderAll();
}

function onKeyDown(e: KeyboardEvent) {
  if (isTyping(e)) return;
  const mod = e.ctrlKey || e.metaKey;
  if (mod && e.key.toLowerCase() === 'a') {
    if (!boardFocused) return;
    e.preventDefault();
    selectAllObjects();
  } else if (mod && e.key.toLowerCase() === 'g') {
    e.preventDefault();
    if (e.shiftKey) ungroupSelection();
    else groupSelection();
  } else if (mod && e.shiftKey && e.key.toLowerCase() === 'l') {
    e.preventDefault();
    toggleLock();
  } else if (mod && e.key.toLowerCase() === 'z') {
    e.preventDefault();
    (e.shiftKey ? history.redo() : history.undo()).then(refreshHistoryFlags);
  } else if (mod && e.key.toLowerCase() === 'y') {
    e.preventDefault();
    history.redo().then(refreshHistoryFlags);
  } else if (e.key === 'Delete' || e.key === 'Backspace') {
    if (selection.value.length) {
      e.preventDefault();
      deleteSelection();
    }
  } else if (e.key === ' ') {
    if (!spaceDown) {
      spaceDown = true;
      canvas?.setCursor('grab');
    }
    e.preventDefault();
  } else if (e.key === 'Escape') {
    if (isolated.value) return exitGroup();
    tool.value = 'select';
    canvas?.discardActiveObject();
    canvas?.requestRenderAll();
  } else if (!mod && SHORTCUTS[e.key.toLowerCase()]) {
    tool.value = SHORTCUTS[e.key.toLowerCase()];
  }
}
const onKeyUp = (e: KeyboardEvent) => {
  if (e.key === ' ') spaceDown = false;
};

// ---------- presence overlay ----------
const viewTick = ref(0); // re-evaluates cursor positions after pan/zoom
const cursorStyle = (p: PresenceDoc) => {
  void viewTick.value;
  if (!canvas || p.x == null || p.y == null) return { display: 'none' };
  const pt = new fabric.Point(p.x, p.y).transform(canvas.viewportTransform);
  return { transform: `translate(${pt.x}px, ${pt.y}px)` };
};

// Dot grid follows the viewport (pan + zoom)
const gridStyle = computed(() => {
  void viewTick.value;
  const vpt = canvas?.viewportTransform;
  if (!vpt) return {};
  // Zoomed out, every other dot row is dropped so the grid never turns into a grey wash
  let size = 22 * vpt[0];
  while (size < 16) size *= 2;
  return { backgroundSize: `${size}px ${size}px`, backgroundPosition: `${vpt[4]}px ${vpt[5]}px` };
});

let lastVpt = '';
function drawOverlay() {
  viewTick.value++;
  const o = overlayEl.value;
  if (!o || !canvas) return;
  // The top layer (pen stroke in progress, QuickShape preview) is drawn in screen pixels: after a pan or
  // zoom anything left on it would hang at the old position as a ghost, so it is cleared unless a stroke
  // is being drawn right now
  const vpt = canvas.viewportTransform.join(',');
  if (vpt !== lastVpt) {
    lastVpt = vpt;
    if (!(canvas as any)._isCurrentlyDrawing) {
      if (quick) resetQuickShape();
      canvas.clearContext(canvas.contextTop);
    }
  }
  const ctx = o.getContext('2d')!;
  const dpr = window.devicePixelRatio || 1;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, o.width, o.height);
  const v = canvas.viewportTransform;
  ctx.setTransform(v[0] * dpr, v[1] * dpr, v[2] * dpr, v[3] * dpr, v[4] * dpr, v[5] * dpr);
  for (const p of others.value) {
    const live = p.live;
    if (!live || live.points.length < 4) continue;
    ctx.strokeStyle = live.color;
    ctx.lineWidth = live.width;
    ctx.lineCap = ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(live.points[0], live.points[1]);
    for (let i = 2; i < live.points.length; i += 2) ctx.lineTo(live.points[i], live.points[i + 1]);
    ctx.stroke();
  }
  // Lock badges and the outline of the group being edited, at constant screen size
  const zoom = canvas.getZoom();
  for (const obj of objects.values()) {
    if (!obj.locked) continue;
    const r = obj.getBoundingRect();
    drawLockBadge(ctx, r.left + r.width, r.top, 1 / zoom);
  }
  if (isolated.value) {
    const r = isolated.value.getBoundingRect();
    ctx.strokeStyle = '#6366f1';
    ctx.lineWidth = 1.5 / zoom;
    ctx.setLineDash([6 / zoom, 4 / zoom]);
    ctx.strokeRect(r.left - 6 / zoom, r.top - 6 / zoom, r.width + 12 / zoom, r.height + 12 / zoom);
    ctx.setLineDash([]);
  }
}

function drawLockBadge(ctx: CanvasRenderingContext2D, x: number, y: number, s: number) {
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(s, s);
  ctx.fillStyle = '#334155';
  ctx.beginPath();
  ctx.arc(0, 0, 10, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(-4.5, -1.5, 9, 6.5);
  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = 1.6;
  ctx.beginPath();
  ctx.arc(0, -2, 3, Math.PI, 0);
  ctx.stroke();
  ctx.restore();
}
watch(others, drawOverlay);

const editingBy = computed(() => {
  const map = new Map<string, PresenceDoc>();
  others.value.forEach(p => p.editing?.forEach(id => map.set(id, p)));
  return map;
});

// ---------- lifecycle ----------
let heartbeat: ReturnType<typeof setInterval> | undefined;

async function load() {
  if (!canvas) return;
  // Board access rules read the card, so a new board's card must exist before listening
  await ensureBoard();
  sync = createBoardSync(props.roomId, props.boardId, authStore.uid);
  sync.listenObjects(async docs => {
    const entries = [...docs.entries()].sort((a, b) => a[1].z - b[1].z);
    for (const [id, data] of entries) await applyDoc(id, data);

    // First open of a v1 board: convert it once (deterministic ids make concurrent conversions harmless)
    const legacyJson = board.value?.metadata?.whiteboardJson;
    if (!entries.length && legacyJson && board.value?.metadata?.boardV !== 2) {
      const converted = await convertLegacyBoard(legacyJson);
      const writes = converted.map((c, i) => ({ ...c, id: `legacy_${i}` }));
      for (const w of writes) await applyDoc(w.id, { z: w.z, fabric: w.fabric, updatedBy: authStore.uid, updatedAt: Date.now() });
      await sync!.commit(writes);
      await roomStore.markBoardMigrated(props.boardId);
    }
    isLoading.value = false;
    canvas?.requestRenderAll();
    if (objects.size) zoomToFit();
  }, applyRemote, err => {
    isLoading.value = false;
    loadError.value = (err as any)?.code === 'permission-denied' ? t('wb.noAccess') : t('wb.loadFailed');
    console.warn('[whiteboard] listener error', err);
  });
  sync.startPresence({ uid: authStore.uid, name: authStore.displayName || t('common.participant'), color: colorFor(authStore.uid) }, list => (others.value = list));
  heartbeat = setInterval(() => sync?.updatePresence({}), 5000);
}

let detachPinch: (() => void) | undefined;

onMounted(async () => {
  await nextTick();
  setupCanvas();
  detachPinch = attachPinchZoom(containerRef.value!, () => canvas, {
    onGestureStart: cancelGesture,
    onZoom: zoom => (zoomPct.value = Math.round(zoom * 100))
  });
  await load();
  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('keyup', onKeyUp);
  window.addEventListener('paste', onPaste);
  window.addEventListener('copy', onCopy);
  window.addEventListener('cut', onCut);
  document.addEventListener('pointerdown', trackFocus, true);
});

onBeforeUnmount(async () => {
  document.removeEventListener('pointerdown', trackFocus, true);
  window.removeEventListener('keydown', onKeyDown);
  window.removeEventListener('keyup', onKeyUp);
  window.removeEventListener('paste', onPaste);
  window.removeEventListener('copy', onCopy);
  window.removeEventListener('cut', onCut);
  clearInterval(heartbeat);
  clearTimeout(quickTimer);
  detachPinch?.();
  resizeObserver?.disconnect();
  if (isolated.value) exitGroup();
  const isEmptyDraft = !objects.size && isMine.value && isPrivate.value && !board.value?.metadata?.wasPublished && !loadError.value;
  if (isEmptyDraft) await roomStore.deleteEmptyDraft(props.boardId);
  else await writeThumbnail();
  await sync?.stop();
  canvas?.dispose();
  canvas = null;
});

const handleCloseRequest = async () => {
  await writeThumbnail();
  emit('close');
};

defineExpose({ flush: writeThumbnail, handleCloseRequest, insertImageUrl });

const tools = computed<{ id: Tool; icon: any; label: string; key: string }[]>(() => [
  { id: 'select', icon: MousePointer2, label: t('wb.toolSelect'), key: 'V' },
  { id: 'hand', icon: Hand, label: t('wb.toolPan'), key: 'H' },
  { id: 'pen', icon: PenLine, label: t('wb.toolPen'), key: 'P' },
  { id: 'eraser', icon: Eraser, label: t('wb.toolEraser'), key: 'E' },
  { id: 'sticky', icon: StickyIcon, label: t('wb.toolSticky'), key: 'N' },
  { id: 'text', icon: Type, label: t('wb.toolText'), key: 'T' },
  { id: 'rect', icon: Square, label: t('wb.toolRect'), key: 'R' },
  { id: 'ellipse', icon: Circle, label: t('wb.toolEllipse'), key: 'O' },
  { id: 'arrow', icon: MoveUpRight, label: t('wb.toolArrow'), key: 'A' }
]);
</script>

<template>
  <div ref="rootEl" class="h-full w-full flex flex-col bg-slate-900 text-slate-100 select-none">
    <!-- Header -->
    <div class="h-12 shrink-0 flex items-center gap-2 px-3 min-w-0 border-b border-slate-800 bg-slate-950">
      <span class="text-sm font-semibold truncate">{{ t('msg.boardOf', { name: creatorName }) }}</span>
      <span
        class="px-2 py-0.5 rounded-full text-[10px] font-semibold flex items-center gap-1 shrink-0"
        :class="isPrivate ? 'bg-slate-800 text-slate-400' : 'bg-emerald-500/15 text-emerald-400'"
      >
        <component :is="isPrivate ? Lock : Globe" class="w-3 h-3" />{{ isPrivate ? t('msg.private') : t('wb.live') }}
      </span>
      <div class="flex -space-x-1.5 ml-1 shrink-0" :class="{ hidden: compact && others.length > 3 }">
        <span
          v-for="p in others"
          :key="p.uid"
          class="w-6 h-6 rounded-full border-2 border-slate-950 text-[10px] font-bold flex items-center justify-center text-ink"
          :style="{ background: p.color }"
          :title="p.name"
        >{{ p.name.slice(0, 1).toUpperCase() }}</span>
      </div>
      <div class="flex-1"></div>
      <button v-if="isMine && isPrivate" class="wb-btn bg-emerald-600 hover:bg-emerald-500 text-white" @click="shareToChat" :title="t('wb.shareTitle')">
        <Globe class="w-3.5 h-3.5" /><span v-if="!compact">{{ t('wb.share') }}</span>
      </button>
      <button v-if="isMine && !isPrivate" class="wb-btn" @click="makePrivate" :title="t('wb.makePrivateTitle')">
        <Lock class="w-3.5 h-3.5" /><span v-if="!compact">{{ t('wb.makePrivate') }}</span>
      </button>
      <button class="wb-btn" @click="sendAsImage" :title="t('wb.sendImage')"><Send class="w-3.5 h-3.5" /></button>
      <button class="wb-btn" @click="downloadPng" :title="t('wb.downloadPng')"><Download class="w-3.5 h-3.5" /></button>
      <button class="wb-btn" @click="handleCloseRequest" :title="t('common.close')"><X class="w-4 h-4" /></button>
    </div>

    <div class="flex-1 relative overflow-hidden">
      <!-- Canvas -->
      <div
        ref="containerRef"
        class="absolute inset-0 wb-grid touch-none"
        :style="gridStyle"
        @dragover.prevent
        @drop="onDrop"
      >
        <canvas ref="canvasEl"></canvas>
        <canvas ref="overlayEl" class="absolute inset-0 pointer-events-none"></canvas>

        <!-- AI at work: where its result will appear -->
        <div v-for="p in shownPending" :key="p.key" class="wb-pending absolute pointer-events-none z-10" :style="pendingStyle(p)">
          <div class="wb-pending-dots"><span></span><span></span><span></span></div>
          <p class="wb-pending-text">{{ p.prompt }}</p>
        </div>

        <!-- Remote cursors -->
        <template v-for="p in others" :key="p.uid">
          <div class="absolute left-0 top-0 pointer-events-none z-10 transition-transform duration-75" :style="cursorStyle(p)">
            <svg width="18" height="18" viewBox="0 0 24 24" :fill="p.color" stroke="white" stroke-width="1.5"><path d="M4 2l16 9-7 2-3 7z" /></svg>
            <span class="ml-3 -mt-1 inline-block px-1.5 py-0.5 rounded text-[10px] font-semibold text-ink whitespace-nowrap" :style="{ background: p.color }">{{ p.name }}</span>
          </div>
        </template>
      </div>

      <div v-if="isLoading" class="absolute inset-0 flex items-center justify-center bg-slate-900/60 z-20">
        <div class="w-8 h-8 border-2 border-indigo-400 border-t-transparent rounded-full animate-spin"></div>
      </div>
      <div v-if="loadError" class="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-slate-900/90 z-30 text-sm text-slate-300">
        <Lock class="w-6 h-6 text-slate-500" />{{ loadError }}
        <button class="wb-btn" @click="emit('close')">{{ t('common.close') }}</button>
      </div>

      <!-- Tool rail -->
      <div
        class="absolute z-20 flex gap-1 p-1.5 rounded-2xl bg-slate-950/90 border border-slate-800 shadow-xl"
        :class="compact
          ? 'wb-rail-bottom left-2 right-2 bottom-2 flex-row items-center overflow-x-auto no-scrollbar'
          : 'left-3 top-1/2 -translate-y-1/2 flex-col'"
      >
        <button
          v-for="tl in tools"
          :key="tl.id"
          class="wb-tool"
          :class="{ 'wb-tool-active': tool === tl.id }"
          :title="`${tl.label} (${tl.key})`"
          @click="tool = tl.id"
        >
          <component :is="tl.icon" class="w-4 h-4" v-bind="tl.id === 'sticky' ? { fill: stickyColor, color: '#0f172a', strokeWidth: 1.5 } : {}" />
        </button>
        <button class="wb-tool" :title="t('wb.insertImage')" @click="fileInput?.click()"><ImageIcon class="w-4 h-4" /></button>
        <button v-if="showWhiteboardAi" class="wb-tool text-fuchsia-300" :class="{ 'wb-tool-active': ai.open }" :title="t('wb.generateWith', { name: aiName })" @click="ai.open = !ai.open">
          <Sparkles class="w-4 h-4" />
        </button>
        <div class="bg-slate-800 shrink-0" :class="compact ? 'w-px h-6 mx-1' : 'h-px my-1'"></div>
        <button class="wb-tool" :disabled="!canUndo" :title="t('wb.undo')" @click="history.undo().then(refreshHistoryFlags)"><Undo2 class="w-4 h-4" /></button>
        <button class="wb-tool" :disabled="!canRedo" :title="t('wb.redo')" @click="history.redo().then(refreshHistoryFlags)"><Redo2 class="w-4 h-4" /></button>
        <input ref="fileInput" type="file" accept="image/*" class="hidden" @change="onFilePicked" />
      </div>

      <!-- Tool options -->
      <div
        v-if="['pen', 'rect', 'ellipse', 'text', 'sticky', 'arrow'].includes(tool) || selectionKinds.any"
        class="absolute top-3 z-20 flex justify-center pointer-events-none"
        :class="compact ? 'left-2 right-2 top-2' : 'left-16 right-3'"
      >
      <div
        class="pointer-events-auto flex items-center gap-2 px-2.5 py-1.5 rounded-xl bg-slate-950/90 border border-slate-800 shadow-xl"
        :class="compact ? 'max-w-full flex-nowrap overflow-x-auto no-scrollbar [&>*]:shrink-0' : 'flex-wrap'"
      >
        <template v-if="tool === 'sticky' || selectionKinds.sticky">
          <button
            v-for="c in STICKY_COLORS"
            :key="c"
            class="w-5 h-5 rounded-md border border-slate-700"
            :class="{ 'ring-2 ring-indigo-400': stickyColor === c }"
            :style="{ background: c }"
            @click="applyStickyColor(c)"
          ></button>
        </template>
        <template v-else>
          <button
            v-for="c in COLORS"
            :key="c"
            class="w-5 h-5 rounded-full border border-slate-700"
            :class="{ 'ring-2 ring-indigo-400': color === c }"
            :style="{ background: c }"
            @click="applyColor(c)"
          ></button>
        </template>
        <template v-if="tool === 'pen'">
          <div class="w-px h-5 bg-slate-800"></div>
          <button
            v-for="w in PEN_WIDTHS"
            :key="w.value"
            class="wb-chip inline-flex items-center gap-1"
            :class="{ 'wb-chip-active': penWidth === w.value }"
            :title="t('wb.strokeWidth')"
            @click="penWidth = w.value"
          >
            <span class="rounded-full bg-current" :style="{ width: `${w.dot}px`, height: `${w.dot}px` }"></span>{{ t(w.label) }}
          </button>
        </template>
        <template v-if="tool === 'rect' || tool === 'ellipse' || selectionKinds.fillable">
          <div class="w-px h-5 bg-slate-800"></div>
          <button class="wb-chip" :class="{ 'wb-chip-active': shapeFilled }" @click="toggleFill">{{ t('wb.fill') }}</button>
        </template>
        <template v-if="selectionKinds.connector">
          <div class="w-px h-5 bg-slate-800"></div>
          <button class="wb-chip" :class="{ 'wb-chip-active': selection.every(o => (o as any).arrowStart) }" :title="t('wb.arrowStartTitle')" @click="toggleArrowHead('arrowStart')">{{ t('wb.arrowStart') }}</button>
          <button class="wb-chip" :class="{ 'wb-chip-active': selection.every(o => (o as any).arrowEnd) }" :title="t('wb.arrowEndTitle')" @click="toggleArrowHead('arrowEnd')">{{ t('wb.arrowEnd') }}</button>
        </template>
        <template v-if="selectionKinds.any">
          <div class="w-px h-5 bg-slate-800"></div>
          <button v-if="selectionKinds.groupable" class="wb-tool !w-7 !h-7" :title="t('wb.group')" @click="groupSelection"><GroupIcon class="w-3.5 h-3.5" /></button>
          <button v-if="selectionKinds.group" class="wb-tool !w-7 !h-7" :title="t('wb.ungroup')" @click="ungroupSelection"><Ungroup class="w-3.5 h-3.5" /></button>
          <button
            class="wb-tool !w-7 !h-7"
            :class="{ 'text-amber-300': selectionLocked }"
            :title="selectionLocked ? t('wb.unlock') : t('wb.lock')"
            @click="toggleLock"
          ><component :is="selectionLocked ? Lock : LockOpen" class="w-3.5 h-3.5" /></button>
          <button class="wb-tool !w-7 !h-7" :title="t('wb.toFront')" @click="bringToFront"><ArrowUpToLine class="w-3.5 h-3.5" /></button>
          <button class="wb-tool !w-7 !h-7" :title="t('wb.toBack')" @click="sendToBack"><ArrowDownToLine class="w-3.5 h-3.5" /></button>
          <button
            v-if="showSketch && selectionKinds.sketchable"
            class="wb-chip text-sky-300"
            :disabled="ai.busy"
            :title="t('wb.refineTitle')"
            @click="boardToImages('refine')"
          ><Wand2 class="w-3.5 h-3.5" /> {{ t('wb.refine') }}</button>
          <button
            v-if="showSketch && selectionKinds.sketchable"
            class="wb-chip text-sky-300"
            :disabled="ai.busy"
            :title="t('wb.renderTitle')"
            @click="boardToImages('render')"
          ><ImageIcon class="w-3.5 h-3.5" /> {{ t('wb.render') }}</button>
          <button class="wb-tool !w-7 !h-7 text-rose-400" :title="t('wb.delete')" @click="deleteSelection"><Trash2 class="w-3.5 h-3.5" /></button>
        </template>
      </div>
      </div>

      <div
        v-if="isolated"
        class="absolute left-1/2 -translate-x-1/2 z-20 flex items-center gap-2 px-3 py-1.5 rounded-lg bg-indigo-600/90 text-white text-[11px] shadow-xl"
        :class="compact ? 'bottom-28' : 'bottom-14'"
      >
        {{ t('wb.editingGroup') }}
        <button class="underline" @click="exitGroup">{{ t('wb.done') }}</button>
      </div>

      <!-- Someone else is editing the selection -->
      <div
        v-if="selection.length && selection.some(o => editingBy.has(o.id))"
        class="absolute left-1/2 -translate-x-1/2 top-14 z-20 px-2 py-1 rounded-lg bg-amber-500/15 text-amber-300 text-[11px]"
      >
        {{ t('wb.isEditing', { name: editingBy.get(selection.find(o => editingBy.has(o.id))!.id)?.name || '' }) }}
      </div>

      <!-- AI generate panel -->
      <div
        v-if="ai.open && showWhiteboardAi"
        class="absolute z-30 p-3 rounded-2xl bg-slate-950/95 border border-slate-800 shadow-2xl"
        :class="compact ? 'left-2 right-2 bottom-[68px]' : 'left-16 top-1/2 -translate-y-1/2 w-72'"
      >
        <p class="text-xs font-semibold mb-2 flex items-center gap-1.5"><Sparkles class="w-3.5 h-3.5 text-fuchsia-300" /> {{ t('wb.generateSvg', { name: aiName }) }}</p>
        <textarea
          v-model="ai.prompt"
          rows="3"
          :placeholder="t('wb.promptPlaceholder')"
          class="w-full text-xs rounded-lg bg-slate-900 border border-slate-700 p-2 outline-none focus:border-indigo-500 resize-none select-text"
          @keydown.enter.exact.prevent="generateSvg"
        ></textarea>
        <p v-if="ai.error" class="text-[11px] text-rose-400 mt-1">{{ ai.error }}</p>
        <div class="flex justify-end gap-2 mt-2">
          <button class="wb-chip" @click="ai.open = false">{{ t('common.cancel') }}</button>
          <button class="wb-chip wb-chip-active" :disabled="ai.busy || !ai.prompt.trim()" @click="generateSvg">
            {{ ai.busy ? t('wb.generating') : t('wb.generate') }}
          </button>
        </div>
      </div>

      <!-- Zoom -->
      <div class="absolute z-20 flex items-center gap-1 px-1.5 py-1 rounded-xl bg-slate-950/90 border border-slate-800 shadow-xl text-xs" :class="compact ? 'right-2 bottom-[68px]' : 'right-3 bottom-3'">
        <button class="wb-tool !w-7 !h-7" :title="t('wb.zoomOut')" @click="zoomBy(1 / 1.2)"><Minus class="w-3.5 h-3.5" /></button>
        <button class="w-12 text-center text-slate-300 hover:text-ink" :title="t('wb.zoomFit')" @click="zoomToFit">{{ zoomPct }}%</button>
        <button class="wb-tool !w-7 !h-7" :title="t('wb.zoomIn')" @click="zoomBy(1.2)"><Plus class="w-3.5 h-3.5" /></button>
      </div>

      <div
        v-if="toast"
        class="absolute left-1/2 -translate-x-1/2 z-30 max-w-[calc(100%-1rem)] px-3 py-1.5 rounded-lg bg-slate-950/95 border border-slate-700 text-xs shadow-xl"
        :class="compact ? 'bottom-[116px]' : 'bottom-4'"
      >
        {{ toast }}
      </div>
    </div>
  </div>
</template>

<style scoped>
.wb-pending {
  border: 1.5px dashed rgb(56 189 248 / 0.55);
  border-radius: 14px;
  overflow: hidden;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 12px;
  background: linear-gradient(110deg, rgb(56 189 248 / 0.05) 30%, rgb(56 189 248 / 0.16) 50%, rgb(56 189 248 / 0.05) 70%);
  background-size: 250% 100%;
  animation: wb-shimmer 2.2s ease-in-out infinite;
}
.wb-pending-dots { display: flex; gap: 6px; }
.wb-pending-dots span {
  width: 8px; height: 8px; border-radius: 9999px; background: rgb(56 189 248 / 0.7);
  animation: wb-bounce 1.2s ease-in-out infinite;
}
.wb-pending-dots span:nth-child(2) { animation-delay: 0.15s; }
.wb-pending-dots span:nth-child(3) { animation-delay: 0.3s; }
.wb-pending-text {
  max-width: 100%; font-size: 12px; line-height: 1.4; color: rgb(148 163 184 / 0.85); text-align: center;
  display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden;
}
@keyframes wb-shimmer { 0% { background-position: 100% 0; } 100% { background-position: -150% 0; } }
@keyframes wb-bounce { 0%, 80%, 100% { transform: translateY(0); opacity: 0.45; } 40% { transform: translateY(-6px); opacity: 1; } }
@media (prefers-reduced-motion: reduce) {
  .wb-pending, .wb-pending-dots span { animation: none; }
}
/* The board itself stays light in both themes (ink colours are chosen for a light surface) */
.wb-grid {
  background-color: #f9fafb;
  background-image: radial-gradient(#d1d5db 1px, transparent 1px);
  background-size: 22px 22px;
}
.wb-btn {
  display: inline-flex;
  flex-shrink: 0;
  white-space: nowrap;
  align-items: center;
  gap: 0.375rem;
  padding: 0.375rem 0.625rem;
  border-radius: 0.375rem;
  font-size: 0.75rem;
  font-weight: 600;
  background: rgb(var(--c-n-800));
  color: rgb(var(--c-n-200));
}
.wb-btn:hover {
  background: rgb(var(--c-n-700));
}
.wb-tool {
  width: 2.25rem;
  height: 2.25rem;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 0.375rem;
  color: rgb(var(--c-n-300));
}
.wb-rail-bottom .wb-tool {
  flex-shrink: 0;
}
/* Finger-sized targets on touch screens */
@media (pointer: coarse) {
  .wb-tool:not([class*='!w-']) {
    width: 2.625rem;
    height: 2.625rem;
  }
  .wb-btn {
    padding: 0.5rem 0.75rem;
  }
  .wb-chip {
    padding: 0.4rem 0.65rem;
  }
}
.wb-tool:hover:not(:disabled) {
  background: rgb(var(--c-n-800));
  color: rgb(var(--c-ink));
}
.wb-tool:disabled {
  opacity: 0.35;
}
.wb-tool-active {
  background: rgb(var(--c-blue-600)) !important;
  color: white !important;
}
.wb-chip {
  display: inline-flex;
  align-items: center;
  gap: 0.25rem;
  padding: 0.25rem 0.5rem;
  border-radius: 0.5rem;
  font-size: 0.7rem;
  font-weight: 600;
  background: rgb(var(--c-n-800));
  color: rgb(var(--c-n-300));
}
.wb-chip:disabled {
  opacity: 0.5;
}
.wb-chip-active {
  background: rgb(var(--c-blue-600));
  color: white;
}
</style>
