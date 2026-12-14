<div align="center">

<img src="docs/images/banner.svg" alt="Flow Studio for Antigravity" width="100%" />

<p>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" /></a>
  <img src="https://img.shields.io/badge/Antigravity-2.0%2B-0ea5e9.svg" alt="Antigravity 2.0+" />
  <img src="https://img.shields.io/badge/MCP%20App-Zero%20Runtime%20Deps-8b5cf6.svg" alt="MCP App Zero Runtime Deps" />
  <img src="https://img.shields.io/badge/Platform-macOS%20%7C%20Linux%20%7C%20Windows-64748b.svg" alt="Cross Platform" />
</p>

<p>
  <strong>English</strong> | <a href="README.zh-CN.md">简体中文</a>
</p>

</div>

**Flow Studio** is a policy-compliant **Google Antigravity 2.0 MCP App** director console for AI video production and image editing. It pairs Antigravity's built-in `browser` subagent on `flow.google` (plus optional official Gemini API) with a live side-pane stage featuring **preview-before-download** gating, **native Finder batch file selection**, and a **Nano Banana 3 visual region annotator**.

---

## Sidebar Preview

<div align="center">

**Light Mode · Live Director Banner, Flow Credits, Working Glow & Production Pipeline**
<img src="docs/images/director-light.png" alt="Flow Studio Live Director Banner & Pipeline" width="820" />

**Light Mode · Online Preview Stage & Nano Banana 3 Visual Region Editing (Real Flow Generation)**
<img src="docs/images/stage-banana3-light.png" alt="Flow Studio Preview Stage & Nano Banana 3 Regions" width="820" />

**Dark Mode · Multi-Take Storyboard Gallery (`Online Preview` vs `Downloaded`)**
<img src="docs/images/storyboard-dark.png" alt="Flow Studio Dark Storyboard Gallery" width="820" />

</div>

---

## Key Features

- **100% Official Compliance (Zero Reverse-Engineered CLIs)**: Uses only Antigravity's built-in `browser` subagent (with persistent session cookies; automatically pauses at `waiting_user` for manual login or reCAPTCHA) or the official Gemini API.
- **Live Director Banner & Liquid Working Glow**: Clearly displays the active pipeline stage, active model badge (`Flow Web · Veo 3.1`, `Nano Banana 3`, `FFmpeg / Remotion`), live elapsed timer, and an animated conic-gradient border glow whenever generation is running.
- **Preview-Before-Download Gate (`remote_preview` → `downloaded`)**:
  - Generated candidates are registered as `remote_preview` first so they never clutter your local workspace before approval.
  - Inspect previews, use the **Before/After split comparison slider**, or run region edits first — and click **Confirm & Download** (`flow_mark_downloaded`) only when satisfied.
- **Nano Banana 3 Visual Region Annotator**: Pure HTML5 `<canvas>` editor directly on the preview stage supporting **Point Pins**, **Bounding Boxes**, and **Brush Masks** (plus video frame capture). Automatically exports a numbered visual guide (`annotated.png`) and B&W mask (`mask.png`) back to the agent.
- **Native Batch Import & Standalone Credits Tracker**: Open macOS Finder multi-file picker (`app_pick_local_files`) to import local images/videos in one click, and view or calibrate Google Flow credits independently with built-in check prompts.

---

## Installation

### Clone into Antigravity Plugins Directory

Pre-built self-contained bundles (`dist/server.cjs` and `dist/app.html`) are included for instant zero-dependency setup:

```bash
git clone https://github.com/Leo-luxy/agy-flow-studio.git ~/.gemini/config/plugins/flow-studio
```

Enable **`Flow Studio`** under **Customizations → Plugins**, then open **Flow Studio** from the Auxiliary Pane **`+`** menu.

---

## Development & Testing

```bash
npm install
npm run build
npm test
```

---

## License

Released under the [MIT License](LICENSE).
