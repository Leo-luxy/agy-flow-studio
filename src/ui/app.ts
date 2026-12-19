import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import { z } from 'zod';

interface AssetItem {
  id: string;
  shotId?: string | null;
  assetType: 'image' | 'video' | 'audio' | 'final';
  take: number;
  title: string;
  downloadState?: 'remote_preview' | 'downloaded';
  filePath?: string;
  previewFilePath?: string;
  remoteUrl?: string;
  mimeType: string;
  sizeBytes: number;
  modelUsed?: string;
  promptUsed?: string;
  status: string;
  createdAt: string;
}

interface ShotItem {
  id: string;
  order: number;
  title: string;
  summary: string;
  prompt: string;
  plannedModel?: string;
  actualModel?: string | null;
  durationSec?: number;
  cameraNote?: string;
  status: string;
  elapsedSec?: number | null;
  approvedAssetId?: string | null;
  note?: string | null;
}

interface ProjectData {
  id: string;
  title: string;
  theme?: string;
  aspectRatio: string;
  targetDurationSec?: number;
  engine: string;
  liveStatus?: {
    stage: string;
    status: string;
    channel?: string;
    activeModel?: string;
    actionText?: string;
    activeShotId?: string | null;
    progress?: number;
    waitReason?: string | null;
    startedAt?: string;
    updatedAt?: string;
  };
  shots: ShotItem[];
  assets: AssetItem[];
}

interface DashboardState {
  conversationId?: string;
  activeProjectId?: string | null;
  activeProject?: ProjectData | null;
  projects?: Array<{
    id: string;
    title: string;
    aspectRatio: string;
    engine: string;
    status: string;
    stage: string;
    shotsCount: number;
    approvedCount: number;
  }>;
  credits?: {
    available: boolean;
    remaining?: number | null;
    total?: number | null;
    usedThisCycle?: number;
    resetDate?: string | null;
    observedAt?: string | null;
    source?: string | null;
  };
  logs?: Array<{ id: string; message: string; at: string }>;
  stages?: Array<{ id: string; label: string }>;
}

interface AnnotationRegion {
  id: string;
  index: number;
  mode: 'point' | 'box' | 'brush';
  color: string;
  normPoint?: { x: number; y: number };
  normBBox?: { x1: number; y1: number; x2: number; y2: number };
  strokes?: Array<Array<{ x: number; y: number }>>;
  brushSizeNorm?: number;
  note: string;
}

const REGION_COLORS = ['#f97316', '#ec4899', '#06b6d4', '#22c55e', '#eab308', '#8b5cf6'];
const CREDITS_CHECK_PROMPT =
  '请在内置浏览器打开 flow.google 查看我当前的剩余 Flow 积分，并调用 flow_record_credits 同步快照。';

const app = new App({ name: 'Flow Studio', version: '1.2.0' }, {});

let state: DashboardState = {};
let currentConversationId = '';
let hasOpenedProjectInView = false;
let busy = '';
let errorMsg = '';
let infoNotice = '';
let showCreditsPopover = false;
let showManualImportBar = false;
let showLogs = false;

let stageAssetId = '';
let stageFrameUrl = '';
let compareMode = false;
let compareAssetAId = '';
let compareSplitPct = 50;
let videoPlaybackRate = 1;

// 香蕉 3 选区标注状态
type DrawTool = 'view' | 'point' | 'box' | 'brush';
let drawTool: DrawTool = 'view';
let brushRadiusPx = 18;
let regions: AnnotationRegion[] = [];
let globalEditInstruction = '';
let keepRestConsistent = true;
let fallbackCopyPrompt = '';
let dragBox: { x1: number; y1: number; x2: number; y2: number } | null = null;
let activeStroke: Array<{ x: number; y: number }> | null = null;

// 图片缓存与限流预览队列
const expandedPrompts = new Set<string>();
const selectedAssetByShot = new Map<string, string>();
const loadedMediaUrls = new Map<string, { url: string; mimeType: string; loading?: boolean }>();
const preloadQueue: AssetItem[] = [];
let preloadRunning = 0;

/** 安全更新舞台截帧 URL，若原值为 Blob URL 则先释放 */
function setStageFrameUrl(nextUrl: string): void {
  if (stageFrameUrl && stageFrameUrl !== nextUrl && stageFrameUrl.startsWith('blob:')) {
    URL.revokeObjectURL(stageFrameUrl);
  }
  stageFrameUrl = nextUrl;
}

/** 释放指定资产缓存的 Blob URL 并移出待加载队列 */
function revokeMediaUrl(assetId: string): void {
  const entry = loadedMediaUrls.get(assetId);
  if (entry?.url && entry.url.startsWith('blob:')) {
    URL.revokeObjectURL(entry.url);
  }
  loadedMediaUrls.delete(assetId);
  for (let i = preloadQueue.length - 1; i >= 0; i -= 1) {
    if (preloadQueue[i].id === assetId) preloadQueue.splice(i, 1);
  }
}

/** 释放当前项目已不再引用的全部旧 Blob URL */
function revokeUnusedMediaUrls(activeAssetIds?: Set<string>): void {
  const keepIds =
    activeAssetIds || new Set((state.activeProject?.assets || []).map((a) => a.id));
  for (const assetId of Array.from(loadedMediaUrls.keys())) {
    if (!keepIds.has(assetId)) {
      revokeMediaUrl(assetId);
    }
  }
  for (let i = preloadQueue.length - 1; i >= 0; i -= 1) {
    if (!keepIds.has(preloadQueue[i].id)) preloadQueue.splice(i, 1);
  }
}

function esc(v: unknown): string {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtBytes(bytes?: number): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes <= 0) return '--';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function fmtTime(iso?: string | null): string {
  if (!iso) return '--';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleTimeString('zh-CN', { hour12: false });
}

function fmtElapsedSince(iso?: string): string {
  if (!iso) return '00:00';
  const sec = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  const m = String(Math.floor(sec / 60)).padStart(2, '0');
  const s = String(sec % 60).padStart(2, '0');
  return `${m}:${s}`;
}

function isDownloaded(asset?: AssetItem | null): boolean {
  if (!asset) return false;
  if (asset.downloadState) return asset.downloadState === 'downloaded';
  return Boolean(asset.filePath);
}

function hasPreviewSource(asset?: AssetItem | null): boolean {
  return Boolean(asset && (asset.filePath || asset.previewFilePath));
}

function shotStatusLabel(st: string): { text: string; cls: string } {
  switch (st) {
    case 'generating':
      return { text: '生成中…', cls: 'pill-info' };
    case 'review':
      return { text: '待审片', cls: 'pill-warn' };
    case 'approved':
      return { text: '已定稿', cls: 'pill-ok' };
    case 'rejected':
      return { text: '退回重做', cls: 'pill-danger' };
    case 'failed':
      return { text: '失败', cls: 'pill-danger' };
    default:
      return { text: '排队中', cls: '' };
  }
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;opacity:0;';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }
}

function applyPayload(sc: any): void {
  if (!sc || typeof sc !== 'object') return;
  if (sc.canceled) return;
  const dash = sc.dashboard || sc;
  if (dash.conversationId) {
    currentConversationId = dash.conversationId;
  }

  const isExplicit = Boolean(sc.explicitProject || dash.explicitProject);
  const isSelectedByUser = Boolean(sc.selectedByUser || dash.selectedByUser);
  const isInitialClean = Boolean(sc.initialClean || dash.initialClean);

  if (isExplicit || isSelectedByUser) {
    if (isInitialClean) {
      hasOpenedProjectInView = false;
      state = {
        ...state,
        ...dash,
        activeProject: null,
        activeProjectId: null,
        logs: [],
      };
      stageAssetId = '';
      setStageFrameUrl('');
      revokeUnusedMediaUrls(new Set());
      regions = [];
    } else {
      hasOpenedProjectInView = Boolean(dash.activeProject);
      if ('activeProject' in dash || 'projects' in dash || 'credits' in dash) {
        state = { ...state, ...dash };
      }
    }
  } else {
    state = {
      ...state,
      ...(dash.conversationId !== undefined ? { conversationId: dash.conversationId } : {}),
      ...(dash.projects !== undefined ? { projects: dash.projects } : {}),
      ...(dash.credits !== undefined ? { credits: dash.credits } : {}),
      ...(dash.stages !== undefined ? { stages: dash.stages } : {}),
      ...(!hasOpenedProjectInView
        ? { activeProject: null, activeProjectId: null, logs: [] }
        : {}),
    };
  }

  const assets = state.activeProject?.assets || [];
  revokeUnusedMediaUrls(new Set(assets.map((a) => a.id)));
  if (sc.importedAssetId) {
    selectAssetForStage(sc.importedAssetId);
    if (typeof sc.importedCount === 'number' && sc.importedCount > 0) {
      infoNotice = `已从系统导入 ${sc.importedCount} 个素材并进入在线审片舞台！`;
    }
  } else if (!stageAssetId && assets.length > 0) {
    const preferred = assets.find((a) => a.assetType === 'final') || assets[0];
    if (preferred) stageAssetId = preferred.id;
  } else if (stageAssetId && !assets.some((a) => a.id === stageAssetId)) {
    setStageFrameUrl('');
    stageAssetId = assets[0]?.id || '';
  }

  for (const a of assets) {
    if (!hasPreviewSource(a)) continue;
    if (a.mimeType.startsWith('image/') || a.previewFilePath || a.id === stageAssetId) {
      enqueueAssetLoad(a);
    }
  }
}

