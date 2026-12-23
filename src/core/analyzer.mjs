import { emptyParameters } from './models.mjs';

/**
 * 本地零依赖智能拆解器（系统能判断的，绝不留给用户手填）
 * 自动推断主模态，并提取模型名、画幅、风格码、排除词、运镜、首尾帧、BPM、来源链接与推荐分类
 */
export function inferModality(text, { hasVideo = false, hasAudio = false, hasImage = false } = {}) {
  if (hasVideo) return 'ai_video';
  if (hasAudio) return 'ai_audio';

  const trimmed = String(text || '').trim();
  const lower = trimmed.toLowerCase();

  const audioSignals = ['[chorus]', '[verse]', '[intro]', '[drop]', 'suno', 'udio', '海绵音乐', 'bpm'];
  if (audioSignals.some(s => lower.includes(s))) return 'ai_audio';

  const skillSignals = ['skill.md', '.claude/skills', '.codex/skills', '.agents/skills', 'description:'];
  if ((lower.includes('---') && lower.includes('name:')) || skillSignals.some(s => lower.includes(s))) {
    return 'ai_skill';
  }

  const videoSignals = ['kling', '可灵', 'veo', 'runway', 'sora', 'seedance', '首尾帧', '运镜', 'dolly', 'orbit', 'tracking shot', 'multi-shot'];
  if (videoSignals.some(s => lower.includes(s))) return 'ai_video';

  const imageSignals = ['--ar', '--sref', '--v ', '--no ', '--sw', '--oref', 'midjourney', 'comfyui', 'flux', 'sdxl', '即梦', 'cfg', 'sampler'];
  if (imageSignals.some(s => lower.includes(s))) return 'ai_image';

  if (hasImage) return 'ai_image';
  return trimmed ? 'ai_text' : 'ai_image';
}

export function detectModelTag(text) {
  const lower = String(text || '').toLowerCase();
  const rules = [
    [['--v 8', 'midjourney v8', 'mj v8'], 'Midjourney v8'],
    [['--v 7', 'midjourney v7', 'mj v7'], 'Midjourney v7'],
    [['midjourney', '--sref', '--oref'], 'Midjourney'],
    [['即梦 3', '即梦3.0', '即梦3'], '即梦 3.0'],
    [['seedance'], '即梦 Seedance'],
    [['即梦'], '即梦'],
    [['kling 3', '可灵 3', '可灵3'], '可灵 Kling 3.0'],
    [['kling', '可灵'], '可灵 Kling'],
    [['veo 3', 'veo3'], 'Veo 3.1'],
    [['runway'], 'Runway'],
    [['sora'], 'Sora'],
    [['comfyui'], 'ComfyUI'],
    [['flux'], 'Flux'],
    [['sdxl'], 'SDXL'],
    [['deepseek'], 'DeepSeek'],
    [['豆包'], '豆包'],
    [['kimi'], 'Kimi'],
    [['claude code'], 'Claude Code'],
    [['claude'], 'Claude'],
    [['chatgpt', 'gpt-4', 'gpt-5'], 'ChatGPT'],
    [['gemini'], 'Gemini'],
    [['suno'], 'Suno'],
    [['海绵音乐'], '海绵音乐'],
    [['udio'], 'Udio'],
    [['cursor'], 'Cursor']
  ];

  const matched = [];
  for (const [patterns, label] of rules) {
    if (patterns.some(p => lower.includes(p))) {
      if (!matched.some(m => m.includes(label) || label.includes(m))) {
        matched.push(label);
      }
    }
    if (matched.length >= 2) break;
  }
  return matched.join(' / ');
}

