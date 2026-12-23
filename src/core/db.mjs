import { DEFAULT_CATEGORIES, emptyParameters } from './models.mjs';

const DB_NAME = 'shici_prompt_vault_v1';
const DB_VERSION = 1;

function openDatabase() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = event => {
      const db = event.target.result;
      if (!db.objectStoreNames.contains('items')) {
        db.createObjectStore('items', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('categories')) {
        db.createObjectStore('categories', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('media')) {
        db.createObjectStore('media', { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function runTx(db, storeName, mode, operation) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, mode);
    const store = tx.objectStore(storeName);
    const req = operation(store);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export class VaultDB {
  constructor() {
    this.db = null;
  }

  async init() {
    if (!this.db) {
      this.db = await openDatabase();
    }
    const cats = await this.getAllCategories();
    if (cats.length === 0) {
      const now = new Date().toISOString();
      for (const c of DEFAULT_CATEGORIES) {
        await this.putCategory({ ...c, lastUsedAt: now });
      }
    }
    return this;
  }

  async getAllItems() {
    const list = await runTx(this.db, 'items', 'readonly', s => s.getAll());
    return (list || []).sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  }

  async putItem(item) {
    return runTx(this.db, 'items', 'readwrite', s => s.put(item));
  }

  async deleteItem(id) {
    return runTx(this.db, 'items', 'readwrite', s => s.delete(id));
  }

  async getAllCategories() {
    const list = await runTx(this.db, 'categories', 'readonly', s => s.getAll());
    return (list || []).sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0));
  }

  async putCategory(cat) {
    return runTx(this.db, 'categories', 'readwrite', s => s.put(cat));
  }

  async deleteCategory(id) {
    return runTx(this.db, 'categories', 'readwrite', s => s.delete(id));
  }

  /**
   * 原画质无损保存原始文件 Blob（绝不二次压缩覆盖原图，保留 PNG/EXIF 元数据），另存轻量缩略图
   */
  async putMedia(record) {
    return runTx(this.db, 'media', 'readwrite', s => s.put(record));
  }

  async getMedia(id) {
    return runTx(this.db, 'media', 'readonly', s => s.get(id));
  }

  async deleteMedia(id) {
    return runTx(this.db, 'media', 'readwrite', s => s.delete(id));
  }

  async getAllMediaMeta() {
    const all = await runTx(this.db, 'media', 'readonly', s => s.getAll());
    return (all || []).map(m => ({ id: m.id, fileSizeBytes: m.fileSizeBytes || (m.blob ? m.blob.size : 0) }));
  }
}

/**
 * 为图片生成 520px 宽轻量缩略图与尺寸（绝不改写原始 Blob）
 */
export async function generateImageThumbnail(blob) {
  try {
    const bitmap = await createImageBitmap(blob);
    const pixelWidth = bitmap.width;
    const pixelHeight = bitmap.height;
    const maxEdge = 520;
    const scale = Math.min(1, maxEdge / Math.max(pixelWidth, pixelHeight));
    const targetW = Math.max(1, Math.round(pixelWidth * scale));
    const targetH = Math.max(1, Math.round(pixelHeight * scale));

    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bitmap, 0, 0, targetW, targetH);
    bitmap.close();

    const thumbBlob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.8));
    return { thumbBlob, pixelWidth, pixelHeight };
  } catch {
    return { thumbBlob: null, pixelWidth: 0, pixelHeight: 0 };
  }
}

/**
 * 从视频第一帧提取封面缩略图与时长
 */
export function generateVideoThumbnail(blob) {
  return new Promise(resolve => {
    const url = URL.createObjectURL(blob);
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.preload = 'metadata';
    video.src = url;

    const cleanup = () => {
      URL.revokeObjectURL(url);
      video.removeAttribute('src');
      video.load();
    };

    const timer = setTimeout(() => {
      cleanup();
      resolve({ thumbBlob: null, pixelWidth: 0, pixelHeight: 0, durationSeconds: 0 });
    }, 4500);

    video.onloadeddata = () => {
      const durationSeconds = Number.isFinite(video.duration) ? video.duration : 0;
      const pixelWidth = video.videoWidth || 0;
      const pixelHeight = video.videoHeight || 0;
      try {
        const maxEdge = 520;
        const scale = Math.min(1, maxEdge / Math.max(pixelWidth || 1, pixelHeight || 1));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(pixelWidth * scale));
        canvas.height = Math.max(1, Math.round(pixelHeight * scale));
        canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
        canvas.toBlob(thumbBlob => {
          clearTimeout(timer);
          cleanup();
          resolve({ thumbBlob, pixelWidth, pixelHeight, durationSeconds });
        }, 'image/jpeg', 0.78);
      } catch {
        clearTimeout(timer);
        cleanup();
        resolve({ thumbBlob: null, pixelWidth, pixelHeight, durationSeconds });
      }
    };

    video.onerror = () => {
      clearTimeout(timer);
      cleanup();
      resolve({ thumbBlob: null, pixelWidth: 0, pixelHeight: 0, durationSeconds: 0 });
    };
  });
}