function selectAssetForStage(assetId: string): void {
  if (stageAssetId !== assetId) {
    stageAssetId = assetId;
    setStageFrameUrl('');
    compareMode = false;
    regions = [];
    fallbackCopyPrompt = '';
  }
  const asset = (state.activeProject?.assets || []).find((a) => a.id === assetId);
  if (asset && hasPreviewSource(asset)) enqueueAssetLoad(asset);
}

function base64ToUint8Array(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function enqueueAssetLoad(asset: AssetItem): void {
  if (!hasPreviewSource(asset)) return;
  if (loadedMediaUrls.has(asset.id)) return;
  if (preloadQueue.some((x) => x.id === asset.id)) return;
  preloadQueue.push(asset);
  void drainPreloadQueue();
}

async function drainPreloadQueue(): Promise<void> {
  while (preloadRunning < 2 && preloadQueue.length > 0) {
    const next = preloadQueue.shift();
    if (!next || loadedMediaUrls.has(next.id)) continue;
    preloadRunning += 1;
    void loadAssetPreview(next).finally(() => {
      preloadRunning -= 1;
      void drainPreloadQueue();
    });
  }
}

async function loadAssetPreview(asset: AssetItem): Promise<void> {
  if (!hasPreviewSource(asset)) return;
  const existing = loadedMediaUrls.get(asset.id);
  if (existing && (existing.url || existing.loading)) return;
  loadedMediaUrls.set(asset.id, { url: '', mimeType: asset.mimeType, loading: true });

  try {
    const chunks: Uint8Array[] = [];
    let offset = 0;
    let eof = false;
    while (!eof) {
      const res = await app.callServerTool({
        name: 'app_get_asset_chunk',
        arguments: { assetId: asset.id, offset, chunkSize: 420000 },
      });
      const sc = res?.structuredContent as any;
      if (res?.isError || !sc) {
        throw new Error((res?.content?.[0] as any)?.text || '读取预览流失败');
      }
      if (sc.dataBase64) {
        chunks.push(base64ToUint8Array(sc.dataBase64));
      }
      offset = sc.nextOffset ?? offset;
      eof = Boolean(sc.eof);
    }
    const mime = asset.previewFilePath && !asset.filePath ? 'image/png' : asset.mimeType || 'application/octet-stream';
    const blob = new Blob(chunks, { type: mime });
    const url = URL.createObjectURL(blob);
    // 若读取期间已切换项目或该资产已失效，立即回收新生成的 Blob URL
    const stillActive = (state.activeProject?.assets || []).some((a) => a.id === asset.id);
    if (!stillActive) {
      URL.revokeObjectURL(url);
      revokeMediaUrl(asset.id);
      return;
    }
    const prev = loadedMediaUrls.get(asset.id);
    if (prev?.url && prev.url !== url && prev.url.startsWith('blob:')) {
      URL.revokeObjectURL(prev.url);
    }
    loadedMediaUrls.set(asset.id, { url, mimeType: mime, loading: false });
  } catch (err: any) {
    revokeMediaUrl(asset.id);
    errorMsg = String(err?.message || err);
  }
  render();
}

async function callTool(name: string, args: Record<string, unknown> = {}): Promise<any> {
  busy = name;
  render();
  try {
    const res = await app.callServerTool({ name, arguments: args });
    errorMsg = res?.isError ? ((res.content?.[0] as any)?.text || '操作失败') : '';
    if (res?.structuredContent) applyPayload(res.structuredContent);
    return res;
  } catch (err: any) {
    const raw = String(err?.message || err);
    if (raw.includes('not found on mcp server')) {
      showManualImportBar = true;
      errorMsg = '当前 MCP 进程仍是旧版本缓存，请在 Antigravity 的 MCP Servers 设置中重启 flow-studio_flow_studio 后即可呼出系统文件选择框；也可先用下方「手填路径」导入。';
    } else {
      errorMsg = raw;
    }
    return null;
  } finally {
    busy = '';
    render();
  }
}

async function openLocalFile(filePath: string): Promise<void> {
  try {
    await app.request(
      {
        method: 'com.google.antigravity/toggle-aux-pane',
        params: { tabType: 'fileView', uri: 'file://' + encodeURI(filePath) },
      },
      z.object({ isError: z.boolean().optional() }).passthrough()
    );
  } catch {
    errorMsg = `无法直接在面板打开：${filePath}`;
    render();
  }
}

async function notifyAgent(text: string, contextLabel?: string, contextBody?: string): Promise<boolean> {
  const caps = app.getHostCapabilities();
  try {
    if (caps?.updateModelContext && contextLabel && contextBody) {
      await app.updateModelContext({
        content: [
          {
            type: 'text',
            text: contextBody,
            _meta: { 'com.google.antigravity/ui': { label: contextLabel } },
          },
        ],
      });
    }
    if (caps?.message) {
      await app.sendMessage({
        role: 'user',
        content: [{ type: 'text', text }],
      });
      return true;
    }
    return false;
  } catch (err: any) {
    errorMsg = String(err?.message || err);
    render();
    return false;
  }
}

async function requestConfirmDownload(asset: AssetItem, shot?: ShotItem): Promise<void> {
  const label = shot ? `确认下载分镜 #${shot.order}：${asset.title}` : `确认下载：${asset.title}`;
  const detail = [
    `我已在 Flow Studio 在线预览并确认以下产出可用，请正式下载原文件到本地工作区：`,
    `- 资产 ID：${asset.id}`,
    `- 素材名称：${asset.title} (Take ${asset.take})`,
    shot ? `- 所属分镜：#${shot.order} ${shot.title}` : '',
    asset.remoteUrl ? `- 远端定位：${asset.remoteUrl}` : '',
    `下载保存到工作区后，请调用 flow_mark_downloaded(assetId="${asset.id}", filePath="<本地绝对路径>", autoApprove=true) 更新状态。`,
  ]
    .filter(Boolean)
    .join('\n');

  const sent = await notifyAgent(
    `我确认「${asset.title} (Take ${asset.take})」效果可用，请把原文件下载到本地工作区并标记完成。`,
    label,
    detail
  );
  if (sent) {
    infoNotice = `已通知 Agent 下载「${asset.title}」到本地工作区！`;
  } else {
    fallbackCopyPrompt = detail;
    infoNotice = '请复制下方指令发送给 Agent 执行正式下载。';
  }
  render();
}

// ---------- 香蕉 3 视觉选区 Canvas 渲染与导出 ----------

let stageImageEl: HTMLImageElement | null = null;
let stageImageSrc = '';

function getStageImageSource(asset: AssetItem | undefined): string {
  if (stageFrameUrl) return stageFrameUrl;
  if (!asset) return '';
  const loaded = loadedMediaUrls.get(asset.id);
  if (loaded?.url && loaded.mimeType.startsWith('image/')) return loaded.url;
  return '';
}

function drawAnnotationCanvas(): void {
  const canvas = document.getElementById('stage-annot-canvas') as HTMLCanvasElement | null;
  if (!canvas || !stageImageEl || !stageImageEl.naturalWidth) return;

  const iw = stageImageEl.naturalWidth;
  const ih = stageImageEl.naturalHeight;
  if (canvas.width !== iw || canvas.height !== ih) {
    canvas.width = iw;
    canvas.height = ih;
  }

  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  ctx.clearRect(0, 0, iw, ih);
  ctx.drawImage(stageImageEl, 0, 0, iw, ih);

  const scaleRef = Math.max(iw, ih);
  const badgeR = Math.max(14, Math.round(scaleRef * 0.022));

  for (const r of regions) {
    ctx.save();
    if (r.mode === 'brush' && r.strokes) {
      const lw = Math.max(8, Math.round((r.brushSizeNorm || 0.03) * scaleRef));
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.lineWidth = lw;
      ctx.strokeStyle = `${r.color}88`;
      for (const stroke of r.strokes) {
        if (stroke.length < 2) continue;
        ctx.beginPath();
        ctx.moveTo(stroke[0].x * iw, stroke[0].y * ih);
        for (let i = 1; i < stroke.length; i += 1) {
          ctx.lineTo(stroke[i].x * iw, stroke[i].y * ih);
        }
        ctx.stroke();
      }
      if (r.normBBox) {
        drawNumberBadge(ctx, r.normBBox.x1 * iw, r.normBBox.y1 * ih, r.index, r.color, badgeR);
      }
    } else if (r.mode === 'box' && r.normBBox) {
      const x = r.normBBox.x1 * iw;
      const y = r.normBBox.y1 * ih;
      const w = (r.normBBox.x2 - r.normBBox.x1) * iw;
      const h = (r.normBBox.y2 - r.normBBox.y1) * ih;
      ctx.fillStyle = `${r.color}26`;
      ctx.fillRect(x, y, w, h);
      ctx.lineWidth = Math.max(2, Math.round(scaleRef * 0.004));
      ctx.setLineDash([8, 6]);
      ctx.strokeStyle = r.color;
      ctx.strokeRect(x, y, w, h);
      ctx.setLineDash([]);
      drawNumberBadge(ctx, x, y, r.index, r.color, badgeR);
    } else if (r.mode === 'point' && r.normPoint) {
      const px = r.normPoint.x * iw;
      const py = r.normPoint.y * ih;
      ctx.beginPath();
      ctx.arc(px, py, badgeR * 1.45, 0, Math.PI * 2);
      ctx.fillStyle = `${r.color}33`;
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = '#ffffff';
      ctx.stroke();
      drawNumberBadge(ctx, px, py, r.index, r.color, badgeR);
    }
    ctx.restore();
  }

  if (dragBox) {
    const x1 = Math.min(dragBox.x1, dragBox.x2) * iw;
    const y1 = Math.min(dragBox.y1, dragBox.y2) * ih;
    const w = Math.abs(dragBox.x2 - dragBox.x1) * iw;
    const h = Math.abs(dragBox.y2 - dragBox.y1) * ih;
    const col = REGION_COLORS[regions.length % REGION_COLORS.length];
    ctx.save();
    ctx.fillStyle = `${col}26`;
    ctx.fillRect(x1, y1, w, h);
    ctx.lineWidth = Math.max(2, Math.round(scaleRef * 0.004));
    ctx.setLineDash([8, 6]);
    ctx.strokeStyle = col;
    ctx.strokeRect(x1, y1, w, h);
    ctx.restore();
  }

  if (activeStroke && activeStroke.length > 1) {
    const col = REGION_COLORS[regions.length % REGION_COLORS.length];
    const lw = Math.max(8, Math.round((brushRadiusPx / 600) * scaleRef));
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.lineWidth = lw;
    ctx.strokeStyle = `${col}88`;
    ctx.beginPath();
    ctx.moveTo(activeStroke[0].x * iw, activeStroke[0].y * ih);
    for (let i = 1; i < activeStroke.length; i += 1) {
      ctx.lineTo(activeStroke[i].x * iw, activeStroke[i].y * ih);
    }
    ctx.stroke();
    ctx.restore();
  }
}

function drawNumberBadge(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  num: number,
  color: string,
  radius: number
): void {
  const cx = Math.max(radius + 2, Math.min(ctx.canvas.width - radius - 2, x));
  const cy = Math.max(radius + 2, Math.min(ctx.canvas.height - radius - 2, y));
  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.fillStyle = color;
  ctx.fill();
  ctx.lineWidth = 2.5;
  ctx.strokeStyle = '#ffffff';
  ctx.stroke();
  ctx.fillStyle = '#ffffff';
  ctx.font = `bold ${Math.round(radius * 1.05)}px system-ui, sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(String(num), cx, cy + 1);
}

function exportAnnotationArtifacts(): {
  annotatedBase64: string;
  maskBase64: string;
  outW: number;
  outH: number;
} | null {
  const srcCanvas = document.getElementById('stage-annot-canvas') as HTMLCanvasElement | null;
  if (!srcCanvas || !stageImageEl || !stageImageEl.naturalWidth) return null;

  drawAnnotationCanvas();

  const maxSide = 1600;
  const iw = srcCanvas.width;
  const ih = srcCanvas.height;
  const ratio = Math.min(1, maxSide / Math.max(iw, ih));
  const outW = Math.max(1, Math.round(iw * ratio));
  const outH = Math.max(1, Math.round(ih * ratio));

  const annCanvas = document.createElement('canvas');
  annCanvas.width = outW;
  annCanvas.height = outH;
  const annCtx = annCanvas.getContext('2d')!;
  annCtx.drawImage(srcCanvas, 0, 0, outW, outH);
  const annotatedBase64 = annCanvas.toDataURL('image/png');

  let maskBase64 = '';
  const hasMaskShape = regions.some((r) => r.mode === 'box' || r.mode === 'brush');
  if (hasMaskShape) {
    const maskCanvas = document.createElement('canvas');
    maskCanvas.width = outW;
    maskCanvas.height = outH;
    const mCtx = maskCanvas.getContext('2d')!;
    mCtx.fillStyle = '#000000';
    mCtx.fillRect(0, 0, outW, outH);

    const scaleRef = Math.max(outW, outH);
    mCtx.fillStyle = '#ffffff';
    mCtx.strokeStyle = '#ffffff';
    for (const r of regions) {
      if (r.mode === 'box' && r.normBBox) {
        mCtx.fillRect(
          r.normBBox.x1 * outW,
          r.normBBox.y1 * outH,
          (r.normBBox.x2 - r.normBBox.x1) * outW,
          (r.normBBox.y2 - r.normBBox.y1) * outH
        );
      } else if (r.mode === 'brush' && r.strokes) {
        mCtx.lineCap = 'round';
        mCtx.lineJoin = 'round';
        mCtx.lineWidth = Math.max(8, Math.round((r.brushSizeNorm || 0.03) * scaleRef));
        for (const stroke of r.strokes) {
          if (stroke.length < 2) continue;
          mCtx.beginPath();
          mCtx.moveTo(stroke[0].x * outW, stroke[0].y * outH);
          for (let i = 1; i < stroke.length; i += 1) {
            mCtx.lineTo(stroke[i].x * outW, stroke[i].y * outH);
          }
          mCtx.stroke();
        }
      }
    }
    maskBase64 = maskCanvas.toDataURL('image/png');
  }

  return { annotatedBase64, maskBase64, outW, outH };
}

function captureVideoFrame(): void {
  const video = document.getElementById('stage-video-el') as HTMLVideoElement | null;
  if (!video || !video.videoWidth || !video.videoHeight) {
    errorMsg = '视频尚未加载完成，请先播放或缓冲后截帧。';
    render();
    return;
  }
  const c = document.createElement('canvas');
  c.width = video.videoWidth;
  c.height = video.videoHeight;
  const ctx = c.getContext('2d');
  if (!ctx) return;
  ctx.drawImage(video, 0, 0, c.width, c.height);
  setStageFrameUrl(c.toDataURL('image/png'));
  drawTool = 'box';
  regions = [];
  infoNotice = '已截取当前视频帧，可直接点选/框选/涂抹区域发给 Agent 局部改图。';
  render();
}

async function submitBananaAnnotation(asset: AssetItem | undefined): Promise<void> {
  if (regions.length === 0 && !globalEditInstruction.trim()) {
    errorMsg = '请至少标记一个物体选区，或填写修改说明。';
    render();
    return;
  }
  const exported = exportAnnotationArtifacts();
  if (!exported) {
    errorMsg = '图像尚未加载就绪，请稍后再试。';
    render();
    return;
  }

  const iw = stageImageEl?.naturalWidth || exported.outW;
  const ih = stageImageEl?.naturalHeight || exported.outH;

  const payloadRegions = regions.map((r) => ({
    index: r.index,
    mode: r.mode,
    label: r.mode === 'point' ? '点选物体' : r.mode === 'box' ? '框选区域' : '涂抹蒙版',
    note: r.note.trim() || '按要求局部重绘/修改此物体',
    ...(r.normPoint
      ? {
          normPoint: { x: Number(r.normPoint.x.toFixed(4)), y: Number(r.normPoint.y.toFixed(4)) },
          pixelPoint: { x: Math.round(r.normPoint.x * iw), y: Math.round(r.normPoint.y * ih) },
        }
      : {}),
    ...(r.normBBox
      ? {
          normBBox: {
            x1: Number(r.normBBox.x1.toFixed(4)),
            y1: Number(r.normBBox.y1.toFixed(4)),
            x2: Number(r.normBBox.x2.toFixed(4)),
            y2: Number(r.normBBox.y2.toFixed(4)),
          },
          pixelBBox: {
            x1: Math.round(r.normBBox.x1 * iw),
            y1: Math.round(r.normBBox.y1 * ih),
            x2: Math.round(r.normBBox.x2 * iw),
            y2: Math.round(r.normBBox.y2 * ih),
          },
        }
      : {}),
  }));

  const saveRes = await callTool('app_save_annotation', {
    projectId: state.activeProject?.id,
    assetId: asset?.id,
    sourcePath: asset?.filePath || asset?.previewFilePath || '',
    annotatedBase64: exported.annotatedBase64,
    maskBase64: exported.maskBase64 || undefined,
    frameBase64: stageFrameUrl || undefined,
    instruction: globalEditInstruction.trim(),
    regions: payloadRegions,
  });

  const ann = saveRes?.structuredContent?.annotationResult;
  if (!ann?.ok) return;

  const regionLines = payloadRegions.map((r) => {
    const coord = r.normPoint
      ? `点坐标 (${(r.normPoint.x * 100).toFixed(1)}%, ${(r.normPoint.y * 100).toFixed(1)}%) / px(${r.pixelPoint?.x}, ${r.pixelPoint?.y})`
      : r.normBBox
      ? `选框 [${(r.normBBox.x1 * 100).toFixed(1)}%, ${(r.normBBox.y1 * 100).toFixed(1)}%]→[${(r.normBBox.x2 * 100).toFixed(1)}%, ${(r.normBBox.y2 * 100).toFixed(1)}%]`
      : '';
    return `- 选区 #${r.index} (${r.label}, ${coord})：${r.note}`;
  });

  const consistencyLine = keepRestConsistent
    ? '- 约束：严格保持未标注区域的构图、主体形态、背景与光影一致。'
    : '';
  const globalLine = globalEditInstruction.trim()
    ? `- 总体修改补充：${globalEditInstruction.trim()}`
    : '';

  const structuredPrompt = [
    `请基于 Flow Studio 的选区标注使用 Nano Banana 3（香蕉 3 局部编辑）对画面进行精确修改：`,
    `- 原图/底图路径：${ann.sourcePath || '(视频截帧见 framePath)'}`,
    `- 可视化编号标注图（请先 read_file 查看确认选区位置）：${ann.annotatedPath}`,
    ann.maskPath ? `- 黑白选区蒙版图（白色为待编辑区）：${ann.maskPath}` : '',
    ann.framePath ? `- 视频截帧底图：${ann.framePath}` : '',
    ...regionLines,
    globalLine,
    consistencyLine,
    `修改完成后，请先以 downloadState="remote_preview" + previewPath/previewBase64 登记新 Take 供我在线预览对比（确认后再下载到本地）。`,
  ]
    .filter(Boolean)
    .join('\n');

  const sent = await notifyAgent(
    `我已在 Flow Studio 预览舞台标好了 ${payloadRegions.length} 处局部修改选区，请查看标注图并用 Nano Banana 3 完成局部编辑后先同步在线预览。`,
    `香蕉 3 选区修改 (${payloadRegions.length} 处)`,
    structuredPrompt
  );

  if (sent) {
    infoNotice = '已将标注图、坐标与局部修改意图回传给 Agent！';
    fallbackCopyPrompt = '';
  } else {
    fallbackCopyPrompt = structuredPrompt;
    infoNotice = '已保存标注图，请复制下方完整指令发送给 Agent。';
  }
  render();
}

