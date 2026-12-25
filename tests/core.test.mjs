import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { analyzePromptText, inferModality } from '../src/core/analyzer.mjs';
import { createZipBytes, readZipBytes } from '../src/core/zip.mjs';
import { buildObsidianBackupZipBytes, buildRecipePackBytes, parseRecipePackBytes } from '../src/core/archive.mjs';
import { emptyParameters } from '../src/core/models.mjs';
import { buildSite } from '../scripts/build_site.mjs';

test('1. 主模态规则推断覆盖六大 AI 模态', () => {
  assert.equal(inferModality('Amber perfume --ar 9:16 --sref 28491032'), 'ai_image');
  assert.equal(inferModality('可灵 Kling 3.0 首尾帧 360度 Orbit 运镜'), 'ai_video');
  assert.equal(inferModality('[Chorus] Neon dreams, 124 BPM'), 'ai_audio');
  assert.equal(inferModality('---\nname: ios-audit\ndescription: review\n---'), 'ai_skill');
  assert.equal(inferModality('请写 5 个小红书真实体验标题'), 'ai_text');
  assert.equal(inferModality('纯视频无文字', { hasVideo: true }), 'ai_video');
});

test('2. 智能拆解器自动提取模型、画幅、风格码、排除词、URL 与推荐分类', () => {
  const text = 'Minimalist amber bottle --ar 9:16 --sref 28491032 --sw 180 --no watermark, blurry --v 7 https://x.com/demo/123';
  const res = analyzePromptText(text, {
    availableCategoryNames: ['小红书爆款', '即梦 / MJ', '可灵 Kling']
  });
  assert.equal(res.modality, 'ai_image');
  assert.equal(res.modelTag, 'Midjourney v7');
  assert.equal(res.parameters.aspectRatio, '9:16');
  assert.equal(res.parameters.srefCode, '--sref 28491032 --sw 180');
  assert.equal(res.negativePrompt, '--no watermark, blurry');
  assert.equal(res.sourceURL, 'https://x.com/demo/123');
  assert.equal(res.suggestedCategoryNames[0], '即梦 / MJ');
});

test('3. 纯 JS ZIP 引擎支持中文文件名与 PNG 元数据原字节无损往返', async () => {
  const encoder = new TextEncoder();
  const mdBytes = encoder.encode('# 宋代汝窑茶器\n天青色釉面开片 --ar 3:4\n');
  const pngHeader = new Uint8Array([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
  const comfyChunk = encoder.encode('tEXtprompt\0{"class_type":"KSampler","seed":849201746}');
  const rawPng = new Uint8Array(pngHeader.length + comfyChunk.length);
  rawPng.set(pngHeader, 0);
  rawPng.set(comfyChunk, pngHeader.length);

  const zipBytes = createZipBytes([
    { path: 'prompts/20261223-宋代汝窑茶器.md', data: mdBytes },
    { path: 'assets/comfy_raw.png', data: rawPng }
  ]);
  const entries = await readZipBytes(zipBytes);
  const map = new Map(entries.map(e => [e.path, e.data]));

  assert.deepEqual(map.get('prompts/20261223-宋代汝窑茶器.md'), mdBytes);
  assert.deepEqual(map.get('assets/comfy_raw.png'), rawPng);
});

test('4. 亲友 .pvault 配方包导出与导入完整往返（与原生 iOS 版格式互通）', async () => {
  const rawPng = new Uint8Array([0x89, 0x50, 0x4E, 0x47, 1, 2, 3, 4]);
  const mediaStore = new Map([['att-1', rawPng]]);
  const catMap = new Map([['cat-1', { id: 'cat-1', name: '电商摄影', colorHex: '#2563EB' }]]);

  const item = {
    id: 'item-1',
    title: '琥珀香水微距',
    modality: 'ai_image',
    positivePrompt: 'Amber perfume bottle --ar 9:16',
    negativePrompt: '--no watermark',
    notes: '玻璃光效极佳',
    sourceURL: '',
    sourceAuthor: '测试作者',
    modelTag: '即梦 3.0',
    parameters: { ...emptyParameters(), aspectRatio: '9:16', srefCode: '--sref 991204' },
    categoryIds: ['cat-1'],
    attachments: [{ id: 'att-1', kind: 'image', role: 'result', originalFileName: 'perfume.png', fileExtension: 'png' }],
    isInInbox: false,
    createdAt: '2026-12-23T00:00:00Z'
  };

  const { fileName, bytes } = await buildRecipePackBytes([item], catMap, async id => mediaStore.get(id));
  assert.ok(fileName.endsWith('.pvault'));

  const parsed = await parseRecipePackBytes(bytes);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].title, '琥珀香水微距');
  assert.equal(parsed[0].parameters.srefCode, '--sref 991204');
  assert.deepEqual(parsed[0].categoryNames, ['电商摄影']);
  assert.equal(parsed[0].attachments.length, 1);
  assert.deepEqual(parsed[0].attachments[0].bytes, rawPng);
});