export function createStarterItems() {
  const now = new Date().toISOString();
  return [
    {
      id: 'starter-perfume',
      title: '黑曜石水面琥珀香水微距',
      modality: 'ai_image',
      positivePrompt: 'Minimalist luxury amber glass perfume bottle standing on a still obsidian water surface, dramatic rim lighting, delicate caustic reflections, commercial macro photography --ar 9:16 --sref 28491032 --v 7',
      negativePrompt: '--no text, watermark, blurry',
      notes: '中文直译丢给即梦 3.0 质感同样极稳；Midjourney v7 下建议 --sw 180。',
      sourceURL: '',
      sourceAuthor: '拾词精选示例',
      modelTag: 'Midjourney v7 / 即梦 3.0',
      parameters: { ...emptyParameters(), aspectRatio: '9:16', srefCode: '--sref 28491032 --sw 180', seed: '849201746' },
      categoryIds: ['cat-ecommerce', 'cat-mj'],
      attachments: [],
      isInInbox: false,
      createdAt: now,
      updatedAt: now
    },
    {
      id: 'starter-kling',
      title: '赛博透明机车首尾帧环绕运镜',
      modality: 'ai_video',
      positivePrompt: '低机位 360 度环绕镜头围绕一辆透明机甲赛博摩托，雨滴在慢动作下撞击霓虹外壳四溅，0-2 秒引擎点火蓄力，2-5 秒光轨倒映湿润路面疾驰冲出。',
      negativePrompt: '',
      notes: '先用生图模型生成首尾两张关键帧锁死车轮结构，再导入可灵 3.0 首尾帧模式插值。',
      sourceURL: '',
      sourceAuthor: '拾词精选示例',
      modelTag: '可灵 Kling 3.0 / Veo 3.1',
      parameters: { ...emptyParameters(), cameraMotion: '360° 环绕 Orbit + 推镜', hasStartEndFrames: true, timelineBeats: '0-2s 点火 → 2-5s 环绕冲出', audioPrompt: '低沉电子引擎轰鸣 + 雨夜环境白噪音' },
      categoryIds: ['cat-motion', 'cat-kling'],
      attachments: [],
      isInInbox: false,
      createdAt: now,
      updatedAt: now
    },
    {
      id: 'starter-xhs',
      title: '小红书反常识种草拆解官',
      modality: 'ai_text',
      positivePrompt: '请针对「便携意式咖啡机」，面向「早八通勤白领」输出：\n1. 5 个反常识痛点爆款标题（≤20字）\n2. 300 字第一人称真实使用场景正文\n约束：严禁堆砌感叹号，严禁使用套话。',
      negativePrompt: '',
      notes: '在 DeepSeek 和 Claude 下加上负向文风约束后，“真人感”显著提升。',
      sourceURL: '',
      sourceAuthor: '拾词精选示例',
      modelTag: 'DeepSeek / 豆包 / Claude',
      parameters: { ...emptyParameters(), applicableModels: 'DeepSeek R1 / 豆包 / Claude', systemPrompt: '你是资深消费品内容主理人，用具体生活切面替代空洞形容词。' },
      categoryIds: ['cat-xhs', 'cat-chat'],
      attachments: [],
      isInInbox: false,
      createdAt: now,
      updatedAt: now
    },
    {
      id: 'starter-inbox',
      title: '宋代汝窑天青色极简茶器静物',
      modality: 'ai_image',
      positivePrompt: '宋代汝窑天青色极简茶器置于黑胡桃木茶席，晨雾竹影大面积留白，微距釉面开片质感，柔光侧逆光 --ar 3:4',
      negativePrompt: '',
      notes: '这是收件箱演示条：点下面分类胶囊即可 1 秒归入画廊，点错了还能马上撤回。',
      sourceURL: '',
      sourceAuthor: '收件箱体验示例',
      modelTag: '即梦 3.0',
      parameters: { ...emptyParameters(), aspectRatio: '3:4' },
      categoryIds: [],
      attachments: [],
      isInInbox: true,
      createdAt: now,
      updatedAt: now
    }
  ];
}