// ---------- UI 片段渲染 ----------

function renderLiveBanner(proj: ProjectData | null | undefined): string {
  const projects = state.projects || [];
  const selectHtml =
    projects.length > 0
      ? `<select id="sel-project" title="选择本会话历史任务">${
          `<option value="" ${!proj ? 'selected' : ''}>${proj ? '回到初始态' : `本会话任务 (${projects.length})`}</option>` +
          projects
            .map(
              (p) =>
                `<option value="${esc(p.id)}" ${p.id === proj?.id ? 'selected' : ''}>${esc(p.title)}</option>`
            )
            .join('')
        }</select>`
      : '';

  const ls = proj?.liveStatus;
  const isRunning = ls?.status === 'running';
  const isAnyShotGenerating = Boolean(proj?.shots?.some((s) => s.status === 'generating'));
  const isWorking = Boolean(busy || isRunning || isAnyShotGenerating);
  const isWaiting = ls?.status === 'waiting_user';
  const isErr = ls?.status === 'error';

  const dotCls = isWaiting ? 'is-wait' : isErr ? 'is-err' : isWorking ? '' : 'is-idle';
  const bannerCls = `${isWorking ? 'is-working' : ''} ${isWaiting ? 'is-waiting' : ''} ${isErr ? 'is-error' : ''}`.trim();

  const cred = state.credits;
  const credLabel = cred?.available
    ? `Flow 积分：${cred.remaining}${cred.total ? ` / ${cred.total}` : ''}`
    : 'Flow 积分：查看/校准';

  const caps = app.getHostCapabilities();
  const canMsg = Boolean(caps?.message);

  return `
    <section class="live-banner ${bannerCls}">
      <div class="live-top">
        <div class="brand">
          <span class="brand-icon">FS</span>
          <div class="brand-copy">
            <div class="brand-title">Flow Studio · 导演与审片工作台</div>
            <div class="muted">${proj ? `通道：${esc(ls?.channel || proj.engine)} · 目标 ${proj.targetDurationSec || 30}s · 先预览确认后再下载` : '支持呼出系统文件多选导入、在线预览审片（确认后再下载）、香蕉 3 选区改图'}</div>
          </div>
        </div>
        ${selectHtml ? `<div class="live-top-corner">${selectHtml}</div>` : ''}
      </div>
      <div class="live-actions-row">
        <button class="btn btn-sm btn-primary" id="btn-pick-files" ${busy ? 'disabled' : ''}>
          ${busy === 'app_pick_local_files' ? '选择中…' : '＋ 选择本地素材 (支持多选)'}
        </button>
        <button class="btn btn-sm" id="btn-toggle-manual-import">${showManualImportBar ? '收起路径' : '手填路径'}</button>
        <button class="btn btn-sm" id="btn-toggle-credits">${esc(credLabel)}</button>
        <button class="btn btn-sm" id="btn-refresh-state" ${busy ? 'disabled' : ''}>刷新</button>
      </div>

      ${
        proj
          ? `
        <div class="live-status-strip">
          <div class="row">
            <span class="pulse-dot ${dotCls}"></span>
            <span class="model-badge">当前模型：${esc(ls?.activeModel || '待命')}</span>
            <strong>${esc(ls?.actionText || '等待下一步指令')}</strong>
          </div>
          ${
            isRunning
              ? `<span class="pill pill-info" id="live-timer">耗时 ${fmtElapsedSince(ls?.startedAt)}</span>`
              : `<span class="pill">${esc(ls?.status || 'idle')}</span>`
          }
        </div>
        ${
          isWaiting
            ? `<div class="wait-box">
                 <div><strong>需要你配合操作：</strong>${esc(ls?.waitReason || '请在内置浏览器窗口完成 Google 登录或人机验证。')}</div>
                 ${canMsg ? `<button class="btn btn-sm btn-warn" id="btn-user-resumed">我已完成，继续执行</button>` : ''}
               </div>`
            : ''
        }
      `
          : ''
      }

      ${
        showManualImportBar
          ? `<div class="popover-panel">
               <div class="between">
                 <strong>手填路径导入（支持多行粘贴多个本地路径批量导入）</strong>
               </div>
               <textarea id="inp-import-paths" rows="2" placeholder="/Users/.../pic1.png&#10;/Users/.../pic2.png"></textarea>
               <div class="row">
                 <button class="btn btn-sm btn-primary" id="btn-do-import" ${busy ? 'disabled' : ''}>批量导入并预览</button>
               </div>
             </div>`
          : ''
      }

      ${
        showCreditsPopover
          ? `<div class="popover-panel">
               <div class="between">
                 <strong>Google Flow 积分核对与校准</strong>
                 <span class="muted">${cred?.resetDate ? `重置时间：${esc(cred.resetDate)}` : '官方内置浏览器观察同步'}</span>
               </div>
               <div class="row">
                 ${
                   canMsg
                     ? `<button class="btn btn-sm btn-primary" id="btn-ask-agent-credits">🔍 让 Agent 打开 flow.google 查看最新积分</button>`
                     : ''
                 }
                 <button class="btn btn-sm" id="btn-copy-credits-prompt">📋 复制查看积分提示词</button>
               </div>
               <div class="prompt-box">${esc(CREDITS_CHECK_PROMPT)}</div>
               <div class="row">
                 <span class="muted">或手动校准：</span>
                 <input type="number" id="inp-cred-rem" placeholder="剩余积分" value="${esc(cred?.remaining ?? '')}" style="width:94px">
                 <input type="number" id="inp-cred-tot" placeholder="总额度(可选)" value="${esc(cred?.total ?? '')}" style="width:108px">
                 <input type="text" id="inp-cred-reset" placeholder="重置日(如 Dec 28)" value="${esc(cred?.resetDate ?? '')}" style="width:130px">
                 <button class="btn btn-sm btn-primary" id="btn-save-credits">保存校准</button>
               </div>
             </div>`
          : ''
      }

      ${errorMsg ? `<div class="notice-box is-error">${esc(errorMsg)}</div>` : ''}
      ${infoNotice ? `<div class="notice-box is-ok">${esc(infoNotice)}</div>` : ''}
      ${
        fallbackCopyPrompt
          ? `<div class="popover-panel">
               <div class="between">
                 <strong>可复制发送给 Agent 的指令：</strong>
                 <button class="btn btn-sm btn-primary" id="btn-copy-fallback">复制全部指令</button>
               </div>
               <div class="prompt-box">${esc(fallbackCopyPrompt)}</div>
             </div>`
          : ''
      }
    </section>
  `;
}

