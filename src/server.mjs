import { execFile } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { FlowStateStore, resolveDataDir } from './state.mjs';

const APP_URI = 'ui://flow-studio/app.html';
const MIME_TYPE = 'text/html;profile=mcp-app';

function getRootDir() {
  if (typeof __dirname !== 'undefined') {
    return resolve(__dirname, '..');
  }
  return resolve(dirname(fileURLToPath(import.meta.url)), '..');
}

function getAppHtmlPath() {
  if (process.env.FLOW_STUDIO_APP_HTML?.trim()) {
    return resolve(process.env.FLOW_STUDIO_APP_HTML.trim());
  }
  return join(getRootDir(), 'dist', 'app.html');
}

function summarizeSnapshot(snap) {
  const p = snap.activeProject;
  if (!p) {
    return 'Flow Studio 导演看板已就绪，当前尚无进行中的视频项目。';
  }
  const ls = p.liveStatus || {};
  const total = (p.shots || []).length;
  const done = (p.shots || []).filter((s) => s.status === 'approved' || s.status === 'review').length;
  const cred = snap.credits?.available ? ` | Flow 积分剩余：${snap.credits.remaining}` : '';
  return [
    `当前项目：${p.title} (${p.aspectRatio} · ${p.engine})`,
    `实时状态：${ls.stage || 'planning'} / ${ls.status || 'idle'} · 模型：${ls.activeModel || '--'}`,
    `当前动作：${ls.actionText || '--'}`,
    `分镜进度：${done}/${total}${cred}`,
  ].join('\n');
}

