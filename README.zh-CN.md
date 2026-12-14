<div align="center">

<img src="docs/images/banner.svg" alt="Flow Studio for Antigravity" width="100%" />

<p>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" /></a>
  <img src="https://img.shields.io/badge/Antigravity-2.0%2B-0ea5e9.svg" alt="Antigravity 2.0+" />
  <img src="https://img.shields.io/badge/MCP%20App-零运行时依赖-8b5cf6.svg" alt="MCP App Zero Runtime Deps" />
  <img src="https://img.shields.io/badge/Platform-macOS%20%7C%20Linux%20%7C%20Windows-64748b.svg" alt="Cross Platform" />
</p>

<p>
  <a href="README.md">English</a> | <strong>简体中文</strong>
</p>

</div>

**Flow Studio** 是一款专为 **Google Antigravity 2.0** 打造的原生 **MCP App** AI 视频导演台与审片看板插件。它严格遵守 Google 官方合规边界（仅通过 Antigravity 内置 `browser` 子代理操作 `flow.google` 或可选官方 Gemini API），让你全权委托 Agent 完成策划、出图、生视频与剪辑的同时，在右侧栏实时透明监工、**先在线预览确认后再下载**，并支持**香蕉 3（Nano Banana 3）视觉圈选物体改图**。

---

## 侧边栏实景预览

<div align="center">

**亮色模式 · 实时监工横幅、Flow 积分、动态流光边框与 5 阶段流水线**
<img src="docs/images/director-light.png" alt="Flow Studio 实时监工与制作流水线" width="820" />

**亮色模式 · 在线审片舞台与香蕉 3（Nano Banana 3）物体选区局部改图（真实 Flow 生图）**
<img src="docs/images/stage-banana3-light.png" alt="Flow Studio 在线审片舞台与香蕉 3 选区标注" width="820" />

**暗色模式 · 双列分镜故事板与多版本画廊（区分在线预览与已下载）**
<img src="docs/images/storyboard-dark.png" alt="Flow Studio 暗色分镜故事板" width="820" />

</div>

---

## 核心功能

- **100% 官方合规双通道**：绝不接入任何第三方逆向 Flow CLI 或 Cookie 劫持脚本；内置浏览器首次登录持久化复用，遇到登录或人机验证自动切为 `waiting_user` 提醒用户手动点选。
- **实时监工横幅 & 动态流光特效**：清楚展示当前阶段（`分镜策划 → 定妆参考 → 逐镜生成 → 剪辑配音 → 成片导出`）、正在调用的模型徽章（`Flow Web · Veo 3.1`、`Nano Banana 3`、`本地 FFmpeg/Remotion`）与耗时计时；实际生成运行时自动点亮旋转流光边框。
- **「先在线预览、确认可用后再下载」两态机制**：
  - 生成结果先以 `remote_preview` 形式呈现在审片舞台与画廊（不污染工作区）；
  - 支持直接高清看图、同镜头多版本 **前后对比滑块**、视频多倍速播放与截帧；
  - 只有用户点击 **「✅ 确认可用并下载到本地」** 后，Agent 才把原文件正式下载至工作区并调用 `flow_mark_downloaded`。
- **香蕉 3（Nano Banana 3）视觉选区改图**：内置纯画布 `点选物体`、`框选区域`、`涂抹蒙版` 工具，对难以用文字描述的画面部位直接圈选并填写修改意图，自动生成带标号的叠图 `annotated.png` 与黑白蒙版 `mask.png` 一键回传给 Agent 精准局部编辑。
- **系统原生多选批量导入 & 独立积分核对**：一键呼出 macOS Finder 多选弹窗批量导入本地图片/视频，内置「让 Agent 查看 Flow 积分」与「复制查看积分提示词」工具，不依赖其他插件即可独立使用。

---

## 安装指南

### 克隆到 Antigravity 插件目录

仓库已内置自包含构建产物（`dist/server.cjs` 与 `dist/app.html`），零 `node_modules` 依赖，克隆即用：

```bash
git clone https://github.com/Leo-luxy/agy-flow-studio.git ~/.gemini/config/plugins/flow-studio
```

前往 Antigravity 的 **Customizations → Plugins** 启用 `Flow Studio`，即可在右侧辅助面板 **`+`** 菜单打开。

---

## 开发与测试

```bash
npm install
npm run build
npm test
```

---

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。