function renderPipeline(proj: ProjectData): string {
  const stages = state.stages || [
    { id: 'planning', label: '分镜策划' },
    { id: 'keyframe', label: '定妆参考' },
    { id: 'video', label: '逐镜生成' },
    { id: 'editing', label: '剪辑配音' },
    { id: 'export', label: '成片导出' },
  ];
  const curStage = proj.liveStatus?.stage || 'planning';
  const curIdx = stages.findIndex((s) => s.id === curStage);
  const pct = proj.liveStatus?.progress ?? Math.round(((Math.max(0, curIdx) + 0.5) / stages.length) * 100);
  const doneShots = proj.shots.filter((s) => s.status === 'approved' || s.status === 'review').length;

  const stepsHtml = stages
    .map((s, idx) => {
      const cls = idx === curIdx ? 'is-active' : idx < curIdx ? 'is-done' : '';
      const suffix = s.id === 'video' && proj.shots.length ? ` (${doneShots}/${proj.shots.length})` : '';
      return `<div class="stage-step ${cls}">${esc(s.label)}${suffix}</div>`;
    })
    .join('');

  const caps = app.getHostCapabilities();
  const canEditBtn = Boolean(caps?.message) && proj.shots.some((s) => s.status === 'approved' || s.status === 'review');

  return `
    <section class="card">
      <div class="between" style="margin-bottom:8px">
        <div class="row">
          <strong>制作流水线进度</strong>
          <span class="pill pill-info">${pct}%</span>
        </div>
        ${
          canEditBtn
            ? `<button class="btn btn-sm btn-primary" id="btn-start-edit">🎬 让 Agent 开始合成剪辑</button>`
            : ''
        }
      </div>
      <div class="pipeline">${stepsHtml}</div>
      <div class="bar-track" style="margin-top:8px"><div class="bar-fill ${proj.liveStatus?.status === 'running' ? 'is-shimmer' : ''}" style="width:${Math.min(100, Math.max(0, pct))}%"></div></div>
    </section>
  `;
}

