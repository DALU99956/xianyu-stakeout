'use strict';
/**
 * core/dedupe.js —— 去重记录（JSON 文件持久化，原版迁移，逻辑零改动）
 *
 * seen.json 结构：
 * { "version": 1, "items": { "<itemId>": { itemId,title,price,taskId,firstSeenAt,lastNotifiedAt,... } } }
 */

import fs from 'node:fs';
import path from 'node:path';

const MAX_SEEN = 5000; // seen.json 容量上限，防止无限膨胀

function loadSeen(root) {
  const file = path.join(root, 'data', 'seen.json');
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!data.items || typeof data.items !== 'object') throw new Error('bad format');
    return data;
  } catch (_) {
    return { version: 1, items: {} };
  }
}

/** 过滤出未通知过的商品（含批内去重：同一 itemId 在本轮多次出现只保留第一个） */
function filterNew(items, seen) {
  const batchSeen = new Set();
  return (items || []).filter(it => {
    if (!it || !it.itemId) return false;
    if (batchSeen.has(it.itemId)) return false;
    batchSeen.add(it.itemId);
    return !seen.items[it.itemId];
  });
}

/** 标记为已通知；extraFn(item) 返回要合并的附加字段 */
function markNotified(items, seen, extraFn) {
  const now = new Date().toISOString();
  for (const it of items) {
    const prev = seen.items[it.itemId];
    seen.items[it.itemId] = {
      itemId: it.itemId,
      title: it.title,
      price: it.price,
      taskId: it.taskId || null,
      firstSeenAt: prev ? prev.firstSeenAt : now,
      lastNotifiedAt: now,
      ...((typeof extraFn === 'function' && extraFn(it)) || {}),
    };
  }
}

/** 原子写入（tmp + rename），并裁剪到 MAX_SEEN 条（按 lastNotifiedAt 淘汰最旧） */
function saveSeen(root, seen) {
  const file = path.join(root, 'data', 'seen.json');
  const entries = Object.values(seen.items);
  if (entries.length > MAX_SEEN) {
    entries.sort((a, b) => String(a.lastNotifiedAt).localeCompare(String(b.lastNotifiedAt)));
    const keep = entries.slice(entries.length - MAX_SEEN);
    seen.items = {};
    for (const e of keep) seen.items[e.itemId] = e;
  }
  seen.savedAt = new Date().toISOString();
  const tmp = file + '.tmp';
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(seen, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

export { loadSeen, filterNew, markNotified, saveSeen };
