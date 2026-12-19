import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';

/** 单张 Base64 图片解码后的最大允许体积（25 MB） */
export const MAX_BASE64_IMAGE_BYTES = 25 * 1024 * 1024;
const BASE64_CONTENT_RE = /^[A-Za-z0-9+/]*={0,2}$/;

/** 生成进程+时间戳+随机后缀的唯一临时文件名后缀 */
function makeTempSuffix() {
  return `${process.pid}.${Date.now()}_${Math.random().toString(36).slice(2, 6)}.tmp`;
}

/** 静默删除临时文件，避免掩盖原始异常 */
function safeUnlink(filePath) {
  try {
    unlinkSync(filePath);
  } catch {
    // 忽略清理失败
  }
}

/** 使用唯一临时文件原子写入并在失败时清理残留 .tmp */
function atomicWriteFile(targetPath, content) {
  const tmp = `${targetPath}.${makeTempSuffix()}`;
  try {
    writeFileSync(tmp, content, 'utf-8');
    renameSync(tmp, targetPath);
  } catch (err) {
    safeUnlink(tmp);
    throw err;
  }
}

/** 去除 Data URL 前缀并清洗空白字符 */
function stripDataUrl(b64) {
  return String(b64 ?? '')
    .replace(/^data:[^;]+;base64,/i, '')
    .replace(/\s+/g, '');
}

/** 校验并解码 Base64 图片数据（非空 + 合法字符 + 25 MB 体积上限） */
function decodeValidatedBase64(b64, label = '图像数据') {
  if (typeof b64 !== 'string') {
    return { ok: false, error: `${label}必须为 Base64 字符串` };
  }
  const cleaned = stripDataUrl(b64);
  if (!cleaned) {
    return { ok: false, error: `${label}为空，无法保存` };
  }
  if (cleaned.length % 4 !== 0 || !BASE64_CONTENT_RE.test(cleaned)) {
    return { ok: false, error: `${label}不是合法的 Base64 编码` };
  }
  const padding = cleaned.endsWith('==') ? 2 : cleaned.endsWith('=') ? 1 : 0;
  const estimatedBytes = Math.floor((cleaned.length * 3) / 4) - padding;
  if (estimatedBytes <= 0) {
    return { ok: false, error: `${label}解码后为空数据` };
  }
  if (estimatedBytes > MAX_BASE64_IMAGE_BYTES) {
    return {
      ok: false,
      error: `${label}超过最大允许体积（${MAX_BASE64_IMAGE_BYTES / (1024 * 1024)} MB）`,
    };
  }
  const buffer = Buffer.from(cleaned, 'base64');
  if (buffer.length === 0) {
    return { ok: false, error: `${label}解码后为空 Buffer` };
  }
  if (buffer.length > MAX_BASE64_IMAGE_BYTES) {
    return {
      ok: false,
      error: `${label}超过最大允许体积（${MAX_BASE64_IMAGE_BYTES / (1024 * 1024)} MB）`,
    };
  }
  return { ok: true, buffer };
}

/** 校验有限非负数值，非法时返回 undefined */
function toFiniteNonNeg(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** 校验有限正数值（用于 total），非法时返回 undefined */
function toFinitePos(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

export const FLOW_STAGES = [
  { id: 'planning', label: '分镜策划' },
  { id: 'keyframe', label: '定妆参考' },
  { id: 'video', label: '逐镜生成' },
  { id: 'editing', label: '剪辑配音' },
  { id: 'export', label: '成片导出' },
];

const UUID_DIR_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function detectActiveConversationId() {
  if (process.env.FLOW_STUDIO_CONVERSATION_ID?.trim()) {
    return process.env.FLOW_STUDIO_CONVERSATION_ID.trim();
  }
  const appDataDir = process.env.ANTIGRAVITY_APP_DATA_DIR?.trim()
    ? resolve(process.env.ANTIGRAVITY_APP_DATA_DIR.trim())
    : join(homedir(), '.gemini', 'antigravity');
  const brainDir = join(appDataDir, 'brain');
  if (!existsSync(brainDir)) return 'default';

  let latestId = '';
  let latestMtime = -1;
  try {
    for (const ent of readdirSync(brainDir, { withFileTypes: true })) {
      if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
      if (!UUID_DIR_RE.test(ent.name)) continue;
      const convDir = join(brainDir, ent.name);
      const transcript = join(convDir, '.system_generated', 'logs', 'transcript.jsonl');
      if (!existsSync(transcript)) continue;
      let mtime = -1;
      try {
        mtime = statSync(transcript).mtimeMs;
      } catch {
        continue;
      }
      if (mtime > latestMtime) {
        latestMtime = mtime;
        latestId = ent.name;
      }
    }
  } catch {
    return 'default';
  }
  return latestId || 'default';
}

export function resolveDataDir(argv = process.argv) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--data-dir=')) {
      return resolve(arg.slice('--data-dir='.length));
    }
    if (arg === '--data-dir' && argv[i + 1]) {
      return resolve(argv[i + 1]);
    }
  }
  if (process.env.FLOW_STUDIO_DATA_DIR?.trim()) {
    return resolve(process.env.FLOW_STUDIO_DATA_DIR.trim());
  }
  return join(homedir(), '.gemini', 'config', 'plugins', 'flow-studio', 'data');
}