function renderPreviewStage(proj: ProjectData): string {
  const assets = proj.assets || [];
  const activeAsset = assets.find((a) => a.id === stageAssetId) || assets[0];
  if (!activeAsset && !stageFrameUrl) {
    return `
      <section class="card stage-card">
        <div class="between">
          <strong>在线审片舞台 & 香蕉 3 局部选区改图</strong>
          <span class="muted">先在线预览效果，确认可用再下载</span>
        </div>
        <div class="empty-hint">暂无可预览的素材。你可以直接让 Agent 在 Flow 中生成并推送在线预览，或点击顶部「＋ 选择本地素材」多选导入本地图片/视频。</div>
      </section>
    `;
  }

  const downloaded = isDownloaded(activeAsset);
  const loaded = activeAsset ? loadedMediaUrls.get(activeAsset.id) : undefined;
  const loadedMime = loaded?.mimeType || activeAsset?.mimeType || '';
  const isVideo = downloaded && loadedMime.startsWith('video/') && !stageFrameUrl;
  const isImage = Boolean(stageFrameUrl || loadedMime.startsWith('image/'));

  const siblingImages =
    activeAsset && activeAsset.shotId
      ? assets.filter(
          (a) =>
            a.shotId === activeAsset.shotId &&
            a.id !== activeAsset.id &&
            (loadedMediaUrls.get(a.id)?.mimeType || a.mimeType).startsWith('image/') &&
            loadedMediaUrls.get(a.id)?.url
        )
      : [];
  const compareAssetA = siblingImages.find((a) => a.id === compareAssetAId) || siblingImages[0];

  const stateBadge = downloaded
    ? `<span class="pill pill-ok">💾 已下载本地</span>`
    : `<span class="pill pill-sky">☁️ 在线预览（未下载）</span>`;

  const actionRightBtn = downloaded && activeAsset?.filePath
    ? `<button class="btn btn-sm" data-open-file="${esc(activeAsset.filePath)}">📂 在面板打开原文件</button>`
    : activeAsset
    ? `<button class="btn btn-sm btn-ok" id="btn-confirm-download">✅ 确认可用并下载到本地</button>`
    : '';

  const toolBarHtml = isImage
    ? `
      <div class="stage-toolbar">
        <div class="row">
          <button class="btn btn-sm ${drawTool === 'view' ? 'btn-active-tool' : ''}" data-draw-tool="view">👁️ 纯预览</button>
          <button class="btn btn-sm ${drawTool === 'point' ? 'btn-active-tool' : ''}" data-draw-tool="point">👆 点选物体</button>
          <button class="btn btn-sm ${drawTool === 'box' ? 'btn-active-tool' : ''}" data-draw-tool="box">⬜ 框选区域</button>
          <button class="btn btn-sm ${drawTool === 'brush' ? 'btn-active-tool' : ''}" data-draw-tool="brush">🖌️ 涂抹蒙版</button>
          ${
            drawTool === 'brush'
              ? `<select id="sel-brush-size">
                   <option value="10" ${brushRadiusPx === 10 ? 'selected' : ''}>细笔刷</option>
                   <option value="18" ${brushRadiusPx === 18 ? 'selected' : ''}>中笔刷</option>
                   <option value="30" ${brushRadiusPx === 30 ? 'selected' : ''}>粗笔刷</option>
                 </select>`
              : ''
          }
        </div>
        <div class="row">
          ${
            siblingImages.length > 0 && !stageFrameUrl
              ? `<button class="btn btn-sm ${compareMode ? 'btn-active-tool' : ''}" id="btn-toggle-compare">⚖️ ${compareMode ? '退出对比' : '前后对比'}</button>`
              : ''
          }
          ${stageFrameUrl ? `<button class="btn btn-sm" id="btn-exit-frame">返回视频播放</button>` : ''}
          <button class="btn btn-sm" id="btn-undo-region" ${regions.length === 0 ? 'disabled' : ''}>↩️ 撤销</button>
          <button class="btn btn-sm" id="btn-clear-regions" ${regions.length === 0 ? 'disabled' : ''}>🗑️ 清空</button>
        </div>
      </div>
    `
    : isVideo
    ? `
      <div class="stage-toolbar">
        <div class="row">
          <span class="muted">播放倍速：</span>
          <button class="btn btn-sm ${videoPlaybackRate === 0.5 ? 'btn-active-tool' : ''}" data-vspeed="0.5">0.5x</button>
          <button class="btn btn-sm ${videoPlaybackRate === 1 ? 'btn-active-tool' : ''}" data-vspeed="1">1x</button>
          <button class="btn btn-sm ${videoPlaybackRate === 1.5 ? 'btn-active-tool' : ''}" data-vspeed="1.5">1.5x</button>
        </div>
        <div class="row">
          <button class="btn btn-sm btn-primary" id="btn-capture-frame">📸 截当前帧做选区改图</button>
        </div>
      </div>
    `
    : '';

  let viewportInner = '';
  if (!stageFrameUrl && activeAsset && !hasPreviewSource(activeAsset)) {
    viewportInner = `<div class="thumb-placeholder">☁️ 远端素材已生成（未下载本地）${activeAsset.remoteUrl ? ` · ${esc(activeAsset.remoteUrl)}` : ''}</div>`;
  } else if (!stageFrameUrl && (!loaded || loaded.loading || !loaded.url)) {
    viewportInner = `<div class="thumb-placeholder">正在加载在线预览流 (${esc(activeAsset?.title || '')})…</div>`;
  } else if (isVideo && loaded?.url) {
    viewportInner = `<video id="stage-video-el" src="${loaded.url}" controls playsinline preload="metadata"></video>`;
  } else if (isImage) {
    if (compareMode && compareAssetA && loadedMediaUrls.get(compareAssetA.id)?.url && loaded?.url) {
      const aUrl = loadedMediaUrls.get(compareAssetA.id)!.url;
      viewportInner = `
        <div class="compare-box">
          <div class="compare-inner">
            <img src="${loaded.url}" alt="新版">
            <div class="compare-overlay" style="clip-path: inset(0 ${100 - compareSplitPct}% 0 0);">
              <img src="${aUrl}" alt="旧版">
            </div>
            <div class="compare-divider" style="left:${compareSplitPct}%"></div>
            <div class="compare-labels">
              <span class="compare-tag">旧版 Take ${compareAssetA.take}</span>
              <span class="compare-tag">当前 Take ${activeAsset?.take}</span>
            </div>
          </div>
        </div>
      `;
    } else {
      const cursorStyle = drawTool === 'view' ? 'default' : 'crosshair';
      viewportInner = `<div class="canvas-wrap"><canvas id="stage-annot-canvas" style="cursor:${cursorStyle}"></canvas></div>`;
    }
  } else if (loadedMime.startsWith('audio/') && loaded?.url) {
    viewportInner = `<audio src="${loaded.url}" controls style="width:90%"></audio>`;
  }

  const compareSliderHtml =
    compareMode && compareAssetA
      ? `<div class="row">
           <span class="muted">对比滑块：</span>
           <input type="range" id="rng-compare" min="0" max="100" value="${compareSplitPct}" style="flex:1">
         </div>`
      : '';

  const regionsHtml = isImage
    ? `
      <div class="regions-list">
        ${regions
          .map((r) => {
            const label = r.mode === 'point' ? '点选' : r.mode === 'box' ? '框选' : '涂抹';
            const coord = r.normPoint
              ? `${Math.round(r.normPoint.x * 100)}%, ${Math.round(r.normPoint.y * 100)}%`
              : r.normBBox
              ? `${Math.round((r.normBBox.x2 - r.normBBox.x1) * 100)}×${Math.round((r.normBBox.y2 - r.normBBox.y1) * 100)}%`
              : '';
            return `
              <div class="region-row">
                <span class="region-badge" style="background:${r.color}">${r.index}</span>
                <span class="region-meta">${label}${coord ? ` · ${coord}` : ''}</span>
                <input type="text" class="inp-region-note" data-region-id="${esc(r.id)}" placeholder="描述对 #${r.index} 物体的修改要求（如：换成冰美式 / 去掉此路人）" value="${esc(r.note)}" style="flex:1;min-width:160px">
                <button class="btn btn-sm" data-del-region="${esc(r.id)}">移除</button>
              </div>
            `;
          })
          .join('')}
        ${
          drawTool !== 'view' || regions.length > 0
            ? `
              <div class="popover-panel">
                <input type="text" id="inp-global-edit" placeholder="总体补充说明（可选，例如：整体色调改为日落暖光）" value="${esc(globalEditInstruction)}">
                <div class="between">
                  <label class="row" style="cursor:pointer;font-size:11.5px">
                    <input type="checkbox" id="chk-keep-consistent" ${keepRestConsistent ? 'checked' : ''}>
                    <span>保持未选中区域构图、人物与光影一致</span>
                  </label>
                  <button class="btn btn-sm btn-banana" id="btn-submit-banana" ${busy ? 'disabled' : ''}>✨ 发给 Agent 用香蕉 3 局部修改</button>
                </div>
              </div>
            `
            : `<div class="muted">提示：可在上方选择「点选物体」「框选区域」或「涂抹蒙版」直接圈选需要修改的位置；觉得效果满意时再点右上角「✅ 确认可用并下载到本地」。</div>`
        }
      </div>
    `
    : '';

  return `
    <section class="card stage-card">
      <div class="between">
        <div class="row">
          <strong>在线审片舞台</strong>
          ${activeAsset ? `<span class="pill pill-info">${esc(activeAsset.title)} · Take ${activeAsset.take}</span>` : ''}
          ${stateBadge}
          ${activeAsset?.modelUsed ? `<span class="pill">${esc(activeAsset.modelUsed)}</span>` : ''}
          ${stageFrameUrl ? `<span class="pill pill-warn">视频截帧编辑中</span>` : ''}
        </div>
        <div class="row">${actionRightBtn}</div>
      </div>
      ${toolBarHtml}
      <div class="stage-viewport">${viewportInner}</div>
      ${compareSliderHtml}
      ${regionsHtml}
    </section>
  `;
}