export function analyzePromptText(
  text,
  { hasVideo = false, hasAudio = false, hasImage = false, availableCategoryNames = [] } = {}
) {
  const trimmed = String(text || '').trim();
  const lower = trimmed.toLowerCase();
  const modality = inferModality(trimmed, { hasVideo, hasAudio, hasImage });
  const parameters = emptyParameters();
  const highlights = [];

  // 1. 来源 URL
  const urlMatch = trimmed.match(/https?:\/\/[^\s<>"')\]\u4e00-\u9fff]+/i);
  const sourceURL = urlMatch ? urlMatch[0] : '';

  // 2. 模型标签
  const modelTag = detectModelTag(trimmed);
  if (modelTag) highlights.push(`模型「${modelTag}」`);

  // 3. 排除内容（遇到下一个参数或 URL 自动截断）
  let negativePrompt = '';
  const noMatch = trimmed.match(/--no\s+([^\n]+?)(?=\s--[a-zA-Z]+|\shttps?:\/\/|$)/);
  if (noMatch) {
    negativePrompt = '--no ' + noMatch[1].trim();
  } else {
    const negLine = trimmed.match(/(?:\[negative\]|negative prompt|负向提示词|负向词|反向提示词)\s*[:：]\s*(.+)$/im);
    if (negLine) negativePrompt = negLine[1].trim();
  }
  if (negativePrompt) highlights.push('排除词');

  // 4. 图像参数
  const arMatch = trimmed.match(/--ar\s+([0-9]+:[0-9]+)/);
  if (arMatch) {
    parameters.aspectRatio = arMatch[1];
    highlights.push(`画幅 ${arMatch[1]}`);
  }

  const srefMatch = trimmed.match(/(--sref\s+[0-9a-zA-Z\s:/._-]+?)(?=\s--[a-zA-Z]+|\shttps?:\/\/|$|\n)/);
  if (srefMatch) {
    const swMatch = trimmed.match(/(--sw\s+[0-9]+)/);
    parameters.srefCode = swMatch ? `${srefMatch[1].trim()} ${swMatch[1]}` : srefMatch[1].trim();
    highlights.push('风格码');
  }

  const seedMatch = trimmed.match(/(?:--seed|seed\s*[:：=])\s*([0-9]+)/i);
  if (seedMatch) parameters.seed = seedMatch[1];

  const stepsMatch = trimmed.match(/steps\s*[:：=]\s*([0-9]+)/i);
  if (stepsMatch) parameters.steps = stepsMatch[1];

  const cfgMatch = trimmed.match(/cfg(?:\s*scale)?\s*[:：=]\s*([0-9]+(?:\.[0-9]+)?)/i);
  if (cfgMatch) parameters.cfgScale = cfgMatch[1];

  const samplerMatch = trimmed.match(/sampler\s*[:：=]\s*([a-zA-Z0-9_+-]+)/i);
  if (samplerMatch) parameters.sampler = samplerMatch[1];

  // 5. 视频运镜与首尾帧
  const motionCandidates = [
    ['dolly in', '推镜 Dolly In'],
    ['dolly out', '拉镜 Dolly Out'],
    ['orbit', '环绕 Orbit'],
    ['tracking', '跟拍 Tracking'],
    ['pan', '摇镜 Pan'],
    ['环绕', '环绕运镜'],
    ['一镜到底', '一镜到底'],
    ['推镜', '推镜']
  ];
  const matchedMotions = [...new Set(motionCandidates.filter(([k]) => lower.includes(k)).map(([, v]) => v))];
  if (matchedMotions.length > 0) {
    parameters.cameraMotion = matchedMotions.join(' / ');
    highlights.push('运镜参数');
  }
  if (lower.includes('首尾帧') || lower.includes('start frame') || lower.includes('end frame')) {
    parameters.hasStartEndFrames = true;
  }

  // 6. 音乐 BPM 与曲风区
  const bpmMatch = trimmed.match(/\b([0-9]{2,3})\s*bpm\b/i);
  if (bpmMatch) {
    parameters.bpm = bpmMatch[1];
    highlights.push(`${bpmMatch[1]} BPM`);
  }
  const styleLine = trimmed.match(/^\[style(?:\s*box)?\]\s*[:：]?\s*(.+)$/im);
  if (styleLine) parameters.musicStyleBox = styleLine[1].trim();

  // 7. 文本 System 设定
  const sysLine = trimmed.match(/^\[system\]\s*[:：]?\s*(.+)$/im);
  if (sysLine) parameters.systemPrompt = sysLine[1].trim();

  // 8. Skill 名称与描述
  if (modality === 'ai_skill') {
    const sName = trimmed.match(/^name:\s*([a-z0-9._-]+)/m);
    if (sName) parameters.skillName = sName[1];
    const sDesc = trimmed.match(/^description:\s*(.+)$/m);
    if (sDesc) parameters.skillDescription = sDesc[1].trim();
  }

  // 9. 智能推荐最匹配的用户已有分类
  const suggestedCategoryNames = suggestCategories(lower, modality, modelTag.toLowerCase(), availableCategoryNames);

  return {
    modality,
    modelTag,
    negativePrompt,
    sourceURL,
    parameters,
    suggestedCategoryNames,
    highlights
  };
}

function suggestCategories(lowerText, modality, lowerModel, availableCategoryNames) {
  if (!availableCategoryNames || availableCategoryNames.length === 0) return [];
  const combined = `${lowerText} ${lowerModel}`;
  const scored = [];

  for (const name of availableCategoryNames) {
    const lowerName = name.toLowerCase();
    let score = 0;
    const tokens = lowerName.split(/[ /·_-]+/).filter(t => t.length >= 2);
    for (const token of tokens) {
      if (combined.includes(token)) score += 10;
    }

    if (modality === 'ai_video' && (lowerName.includes('视频') || lowerName.includes('运镜') || lowerName.includes('可灵'))) score += 4;
    if (modality === 'ai_image' && (lowerName.includes('摄影') || lowerName.includes('即梦') || lowerName.includes('mj') || lowerName.includes('图'))) score += 3;
    if (modality === 'ai_audio' && (lowerName.includes('音乐') || lowerName.includes('suno') || lowerName.includes('bgm'))) score += 5;
    if (modality === 'ai_text' && (lowerName.includes('文案') || lowerName.includes('小红书') || lowerName.includes('deepseek') || lowerName.includes('豆包') || lowerName.includes('claude'))) score += 3;
    if (modality === 'ai_skill' && (lowerName.includes('skill') || lowerName.includes('编程') || lowerName.includes('脚本'))) score += 5;

    if (score > 0) scored.push([name, score]);
  }

  return scored.sort((a, b) => b[1] - a[1]).map(x => x[0]);
}
