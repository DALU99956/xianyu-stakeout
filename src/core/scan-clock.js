/**
 * 扫描时钟：记录上一轮扫描开始时间，供控制台与调度器共同判定「手动扫描冷却」。
 * 独立于 seen.json —— 去重档案记录商品，这里只记「什么时候扫过一轮」。
 */
import fs from 'node:fs';
import path from 'node:path';

const FILE = 'last-scan.json';

function readLast(root) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(root, 'data', FILE), 'utf8'));
    const t = Date.parse(j.at || '');
    return Number.isFinite(t) ? t : 0;
  } catch (_) { return 0; }
}

function markScan(root) {
  try {
    fs.mkdirSync(path.join(root, 'data'), { recursive: true });
    fs.writeFileSync(path.join(root, 'data', FILE), JSON.stringify({ at: new Date().toISOString() }), 'utf8');
  } catch (_) { /* 记账失败不阻塞扫描 */ }
}

/**
 * 手动扫描冷却判定
 * @returns {{cooldownMinutes:number, lastAt:string|null, readyAt:string|null, waitMs:number, waitMinutes:number, ok:boolean}}
 */
function cooldownInfo(root, cfg) {
  const minutes = Math.max(1, Math.min(60, Number(cfg?.global?.manualCooldownMinutes) || 5));
  const last = readLast(root);
  const ready = last + minutes * 60000;
  const waitMs = Math.max(0, ready - Date.now());
  return {
    cooldownMinutes: minutes,
    lastAt: last ? new Date(last).toISOString() : null,
    readyAt: last ? new Date(ready).toISOString() : null,
    waitMs,
    waitMinutes: Math.ceil(waitMs / 60000),
    ok: waitMs === 0,
  };
}

export { readLast, markScan, cooldownInfo };
