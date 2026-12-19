import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createFlowStudioServer } from '../src/server.mjs';
import { FlowStateStore, MAX_BASE64_IMAGE_BYTES } from '../src/state.mjs';

const ROOT = resolve(import.meta.dirname, '..');

// 最小合法 1x1 PNG 图像数据
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f8cfc000000301010018dd8db00000000049454e44ae426082',
  'hex'
);
const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG.toString('base64')}`;

/** 创建独立临时工作环境并自动管理环境变量恢复 */
function withTempEnv(fn) {
  const workDir = mkdtempSync(join(tmpdir(), 'flow-studio-state-test-'));
  const dataDir = join(workDir, 'data');
  const creditsSnap = join(workDir, 'credits-snapshot.json');
  const prevCreditsPath = process.env.FLOW_CREDITS_PATH;
  const prevConvId = process.env.FLOW_STUDIO_CONVERSATION_ID;
  process.env.FLOW_CREDITS_PATH = creditsSnap;
  process.env.FLOW_STUDIO_CONVERSATION_ID = 'conv-unit-default';

  const cleanup = () => {
    if (prevCreditsPath === undefined) delete process.env.FLOW_CREDITS_PATH;
    else process.env.FLOW_CREDITS_PATH = prevCreditsPath;
    if (prevConvId === undefined) delete process.env.FLOW_STUDIO_CONVERSATION_ID;
    else process.env.FLOW_STUDIO_CONVERSATION_ID = prevConvId;
    rmSync(workDir, { recursive: true, force: true });
  };

  return Promise.resolve()
    .then(() => fn({ workDir, dataDir, creditsSnap }))
    .finally(cleanup);
}

test('共享积分快照优先级合并、非法值清洗与损坏 JSON 恢复', async () => {
  await withTempEnv(async ({ dataDir, creditsSnap }) => {
    // 1) 共享快照更新时间较新时，应覆盖本地旧积分
    const store1 = new FlowStateStore(dataDir);
    store1.recordCredits({
      remaining: 500,
      total: 1000,
      note: '本地旧记录',
      source: 'manual',
    });
    const localTime = Date.parse(store1.state.credits.observedAt);

    writeFileSync(
      creditsSnap,
      JSON.stringify({
        version: 1,
        available: true,
        remaining: 880,
        total: 1200,
        usedThisCycle: 320,
        observedAt: new Date(localTime + 60_000).toISOString(),
        source: 'browser_observed',
        note: '共享新快照',
      }),
      'utf-8'
    );
    const store2 = new FlowStateStore(dataDir);
    assert.equal(store2.state.credits.available, true);
    assert.equal(store2.state.credits.remaining, 880);
    assert.equal(store2.state.credits.total, 1200);
    assert.equal(store2.state.credits.usedThisCycle, 320);

    // 2) 共享快照时间较旧时，应保留本地较新记录
    writeFileSync(
      creditsSnap,
      JSON.stringify({
        version: 1,
        available: true,
        remaining: 100,
        total: 500,
        observedAt: new Date(localTime - 60_000).toISOString(),
        source: 'browser_observed',
      }),
      'utf-8'
    );
    const store3 = new FlowStateStore(dataDir);
    assert.equal(store3.state.credits.remaining, 500);
    assert.equal(store3.state.credits.total, 1000);

    // 3) 共享快照包含非法数值（负数/0 总额）时，应被清洗并保留合法本地值
    writeFileSync(
      creditsSnap,
      JSON.stringify({
        version: 1,
        available: true,
        remaining: -99,
        total: 0,
        usedThisCycle: -5,
        observedAt: new Date(localTime + 120_000).toISOString(),
      }),
      'utf-8'
    );
    const storeSanitized = new FlowStateStore(dataDir);
    assert.equal(storeSanitized.state.credits.remaining, 500);
    assert.equal(storeSanitized.state.credits.total, 1000);
    assert.equal(storeSanitized.state.credits.usedThisCycle, 0);

    // 4) state.json 与 credits-snapshot.json 均损坏时，应安全恢复为默认状态而不崩溃
    writeFileSync(join(dataDir, 'state.json'), '{broken json!!!', 'utf-8');
    writeFileSync(creditsSnap, 'not-valid-json[[[', 'utf-8');
    const storeRecovered = new FlowStateStore(dataDir);
    assert.deepEqual(storeRecovered.state.projects, []);
    assert.equal(storeRecovered.state.credits.available, false);
    assert.equal(storeRecovered.state.credits.remaining, null);
  });
});

test('save() 与共享快照原子写入后无残留 .tmp 文件', async () => {
  await withTempEnv(async ({ workDir, dataDir, creditsSnap }) => {
    const store = new FlowStateStore(dataDir);
    store.createProject({ title: '原子写测试', conversationId: 'conv-atomic' });
    store.recordCredits({ remaining: 420, total: 1000, delta: 25, note: '生成测试镜' });

    const dataFiles = readdirSync(dataDir);
    const workFiles = readdirSync(workDir);
    assert.ok(dataFiles.includes('state.json'));
    assert.equal(
      dataFiles.filter((f) => f.endsWith('.tmp')).length,
      0,
      `dataDir 不应残留 .tmp 文件：${dataFiles.join(', ')}`
    );
    assert.equal(
      workFiles.filter((f) => f.endsWith('.tmp')).length,
      0,
      `共享快照目录不应残留 .tmp 文件：${workFiles.join(', ')}`
    );

    const parsedState = JSON.parse(readFileSync(join(dataDir, 'state.json'), 'utf-8'));
    assert.equal(parsedState.projects.length, 1);
    const parsedSnap = JSON.parse(readFileSync(creditsSnap, 'utf-8'));
    assert.equal(parsedSnap.remaining, 420);
  });
});

test('同毫秒连续两次 saveAnnotation 文件名不冲突且均落盘', async () => {
  await withTempEnv(async ({ dataDir }) => {
    const store = new FlowStateStore(dataDir);
    const proj = store.createProject({ title: '同毫秒标注测试', conversationId: 'conv-ann' });

    const fixedTs = 1766000000123;
    const origNow = Date.now;
    Date.now = () => fixedTs;
    try {
      const res1 = store.saveAnnotation({
        projectId: proj.id,
        annotatedBase64: TINY_PNG_DATA_URL,
        maskBase64: TINY_PNG_DATA_URL,
        frameBase64: TINY_PNG_DATA_URL,
        instruction: '第一次标注',
        regions: [],
      });
      const res2 = store.saveAnnotation({
        projectId: proj.id,
        annotatedBase64: TINY_PNG_DATA_URL,
        maskBase64: TINY_PNG_DATA_URL,
        frameBase64: TINY_PNG_DATA_URL,
        instruction: '第二次标注',
        regions: [],
      });

      assert.equal(res1.ok, true);
      assert.equal(res2.ok, true);
      assert.notEqual(res1.id, res2.id);
      assert.notEqual(res1.annotatedPath, res2.annotatedPath);
      assert.notEqual(res1.maskPath, res2.maskPath);
      assert.notEqual(res1.framePath, res2.framePath);

      for (const p of [
        res1.annotatedPath,
        res1.maskPath,
        res1.framePath,
        res2.annotatedPath,
        res2.maskPath,
        res2.framePath,
      ]) {
        assert.ok(p && existsSync(p), `文件应已落盘：${p}`);
      }
      assert.match(res1.annotatedPath, new RegExp(`annotated_${fixedTs}_[a-z0-9]+\\.png$`));
      assert.match(res1.maskPath, new RegExp(`mask_${fixedTs}_[a-z0-9]+\\.png$`));
      assert.match(res1.framePath, new RegExp(`frame_${fixedTs}_[a-z0-9]+\\.png$`));
    } finally {
      Date.now = origNow;
    }
  });
});

test('saveAnnotation 与 registerAsset 拒绝空、非法或超过 25 MB 的 Base64 数据', async () => {
  await withTempEnv(async ({ dataDir }) => {
    const store = new FlowStateStore(dataDir);
    const proj = store.createProject({ title: 'Base64 体积校验', conversationId: 'conv-b64' });

    // 空数据与仅 data URL 头
    assert.equal(store.saveAnnotation({ projectId: proj.id, annotatedBase64: '' }).ok, false);
    assert.equal(
      store.saveAnnotation({ projectId: proj.id, annotatedBase64: 'data:image/png;base64,' }).ok,
      false
    );
    assert.equal(
      store.saveAnnotation({ projectId: proj.id, annotatedBase64: '!!!invalid!!!' }).ok,
      false
    );
    // 可选 maskBase64 传入非法内容时同样拒绝，且不应提前写入 annotated 文件
    const badMaskRes = store.saveAnnotation({
      projectId: proj.id,
      annotatedBase64: TINY_PNG_DATA_URL,
      maskBase64: 'data:image/png;base64,',
    });
    assert.equal(badMaskRes.ok, false);

    // 构造略大于 25 MB 的合法 Base64 字符串（仅用于触发体积上限保护）
    const oversizedLen = Math.ceil((MAX_BASE64_IMAGE_BYTES + 3) / 3) * 4;
    const oversizedB64 = 'A'.repeat(oversizedLen);

    const bigAnnRes = store.saveAnnotation({
      projectId: proj.id,
      annotatedBase64: oversizedB64,
    });
    assert.equal(bigAnnRes.ok, false);
    assert.match(bigAnnRes.error, /25 MB/);

    const bigPreviewRes = store.registerAsset(proj.id, {
      assetType: 'image',
      downloadState: 'remote_preview',
      previewBase64: oversizedB64,
      title: '超大预览图',
    });
    assert.ok(bigPreviewRes.error);
    assert.match(bigPreviewRes.error, /25 MB/);

    const emptyPreviewRes = store.registerAsset(proj.id, {
      assetType: 'image',
      downloadState: 'remote_preview',
      previewBase64: 'data:image/png;base64,',
      title: '空预览图',
    });
    assert.ok(emptyPreviewRes.error);

    // 通过 MCP 工具验证 app_save_annotation 在 !res.ok 时返回 isError: true
    const { server } = createFlowStudioServer(dataDir);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'state-test-client', version: '1.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const toolRes = await client.callTool({
        name: 'app_save_annotation',
        arguments: {
          projectId: proj.id,
          annotatedBase64: 'data:image/png;base64,',
          regions: [],
        },
      });
      assert.equal(toolRes.isError, true);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });
});

test('recordCredits 防御 NaN、Infinity、负数及非法 total', async () => {
  await withTempEnv(async ({ dataDir }) => {
    const store = new FlowStateStore(dataDir);

    // 初始写入非法值，应安全保持 null / available=false / usedThisCycle=0
    const initial = store.recordCredits({
      remaining: Number.NaN,
      total: 0,
      delta: -15,
    });
    assert.equal(initial.available, false);
    assert.equal(initial.remaining, null);
    assert.equal(initial.total, null);
    assert.equal(initial.usedThisCycle, 0);
    assert.equal(initial.recentEntries.length, 0);

    // 写入合法基准值
    const valid = store.recordCredits({
      remaining: 1000,
      total: 2000,
      delta: 40,
      note: '有效记录',
    });
    assert.equal(valid.available, true);
    assert.equal(valid.remaining, 1000);
    assert.equal(valid.total, 2000);
    assert.equal(valid.usedThisCycle, 40);

    // 再次传入 NaN / Infinity / 负数 / total<=0，应保留旧的合法值
    const defended = store.recordCredits({
      remaining: Number.POSITIVE_INFINITY,
      total: -500,
      delta: Number.NaN,
    });
    assert.equal(defended.available, true);
    assert.equal(defended.remaining, 1000);
    assert.equal(defended.total, 2000);
    assert.equal(defended.usedThisCycle, 40);

    const defendedNeg = store.recordCredits({
      remaining: -1,
      total: Number.NEGATIVE_INFINITY,
      delta: Number.POSITIVE_INFINITY,
    });
    assert.equal(defendedNeg.remaining, 1000);
    assert.equal(defendedNeg.total, 2000);
    assert.equal(defendedNeg.usedThisCycle, 40);

    // 合法 remaining=0 允许覆盖（非负）
    const zeroRem = store.recordCredits({ remaining: 0 });
    assert.equal(zeroRem.available, true);
    assert.equal(zeroRem.remaining, 0);
  });
});

test('app_get_asset_chunk 正常分片读取、越界 offset 与文件删除/目录保护', async () => {
  await withTempEnv(async ({ workDir, dataDir }) => {
    const filePath = join(workDir, 'multi-chunk.bin');
    const payload = Buffer.alloc(1024);
    for (let i = 0; i < payload.length; i += 1) {
      payload[i] = i % 256;
    }
    writeFileSync(filePath, payload);

    const { server, store } = createFlowStudioServer(dataDir);
    const proj = store.createProject({ title: '分片读取测试', conversationId: 'conv-chunk' });
    const reg = store.registerAsset(proj.id, {
      assetType: 'video',
      downloadState: 'downloaded',
      filePath,
      title: '测试分片文件',
    });
    assert.ok(reg?.asset);

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'chunk-test-client', version: '1.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      // 1) 正常多片读取并验证拼接字节完全一致
      const collected = [];
      let offset = 0;
      let eof = false;
      while (!eof) {
        const res = await client.callTool({
          name: 'app_get_asset_chunk',
          arguments: { assetId: reg.asset.id, offset, chunkSize: 300 },
        });
        assert.ok(!res.isError);
        const sc = res.structuredContent;
        assert.equal(sc.totalBytes, 1024);
        collected.push(Buffer.from(sc.dataBase64, 'base64'));
        offset = sc.nextOffset;
        eof = sc.eof;
      }
      assert.deepEqual(Buffer.concat(collected), payload);

      // 2) 越界 offset（>= totalBytes）返回 eof=true 且空内容
      const eofRes = await client.callTool({
        name: 'app_get_asset_chunk',
        arguments: { assetId: reg.asset.id, offset: 99999, chunkSize: 300 },
      });
      assert.ok(!eofRes.isError);
      assert.equal(eofRes.structuredContent.eof, true);
      assert.equal(eofRes.structuredContent.dataBase64, '');

      // 3) 负 offset 或非整数 offset 返回错误
      const negRes = await client.callTool({
        name: 'app_get_asset_chunk',
        arguments: { assetId: reg.asset.id, offset: -10, chunkSize: 300 },
      });
      assert.equal(negRes.isError, true);

      // 4) 源文件被删除后友好报错
      rmSync(filePath);
      const deletedRes = await client.callTool({
        name: 'app_get_asset_chunk',
        arguments: { assetId: reg.asset.id, offset: 0, chunkSize: 300 },
      });
      assert.equal(deletedRes.isError, true);

      // 5) 路径指向目录而非普通文件时友好报错
      const dirAsset = store.registerAsset(proj.id, {
        assetType: 'image',
        downloadState: 'downloaded',
        filePath: workDir,
        title: '错误目录路径',
      });
      const dirRes = await client.callTool({
        name: 'app_get_asset_chunk',
        arguments: { assetId: dirAsset.asset.id, offset: 0, chunkSize: 300 },
      });
      assert.equal(dirRes.isError, true);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });
});

test('删除当前激活项目后的安全回退与会话严格隔离', async () => {
  await withTempEnv(async ({ dataDir }) => {
    const store = new FlowStateStore(dataDir);
    const pA1 = store.createProject({ title: '会话A项目1', conversationId: 'conv-A' });
    const pB1 = store.createProject({ title: '会话B项目1', conversationId: 'conv-B' });
    const pA2 = store.createProject({ title: '会话A项目2', conversationId: 'conv-A' });

    assert.equal(store.state.activeProjectId, pA2.id);

    // 删除当前激活项目 pA2：内部 activeProjectId 回退到列表中第一个剩余项目，
    // 但会话A快照仍严格隔离，绝不返回会话B项目
    const deleted = store.deleteProject(pA2.id);
    assert.equal(deleted, true);

    const snapA = store.getDashboardSnapshot(null, { conversationId: 'conv-A' });
    assert.equal(snapA.activeProject?.id, pA1.id);
    assert.equal(snapA.projects.length, 1);
    assert.equal(snapA.projects[0].id, pA1.id);

    const snapB = store.getDashboardSnapshot(null, { conversationId: 'conv-B' });
    assert.equal(snapB.activeProject?.id, pB1.id);
    assert.equal(snapB.projects.length, 1);

    // 继续删除 conv-A 的最后一个项目，会话A应安全回退为 null（不会泄漏 conv-B）
    assert.equal(store.deleteProject(pA1.id), true);
    const snapAEmpty = store.getDashboardSnapshot(null, { conversationId: 'conv-A' });
    assert.equal(snapAEmpty.activeProject, null);
    assert.equal(snapAEmpty.activeProjectId, null);
    assert.equal(snapAEmpty.projects.length, 0);

    // 删除最后一个项目后全局 activeProjectId 为 null
    assert.equal(store.deleteProject(pB1.id), true);
    assert.equal(store.state.activeProjectId, null);
  });
});

test('plugin.json 字段白名单合法性校验', () => {
  const allowedFields = new Set([
    'name',
    'displayName',
    'version',
    'description',
    'logo',
    'author',
    'homepage',
    'repository',
    'suggestedPrompts',
  ]);
  const raw = readFileSync(join(ROOT, 'plugin.json'), 'utf-8');
  const manifest = JSON.parse(raw);

  for (const key of Object.keys(manifest)) {
    assert.ok(allowedFields.has(key), `plugin.json 包含未在白名单内的字段：${key}`);
  }
  assert.match(manifest.name, /^[a-z0-9-]+$/);
  assert.equal(typeof manifest.displayName, 'string');
  assert.ok(manifest.displayName.length > 0);
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  assert.equal(typeof manifest.description, 'string');
  assert.ok(manifest.description.length > 0);
  assert.ok(existsSync(join(ROOT, manifest.logo)), `logo 文件不存在：${manifest.logo}`);
  assert.ok(Array.isArray(manifest.suggestedPrompts) && manifest.suggestedPrompts.length > 0);
});