function renderAssetThumbnail(asset: AssetItem, isSelected: boolean): string {
  const loaded = loadedMediaUrls.get(asset.id);
  const downloaded = isDownloaded(asset);
  const loadedMime = loaded?.mimeType || asset.mimeType;

  let inner = '';
  if (!hasPreviewSource(asset)) {
    inner = `<div class="thumb-placeholder">☁️ 已生成在线候选（点击查看详情并确认下载）</div>`;
  } else if (loadedMime.startsWith('image/')) {
    inner = loaded?.url
      ? `<img src="${loaded.url}" alt="${esc(asset.title)}">`
      : `<div class="thumb-placeholder">${loaded?.loading ? '加载预览中…' : '点击加载在线预览'}</div>`;
  } else if (loadedMime.startsWith('video/')) {
    inner = loaded?.url
      ? `<video src="${loaded.url}" muted playsinline preload="metadata"></video>`
      : `<div class="thumb-placeholder">🎬 点击载入视频到审片舞台 (${fmtBytes(asset.sizeBytes)})</div>`;
  } else {
    inner = `<div class="thumb-placeholder">${esc(loadedMime)} · ${fmtBytes(asset.sizeBytes)}</div>`;
  }

  return `
    <div class="thumb-box" data-select-stage="${esc(asset.id)}" title="点击进入顶部审片与选区舞台">
      ${inner}
      <span class="thumb-state-pill ${downloaded ? 'is-local' : ''}">${downloaded ? '💾 已下载' : '☁️ 在线预览'}</span>
      <span class="thumb-overlay-pill">${isSelected ? '正在预览' : `Take ${asset.take}`}</span>
    </div>
  `;
}

function renderStoryboard(proj: ProjectData): string {
  const globalAssets = (proj.assets || []).filter((a) => !a.shotId);
  const caps = app.getHostCapabilities();
  const canMsg = Boolean(caps?.message);

  const globalHtml = globalAssets.length
    ? `
      <section class="card">
        <div class="between" style="margin-bottom:10px">
          <strong>全局成片 / 参考图 / 已导入素材 (${globalAssets.length})</strong>
          <span class="muted">点击任意卡片即可在上方舞台预览、局部圈选或确认下载</span>
        </div>
        <div class="shots-grid">
          ${globalAssets
            .map((a) => {
              const downloaded = isDownloaded(a);
              return `
              <div class="shot-card ${a.id === stageAssetId ? 'is-selected' : ''}">
                <div class="between">
                  <strong>${esc(a.title)}</strong>
                  <span class="pill ${a.assetType === 'final' ? 'pill-ok' : ''}">${esc(a.modelUsed || a.assetType)}</span>
                </div>
                ${renderAssetThumbnail(a, a.id === stageAssetId)}
                <div class="between">
                  <span class="muted">${downloaded ? fmtBytes(a.sizeBytes) : '未占用本地工作区'}</span>
                  <div class="row">
                    <button class="btn btn-sm" data-select-stage="${esc(a.id)}">预览 / 圈选</button>
                    ${
                      !downloaded
                        ? `<button class="btn btn-sm btn-ok" data-dl-asset="${esc(a.id)}">确认下载</button>`
                        : ''
                    }
                  </div>
                </div>
              </div>
            `;
            })
            .join('')}
        </div>
      </section>
    `
    : '';

  if (proj.shots.length === 0) {
    return `${globalHtml}<section class="card"><div class="empty-hint">分镜故事板尚无分镜条目，点击顶部「＋ 选择本地素材 (支持多选)」可立即导入本地图片/视频做预览与香蕉 3 选区改图。</div></section>`;
  }

  const shotsHtml = proj.shots
    .map((shot) => {
      const st = shotStatusLabel(shot.status);
      const shotAssets = (proj.assets || []).filter((a) => a.shotId === shot.id);
      const activeId =
        selectedAssetByShot.get(shot.id) || shot.approvedAssetId || shotAssets[0]?.id || '';
      const activeAsset = shotAssets.find((a) => a.id === activeId) || shotAssets[0];
      const promptOpen = expandedPrompts.has(shot.id);
      const isGenerating = shot.status === 'generating' || proj.liveStatus?.activeShotId === shot.id;
      const downloaded = isDownloaded(activeAsset);

      const takeTabs =
        shotAssets.length > 0
          ? `<div class="row">${shotAssets
              .map(
                (a) =>
                  `<button class="btn btn-sm ${a.id === activeAsset?.id ? 'btn-primary' : ''}" data-pick-take="${esc(shot.id)}|${esc(a.id)}">Take ${a.take}${a.status === 'approved' ? ' ✓' : ''}</button>`
              )
              .join('')}</div>`
          : '';

      return `
        <div class="shot-card ${isGenerating ? 'is-working' : ''} ${activeAsset?.id === stageAssetId ? 'is-selected' : ''}">
          <div class="between">
            <div class="row">
              <strong>#${shot.order} ${esc(shot.title)}</strong>
              <span class="pill ${st.cls}">${st.text}</span>
            </div>
            <button class="btn btn-sm" data-toggle-prompt="${esc(shot.id)}">${promptOpen ? '收起 Prompt' : 'Prompt'}</button>
          </div>
          <div class="row">
            <span class="pill pill-info">${esc(shot.actualModel || shot.plannedModel || 'Veo 3.1')}</span>
            ${shot.durationSec ? `<span class="muted">${shot.durationSec}s</span>` : ''}
          </div>
          <div style="font-size:12px">${esc(shot.summary)}</div>
          ${promptOpen ? `<div class="prompt-box">${esc(shot.prompt)}</div>` : ''}
          ${takeTabs}
          ${activeAsset ? renderAssetThumbnail(activeAsset, activeAsset.id === stageAssetId) : ''}
          ${
            activeAsset
              ? `<div class="between">
                   ${
                     downloaded
                       ? `<button class="btn btn-sm btn-ok" data-approve-shot="${esc(shot.id)}|${esc(activeAsset.id)}">✅ 定稿</button>`
                       : `<button class="btn btn-sm btn-ok" data-dl-asset="${esc(activeAsset.id)}|${esc(shot.id)}">✅ 确认并下载</button>`
                   }
                   <div class="row">
                     <button class="btn btn-sm" data-select-stage="${esc(activeAsset.id)}">圈选改图</button>
                     ${
                       canMsg
                         ? `<button class="btn btn-sm btn-warn" data-regen-shot="${esc(shot.id)}">🔄 重抽</button>`
                         : `<button class="btn btn-sm" data-reject-shot="${esc(shot.id)}">重做</button>`
                     }
                   </div>
                 </div>`
              : canMsg && shot.status !== 'generating'
              ? `<div class="row"><button class="btn btn-sm" data-regen-shot="${esc(shot.id)}">让 Agent 生成本镜</button></div>`
              : ''
          }
        </div>
      `;
    })
    .join('');

  return `
    ${globalHtml}
    <section class="card">
      <div class="between" style="margin-bottom:10px">
        <strong>分镜故事板与多版本画廊 (${proj.shots.length} 镜)</strong>
        <span class="muted">先在线预览 Take 效果，确认满意再点击「确认并下载」落盘</span>
      </div>
      <div class="shots-grid">${shotsHtml}</div>
    </section>
  `;
}

