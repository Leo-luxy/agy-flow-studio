import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const ROOT = resolve(import.meta.dirname, '..');

test('flow-studio MCP server end-to-end smoke test', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'flow-studio-test-'));
  const dataDir = join(workDir, 'data');
  const creditsSnap = join(workDir, 'credits-snapshot.json');
  const sampleImg = join(workDir, 'sample.png');
  const sampleImg2 = join(workDir, 'sample2.png');
  const tinyPng = Buffer.from(
    '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f8cfc000000301010018dd8db00000000049454e44ae426082',
    'hex'
  );
  writeFileSync(sampleImg, tinyPng);
  writeFileSync(sampleImg2, tinyPng);

  const transport = new StdioClientTransport({
    command: 'node',
    args: [join(ROOT, 'dist', 'server.cjs'), `--data-dir=${dataDir}`],
    env: {
      ...process.env,
      FLOW_CREDITS_PATH: creditsSnap,
      FLOW_STUDIO_CONVERSATION_ID: 'conv-A',
    },
  });
  const client = new Client({ name: 'test-client', version: '1.0.0' }, { capabilities: {} });

  try {
    await client.connect(transport);

    const toolsRes = await client.listTools();
    const byName = new Map((toolsRes.tools || []).map((t) => [t.name, t]));
    assert.ok(byName.has('flow_open_studio'));
    assert.ok(byName.has('flow_register_asset'));
    assert.ok(byName.has('flow_mark_downloaded'));
    assert.ok(byName.has('app_pick_local_files'));
    assert.ok(byName.has('app_import_local_file'));
    assert.ok(byName.has('app_save_annotation'));

    assert.deepEqual(byName.get('app_pick_local_files')._meta?.ui?.visibility, ['app']);
    assert.ok(!byName.get('flow_record_credits').description.includes('Quota Monitor'));

    // 批量路径导入测试
    const impRes = await client.callTool({
      name: 'app_import_local_file',
      arguments: { filePaths: [sampleImg, sampleImg2] },
    });
    assert.ok(!impRes.isError);
    assert.equal(impRes.structuredContent.importedCount, 2);

    // 创建视频项目并测试「先在线预览 (remote_preview) -> 确认后 flow_mark_downloaded」两态机制
    const createRes = await client.callTool({
      name: 'flow_project_create',
      arguments: { title: '先预览后下载测试', aspectRatio: '16:9', targetDurationSec: 15, engine: 'flow_web' },
    });
    const projId = createRes.structuredContent.activeProjectId;

    const planRes = await client.callTool({
      name: 'flow_plan_storyboard',
      arguments: {
        projectId: projId,
        shots: [
          { order: 1, title: '城市黎明', summary: '俯拍清晨玻璃幕墙', prompt: 'Aerial sunrise over glass city' },
        ],
      },
    });
    const shot1Id = planRes.structuredContent.activeProject.shots[0].id;

    // 未提供 filePath，仅传 previewBase64 注册为 remote_preview
    const tinyPngDataUrl = `data:image/png;base64,${tinyPng.toString('base64')}`;
    const previewRegRes = await client.callTool({
      name: 'flow_register_asset',
      arguments: {
        projectId: projId,
        shotId: shot1Id,
        assetType: 'image',
        downloadState: 'remote_preview',
        previewBase64: tinyPngDataUrl,
        remoteUrl: 'https://flow.google.com/project/demo',
        title: 'Shot 1 候选在线预览',
        modelUsed: 'Nano Banana 3',
      },
    });
    assert.ok(!previewRegRes.isError);
    const previewAsset = previewRegRes.structuredContent.activeProject.assets[0];
    assert.equal(previewAsset.downloadState, 'remote_preview');
    assert.equal(previewAsset.filePath, '');
    assert.ok(existsSync(previewAsset.previewFilePath));

    // remote_preview 资产也能直接读取预览分片
    const chunkRes = await client.callTool({
      name: 'app_get_asset_chunk',
      arguments: { assetId: previewAsset.id, offset: 0, chunkSize: 1024 },
    });
    assert.equal(chunkRes.structuredContent.eof, true);
    assert.ok(chunkRes.structuredContent.dataBase64.length > 0);

    // remote_preview 资产也能直接保存香蕉 3 选区标注
    const annRes = await client.callTool({
      name: 'app_save_annotation',
      arguments: {
        projectId: projId,
        assetId: previewAsset.id,
        annotatedBase64: tinyPngDataUrl,
        maskBase64: tinyPngDataUrl,
        instruction: '把选中物体换成蓝色玻璃杯',
        regions: [
          {
            index: 1,
            mode: 'box',
            label: '框选区域',
            note: '替换此处物体',
            normBBox: { x1: 0.2, y1: 0.2, x2: 0.5, y2: 0.6 },
            pixelBBox: { x1: 200, y1: 200, x2: 500, y2: 600 },
          },
        ],
      },
    });
    assert.ok(!annRes.isError);
    assert.ok(existsSync(annRes.structuredContent.annotationResult.annotatedPath));
    assert.ok(existsSync(annRes.structuredContent.annotationResult.maskPath));

    // 确认可用后正式下载到本地并调用 flow_mark_downloaded 升级状态
    const markRes = await client.callTool({
      name: 'flow_mark_downloaded',
      arguments: {
        projectId: projId,
        assetId: previewAsset.id,
        filePath: sampleImg,
        autoApprove: true,
      },
    });
    assert.ok(!markRes.isError);
    const updatedAsset = markRes.structuredContent.activeProject.assets[0];
    assert.equal(updatedAsset.downloadState, 'downloaded');
    assert.equal(updatedAsset.filePath, sampleImg);
    assert.equal(markRes.structuredContent.activeProject.shots[0].status, 'approved');

    // 会话持久化隔离测试：
    // 1) 同一会话以 initialClean 打开：主视图回到初始态 (activeProject=null)，但保留本会话右上角历史任务列表
    await client.callTool({
      name: 'flow_record_credits',
      arguments: { remaining: 9740, source: 'browser_observed' },
    });
    const cleanInitRes = await client.callTool({
      name: 'app_get_state',
      arguments: { conversationId: 'conv-A', initialClean: true },
    });
    assert.equal(cleanInitRes.structuredContent.activeProject, null);
    assert.equal(cleanInitRes.structuredContent.logs.length, 0);
    assert.equal(cleanInitRes.structuredContent.credits.remaining, 9740);
    assert.ok(cleanInitRes.structuredContent.projects.some((p) => p.id === projId));

    // 2) 切换到新会话 conv-B：完全隔离，不展示 conv-A 的历史任务
    const convBRes = await client.callTool({
      name: 'app_get_state',
      arguments: { conversationId: 'conv-B', initialClean: true },
    });
    assert.equal(convBRes.structuredContent.activeProject, null);
    assert.equal(convBRes.structuredContent.projects.length, 0);

    // 3) 选择某历史任务后再切回初始态
    const selRes = await client.callTool({
      name: 'app_select_project',
      arguments: { projectId: projId, conversationId: 'conv-A' },
    });
    assert.equal(selRes.structuredContent.activeProject.id, projId);
    const backInitRes = await client.callTool({
      name: 'app_select_project',
      arguments: { projectId: '', conversationId: 'conv-A' },
    });
    assert.equal(backInitRes.structuredContent.activeProject, null);
    assert.ok(backInitRes.structuredContent.projects.some((p) => p.id === projId));

    // 4) 重启 MCP 服务后，conv-A 的持久化历史任务依然可选
    await client.close();
    const transport2 = new StdioClientTransport({
      command: 'node',
      args: [join(ROOT, 'dist', 'server.cjs'), `--data-dir=${dataDir}`],
      env: {
        ...process.env,
        FLOW_CREDITS_PATH: creditsSnap,
        FLOW_STUDIO_CONVERSATION_ID: 'conv-A',
      },
    });
    const client2 = new Client({ name: 'test-client-2', version: '1.0.0' }, { capabilities: {} });
    await client2.connect(transport2);
    const persistedRes = await client2.callTool({
      name: 'app_get_state',
      arguments: { initialClean: true },
    });
    assert.equal(persistedRes.structuredContent.activeProject, null);
    assert.ok(persistedRes.structuredContent.projects.some((p) => p.id === projId));

    // UI 资源校验
    const readRes = await client2.readResource({ uri: 'ui://flow-studio/app.html' });
    const item = readRes.contents?.[0];
    assert.equal(item.mimeType, 'text/html;profile=mcp-app');
    assert.ok(!item.text.includes('Quota Monitor'));
    assert.ok(item.text.includes('选择本地素材 (支持多选)'));
    assert.ok(item.text.includes('确认可用并下载到本地'));
    assert.ok(item.text.includes('live-top-corner'));
    assert.ok(Buffer.byteLength(item.text, 'utf-8') < 1024 * 1024);
    await client2.close();
  } finally {
    try { await client.close(); } catch {}
    rmSync(workDir, { recursive: true, force: true });
  }
});
