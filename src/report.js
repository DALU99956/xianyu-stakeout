'use strict';
/**
 * report.js —— 监控看板生成器：扫描数据 → data/status.html（纯静态，双击即看）
 *
 * 每轮扫描结束由 monitor.js 自动调用；也可手动 npm run report 刷新。
 * 数据以 JSON 注入模板（__XS_DATA__ 占位符），`<` 转义防 </script> 逃逸。
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { makeLogger } from './core/logger.js';
import * as dedupe from './core/dedupe.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const log = makeLogger(ROOT);

function readAlerts(root) {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, 'data', 'alerts.json'), 'utf8')).alerts || [];
  } catch (_) {
    return [];
  }
}

function buildData(root, cfg, stats, roundItems, seen) {
  const now = new Date().toISOString();

  // 本轮命中的新品（含被漏斗拦截的，便于观察漏斗行为）
  const items = (roundItems || []).map(it => ({
    ...it,
    at: now,
    source: 'round',
  }));

  // 历史记录：seen.json 按 lastNotifiedAt 倒序取最近 60 条
  const history = Object.values((seen && seen.items) || {})
    .sort((a, b) => String(b.lastNotifiedAt).localeCompare(String(a.lastNotifiedAt)))
    .slice(0, 60)
    .map(it => ({
      taskId: it.taskId || '', tag: it.taskId || '',
      itemId: it.itemId, title: it.title, price: it.price,
      url: (cfg.site && cfg.site.itemUrlTemplate ? cfg.site.itemUrlTemplate.replace('{itemId}', it.itemId) : ''),
      sellerType: it.sellerType || 'notified',
      nickname: it.nickname || null,
      sameItems: it.sameItems ?? null,
      at: it.lastNotifiedAt,
      source: 'history',
    }));

  return {
    generatedAt: now,
    engine: (cfg.engine && cfg.engine.name) || 'playwright',
    stats: stats || null,
    alerts: readAlerts(root),
    tasks: (cfg.tasks || []).map(t => ({
      id: t.id, label: t.label || t.id, enabled: !!t.enabled,
      keywords: t.keywords || [],
      minPrice: t.minPrice ?? (cfg.global && cfg.global.minPrice) ?? null,
      maxPrice: t.maxPrice ?? null,
      mustInclude: t.mustInclude || [], mustExclude: t.mustExclude || [],
      pages: t.pages || null,
    })),
    sellerCheck: !!(cfg.sellerCheck && cfg.sellerCheck.enabled),
    items,
    history,
  };
}

function renderTemplate(root, data) {
  const templatePath = path.join(root, 'templates', 'status.html');
  const template = fs.readFileSync(templatePath, 'utf8');
  const json = JSON.stringify(data).replace(/</g, '\\u003c'); // 防 </script> 逃逸
  if (!template.includes('"__XS_DATA__"')) {
    throw new Error('模板缺少 __XS_DATA__ 占位符');
  }
  return template.replace('"__XS_DATA__"', json);
}

/** 每轮扫描结束后调用（monitor.js 内部） */
async function generateReport(root, cfg, stats, roundItems) {
  let seen = null;
  try { seen = dedupe.loadSeen(root); } catch (_) {}
  const html = renderTemplate(root, buildData(root, cfg, stats, roundItems, seen));
  const outDir = path.join(root, 'data');
  fs.mkdirSync(outDir, { recursive: true });
  const file = path.join(outDir, 'status.html');
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, html, 'utf8');
  fs.renameSync(tmp, file);
  return file;
}

/** 手动刷新（npm run report）：无本轮数据，仅呈现历史 */
async function generateReportStandalone() {
  const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
  return generateReport(ROOT, cfg, null, null);
}

export { generateReport, generateReportStandalone };

// 直接执行本文件时也刷新一次
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  generateReportStandalone()
    .then(f => console.log(`看板已生成: ${f}`))
    .catch(e => { console.error('看板生成失败:', e.message); process.exitCode = 1; });
}