export function resolveCreditsSnapshotPath() {
  if (process.env.FLOW_CREDITS_PATH?.trim()) {
    return resolve(process.env.FLOW_CREDITS_PATH.trim());
  }
  return join(homedir(), '.gemini', 'config', 'plugins', 'flow-studio', 'credits-snapshot.json');
}

export function inferMimeType(filePath) {
  const ext = extname(filePath || '').toLowerCase();
  const map = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.svg': 'image/svg+xml',
    '.mp4': 'video/mp4',
    '.webm': 'video/webm',
    '.mov': 'video/quicktime',
    '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav',
    '.m4a': 'audio/mp4',
  };
  return map[ext] || 'application/octet-stream';
}

export function createDefaultState() {
  return {
    version: 1,
    activeProjectId: null,
    projects: [],
    credits: {
      available: false,
      remaining: null,
      total: null,
      usedThisCycle: 0,
      resetDate: null,
      observedAt: null,
      source: null,
      note: null,
      recentEntries: [],
    },
    logs: [],
    lastUpdatedAt: new Date().toISOString(),
  };
}

export class FlowStateStore {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.stateFile = join(dataDir, 'state.json');
    this._lastStateMtimeMs = 0;
    mkdirSync(this.dataDir, { recursive: true });
    this.state = this._load();
  }

  _load() {
    const base = createDefaultState();
    let loaded = base;
    if (existsSync(this.stateFile)) {
      try {
        const st = statSync(this.stateFile);
        this._lastStateMtimeMs = st.mtimeMs;
        const raw = JSON.parse(readFileSync(this.stateFile, 'utf-8'));
        loaded = { ...base, ...raw };
      } catch {
        loaded = base;
      }
    }
    const sharedCredits = resolveCreditsSnapshotPath();
    if (existsSync(sharedCredits)) {
      try {
        const snap = JSON.parse(readFileSync(sharedCredits, 'utf-8'));
        if (snap && typeof snap === 'object' && snap.available) {
          const localTime = loaded.credits?.observedAt ? Date.parse(loaded.credits.observedAt) : 0;
          const sharedTime = snap.observedAt ? Date.parse(snap.observedAt) : 0;
          if (!loaded.credits?.available || sharedTime >= localTime) {
            const snapRemaining = toFiniteNonNeg(snap.remaining);
            const localRemaining = toFiniteNonNeg(loaded.credits?.remaining);
            const snapTotal = toFinitePos(snap.total);
            const localTotal = toFinitePos(loaded.credits?.total);
            const snapUsed = toFiniteNonNeg(snap.usedThisCycle);
            const localUsed = toFiniteNonNeg(loaded.credits?.usedThisCycle);
            const mergedRemaining = snapRemaining ?? localRemaining ?? null;
            loaded.credits = {
              ...loaded.credits,
              available: mergedRemaining !== null,
              remaining: mergedRemaining,
              total: snapTotal ?? localTotal ?? null,
              usedThisCycle: snapUsed ?? localUsed ?? 0,
              resetDate: snap.resetDate ?? loaded.credits.resetDate ?? null,
              observedAt: snap.observedAt ?? loaded.credits.observedAt ?? null,
              source: snap.source ?? loaded.credits.source ?? null,
              note: snap.note ?? loaded.credits.note ?? null,
              recentEntries: Array.isArray(snap.recentEntries)
                ? snap.recentEntries
                : loaded.credits.recentEntries || [],
            };
          }
        }
      } catch {
        // 忽略损坏的共享积分快照
      }
    }
    return loaded;
  }

  _reloadIfChanged() {
    if (!existsSync(this.stateFile)) return;
    try {
      const mtimeMs = statSync(this.stateFile).mtimeMs;
      if (mtimeMs > this._lastStateMtimeMs) {
        this.state = this._load();
      }
    } catch {
      // ignore stat errors
    }
  }

  save() {
    this.state.lastUpdatedAt = new Date().toISOString();
    atomicWriteFile(this.stateFile, JSON.stringify(this.state, null, 2));
    try {
      this._lastStateMtimeMs = statSync(this.stateFile).mtimeMs;
    } catch {
      // ignore
    }
  }

  _writeSharedCreditsSnapshot() {
    const target = resolveCreditsSnapshotPath();
    try {
      mkdirSync(dirname(target), { recursive: true });
      const payload = {
        version: 1,
        ...this.state.credits,
        updatedAt: new Date().toISOString(),
      };
      atomicWriteFile(target, JSON.stringify(payload, null, 2));
    } catch {
      // 共享路径写入失败不应阻塞导演看板主流程
    }
  }

  addLog(message, detail = null) {
    const entry = {
      id: `flog_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      message,
      detail,
      at: new Date().toISOString(),
    };
    this.state.logs = [entry, ...(this.state.logs || [])].slice(0, 80);
    this.save();
    return entry;
  }

  getActiveProject(projectId = null, conversationId = null) {
    const all = this.state.projects || [];
    if (projectId) {
      return all.find((p) => p.id === projectId) || null;
    }
    const targetConvId = (conversationId && String(conversationId).trim()) || detectActiveConversationId();
    const convProjects = all.filter((p) => (p.conversationId || 'legacy') === targetConvId);
    if (this.state.activeProjectId) {
      const hit = convProjects.find((p) => p.id === this.state.activeProjectId);
      if (hit) return hit;
    }
    return convProjects[0] || null;
  }

  createProject({
    title,
    theme,
    aspectRatio = '16:9',
    targetDurationSec = 30,
    engine = 'flow_web',
    outputDir = '',
    conversationId = '',
  }) {
    const id = `proj_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const convId = (conversationId && String(conversationId).trim()) || detectActiveConversationId();
    const project = {
      id,
      conversationId: convId,
      title,
      theme: theme || title,
      aspectRatio,
      targetDurationSec,
      engine,
      outputDir,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      liveStatus: {
        stage: 'planning',
        status: 'running',
        channel: engine === 'gemini_api' ? 'Gemini API' : 'Flow 网页端',
        activeModel: 'Agent 导演规划',
        actionText: '正在拆解创意与分镜脚本',
        activeShotId: null,
        progress: 5,
        waitReason: null,
        startedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      shots: [],
      assets: [],
    };
    this.state.projects = [project, ...(this.state.projects || [])];
    this.state.activeProjectId = id;
    this.addLog(`创建项目「${title}」(${aspectRatio} · ${engine})`);
    this.save();
    return project;
  }

  selectProject(projectId) {
    if (!projectId) {
      this.state.activeProjectId = null;
      this.save();
      return null;
    }
    const p = (this.state.projects || []).find((x) => x.id === projectId);
    if (!p) return null;
    this.state.activeProjectId = p.id;
    this.save();
    return p;
  }

  deleteProject(projectId) {
    const before = (this.state.projects || []).length;
    this.state.projects = (this.state.projects || []).filter((p) => p.id !== projectId);
    if (this.state.activeProjectId === projectId) {
      this.state.activeProjectId = this.state.projects[0]?.id || null;
    }
    this.save();
    return (this.state.projects || []).length < before;
  }

  planStoryboard(projectId, shotsInput) {
    const proj = this.getActiveProject(projectId);
    if (!proj) return null;

    const existingByOrder = new Map((proj.shots || []).map((s) => [s.order, s]));
    proj.shots = shotsInput
      .map((s, idx) => {
        const order = s.order ?? idx + 1;
        const prev = existingByOrder.get(order);
        return {
          id: prev?.id || `shot_${order}_${Math.random().toString(36).slice(2, 5)}`,
          order,
          title: s.title,
          summary: s.summary,
          prompt: s.prompt,
          plannedModel: s.plannedModel || 'Veo 3.1',
          durationSec: s.durationSec ?? 5,
          cameraNote: s.cameraNote || '',
          referenceNote: s.referenceNote || '',
          status: prev?.status || 'pending',
          actualModel: prev?.actualModel || null,
          elapsedSec: prev?.elapsedSec ?? null,
          approvedAssetId: prev?.approvedAssetId || null,
          note: prev?.note || null,
        };
      })
      .sort((a, b) => a.order - b.order);

    proj.updatedAt = new Date().toISOString();
    this.addLog(`项目「${proj.title}」已规划 ${proj.shots.length} 个分镜`);
    this.save();
    return proj;
  }

  updateStep(projectId, patch) {
    const proj = this.getActiveProject(projectId);
    if (!proj) return null;

    const prev = proj.liveStatus || {};
    const stepChanged =
      (patch.actionText && patch.actionText !== prev.actionText) ||
      (patch.activeShotId !== undefined && patch.activeShotId !== prev.activeShotId) ||
      (patch.stage && patch.stage !== prev.stage);

    proj.liveStatus = {
      ...prev,
      ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)),
      startedAt: stepChanged || patch.status === 'running' && prev.status !== 'running'
        ? new Date().toISOString()
        : prev.startedAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    proj.updatedAt = new Date().toISOString();

    const modelLabel = proj.liveStatus.activeModel ? `[${proj.liveStatus.activeModel}] ` : '';
    const waitLabel = proj.liveStatus.status === 'waiting_user' && proj.liveStatus.waitReason
      ? `（等待用户：${proj.liveStatus.waitReason}）`
      : '';
    this.addLog(`${modelLabel}${proj.liveStatus.actionText || proj.liveStatus.stage}${waitLabel}`);
    this.save();
    return proj;
  }

  updateShot(projectId, shotIdOrOrder, patch) {
    const proj = this.getActiveProject(projectId);
    if (!proj) return null;
    const shot = (proj.shots || []).find(
      (s) => s.id === shotIdOrOrder || String(s.order) === String(shotIdOrOrder)
    );
    if (!shot) return null;

    Object.assign(
      shot,
      Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined))
    );
    proj.updatedAt = new Date().toISOString();
    this.addLog(`分镜 #${shot.order}「${shot.title}」状态 → ${shot.status}${shot.actualModel ? ` (${shot.actualModel})` : ''}`);
    this.save();
    return { project: proj, shot };
  }

  registerAsset(projectId, input) {
    const proj = this.getActiveProject(projectId);
    if (!proj) return null;

    const hasFile = Boolean(input.filePath && String(input.filePath).trim());
    const absFilePath = hasFile ? resolve(String(input.filePath).trim()) : '';
    if (hasFile && !existsSync(absFilePath)) {
      return { error: `本地文件不存在：${absFilePath}` };
    }

    let previewFilePath = '';
    if (input.previewPath && String(input.previewPath).trim()) {
      const absPrev = resolve(String(input.previewPath).trim());
      if (!existsSync(absPrev)) {
        return { error: `预览文件不存在：${absPrev}` };
      }
      previewFilePath = absPrev;
    } else if (input.previewBase64 !== undefined && input.previewBase64 !== null && String(input.previewBase64).length > 0) {
      const decoded = decodeValidatedBase64(input.previewBase64, '预览图 previewBase64');
      if (!decoded.ok) {
        return { error: decoded.error };
      }
      const prevDir = join(this.dataDir, 'previews');
      mkdirSync(prevDir, { recursive: true });
      previewFilePath = join(prevDir, `prev_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.png`);
      writeFileSync(previewFilePath, decoded.buffer);
    }

    if (!absFilePath && !previewFilePath && !input.remoteUrl) {
      return { error: '必须至少提供 filePath、previewPath/previewBase64 或 remoteUrl 之一。' };
    }

    const downloadState =
      input.downloadState || (absFilePath ? 'downloaded' : 'remote_preview');
    const readablePath = absFilePath || previewFilePath;
    const stSize = readablePath && existsSync(readablePath) ? statSync(readablePath).size : 0;
    const mimeType = readablePath
      ? inferMimeType(readablePath)
      : input.assetType === 'video' || input.assetType === 'final'
      ? 'video/mp4'
      : input.assetType === 'audio'
      ? 'audio/mpeg'
      : 'image/png';

    const sameGroup = (proj.assets || []).filter(
      (a) => a.shotId === (input.shotId || null) && a.assetType === input.assetType
    );
    const take = input.take ?? sameGroup.length + 1;

    const asset = {
      id: `ast_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      shotId: input.shotId || null,
      assetType: input.assetType, // 'image' | 'video' | 'audio' | 'final'
      take,
      title: input.title || `Take ${take}`,
      downloadState,
      filePath: absFilePath,
      previewFilePath,
      remoteUrl: input.remoteUrl || '',
      mimeType,
      sizeBytes: stSize,
      modelUsed: input.modelUsed || proj.liveStatus?.activeModel || '',
      promptUsed: input.promptUsed || '',
      status: input.autoApprove ? 'approved' : 'ready',
      createdAt: new Date().toISOString(),
    };
    proj.assets = [asset, ...(proj.assets || [])];

    if (asset.shotId) {
      const shot = (proj.shots || []).find((s) => s.id === asset.shotId || String(s.order) === String(asset.shotId));
      if (shot) {
        asset.shotId = shot.id;
        if (input.autoApprove) {
          shot.status = 'approved';
          shot.approvedAssetId = asset.id;
        } else if (shot.status === 'generating' || shot.status === 'pending') {
          shot.status = 'review';
        }
        if (asset.modelUsed) shot.actualModel = asset.modelUsed;
      }
    }

    proj.updatedAt = new Date().toISOString();
    const stateTag = downloadState === 'downloaded' ? '已下载本地' : '在线预览';
    this.addLog(`登记素材：${asset.title} (${asset.assetType} · Take ${take} · ${stateTag})`);
    this.save();
    return { project: proj, asset };
  }

  markAssetDownloaded(projectId, { assetId, filePath, autoApprove = false }) {
    const proj = this.getActiveProject(projectId);
    const absPath = resolve(String(filePath || '').trim());
    if (!absPath || !existsSync(absPath)) {
      return { error: `本地文件不存在：${filePath}` };
    }

    let targetProj = proj;
    let asset = proj ? (proj.assets || []).find((a) => a.id === assetId) : null;
    if (!asset) {
      for (const p of this.state.projects || []) {
        const hit = (p.assets || []).find((a) => a.id === assetId);
        if (hit) {
          targetProj = p;
          asset = hit;
          break;
        }
      }
    }
    if (!asset || !targetProj) {
      return { error: `未找到素材：${assetId}` };
    }

    const st = statSync(absPath);
    asset.filePath = absPath;
    asset.downloadState = 'downloaded';
    asset.mimeType = inferMimeType(absPath);
    asset.sizeBytes = st.size;
    if (autoApprove) {
      asset.status = 'approved';
      if (asset.shotId) {
        const shot = (targetProj.shots || []).find((s) => s.id === asset.shotId);
        if (shot) {
          shot.status = 'approved';
          shot.approvedAssetId = asset.id;
        }
      }
    }

    targetProj.updatedAt = new Date().toISOString();
    this.addLog(`已确认并下载到本地：${asset.title} (${absPath})`);
    this.save();
    return { project: targetProj, asset };
  }

  setShotDecision(projectId, shotId, decision, assetId = null) {
    const proj = this.getActiveProject(projectId);
    if (!proj) return null;
    const shot = (proj.shots || []).find((s) => s.id === shotId);
    if (!shot) return null;

    if (decision === 'approved') {
      shot.status = 'approved';
      if (assetId) {
        shot.approvedAssetId = assetId;
        for (const a of proj.assets || []) {
          if (a.shotId === shot.id) {
            a.status = a.id === assetId ? 'approved' : 'archived';
          }
        }
      }
      this.addLog(`导演已定稿分镜 #${shot.order}「${shot.title}」`);
    } else if (decision === 'rejected') {
      shot.status = 'rejected';
      this.addLog(`导演退回重做分镜 #${shot.order}「${shot.title}」`);
    }
    proj.updatedAt = new Date().toISOString();
    this.save();
    return { project: proj, shot };
  }

  findAssetById(assetId) {
    for (const proj of this.state.projects || []) {
      const found = (proj.assets || []).find((a) => a.id === assetId);
      if (found) return found;
    }
    return null;
  }

  importLocalFiles({ filePaths = [], title = '', assetType = '', projectId = null, conversationId = '' }) {
    const cleanPaths = (Array.isArray(filePaths) ? filePaths : [filePaths])
      .map((p) => String(p || '').trim())
      .filter(Boolean);
    if (cleanPaths.length === 0) {
      return { error: '未提供任何有效文件路径。' };
    }

    const targetConvId = (conversationId && String(conversationId).trim()) || detectActiveConversationId();
    let proj = projectId
      ? this.getActiveProject(projectId, targetConvId)
      : this.getActiveProject(null, targetConvId);
    if (!proj) {
      proj = this.createProject({
        title: '本地审片与修图',
        theme: '工作区本地图片/视频导入与局部修改',
        engine: 'flow_web',
        conversationId: targetConvId,
      });
    }

    const imported = [];
    const errors = [];
    for (const rawPath of cleanPaths) {
      const absPath = resolve(rawPath);
      if (!existsSync(absPath)) {
        errors.push(`文件不存在：${rawPath}`);
        continue;
      }
      const mime = inferMimeType(absPath);
      const inferredType =
        assetType ||
        (mime.startsWith('video/') ? 'video' : mime.startsWith('audio/') ? 'audio' : 'image');
      const res = this.registerAsset(proj.id, {
        assetType: inferredType,
        downloadState: 'downloaded',
        filePath: absPath,
        title: title && cleanPaths.length === 1 ? title : absPath.split('/').pop() || '导入素材',
        modelUsed: '本地导入',
      });
      if (res?.asset) imported.push(res.asset);
      else if (res?.error) errors.push(res.error);
    }

    if (imported.length === 0) {
      return { error: errors[0] || '导入失败' };
    }
    return { project: proj, assets: imported, errors };
  }

  importLocalFile({ filePath, title = '', assetType = '' }) {
    const res = this.importLocalFiles({ filePaths: [filePath], title, assetType });
    if (res.error) return res;
    return { project: res.project, asset: res.assets[0] };
  }

  saveAnnotation({
    projectId = null,
    assetId = null,
    sourcePath = '',
    annotatedBase64,
    maskBase64 = '',
    frameBase64 = '',
    regions = [],
    instruction = '',
  }) {
    // 落盘前统一完成所有 Base64 的非空、合法性与 25 MB 体积上限校验
    const annotatedDecoded = decodeValidatedBase64(annotatedBase64, '标注图 annotatedBase64');
    if (!annotatedDecoded.ok) {
      return { ok: false, error: annotatedDecoded.error };
    }

    let maskBuffer = null;
    if (maskBase64 !== undefined && maskBase64 !== null && String(maskBase64).length > 0) {
      const maskDecoded = decodeValidatedBase64(maskBase64, '蒙版图 maskBase64');
      if (!maskDecoded.ok) {
        return { ok: false, error: maskDecoded.error };
      }
      maskBuffer = maskDecoded.buffer;
    }

    let frameBuffer = null;
    if (frameBase64 !== undefined && frameBase64 !== null && String(frameBase64).length > 0) {
      const frameDecoded = decodeValidatedBase64(frameBase64, '视频帧 frameBase64');
      if (!frameDecoded.ok) {
        return { ok: false, error: frameDecoded.error };
      }
      frameBuffer = frameDecoded.buffer;
    }

    const proj = this.getActiveProject(projectId);
    const baseDir = proj?.outputDir ? resolve(proj.outputDir) : this.dataDir;
    const annDir = join(baseDir, 'annotations');
    mkdirSync(annDir, { recursive: true });

    const ts = Date.now();
    const nonce = Math.random().toString(36).slice(2, 6);

    const annotatedPath = join(annDir, `annotated_${ts}_${nonce}.png`);
    writeFileSync(annotatedPath, annotatedDecoded.buffer);

    let maskPath = null;
    if (maskBuffer) {
      maskPath = join(annDir, `mask_${ts}_${nonce}.png`);
      writeFileSync(maskPath, maskBuffer);
    }

    let framePath = null;
    if (frameBuffer) {
      framePath = join(annDir, `frame_${ts}_${nonce}.png`);
      writeFileSync(framePath, frameBuffer);
    }

    const asset = assetId ? this.findAssetById(assetId) : null;
    const finalSourcePath = sourcePath || asset?.filePath || asset?.previewFilePath || framePath || '';

    const record = {
      id: `ann_${ts}_${nonce}`,
      projectId: proj?.id || null,
      assetId: assetId || null,
      sourcePath: finalSourcePath,
      annotatedPath,
      maskPath,
      framePath,
      regions,
      instruction,
      createdAt: new Date().toISOString(),
    };

    if (proj) {
      proj.annotations = [record, ...(proj.annotations || [])].slice(0, 30);
      proj.updatedAt = new Date().toISOString();
    }
    this.addLog(
      `已保存局部选区标注（${regions.length} 处选区）`,
      { annotatedPath, maskPath, framePath }
    );
    this.save();
    return { ok: true, ...record };
  }

  recordCredits({ remaining, total, resetDate, delta, note, source = 'browser_observed' }) {
    const prev = this.state.credits || {};
    const validRemaining = toFiniteNonNeg(remaining);
    const validTotal = toFinitePos(total);
    const validDelta = toFiniteNonNeg(delta);

    const prevRemaining = toFiniteNonNeg(prev.remaining) ?? null;
    const prevTotal = toFinitePos(prev.total) ?? null;
    const prevUsed = toFiniteNonNeg(prev.usedThisCycle) ?? 0;

    const nextRemaining = validRemaining !== undefined ? validRemaining : prevRemaining;
    const nextTotal = validTotal !== undefined ? validTotal : prevTotal;
    const nextUsed =
      validDelta !== undefined && validDelta > 0
        ? Number((prevUsed + validDelta).toFixed(2))
        : prevUsed;

    const hasEffectiveDelta = validDelta !== undefined && validDelta > 0;
    const entry =
      hasEffectiveDelta || note
        ? {
            id: `cred_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            delta: validDelta !== undefined ? validDelta : null,
            remainingAfter: nextRemaining ?? null,
            note: note || '积分记录更新',
            source,
            at: new Date().toISOString(),
          }
        : null;

    const entries = entry
      ? [entry, ...(prev.recentEntries || [])].slice(0, 20)
      : prev.recentEntries || [];

    this.state.credits = {
      available: nextRemaining !== null,
      remaining: nextRemaining,
      total: nextTotal,
      usedThisCycle: nextUsed,
      resetDate: resetDate !== undefined ? resetDate : prev.resetDate ?? null,
      observedAt: new Date().toISOString(),
      source,
      note: note ?? prev.note ?? null,
      recentEntries: entries,
    };

    if (entry) {
      this.addLog(
        `Flow 积分更新：剩余 ${nextRemaining ?? '--'}${hasEffectiveDelta ? ` (本次 -${validDelta})` : ''}`
      );
    }
    this.save();
    this._writeSharedCreditsSnapshot();
    return this.state.credits;
  }

  getDashboardSnapshot(projectId = null, options = {}) {
    this._reloadIfChanged();
    const opts = typeof options === 'object' && options !== null ? options : {};
    const targetConvId =
      (opts.conversationId && String(opts.conversationId).trim()) || detectActiveConversationId();
    const initialClean = Boolean(opts.initialClean);

    const allProjects = this.state.projects || [];
    const convProjects = allProjects.filter((p) => (p.conversationId || 'legacy') === targetConvId);

    let activeProject = null;
    if (projectId) {
      activeProject =
        convProjects.find((p) => p.id === projectId) ||
        allProjects.find((p) => p.id === projectId) ||
        null;
    } else if (!initialClean) {
      activeProject =
        (this.state.activeProjectId &&
          convProjects.find((p) => p.id === this.state.activeProjectId)) ||
        convProjects[0] ||
        null;
    }

    return {
      conversationId: targetConvId,
      activeProjectId: activeProject?.id || null,
      activeProject,
      projects: convProjects.map((p) => ({
        id: p.id,
        conversationId: p.conversationId || targetConvId,
        title: p.title,
        aspectRatio: p.aspectRatio,
        engine: p.engine,
        status: p.liveStatus?.status || 'idle',
        stage: p.liveStatus?.stage || 'planning',
        shotsCount: (p.shots || []).length,
        approvedCount: (p.shots || []).filter((s) => s.status === 'approved').length,
        updatedAt: p.updatedAt,
      })),
      credits: this.state.credits,
      logs: activeProject ? (this.state.logs || []).slice(0, 40) : [],
      stages: FLOW_STAGES,
    };
  }
}