export function createFlowStudioServer(dataDir = resolveDataDir()) {
  const store = new FlowStateStore(dataDir);
  const server = new McpServer(
    {
      name: 'flow-studio',
      version: '1.0.0',
    },
    {
      capabilities: {
        resources: {},
        tools: {},
      },
    }
  );

  server.registerResource(
    'flow-studio-ui',
    APP_URI,
    {
      title: 'Flow Studio 导演看板',
      description: 'AI 视频分镜策划、调用模型实时监工、成片画廊与导演审片工作台',
      mimeType: MIME_TYPE,
      _meta: {
        ui: {
          prefersBorder: false,
        },
      },
    },
    async () => {
      const htmlPath = getAppHtmlPath();
      const html = existsSync(htmlPath)
        ? readFileSync(htmlPath, 'utf-8')
        : '<!doctype html><html><body><h3>Flow Studio UI 尚未构建，请运行 npm run build。</h3></body></html>';
      return {
        contents: [
          {
            uri: APP_URI,
            mimeType: MIME_TYPE,
            text: html,
            _meta: {
              ui: {
                prefersBorder: false,
              },
            },
          },
        ],
      };
    }
  );

  // 1. 打开/刷新导演看板（aux_pane 入口，支持空参 {}）
  server.registerTool(
    'flow_open_studio',
    {
      title: '打开 Flow Studio 导演看板',
      description: '在 Antigravity 右侧辅助面板打开或刷新 Flow Studio 视频导演与分镜进度看板。支持空参数调用。',
      inputSchema: {
        projectId: z.string().optional().describe('要切换展示的项目 ID'),
        conversationId: z.string().optional().describe('可选：当前所属会话 ID'),
      },
      _meta: {
        ui: {
          resourceUri: APP_URI,
        },
        'com.google.antigravity/ui': {
          entrypoints: [
            {
              type: 'aux_pane',
              title: 'Flow Studio',
            },
          ],
        },
      },
    },
    async ({ projectId, conversationId } = {}) => {
      if (projectId) store.selectProject(projectId);
      const initialClean = !projectId;
      const snap = store.getDashboardSnapshot(projectId || null, {
        conversationId,
        initialClean,
      });
      return {
        content: [{ type: 'text', text: summarizeSnapshot(snap) }],
        structuredContent: {
          ...snap,
          explicitProject: Boolean(projectId && snap.activeProject?.id),
          initialClean,
        },
      };
    }
  );

  // 2. 创建视频项目
  server.registerTool(
    'flow_project_create',
    {
      title: '新建视频制作项目',
      description: '初始化一个新的视频策划与分镜项目，并设为当前激活项目。',
      inputSchema: {
        title: z.string().min(1).describe('项目标题'),
        theme: z.string().optional().describe('创意主题与风格说明'),
        aspectRatio: z.enum(['16:9', '9:16', '1:1']).optional().describe('画面比例，默认 16:9'),
        targetDurationSec: z.number().optional().describe('目标成片总时长（秒）'),
        engine: z.enum(['flow_web', 'gemini_api']).optional().describe('执行通道：flow_web（默认官方内置浏览器）或 gemini_api'),
        outputDir: z.string().optional().describe('本地成片与素材输出目录'),
        conversationId: z.string().optional().describe('可选：当前所属会话 ID'),
      },
      _meta: {
        ui: { resourceUri: APP_URI },
      },
    },
    async (args) => {
      const project = store.createProject(args);
      const snap = store.getDashboardSnapshot(project.id, {
        conversationId: project.conversationId,
        initialClean: false,
      });
      return {
        content: [{ type: 'text', text: `已创建项目「${project.title}」(ID: ${project.id})` }],
        structuredContent: { ...snap, explicitProject: true },
      };
    }
  );

  // 3. 查询项目列表与详情
  server.registerTool(
    'flow_project_status',
    {
      title: '查询 Flow 项目与分镜状态',
      description: '读取当前激活项目或指定项目的分镜列表、已登记素材与实时进度。',
      inputSchema: {
        projectId: z.string().optional().describe('项目 ID，省略时返回当前激活项目'),
        conversationId: z.string().optional().describe('可选：当前所属会话 ID'),
      },
    },
    async ({ projectId, conversationId } = {}) => {
      const snap = store.getDashboardSnapshot(projectId || null, {
        conversationId,
        initialClean: false,
      });
      return {
        content: [{ type: 'text', text: summarizeSnapshot(snap) }],
        structuredContent: snap,
      };
    }
  );

  // 4. 规划/更新分镜脚本
  server.registerTool(
    'flow_plan_storyboard',
    {
      title: '写入分镜故事板',
      description: '为项目批量创建或更新分镜表，同步展示在右侧分镜故事板中。',
      inputSchema: {
        projectId: z.string().optional().describe('目标项目 ID，默认使用当前激活项目'),
        shots: z
          .array(
            z.object({
              order: z.number().int().positive().optional().describe('镜头序号（从 1 开始）'),
              title: z.string().min(1).describe('镜头标题'),
              summary: z.string().min(1).describe('中文画面内容简介'),
              prompt: z.string().min(1).describe('用于生图/生视频的完整提示词'),
              plannedModel: z.string().optional().describe('计划调用模型，如 Veo 3.1 / Nano Banana 3'),
              durationSec: z.number().optional().describe('单镜时长（秒）'),
              cameraNote: z.string().optional().describe('景别与运镜说明'),
              referenceNote: z.string().optional().describe('角色/参考图依赖说明'),
            })
          )
          .min(1)
          .describe('分镜列表'),
      },
      _meta: {
        ui: { resourceUri: APP_URI },
      },
    },
    async ({ projectId, shots }) => {
      const proj = store.planStoryboard(projectId || null, shots);
      if (!proj) {
        return { isError: true, content: [{ type: 'text', text: '未找到目标项目，请先调用 flow_project_create。' }] };
      }
      const snap = store.getDashboardSnapshot(proj.id, {
        conversationId: proj.conversationId,
        initialClean: false,
      });
      return {
        content: [{ type: 'text', text: `已写入 ${proj.shots.length} 个分镜到「${proj.title}」。` }],
        structuredContent: { ...snap, explicitProject: true },
      };
    }
  );

  // 5. 实时监工状态更新（核心工具）
  server.registerTool(
    'flow_step_update',
    {
      title: '更新导演实时监工状态',
      description:
        '实时向看板上报当前所处阶段、正在调用的模型（如 Flow Web · Veo 3.1 / Nano Banana 3 / FFmpeg）、正在生成的分镜及是否等待用户手动登录/过人机校验。',
      inputSchema: {
        projectId: z.string().optional().describe('项目 ID，默认当前激活项目'),
        stage: z.enum(['planning', 'keyframe', 'video', 'editing', 'export']).optional().describe('所处流水线阶段'),
        status: z.enum(['idle', 'running', 'waiting_user', 'paused', 'completed', 'error']).optional().describe('运行状态'),
        channel: z.string().optional().describe('执行通道描述，如 Flow 网页端 / Gemini 网页版 / Gemini API / 本地剪辑'),
        activeModel: z.string().optional().describe('当前正在调用的模型或引擎名'),
        actionText: z.string().optional().describe('一句话描述正在干什么'),
        activeShotId: z.string().nullable().optional().describe('正在处理的分镜 ID 或序号'),
        progress: z.number().min(0).max(100).optional().describe('总进度百分比 0-100'),
        waitReason: z.string().nullable().optional().describe('当 status=waiting_user 时填写需要用户做什么（如登录或点击验证码）'),
      },
      _meta: {
        ui: { resourceUri: APP_URI },
      },
    },
    async ({ projectId, ...patch }) => {
      const proj = store.updateStep(projectId || null, patch);
      if (!proj) {
        return { isError: true, content: [{ type: 'text', text: '未找到目标项目。' }] };
      }
      const snap = store.getDashboardSnapshot(proj.id, {
        conversationId: proj.conversationId,
        initialClean: false,
      });
      return {
        content: [{ type: 'text', text: summarizeSnapshot(snap) }],
        structuredContent: { ...snap, explicitProject: true },
      };
    }
  );

  // 6. 更新单个分镜状态
  server.registerTool(
    'flow_shot_update',
    {
      title: '更新单个分镜状态',
      description: '更新某个镜头的生成状态、实际调用模型、修改后的 Prompt 或耗时。',
      inputSchema: {
        projectId: z.string().optional(),
        shotIdOrOrder: z.union([z.string(), z.number()]).describe('分镜 ID 或镜头序号（如 1）'),
        status: z.enum(['pending', 'generating', 'review', 'approved', 'rejected', 'failed']).optional(),
        actualModel: z.string().optional(),
        prompt: z.string().optional(),
        elapsedSec: z.number().optional(),
        note: z.string().optional(),
      },
      _meta: {
        ui: { resourceUri: APP_URI },
      },
    },
    async ({ projectId, shotIdOrOrder, ...patch }) => {
      const res = store.updateShot(projectId || null, shotIdOrOrder, patch);
      if (!res) {
        return { isError: true, content: [{ type: 'text', text: `未找到分镜：${shotIdOrOrder}` }] };
      }
      const snap = store.getDashboardSnapshot(res.project.id, {
        conversationId: res.project.conversationId,
        initialClean: false,
      });
      return {
        content: [{ type: 'text', text: `分镜 #${res.shot.order} 已更新为 ${res.shot.status}` }],
        structuredContent: { ...snap, explicitProject: true },
      };
    }
  );

  // 7. 登记在线预览或本地生成素材（默认支持先在线预览，确认可用后再下载）
  server.registerTool(
    'flow_register_asset',
    {
      title: '登记在线预览或本地素材',
      description:
        '向看板登记生成的图片、视频或成片。默认应先以 downloadState="remote_preview" + previewPath/previewBase64 呈现在线预览，待用户确认可用后再下载原文件并调用 flow_mark_downloaded。',
      inputSchema: {
        projectId: z.string().optional(),
        shotId: z.string().optional().describe('关联的分镜 ID 或序号，全局参考图或成片可省略'),
        assetType: z.enum(['image', 'video', 'audio', 'final']).describe('素材类型'),
        downloadState: z
          .enum(['remote_preview', 'downloaded'])
          .optional()
          .describe('资产状态：remote_preview（在线预览，尚未下载到工作区）或 downloaded（已下载到本地）'),
        filePath: z.string().optional().describe('已下载到本地工作区时的绝对路径；仅在线预览时可省略'),
        previewPath: z.string().optional().describe('用于在线预览的临时截图/缓存图片路径（不视为已下载原文件）'),
        previewBase64: z.string().optional().describe('用于在线预览的 base64 图片内容（自动写入插件私有预览缓存）'),
        remoteUrl: z.string().optional().describe('Flow 网页端项目或素材定位信息'),
        title: z.string().optional().describe('素材展示名称'),
        modelUsed: z.string().optional().describe('生成该素材的模型'),
        promptUsed: z.string().optional().describe('生成该素材实际使用的 Prompt'),
        take: z.number().int().positive().optional().describe('版本号（默认自动递增）'),
        autoApprove: z.boolean().optional().describe('是否自动设为该镜头定稿'),
      },
      _meta: {
        ui: { resourceUri: APP_URI },
      },
    },
    async ({ projectId, ...input }) => {
      const res = store.registerAsset(projectId || null, input);
      if (!res || res.error) {
        return {
          isError: true,
          content: [{ type: 'text', text: res?.error || '登记素材失败，未找到项目。' }],
        };
      }
      const snap = store.getDashboardSnapshot(res.project.id, {
        conversationId: res.project.conversationId,
        initialClean: false,
      });
      return {
        content: [
          {
            type: 'text',
            text: `已登记素材「${res.asset.title}」[${res.asset.downloadState}] (${res.asset.mimeType}, ${res.asset.sizeBytes} B, assetId=${res.asset.id})`,
          },
        ],
        structuredContent: { ...snap, explicitProject: true },
      };
    }
  );

  // 7b. 用户确认可用并下载原文件后，将资产从 remote_preview 升级为 downloaded
  server.registerTool(
    'flow_mark_downloaded',
    {
      title: '标记素材已确认并下载到本地',
      description: '当用户确认预览效果可用并把原文件正式下载到工作区后，将对应资产升级为 downloaded 状态并绑定本地文件路径。',
      inputSchema: {
        projectId: z.string().optional(),
        assetId: z.string().min(1).describe('原在线预览资产的 assetId'),
        filePath: z.string().min(1).describe('已正式下载到本地工作区的绝对路径'),
        autoApprove: z.boolean().optional().describe('是否顺带将该镜头设为定稿'),
      },
      _meta: {
        ui: { resourceUri: APP_URI },
      },
    },
    async ({ projectId, assetId, filePath, autoApprove }) => {
      const res = store.markAssetDownloaded(projectId || null, { assetId, filePath, autoApprove });
      if (!res || res.error) {
        return { isError: true, content: [{ type: 'text', text: res?.error || '标记下载失败' }] };
      }
      const snap = store.getDashboardSnapshot(res.project.id, {
        conversationId: res.project.conversationId,
        initialClean: false,
      });
      return {
        content: [{ type: 'text', text: `素材「${res.asset.title}」已标记为已下载：${res.asset.filePath}` }],
        structuredContent: { ...snap, explicitProject: true },
      };
    }
  );

  // 8. 合规记录 Flow 剩余积分快照（独立保存，供本地其他组件按需读取）
  server.registerTool(
    'flow_record_credits',
    {
      title: '同步 Google Flow 积分余额快照',
      description:
        '记录从官方内置浏览器界面观察到的 Google Flow 剩余积分与当次消耗，写入本地积分账本与快照。',
      inputSchema: {
        remaining: z.number().nonnegative().optional().describe('当前页面可见的剩余积分'),
        total: z.number().positive().optional().describe('月度总额度（如已知）'),
        resetDate: z.string().optional().describe('重置日期或周期说明（如 2027-01-01）'),
        delta: z.number().nonnegative().optional().describe('本次操作大约消耗的积分数'),
        note: z.string().optional().describe('消费备注（如 生成 Shot #2 Veo 3.1）'),
        source: z.enum(['browser_observed', 'manual', 'estimated']).optional(),
      },
      _meta: {
        ui: { resourceUri: APP_URI },
      },
    },
    async (args) => {
      const credits = store.recordCredits(args);
      const snap = store.getDashboardSnapshot();
      return {
        content: [
          {
            type: 'text',
            text: `已更新 Flow 积分快照：剩余 ${credits.remaining ?? '--'}${credits.total ? ` / ${credits.total}` : ''}`,
          },
        ],
        structuredContent: snap,
      };
    }
  );

  // ================= App-only 工具（仅前端面板可调用，对模型隐藏） =================

  server.registerTool(
    'app_get_state',
    {
      title: '获取 Flow Studio 完整状态',
      inputSchema: {
        projectId: z.string().optional(),
        conversationId: z.string().optional(),
        initialClean: z.boolean().optional(),
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    async ({ projectId, conversationId, initialClean = false } = {}) => {
      const snap = store.getDashboardSnapshot(projectId || null, {
        conversationId,
        initialClean: Boolean(initialClean),
      });
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: {
          ...snap,
          explicitProject: Boolean(projectId && snap.activeProject?.id),
          initialClean: Boolean(initialClean),
        },
      };
    }
  );

  server.registerTool(
    'app_select_project',
    {
      title: '切换展示的视频项目',
      inputSchema: {
        projectId: z.string(),
        conversationId: z.string().optional(),
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    async ({ projectId, conversationId }) => {
      if (!projectId) {
        store.selectProject('');
        const snap = store.getDashboardSnapshot(null, { conversationId, initialClean: true });
        return {
          content: [{ type: 'text', text: 'ok' }],
          structuredContent: { ...snap, selectedByUser: true, initialClean: true },
        };
      }
      store.selectProject(projectId);
      const snap = store.getDashboardSnapshot(projectId, { conversationId, initialClean: false });
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: {
          ...snap,
          selectedByUser: true,
          explicitProject: Boolean(snap.activeProject?.id),
        },
      };
    }
  );

  server.registerTool(
    'app_set_shot_decision',
    {
      title: '导演审片定稿或退回',
      inputSchema: {
        projectId: z.string().optional(),
        shotId: z.string(),
        decision: z.enum(['approved', 'rejected']),
        assetId: z.string().optional(),
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    async ({ projectId, shotId, decision, assetId }) => {
      const res = store.setShotDecision(projectId || null, shotId, decision, assetId || null);
      if (!res) {
        return { isError: true, content: [{ type: 'text', text: '未找到分镜' }] };
      }
      const snap = store.getDashboardSnapshot(res.project.id, {
        conversationId: res.project.conversationId,
        initialClean: false,
      });
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: { ...snap, explicitProject: true },
      };
    }
  );

  server.registerTool(
    'app_get_asset_chunk',
    {
      title: '分片读取已登记的本地媒体文件',
      inputSchema: {
        assetId: z.string(),
        offset: z.number().int().nonnegative().optional(),
        chunkSize: z.number().int().positive().max(480000).optional(),
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    async ({ assetId, offset = 0, chunkSize = 420000 }) => {
      // offset 与 chunkSize 边界兜底校验（防止非整数或负偏移）
      if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0) {
        return { isError: true, content: [{ type: 'text', text: '非法的 offset 参数：必须为大于等于 0 的整数' }] };
      }
      const safeChunkSize =
        typeof chunkSize === 'number' && Number.isInteger(chunkSize) && chunkSize > 0
          ? Math.min(chunkSize, 480000)
          : 420000;

      const asset = store.findAssetById(assetId);
      if (!asset) {
        return { isError: true, content: [{ type: 'text', text: '素材或预览图不存在' }] };
      }

      // 安全探测可读普通文件（防止路径已被删除或指向目录）
      const candidates = [asset.filePath, asset.previewFilePath].filter(Boolean);
      let targetPath = '';
      let st = null;
      for (const candidate of candidates) {
        try {
          const info = statSync(candidate);
          if (info.isFile()) {
            targetPath = candidate;
            st = info;
            break;
          }
        } catch {
          // 当前候选路径不可用或已被删除，继续尝试下一个
        }
      }
      if (!targetPath || !st) {
        return {
          isError: true,
          content: [{ type: 'text', text: '素材或预览图不存在、已被删除或不是有效的普通文件' }],
        };
      }

      const totalBytes = st.size;
      if (offset >= totalBytes) {
        return {
          content: [{ type: 'text', text: 'ok' }],
          structuredContent: {
            assetId,
            mimeType: asset.mimeType,
            totalBytes,
            offset,
            dataBase64: '',
            eof: true,
          },
        };
      }

      const toRead = Math.min(safeChunkSize, totalBytes - offset);
      const buf = Buffer.alloc(toRead);
      let fd = null;
      let bytesRead = 0;
      try {
        fd = openSync(targetPath, 'r');
        bytesRead = readSync(fd, buf, 0, toRead, offset);
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: `读取素材文件失败（可能已被移动或删除）：${err?.message || String(err)}`,
            },
          ],
        };
      } finally {
        if (fd !== null) {
          try {
            closeSync(fd);
          } catch {
            // 忽略关闭描述符时的异常
          }
        }
      }

      const slice = buf.subarray(0, bytesRead);
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: {
          assetId,
          mimeType: asset.mimeType,
          totalBytes,
          offset,
          nextOffset: offset + bytesRead,
          eof: offset + bytesRead >= totalBytes,
          dataBase64: slice.toString('base64'),
        },
      };
    }
  );

  server.registerTool(
    'app_update_credits_manual',
    {
      title: '手动校准 Flow 积分',
      inputSchema: {
        remaining: z.number().nonnegative(),
        total: z.number().positive().optional(),
        resetDate: z.string().optional(),
        note: z.string().optional(),
        projectId: z.string().optional(),
        conversationId: z.string().optional(),
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    async ({ projectId, conversationId, ...args }) => {
      store.recordCredits({ ...args, source: 'manual' });
      const snap = store.getDashboardSnapshot(projectId || null, {
        conversationId,
        initialClean: !projectId,
      });
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: { ...snap, initialClean: !projectId },
      };
    }
  );

  server.registerTool(
    'app_delete_project',
    {
      title: '删除项目台账记录',
      inputSchema: { projectId: z.string() },
      _meta: { ui: { visibility: ['app'] } },
    },
    async ({ projectId }) => {
      store.deleteProject(projectId);
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: store.getDashboardSnapshot(),
      };
    }
  );

  server.registerTool(
    'app_pick_local_files',
    {
      title: '呼出系统原生文件选择器批量导入本地素材',
      inputSchema: {
        projectId: z.string().optional(),
        conversationId: z.string().optional(),
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    async ({ projectId, conversationId } = {}) => {
      if (process.platform !== 'darwin') {
        return {
          isError: true,
          content: [{ type: 'text', text: '当前系统暂不支持原生弹窗，请使用手动输入路径导入。' }],
        };
      }
      const script = [
        'tell current application',
        'activate',
        'set chosen to choose file with prompt "选择要导入 Flow Studio 的图片、视频或音频（支持多选）" of type {"public.image", "public.movie", "public.audio"} with multiple selections allowed',
        'set out to {}',
        'repeat with f in chosen',
        'set end of out to POSIX path of f',
        'end repeat',
        'set AppleScript\'s text item delimiters to linefeed',
        'return out as text',
        'end tell',
      ].join('\n');

      const pickRes = await new Promise((resolvePromise) => {
        execFile('osascript', ['-e', script], { encoding: 'utf-8', timeout: 120000 }, (err, stdout, stderr) => {
          if (err) {
            const msg = `${err.message || ''} ${stderr || ''}`;
            // 用户点取消 (-128) 静默视为取消
            if (msg.includes('-128') || msg.toLowerCase().includes('canceled') || msg.toLowerCase().includes('cancelled')) {
              resolvePromise({ canceled: true, paths: [] });
              return;
            }
            resolvePromise({ error: msg.trim() || '呼出系统文件选择失败' });
            return;
          }
          const paths = (stdout || '')
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter(Boolean);
          resolvePromise({ canceled: false, paths });
        });
      });

      if (pickRes.canceled) {
        return {
          content: [{ type: 'text', text: 'canceled' }],
          structuredContent: { canceled: true, importedAssetIds: [] },
        };
      }
      if (pickRes.error) {
        return { isError: true, content: [{ type: 'text', text: pickRes.error }] };
      }
      const res = store.importLocalFiles({
        filePaths: pickRes.paths,
        projectId: projectId || null,
        conversationId: conversationId || '',
      });
      if (!res || res.error) {
        return { isError: true, content: [{ type: 'text', text: res?.error || '批量导入失败' }] };
      }
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: {
          ...store.getDashboardSnapshot(res.project.id, {
            conversationId: res.project.conversationId,
            initialClean: false,
          }),
          explicitProject: true,
          importedAssetId: res.assets[0]?.id || '',
          importedAssetIds: res.assets.map((a) => a.id),
          importedCount: res.assets.length,
          warnings: res.errors || [],
        },
      };
    }
  );

  server.registerTool(
    'app_import_local_file',
    {
      title: '从本地工作区导入图片或视频到看板（支持单条或批量路径）',
      inputSchema: {
        filePath: z.string().optional(),
        filePaths: z.array(z.string()).optional(),
        title: z.string().optional(),
        assetType: z.enum(['image', 'video', 'audio', 'final']).optional(),
        projectId: z.string().optional(),
        conversationId: z.string().optional(),
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    async (args) => {
      const paths = args.filePaths?.length
        ? args.filePaths
        : args.filePath
        ? args.filePath.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
        : [];
      const res = store.importLocalFiles({
        filePaths: paths,
        title: args.title || '',
        assetType: args.assetType || '',
        projectId: args.projectId || null,
        conversationId: args.conversationId || '',
      });
      if (!res || res.error) {
        return { isError: true, content: [{ type: 'text', text: res?.error || '导入失败' }] };
      }
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: {
          ...store.getDashboardSnapshot(res.project.id, {
            conversationId: res.project.conversationId,
            initialClean: false,
          }),
          explicitProject: true,
          importedAssetId: res.assets[0]?.id || '',
          importedAssetIds: res.assets.map((a) => a.id),
          importedCount: res.assets.length,
        },
      };
    }
  );

  server.registerTool(
    'app_save_annotation',
    {
      title: '保存前端画布视觉选区标注与蒙版文件',
      inputSchema: {
        projectId: z.string().optional(),
        assetId: z.string().optional(),
        sourcePath: z.string().optional(),
        annotatedBase64: z.string().min(1),
        maskBase64: z.string().optional(),
        frameBase64: z.string().optional(),
        instruction: z.string().optional(),
        regions: z
          .array(
            z.object({
              index: z.number().int().positive(),
              mode: z.enum(['point', 'box', 'brush']),
              label: z.string().optional(),
              note: z.string().optional(),
              normPoint: z.object({ x: z.number(), y: z.number() }).optional(),
              pixelPoint: z.object({ x: z.number(), y: z.number() }).optional(),
              normBBox: z
                .object({ x1: z.number(), y1: z.number(), x2: z.number(), y2: z.number() })
                .optional(),
              pixelBBox: z
                .object({ x1: z.number(), y1: z.number(), x2: z.number(), y2: z.number() })
                .optional(),
            })
          )
          .default([]),
      },
      _meta: { ui: { visibility: ['app'] } },
    },
    async (args) => {
      const res = store.saveAnnotation(args);
      if (!res || !res.ok) {
        return {
          isError: true,
          content: [{ type: 'text', text: res?.error || '保存标注失败' }],
        };
      }
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: {
          annotationResult: res,
          dashboard: { ...store.getDashboardSnapshot(res.projectId), explicitProject: true },
        },
      };
    }
  );

  return { server, store };
}

async function main() {
  const { server } = createFlowStudioServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

const isEntry =
  typeof require !== 'undefined' && typeof module !== 'undefined'
    ? require.main === module
    : false;

if (isEntry) {
  main().catch((err) => {
    console.error('[flow-studio] Fatal error:', err);
    process.exit(1);
  });
}