function renderLogs(): string {
  const logs = state.logs || [];
  return `
    <section class="card">
      <div class="between">
        <strong>导演操作流水 (${logs.length})</strong>
        <button class="btn btn-sm" id="btn-toggle-logs">${showLogs ? '收起' : '展开'}</button>
      </div>
      ${
        showLogs
          ? logs.length
            ? `<div style="margin-top:8px">${logs
                .map((l) => `<div class="log-item"><span>${esc(l.message)}</span><span class="muted">${fmtTime(l.at)}</span></div>`)
                .join('')}</div>`
            : '<div class="empty-hint">暂无流水</div>'
          : ''
      }
    </section>
  `;
}

function syncStageCanvasImage(proj: ProjectData | null | undefined): void {
  const activeAsset = (proj?.assets || []).find((a) => a.id === stageAssetId) || proj?.assets?.[0];
  const src = getStageImageSource(activeAsset);
  if (!src) return;

  if (stageImageSrc !== src || !stageImageEl) {
    stageImageSrc = src;
    const img = new Image();
    img.onload = () => {
      stageImageEl = img;
      drawAnnotationCanvas();
    };
    img.src = src;
  } else if (stageImageEl.complete) {
    drawAnnotationCanvas();
  }
}

function bindCanvasEvents(): void {
  const canvas = document.getElementById('stage-annot-canvas') as HTMLCanvasElement | null;
  if (!canvas) return;

  const toNorm = (e: PointerEvent): { x: number; y: number } => {
    const rect = canvas.getBoundingClientRect();
    const x = Math.min(1, Math.max(0, (e.clientX - rect.left) / Math.max(1, rect.width)));
    const y = Math.min(1, Math.max(0, (e.clientY - rect.top) / Math.max(1, rect.height)));
    return { x, y };
  };

  canvas.onpointerdown = (e: PointerEvent) => {
    if (drawTool === 'view') return;
    canvas.setPointerCapture(e.pointerId);
    const pt = toNorm(e);

    if (drawTool === 'point') {
      const idx = regions.length + 1;
      regions.push({
        id: `reg_${Date.now()}_${idx}`,
        index: idx,
        mode: 'point',
        color: REGION_COLORS[(idx - 1) % REGION_COLORS.length],
        normPoint: pt,
        note: '',
      });
      render();
      return;
    }

    if (drawTool === 'box') {
      dragBox = { x1: pt.x, y1: pt.y, x2: pt.x, y2: pt.y };
      drawAnnotationCanvas();
      return;
    }

    if (drawTool === 'brush') {
      activeStroke = [pt];
      drawAnnotationCanvas();
    }
  };

  canvas.onpointermove = (e: PointerEvent) => {
    if (drawTool === 'box' && dragBox) {
      const pt = toNorm(e);
      dragBox.x2 = pt.x;
      dragBox.y2 = pt.y;
      drawAnnotationCanvas();
    } else if (drawTool === 'brush' && activeStroke) {
      const pt = toNorm(e);
      activeStroke.push(pt);
      drawAnnotationCanvas();
    }
  };

  const finishPointer = () => {
    if (drawTool === 'box' && dragBox) {
      const x1 = Math.min(dragBox.x1, dragBox.x2);
      const y1 = Math.min(dragBox.y1, dragBox.y2);
      const x2 = Math.max(dragBox.x1, dragBox.x2);
      const y2 = Math.max(dragBox.y1, dragBox.y2);
      dragBox = null;
      if (x2 - x1 > 0.015 && y2 - y1 > 0.015) {
        const idx = regions.length + 1;
        regions.push({
          id: `reg_${Date.now()}_${idx}`,
          index: idx,
          mode: 'box',
          color: REGION_COLORS[(idx - 1) % REGION_COLORS.length],
          normBBox: { x1, y1, x2, y2 },
          note: '',
        });
      }
      render();
    } else if (drawTool === 'brush' && activeStroke) {
      const stroke = activeStroke;
      activeStroke = null;
      if (stroke.length >= 2) {
        let minX = 1;
        let minY = 1;
        let maxX = 0;
        let maxY = 0;
        for (const p of stroke) {
          if (p.x < minX) minX = p.x;
          if (p.y < minY) minY = p.y;
          if (p.x > maxX) maxX = p.x;
          if (p.y > maxY) maxY = p.y;
        }
        const idx = regions.length + 1;
        regions.push({
          id: `reg_${Date.now()}_${idx}`,
          index: idx,
          mode: 'brush',
          color: REGION_COLORS[(idx - 1) % REGION_COLORS.length],
          strokes: [stroke],
          brushSizeNorm: brushRadiusPx / 600,
          normBBox: { x1: minX, y1: minY, x2: maxX, y2: maxY },
          note: '',
        });
      }
      render();
    }
  };

  canvas.onpointerup = finishPointer;
  canvas.onpointercancel = finishPointer;
}

function render(): void {
  const root = document.getElementById('root');
  if (!root) return;
  const proj = state.activeProject;

  root.innerHTML = `
    ${renderLiveBanner(proj)}
    ${proj ? renderPipeline(proj) : ''}
    ${proj ? renderPreviewStage(proj) : ''}
    ${proj ? renderStoryboard(proj) : ''}
    ${renderLogs()}
  `;

  bindEvents(proj);
  syncStageCanvasImage(proj);
  bindCanvasEvents();
}

