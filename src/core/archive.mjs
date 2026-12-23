import { createZipBytes, readZipBytes } from './zip.mjs';
import { getDisplayTitle, getModalityInfo, getParameterSummaryPairs, emptyParameters } from './models.mjs';

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8');

export function sanitizeFileName(input) {
  const cleaned = String(input || '')
    .replace(/[/\\?%*|"<>\:\n\r\t]/g, '_')
    .trim()
    .slice(0, 40);
  return cleaned || 'recipe';
}

/**
 * 1. 导出 Obsidian / 电脑通用备份包（YAML Frontmatter Markdown + 原画质无损 assets/）
 */
export async function buildObsidianBackupZipBytes(items, categoryMap, readMediaBytes) {
  const entries = [];
  const nowIso = new Date().toISOString();
  const stamp = nowIso.slice(0, 10).replace(/-/g, '');

  const readme = `# 拾词 (PromptVault) 通用离线备份包\n\n- 导出时间：${nowIso}\n- 配方总数：${items.length} 条\n- 使用方式：解压后可直接用电脑打开或拖入 **Obsidian**，所有图片与视频均保持原始画质存放在 \`assets/\` 目录。\n`;
  entries.push({ path: 'README.md', data: utf8Encoder.encode(readme) });

  for (const item of items) {
    const title = getDisplayTitle(item);
    const slug = sanitizeFileName(title);
    const shortId = String(item.id || '').slice(0, 6).toLowerCase() || 'item';
    const datePrefix = String(item.createdAt || nowIso).slice(0, 10).replace(/-/g, '');
    const mdPath = `prompts/${datePrefix}-${slug}-${shortId}.md`;

    const assetLinks = [];
    for (const att of item.attachments || []) {
      const rawBytes = await readMediaBytes(att.id);
      if (!rawBytes) continue;
      const ext = (att.fileExtension || 'bin').toLowerCase();
      const baseName = `${String(att.id).slice(0, 8)}_${sanitizeFileName(att.originalFileName || 'media')}`;
      const finalName = baseName.endsWith(`.${ext}`) ? baseName : `${baseName}.${ext}`;
      const assetPath = `assets/${finalName}`;
      entries.push({ path: assetPath, data: rawBytes });

      if (att.kind === 'image') {
        assetLinks.push(`![成品](../${assetPath})`);
      } else {
        assetLinks.push(`- [成品附件：${finalName}](../${assetPath})`);
      }
    }

    const catNames = (item.categoryIds || []).map(cid => categoryMap.get(cid)?.name).filter(Boolean);
    const mdText = renderObsidianMarkdown(item, title, catNames, assetLinks);
    entries.push({ path: mdPath, data: utf8Encoder.encode(mdText) });
  }

  return {
    fileName: `拾词通用备份_${stamp}.zip`,
    bytes: createZipBytes(entries)
  };
}

function renderObsidianMarkdown(item, displayTitle, categoryNames, assetLinks) {
  const esc = s => String(s || '').replace(/"/g, '\\"');
  const lines = [
    '---',
    `id: "${esc(item.id)}"`,
    `title: "${esc(displayTitle)}"`,
    `modality: "${esc(item.modality)}"`,
    `model: "${esc(item.modelTag)}"`,
    `source_url: "${esc(item.sourceURL)}"`,
    `source_author: "${esc(item.sourceAuthor)}"`,
    `in_inbox: ${item.isInInbox ? 'true' : 'false'}`,
    `created_at: "${esc(item.createdAt)}"`
  ];
  if (categoryNames.length > 0) {
    lines.push('tags:');
    for (const name of categoryNames) {
      lines.push(`  - "${esc(name)}"`);
    }
  }
  lines.push('---', '', `# ${displayTitle}`, '');

  if (assetLinks.length > 0) {
    lines.push('## 成品与参考附件', '', ...assetLinks, '');
  }
  if ((item.positivePrompt || '').trim()) {
    lines.push('## 提示词内容', '', '```text', item.positivePrompt, '```', '');
  }
  if ((item.negativePrompt || '').trim()) {
    lines.push('## 排除内容', '', '```text', item.negativePrompt, '```', '');
  }
  const paramRows = getParameterSummaryPairs(item.modality, item.parameters || {});
  if (paramRows.length > 0) {
    lines.push(`## ${getModalityInfo(item.modality).parameterSectionTitle}`, '');
    for (const [k, v] of paramRows) {
      lines.push(`- **${k}**：${v}`);
    }
    lines.push('');
  }
  if ((item.notes || '').trim()) {
    lines.push('## 实测备注', '', item.notes, '');
  }
  return lines.join('\n');
}

/**
 * 2. 导出亲友互传配方包 (.pvault)，与原生 iOS 版 manifest.json 格式 100% 互通
 */
export async function buildRecipePackBytes(items, categoryMap, readMediaBytes) {
  const entries = [];
  const packedItems = [];

  for (const item of items) {
    const packedAttachments = [];
    for (let idx = 0; idx < (item.attachments || []).length; idx++) {
      const att = item.attachments[idx];
      const rawBytes = await readMediaBytes(att.id);
      if (!rawBytes) continue;
      const ext = (att.fileExtension || 'bin').toLowerCase();
      const assetPath = `assets/${att.id}.${ext}`;
      entries.push({ path: assetPath, data: rawBytes });
      packedAttachments.push({
        id: att.id,
        kindRaw: att.kind || 'image',
        roleRaw: att.role || 'result',
        archiveAssetPath: assetPath,
        originalFileName: att.originalFileName || `${att.id}.${ext}`,
        fileExtension: ext,
        modelLabel: att.modelLabel || '',
        sortOrder: idx
      });
    }

    const catNames = (item.categoryIds || []).map(cid => categoryMap.get(cid)?.name).filter(Boolean);
    packedItems.push({
      id: item.id,
      title: item.title || '',
      modalityRaw: item.modality || 'ai_image',
      positivePrompt: item.positivePrompt || '',
      negativePrompt: item.negativePrompt || '',
      notes: item.notes || '',
      sourceURL: item.sourceURL || '',
      sourceAuthor: item.sourceAuthor || '',
      modelTag: item.modelTag || '',
      parametersJSON: JSON.stringify(item.parameters || emptyParameters()),
      categoryNames: catNames,
      rating: item.rating || 0,
      createdAt: item.createdAt || new Date().toISOString(),
      attachments: packedAttachments
    });
  }

  const manifest = {
    formatVersion: 1,
    appName: '拾词',
    exportedAt: new Date().toISOString(),
    items: packedItems
  };

  entries.unshift({
    path: 'manifest.json',
    data: utf8Encoder.encode(JSON.stringify(manifest, null, 2))
  });

  const baseName = items.length === 1
    ? sanitizeFileName(getDisplayTitle(items[0]))
    : `拾词精选_${items.length}条配方`;

  return {
    fileName: `${baseName}.pvault`,
    bytes: createZipBytes(entries)
  };
}

/**
 * 3. 解析朋友发来的 .pvault 配方包（兼容 PWA 与原生 iOS 导出的配方包）
 */
export async function parseRecipePackBytes(archiveBytes) {
  const entries = await readZipBytes(archiveBytes);
  const map = new Map(entries.map(e => [e.path, e.data]));
  const manifestBytes = map.get('manifest.json');
  if (!manifestBytes) {
    throw new Error('配方包格式不完整，缺少清单文件');
  }

  let manifest;
  try {
    manifest = JSON.parse(utf8Decoder.decode(manifestBytes));
  } catch {
    throw new Error('配方包清单无法读取，文件可能已损坏');
  }

  if (!Array.isArray(manifest.items)) {
    throw new Error('配方包中未找到有效配方数据');
  }

  return manifest.items.map(packed => {
    let parsedParams = emptyParameters();
    try {
      parsedParams = { ...parsedParams, ...JSON.parse(packed.parametersJSON || '{}') };
    } catch {
      // 保留默认空参数
    }

    const attachments = (packed.attachments || [])
      .map(att => {
        const bytes = map.get(att.archiveAssetPath);
        if (!bytes) return null;
        return {
          kind: att.kindRaw || 'image',
          role: att.roleRaw || 'result',
          originalFileName: att.originalFileName || `asset.${att.fileExtension || 'bin'}`,
          fileExtension: (att.fileExtension || 'bin').toLowerCase(),
          bytes
        };
      })
      .filter(Boolean);

    return {
      title: packed.title || '',
      modality: packed.modalityRaw || 'ai_image',
      positivePrompt: packed.positivePrompt || '',
      negativePrompt: packed.negativePrompt || '',
      notes: packed.notes || '',
      sourceURL: packed.sourceURL || '',
      sourceAuthor: packed.sourceAuthor || '朋友分享',
      modelTag: packed.modelTag || '',
      parameters: parsedParams,
      categoryNames: Array.isArray(packed.categoryNames) ? packed.categoryNames : [],
      attachments
    };
  });
}
