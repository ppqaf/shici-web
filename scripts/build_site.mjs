import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const distDir = path.join(rootDir, 'dist');

function copyRecursive(src, dst) {
  const stat = fs.statSync(src);
  if (stat.isDirectory()) {
    fs.mkdirSync(dst, { recursive: true });
    for (const entry of fs.readdirSync(src)) {
      copyRecursive(path.join(src, entry), path.join(dst, entry));
    }
  } else {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
}

function getBeijingTimestamp(date = new Date()) {
  const bj = new Date(date.getTime() + 8 * 60 * 60 * 1000);
  const y = bj.getUTCFullYear();
  const m = String(bj.getUTCMonth() + 1).padStart(2, '0');
  const d = String(bj.getUTCDate()).padStart(2, '0');
  const hh = String(bj.getUTCHours()).padStart(2, '0');
  const mm = String(bj.getUTCMinutes()).padStart(2, '0');
  return {
    stamp: `${y}${m}${d}-${hh}${mm}`,
    dayKey: `${y}-${m}-${d}`,
    display: `${y}-${m}-${d} 自动更新`
  };
}

export function buildSite() {
  fs.rmSync(distDir, { recursive: true, force: true });
  fs.mkdirSync(distDir, { recursive: true });

  // 1. 拷贝静态页面、样式、清单与图标
  copyRecursive(path.join(rootDir, 'public'), distDir);

  // 2. 拷贝前端 ES Modules
  copyRecursive(path.join(rootDir, 'src'), path.join(distDir, 'src'));

  // 3. 写入 .nojekyll 防止 GitHub Pages 忽略静态文件
  fs.writeFileSync(path.join(distDir, '.nojekyll'), '');

  // 4. 按北京时间日期生成每日精选数据与站点元信息（供 GitHub Actions 定时任务自动刷新）
  const ts = getBeijingTimestamp();
  const poolPath = path.join(rootDir, 'data', 'curated-pool.json');
  const pool = JSON.parse(fs.readFileSync(poolPath, 'utf-8'));
  const items = Array.isArray(pool.items) ? pool.items : [];

  // 每日按日期做确定性轮播排序，让每天打开都能看到不同的首推灵感
  const daySeed = Number(ts.dayKey.replace(/-/g, '')) % Math.max(1, items.length);
  const rotated = [...items.slice(daySeed), ...items.slice(0, daySeed)];

  const dataOutDir = path.join(distDir, 'data');
  fs.mkdirSync(dataOutDir, { recursive: true });

  fs.writeFileSync(
    path.join(dataOutDir, 'curated-prompts.json'),
    JSON.stringify({
      updatedAtBeijing: ts.display,
      dayKey: ts.dayKey,
      count: rotated.length,
      items: rotated
    }, null, 2),
    'utf-8'
  );

  fs.writeFileSync(
    path.join(dataOutDir, 'site-meta.json'),
    JSON.stringify({
      appName: '拾词',
      version: '1.0.0',
      buildStamp: ts.stamp,
      updatedAtBeijing: ts.display,
      curatedCount: rotated.length
    }, null, 2),
    'utf-8'
  );

  // 5. 给 sw.js 注入本次构建时间戳，让 iPhone 桌面 PWA 收到静默自动更新
  const swPath = path.join(distDir, 'sw.js');
  const swText = fs.readFileSync(swPath, 'utf-8').replace('__BUILD_STAMP__', ts.stamp);
  fs.writeFileSync(swPath, swText, 'utf-8');

  console.log(`Built 拾词 PWA -> dist/ (stamp=${ts.stamp}, curated=${rotated.length})`);
  return { distDir, stamp: ts.stamp, curatedCount: rotated.length };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  buildSite();
}