test('5. 通用 Obsidian ZIP 备份包含 README、YAML Frontmatter 与无损附件', async () => {
  const rawPng = new Uint8Array([0x89, 0x50, 0x4E, 0x47, 9, 8, 7]);
  const catMap = new Map([['cat-1', { id: 'cat-1', name: '可灵 Kling' }]]);
  const item = {
    id: 'vid-1',
    title: '可灵环绕运镜',
    modality: 'ai_video',
    positivePrompt: '360度环绕镜头',
    negativePrompt: '',
    notes: '',
    sourceURL: '',
    sourceAuthor: '',
    modelTag: '可灵 Kling 3.0',
    parameters: emptyParameters(),
    categoryIds: ['cat-1'],
    attachments: [{ id: 'att-v', kind: 'image', role: 'result', originalFileName: 'frame.png', fileExtension: 'png' }],
    isInInbox: false,
    createdAt: '2026-12-23T00:00:00Z'
  };

  const { fileName, bytes } = await buildObsidianBackupZipBytes([item], catMap, async () => rawPng);
  assert.ok(fileName.endsWith('.zip'));
  const entries = await readZipBytes(bytes);
  assert.ok(entries.some(e => e.path === 'README.md'));
  const mdEntry = entries.find(e => e.path.startsWith('prompts/') && e.path.endsWith('.md'));
  assert.ok(mdEntry);
  const mdText = new TextDecoder().decode(mdEntry.data);
  assert.ok(mdText.includes('modality: "ai_video"'));
  assert.ok(mdText.includes('360度环绕镜头'));
});

test('6. 站点构建脚本产出完整离线包、每日精选 JSON 与防缓存 Service Worker', () => {
  const result = buildSite();
  assert.ok(fs.existsSync(path.join(result.distDir, 'index.html')));
  assert.ok(fs.existsSync(path.join(result.distDir, '.nojekyll')));
  assert.ok(fs.existsSync(path.join(result.distDir, 'data', 'curated-prompts.json')));
  assert.ok(fs.existsSync(path.join(result.distDir, 'data', 'site-meta.json')));

  const swText = fs.readFileSync(path.join(result.distDir, 'sw.js'), 'utf-8');
  assert.ok(!swText.includes('__BUILD_STAMP__'), 'sw.js 必须已替换缓存版本号');
  assert.ok(result.curatedCount >= 6);
});

test('7. 多图左右滑动轮播与防 iOS Safari 缩略图挤压规则在构建产物中生效', () => {
  const result = buildSite();
  const cssText = fs.readFileSync(path.join(result.distDir, 'styles.css'), 'utf-8');
  assert.ok(cssText.includes('.modal-body > *'), '必须禁止 iOS Safari 纵向 flex 挤压子元素');
  assert.ok(cssText.includes('flex-shrink: 0;'));
  assert.ok(cssText.includes('scroll-snap-type: x mandatory;'));
  assert.ok(cssText.includes('.zoom-carousel'));

  const appText = fs.readFileSync(path.join(result.distDir, 'src', 'app.mjs'), 'utf-8');
  assert.ok(appText.includes('detail-carousel-track'));
  assert.ok(appText.includes('zoom-carousel'));
  assert.ok(appText.includes('onCloseSync'));
});

