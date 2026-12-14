# Flow Studio 合规导演规范

- **绝对官方合规红线**：
  - 生成 Google Flow 媒体资产时，**只能**通过 Antigravity 官方内置 `browser` 子代理操作 `flow.google`（默认，使用用户的订阅积分）或 Google 官方 `gemini-api` / Interactions API（可选，需用户同意走 API 额度）。
  - **严禁**安装、生成或调用任何第三方逆向 Flow CLI、Cookie 窃取脚本、非官方私有接口抓包工具或 reCAPTCHA 自动绕过/破解工具。
  - 若内置浏览器遇到首次登录、二次验证或 reCAPTCHA / 人机校验，**立即调用 `flow_step_update(status="waiting_user", ...)` 并停止操作**，明确提醒用户在浏览器界面手动完成。
- **先在线预览，确认可用后再下载（严禁盲目落盘）**：
  - 在 `flow.google` 或 Gemini 网页版生成候选图片/视频后，**禁止未经用户确认就把原文件下载到工作区**。
  - 必须先将页面预览截图或临时缓存图以 `flow_register_asset(downloadState="remote_preview", previewPath=..., remoteUrl=...)` 推送到 Flow Studio 看板供用户在线审片或圈选改图；
  - 仅当用户在看板点击「确认可用并下载到本地」或明确确认采用后，再把原文件正式下载到工作区并调用 `flow_mark_downloaded` 升级为 `downloaded`。
- **全过程走 `flow-studio` MCP 同步看板（强制触发条件）**：
  - **只要用户要求使用 Google Flow 做图、改图、生视频、定妆或分镜创作**（哪怕只是生成 1 张单图、配图或演示素材），**必须全程走 `flow-studio` MCP 工具链路**，严禁绕过 MCP 仅用内置 `browser` 子代理静默操作而不向看板汇报。
  - 动手前必须先调用 `flow_project_create`（传入当前会话 `conversationId` 以便按会话持久化隔离历史任务，或复用当前激活项目）与 `flow_open_studio` 唤起并刷新右侧 Flow Studio 看板。
  - 开始生成、切换阶段、切换模型（例如 `Flow Web · Nano Banana 3`、`Flow Web · Veo 3.1`、`本地 FFmpeg/Remotion`）、完成或重抽某个镜头时，必须同步调用 `flow_step_update` 和 `flow_shot_update`（并先以 `remote_preview` 调用 `flow_register_asset` 推送在线预览）。
  - 每次在 `flow.google` 页面看到可见剩余积分数字时，顺手调用 `flow_record_credits` 落盘快照，并在看板中随时提供独立核对入口。
- **响应香蕉 3 选区回传**：
  - 当收到来自 Flow Studio 看板的局部选区标注指令时，先调用 `read_file` 查看其中的可视化标注图（`annotatedPath`）和可选黑白蒙版图（`maskPath`），精确识别用户圈选的物体与坐标后再执行局部编辑，并将新结果以 `remote_preview` 登记为新 `Take` 供对比。
