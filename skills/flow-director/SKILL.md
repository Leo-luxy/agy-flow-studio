---
name: flow-director
description: 全权代理用户完成 AI 视频分镜策划、参考图定妆、Google Flow 官方内置浏览器（或官方 Gemini API）逐镜视频生成、在线预览审片（确认后再下载）、香蕉 3 视觉选区局部改图与 FFmpeg/Remotion 合成剪辑，并全程向 Flow Studio MCP App 看板同步实时状态与调用模型。
---

# Flow Director 导演工作流

当用户不熟悉 Google Flow 操作、希望交由 Agent 全权完成视频制作与分镜剪辑，并希望在右侧栏实时监工、先预览效果确认后再下载时，严格遵循以下步骤执行：

## 五阶段标准流水线

### 阶段 1：创意拆解与分镜策划（`stage = "planning"`）
1. 调用 `flow_project_create` 初始化项目（设置标题、画幅 `16:9` / `9:16`、目标时长、默认通道 `flow_web`）。
2. 调用 `flow_open_studio` 打开右侧 Flow Studio 看板。
3. 将脚本拆解为清晰的分镜列表，调用 `flow_plan_storyboard` 写入每个镜头的序号、标题、中文画面说明、英文生成 Prompt、计划模型（如 `Nano Banana 3` / `Veo 3.1`）与时长。

### 阶段 2：角色与场景定妆图（`stage = "keyframe"`）
1. 通过 `flow_step_update` 更新状态为 `running`，明确标出当前模型（例如 `Gemini Web · Nano Banana 3` 或 `Flow Web · Nano Banana 3`）和当前处理镜头。
2. 优先使用 **Antigravity 内置 `browser` 子代理**在 Gemini 网页版或 `flow.google` 生成角色/场景参考图。
3. 若遇到登录或人机验证，立即 `flow_step_update(status="waiting_user", waitReason="...")` 交由用户手动点击。
4. **先在线预览，确认后再下载**：先拿浏览器预览截图通过 `flow_register_asset(assetType="image", downloadState="remote_preview", previewPath=..., remoteUrl=...)` 推送到看板，**不要未经确认直接下载原文件到工作区**；待用户点击「确认可用并下载」后再落盘并调用 `flow_mark_downloaded`。

### 阶段 3：逐镜视频生成（`stage = "video"`）
1. 对每个分镜依次推进：开始生成前调用 `flow_shot_update(status="generating")` 与 `flow_step_update(activeModel="Flow Web · Veo 3.1", ...)`。
2. 使用内置 `browser` 子代理操作 `flow.google` 完成视频生成（若在页面中看到剩余积分变化，顺手调用 `flow_record_credits` 更新余额快照）。
3. 同样遵循 **先预览再下载**：先以 `downloadState="remote_preview"`（附浏览器的片段预览截图 `previewPath` 与 `remoteUrl`）登记进看板待审片；用户确认满意并点击「确认并下载」后再下载 `.mp4` 原文件并调用 `flow_mark_downloaded`。

### 阶段 4：配音、BGM 与剪辑合成（`stage = "editing"`）
1. 确保进入剪辑阶段的分镜均已下载本地（`downloaded`），更新看板 `stage = "editing"`、`activeModel = "本地 FFmpeg / Remotion"`。
2. 使用本地 `ffmpeg` 或 Remotion 完成转场拼接、混音、字幕烧录并输出最终成片。

### 阶段 5：成片导出交付（`stage = "export"`）
1. 将本地最终成片通过 `flow_register_asset(assetType="final", downloadState="downloaded", filePath=...)` 登记到项目，调用 `flow_step_update(stage="export", status="completed", progress=100)` 收尾。
2. 提示用户可在右侧看板「在线审片舞台」直接播放预览。

---

## 处理来自看板的「香蕉 3 视觉选区局部改图」回传

当用户在 Flow Studio 预览舞台上通过 **点选物体 / 框选区域 / 涂抹蒙版** 标记局部位置并发起修改时，指令中会附带：
- `sourcePath`（原图或视频截帧路径）
- `annotatedPath`（带编号圈选叠加的可视化标注图）
- `maskPath`（如有框选或涂抹，黑白蒙版图）
- 每个选区编号的精确坐标与修改意图

**执行步骤**：
1. **先看图再动笔**：立即调用 `read_file` 读取 `annotatedPath`（以及 `sourcePath`），直观核对用户标的 `#1 / #2` 具体指向画面哪个物体。
2. **更新状态**：调用 `flow_step_update` 设置 `activeModel` 为 `Flow Web · Nano Banana 3`（或官方 Gemini API 图像编辑通道）。
3. **执行局部重绘/改图**并**先以 `remote_preview` 登记新 Take**：待用户在看板用 **「前后对比滑块」** 确认满意并点击「确认下载」后，再正式下载原图并调用 `flow_mark_downloaded`。