function bindEvents(proj: ProjectData | null | undefined): void {
  const activeAsset = (proj?.assets || []).find((a) => a.id === stageAssetId) || proj?.assets?.[0];

  document.getElementById('btn-refresh-state')?.addEventListener('click', () => {
    void callTool('app_get_state', {
      ...(hasOpenedProjectInView && proj ? { projectId: proj.id, initialClean: false } : { initialClean: true }),
      ...(currentConversationId ? { conversationId: currentConversationId } : {}),
    });
  });
  document.getElementById('btn-toggle-credits')?.addEventListener('click', () => {
    showCreditsPopover = !showCreditsPopover;
    render();
  });
  document.getElementById('btn-pick-files')?.addEventListener('click', () => {
    void callTool('app_pick_local_files', {
      ...(hasOpenedProjectInView && proj ? { projectId: proj.id } : {}),
      ...(currentConversationId ? { conversationId: currentConversationId } : {}),
    });
  });
  document.getElementById('btn-toggle-manual-import')?.addEventListener('click', () => {
    showManualImportBar = !showManualImportBar;
    render();
  });
  document.getElementById('btn-toggle-logs')?.addEventListener('click', () => {
    showLogs = !showLogs;
    render();
  });

  document.getElementById('btn-do-import')?.addEventListener('click', () => {
    const raw = (document.getElementById('inp-import-paths') as HTMLTextAreaElement)?.value || '';
    const filePaths = raw
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (filePaths.length === 0) {
      errorMsg = '请输入至少一个本地图片或视频路径。';
      render();
      return;
    }
    showManualImportBar = false;
    void callTool('app_import_local_file', {
      filePaths,
      ...(hasOpenedProjectInView && proj ? { projectId: proj.id } : {}),
      ...(currentConversationId ? { conversationId: currentConversationId } : {}),
    });
  });

  document.getElementById('btn-ask-agent-credits')?.addEventListener('click', () => {
    void notifyAgent(CREDITS_CHECK_PROMPT);
  });

  document.getElementById('btn-copy-credits-prompt')?.addEventListener('click', async (e) => {
    const ok = await copyText(CREDITS_CHECK_PROMPT);
    const btn = e.currentTarget as HTMLButtonElement;
    btn.textContent = ok ? '已复制 ✓' : '复制失败';
    window.setTimeout(() => {
      btn.textContent = '📋 复制查看积分提示词';
    }, 1500);
  });

  document.getElementById('btn-copy-fallback')?.addEventListener('click', async (e) => {
    const ok = await copyText(fallbackCopyPrompt);
    const btn = e.currentTarget as HTMLButtonElement;
    btn.textContent = ok ? '已复制 ✓' : '复制失败';
  });

  document.getElementById('btn-save-credits')?.addEventListener('click', () => {
    const rem = Number((document.getElementById('inp-cred-rem') as HTMLInputElement)?.value);
    const totRaw = (document.getElementById('inp-cred-tot') as HTMLInputElement)?.value.trim();
    const resetDate = (document.getElementById('inp-cred-reset') as HTMLInputElement)?.value.trim();
    if (!Number.isFinite(rem) || rem < 0) {
      errorMsg = '请输入有效的剩余积分数值';
      render();
      return;
    }
    const args: Record<string, unknown> = { remaining: rem };
    if (totRaw && Number.isFinite(Number(totRaw)) && Number(totRaw) > 0) args.total = Number(totRaw);
    if (resetDate) args.resetDate = resetDate;
    if (hasOpenedProjectInView && proj) args.projectId = proj.id;
    if (currentConversationId) args.conversationId = currentConversationId;
    showCreditsPopover = false;
    void callTool('app_update_credits_manual', args);
  });

  document.getElementById('sel-project')?.addEventListener('change', (e) => {
    const pid = (e.target as HTMLSelectElement).value;
    stageAssetId = '';
    setStageFrameUrl('');
    regions = [];
    if (!pid) {
      hasOpenedProjectInView = false;
      revokeUnusedMediaUrls(new Set());
      state = {
        ...state,
        activeProject: null,
        activeProjectId: null,
        logs: [],
      };
      render();
    }
    void callTool('app_select_project', {
      projectId: pid,
      ...(currentConversationId ? { conversationId: currentConversationId } : {}),
    });
  });

  document.getElementById('btn-user-resumed')?.addEventListener('click', () => {
    void notifyAgent('我已在内置浏览器中完成登录/验证，请继续执行 Flow Studio 当前分镜生成任务。');
  });

  document.getElementById('btn-start-edit')?.addEventListener('click', () => {
    if (!proj) return;
    void notifyAgent(`当前项目「${proj.title}」的定稿分镜已就绪，请进入阶段 4 使用本地剪辑工具合成成片并更新 Flow Studio 看板。`);
  });

  document.getElementById('btn-confirm-download')?.addEventListener('click', () => {
    if (!activeAsset) return;
    const shot = proj?.shots?.find((s) => s.id === activeAsset.shotId);
    void requestConfirmDownload(activeAsset, shot);
  });

  document.querySelectorAll<HTMLElement>('[data-dl-asset]').forEach((el) => {
    el.addEventListener('click', () => {
      const [aid, sid] = (el.dataset.dlAsset || '').split('|');
      const asset = proj?.assets?.find((a) => a.id === aid);
      const shot = sid ? proj?.shots?.find((s) => s.id === sid) : undefined;
      if (asset) void requestConfirmDownload(asset, shot);
    });
  });

  document.querySelectorAll<HTMLElement>('[data-draw-tool]').forEach((el) => {
    el.addEventListener('click', () => {
      drawTool = (el.dataset.drawTool as DrawTool) || 'view';
      compareMode = false;
      render();
    });
  });

  document.getElementById('sel-brush-size')?.addEventListener('change', (e) => {
    brushRadiusPx = Number((e.target as HTMLSelectElement).value || 18);
  });

  document.getElementById('btn-toggle-compare')?.addEventListener('click', () => {
    compareMode = !compareMode;
    if (compareMode) drawTool = 'view';
    render();
  });

  document.getElementById('rng-compare')?.addEventListener('input', (e) => {
    compareSplitPct = Number((e.target as HTMLInputElement).value || 50);
    const ov = document.querySelector<HTMLElement>('.compare-overlay');
    const dv = document.querySelector<HTMLElement>('.compare-divider');
    if (ov) ov.style.clipPath = `inset(0 ${100 - compareSplitPct}% 0 0)`;
    if (dv) dv.style.left = `${compareSplitPct}%`;
  });

  document.getElementById('btn-undo-region')?.addEventListener('click', () => {
    regions.pop();
    regions.forEach((r, idx) => {
      r.index = idx + 1;
    });
    render();
  });

  document.getElementById('btn-clear-regions')?.addEventListener('click', () => {
    regions = [];
    render();
  });

  document.getElementById('btn-capture-frame')?.addEventListener('click', captureVideoFrame);
  document.getElementById('btn-exit-frame')?.addEventListener('click', () => {
    setStageFrameUrl('');
    regions = [];
    drawTool = 'view';
    render();
  });

  document.querySelectorAll<HTMLElement>('[data-vspeed]').forEach((el) => {
    el.addEventListener('click', () => {
      videoPlaybackRate = Number(el.dataset.vspeed || 1);
      const v = document.getElementById('stage-video-el') as HTMLVideoElement | null;
      if (v) v.playbackRate = videoPlaybackRate;
      render();
    });
  });

  const vEl = document.getElementById('stage-video-el') as HTMLVideoElement | null;
  if (vEl) vEl.playbackRate = videoPlaybackRate;

  document.querySelectorAll<HTMLInputElement>('.inp-region-note').forEach((inp) => {
    inp.addEventListener('input', () => {
      const reg = regions.find((r) => r.id === inp.dataset.regionId);
      if (reg) reg.note = inp.value;
    });
  });

  document.querySelectorAll<HTMLElement>('[data-del-region]').forEach((el) => {
    el.addEventListener('click', () => {
      const rid = el.dataset.delRegion;
      regions = regions.filter((r) => r.id !== rid);
      regions.forEach((r, idx) => {
        r.index = idx + 1;
      });
      render();
    });
  });

  document.getElementById('inp-global-edit')?.addEventListener('input', (e) => {
    globalEditInstruction = (e.target as HTMLInputElement).value;
  });
  document.getElementById('chk-keep-consistent')?.addEventListener('change', (e) => {
    keepRestConsistent = (e.target as HTMLInputElement).checked;
  });

  document.getElementById('btn-submit-banana')?.addEventListener('click', () => {
    void submitBananaAnnotation(activeAsset);
  });

  document.querySelectorAll<HTMLElement>('[data-toggle-prompt]').forEach((el) => {
    el.addEventListener('click', () => {
      const sid = el.dataset.togglePrompt || '';
      if (expandedPrompts.has(sid)) expandedPrompts.delete(sid);
      else expandedPrompts.add(sid);
      render();
    });
  });

  document.querySelectorAll<HTMLElement>('[data-pick-take]').forEach((el) => {
    el.addEventListener('click', () => {
      const [sid, aid] = (el.dataset.pickTake || '').split('|');
      if (sid && aid) {
        selectedAssetByShot.set(sid, aid);
        selectAssetForStage(aid);
      }
      render();
    });
  });

  document.querySelectorAll<HTMLElement>('[data-select-stage]').forEach((el) => {
    el.addEventListener('click', () => {
      const aid = el.dataset.selectStage;
      if (aid) selectAssetForStage(aid);
      render();
    });
  });

  document.querySelectorAll<HTMLElement>('[data-open-file]').forEach((el) => {
    el.addEventListener('click', () => {
      const fp = el.dataset.openFile;
      if (fp) void openLocalFile(fp);
    });
  });

  document.querySelectorAll<HTMLElement>('[data-approve-shot]').forEach((el) => {
    el.addEventListener('click', () => {
      const [sid, aid] = (el.dataset.approveShot || '').split('|');
      if (sid) {
        void callTool('app_set_shot_decision', {
          projectId: proj?.id,
          shotId: sid,
          decision: 'approved',
          assetId: aid,
        });
      }
    });
  });

  document.querySelectorAll<HTMLElement>('[data-reject-shot]').forEach((el) => {
    el.addEventListener('click', () => {
      const sid = el.dataset.rejectShot;
      if (sid) {
        void callTool('app_set_shot_decision', {
          projectId: proj?.id,
          shotId: sid,
          decision: 'rejected',
        });
      }
    });
  });

  document.querySelectorAll<HTMLElement>('[data-regen-shot]').forEach((el) => {
    el.addEventListener('click', () => {
      const sid = el.dataset.regenShot;
      const shot = proj?.shots?.find((s) => s.id === sid);
      if (shot) {
        void notifyAgent(
          `请重新生成项目「${proj?.title || ''}」的分镜 #${shot.order}「${shot.title}」，优化构图与运动表现并先以在线预览形式登记新 Take。`,
          `重抽分镜 #${shot.order}：${shot.title}`,
          `分镜 #${shot.order} 当前 Prompt：\n${shot.prompt}`
        );
      }
    });
  });
}

window.setInterval(() => {
  const ls = state.activeProject?.liveStatus;
  if (ls?.status === 'running' && ls.startedAt) {
    const el = document.getElementById('live-timer');
    if (el) el.textContent = `耗时 ${fmtElapsedSince(ls.startedAt)}`;
  }
}, 1000);

app.ontoolinput = () => {
  render();
};

app.ontoolresult = (result) => {
  if (result?.structuredContent) {
    applyPayload(result.structuredContent);
  }
  render();
};

app.ontoolcancelled = () => {
  busy = '';
  render();
};

function syncHostTheme(ctx: any): void {
  if (ctx?.theme) {
    applyDocumentTheme(ctx.theme);
    document.documentElement.dataset.theme = ctx.theme === 'dark' ? 'dark' : 'light';
  }
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
}

app.onhostcontextchanged = (ctx) => {
  syncHostTheme(ctx);
};

async function init(): Promise<void> {
  await app.connect();
  syncHostTheme(app.getHostContext());
  await callTool('app_get_state', { initialClean: true });
}

void init();
