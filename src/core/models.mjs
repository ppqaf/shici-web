// 六大 AI 创作主模态与预置分类（与原生 iOS 版保持 100% 统一命名与心智）

export const MODALITIES = [
  {
    id: 'ai_image',
    displayName: 'AI 图像',
    parameterSectionTitle: '生图参数',
    modelPlaceholder: '如：即梦 3.0 / Midjourney v7 / Flux / ComfyUI',
    foldedHint: '排除词 · 画幅比例 · 风格码 · 随机种子',
    icon: 'image'
  },
  {
    id: 'ai_video',
    displayName: 'AI 视频',
    parameterSectionTitle: '视频参数',
    modelPlaceholder: '如：可灵 Kling 3.0 / 即梦 Seedance / Veo 3.1 / Runway',
    foldedHint: '运镜方式 · 首尾帧 · 分镜节奏 · 音效词',
    icon: 'video'
  },
  {
    id: 'ai_text',
    displayName: '文本对话',
    parameterSectionTitle: '对话设定',
    modelPlaceholder: '如：DeepSeek / 豆包 / Kimi / Claude / ChatGPT',
    foldedHint: '角色设定 · 适用大模型',
    icon: 'text'
  },
  {
    id: 'ai_audio',
    displayName: 'AI 音乐',
    parameterSectionTitle: '音乐参数',
    modelPlaceholder: '如：Suno v5.5 / 海绵音乐 / Udio / ElevenLabs',
    foldedHint: '曲风标签 · 节奏 BPM · 人声特点',
    icon: 'audio'
  },
  {
    id: 'ai_skill',
    displayName: 'Agent Skill',
    parameterSectionTitle: 'Skill 配置',
    modelPlaceholder: '如：Claude Code / Cursor / Codex',
    foldedHint: '技能名称 · 触发说明 · 目录路径',
    icon: 'skill'
  },
  {
    id: 'ai_workflow',
    displayName: '复合工作流',
    parameterSectionTitle: '工作流步骤',
    modelPlaceholder: '如：即梦首尾帧 → 可灵视频 → Suno 配乐',
    foldedHint: '多工具串联步骤与衔接备注',
    icon: 'workflow'
  }
];

export const MODALITY_MAP = Object.fromEntries(MODALITIES.map(m => [m.id, m]));

export function getModalityInfo(id) {
  return MODALITY_MAP[id] || MODALITIES[0];
}

export const COLOR_PALETTE = [
  '#2563EB', '#0EA5E9', '#10B981', '#F59E0B',
  '#EC4899', '#8B5CF6', '#6366F1', '#64748B'
];

export const DEFAULT_CATEGORIES = [
  { id: 'cat-ecommerce', name: '电商摄影', colorHex: '#2563EB', sortOrder: 0 },
  { id: 'cat-motion', name: '首尾帧运镜', colorHex: '#0EA5E9', sortOrder: 1 },
  { id: 'cat-xhs', name: '小红书爆款', colorHex: '#EC4899', sortOrder: 2 },
  { id: 'cat-mj', name: '即梦 / MJ', colorHex: '#8B5CF6', sortOrder: 3 },
  { id: 'cat-kling', name: '可灵 Kling', colorHex: '#10B981', sortOrder: 4 },
  { id: 'cat-chat', name: 'DeepSeek / 豆包', colorHex: '#F59E0B', sortOrder: 5 },
  { id: 'cat-claude', name: 'Claude / ChatGPT', colorHex: '#6366F1', sortOrder: 6 },
  { id: 'cat-music', name: 'Suno / 海绵音乐', colorHex: '#14B8A6', sortOrder: 7 },
  { id: 'cat-skill', name: 'Agent Skill', colorHex: '#64748B', sortOrder: 8 }
];

export function emptyParameters() {
  return {
    aspectRatio: '',
    seed: '',
    steps: '',
    cfgScale: '',
    sampler: '',
    srefCode: '',
    mjExtraParams: '',
    cameraMotion: '',
    hasStartEndFrames: false,
    timelineBeats: '',
    audioPrompt: '',
    audioNegativePrompt: '',
    musicStyleBox: '',
    bpm: '',
    vocalStyle: '',
    systemPrompt: '',
    applicableModels: '',
    skillName: '',
    skillDescription: '',
    targetDirectory: '',
    workflowStepsNote: ''
  };
}

export function getParameterSummaryPairs(modalityId, params = {}) {
  const rows = [];
  const add = (label, value) => {
    const trimmed = String(value || '').trim();
    if (trimmed) rows.push([label, trimmed]);
  };

  switch (modalityId) {
    case 'ai_image':
      add('画幅比例', params.aspectRatio);
      add('风格码', params.srefCode);
      add('随机种子', params.seed);
      add('采样步数', params.steps);
      add('引导强度', params.cfgScale);
      add('采样器', params.sampler);
      add('其他参数', params.mjExtraParams);
      break;
    case 'ai_video':
      add('运镜方式', params.cameraMotion);
      if (params.hasStartEndFrames) rows.push(['关键帧控制', '首尾帧插值']);
      add('分镜节奏', params.timelineBeats);
      add('配音 / 音效词', params.audioPrompt);
      add('声音排除词', params.audioNegativePrompt);
      break;
    case 'ai_audio':
      add('曲风标签', params.musicStyleBox);
      add('速度 (BPM)', params.bpm);
      add('人声特点', params.vocalStyle);
      break;
    case 'ai_text':
      add('适用模型', params.applicableModels);
      add('系统角色设定', params.systemPrompt);
      break;
    case 'ai_skill':
      add('技能代号', params.skillName);
      add('触发说明', params.skillDescription);
      add('存放路径', params.targetDirectory);
      break;
    case 'ai_workflow':
      add('串联管线', params.workflowStepsNote);
      break;
    default:
      break;
  }
  return rows;
}

export function getDisplayTitle(item) {
  const t = (item.title || '').trim();
  if (t) return t;
  const firstLine = (item.positivePrompt || '').trim().split(/\r?\n/)[0] || '';
  if (firstLine) return firstLine.slice(0, 28);
  return `未命名${getModalityInfo(item.modality).displayName}配方`;
}
