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
import * as riskState from './core/risk-state.js';
import { loadConfig } from './core/load-config.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const log = makeLogger(ROOT);

function readAlerts(root) {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, 'data', 'alerts.json'), 'utf8')).alerts || [];
  } catch (_) {
    return [];
  }
}

function writeJsonAtomic(file, obj) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

/** 命中归档：append-only JSONL，是 CSV 导出与历史回顾的完整数据源（不受 60 条窗口限制） */
function appendHits(root, roundItems) {
  if (!roundItems || !roundItems.length) return;
  const file = path.join(root, 'data', 'hits.jsonl');
  const now = new Date().toISOString();
  const lines = roundItems.map(it => JSON.stringify({
    at: now,
    taskId: it.taskId || '', tag: it.tag || '',
    itemId: it.itemId, title: it.title, price: it.price, url: it.url || '',
    sellerType: it.sellerType || '', nickname: it.nickname || null, sameItems: it.sameItems ?? null,
    area: it.area || null, postedMinutes: it.postedMinutes ?? null, wantCount: it.wantCount ?? null,
  })).join('\n') + '\n';
  try {
    fs.mkdirSync(path.join(root, 'data'), { recursive: true });
    fs.appendFileSync(file, lines, 'utf8');
  } catch (_) { /* 归档失败不阻塞主流程 */ }
}

/** 追加一条轮次摘要到 data/rounds.json（保留最近 100 轮，供仪表盘累计与趋势图） */
function appendRound(root, stats) {
  const file = path.join(root, 'data', 'rounds.json');
  let rounds = [];
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Array.isArray(j)) rounds = j;
  } catch (_) {}
  if (stats) {
    rounds.push({
      at: new Date().toISOString(),
      fetched: stats.fetched || 0,
      hits: stats.hits || 0,
      hitsPersonal: stats.hitsPersonal || 0,
      pages: stats.pages || 0,
      errors: stats.errors || 0,
      filteredPrice: stats.filteredPrice || 0,
      filteredKeyword: stats.filteredKeyword || 0,
      filteredSpec: stats.filteredSpec || 0,
      filteredFake: stats.filteredFake || 0,
    });
  }
  rounds = rounds.slice(-100);
  try {
    fs.mkdirSync(path.join(root, 'data'), { recursive: true });
    writeJsonAtomic(file, rounds);
  } catch (_) {}
  return rounds;
}

/** 累计统计（所有保留轮次求和） */
function aggregateRounds(rounds) {
  const t = {
    rounds: rounds.length, fetched: 0, hits: 0, hitsPersonal: 0, errors: 0,
    filteredPrice: 0, filteredKeyword: 0, filteredSpec: 0, filteredFake: 0,
  };
  for (const r of rounds || []) {
    for (const k of Object.keys(t)) {
      if (k !== 'rounds') t[k] += Number(r[k]) || 0;
    }
  }
  return t;
}

function buildData(root, cfg, stats, roundItems, seen, rounds) {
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

  const riskSt = riskState.readRiskState(root);
  const ci = riskState.circuitInfo(root);

  return {
    generatedAt: now,
    engine: (cfg.engine && cfg.engine.name) || 'playwright',
    stats: stats || null,
    totals: aggregateRounds(rounds || []),
    rounds: (rounds || []).slice(-24),
    risk: {
      status: ci.open ? 'circuit' : 'normal',
      circuitUntil: ci.state.circuitUntil || null,
      circuitLeftMinutes: ci.open ? Math.ceil(ci.leftMs / 60000) : 0,
      reason: ci.state.reason || '',
      backoff: riskSt.taskBackoff || {},
    },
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
  const rounds = appendRound(root, stats);
  if (roundItems && roundItems.length) appendHits(root, roundItems);
  const data = buildData(root, cfg, stats, roundItems, seen, rounds);
  const html = renderTemplate(root, data);
  const outDir = path.join(root, 'data');
  fs.mkdirSync(outDir, { recursive: true });
  const file = path.join(outDir, 'status.html');
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, html, 'utf8');
  fs.renameSync(tmp, file);
  // 机器可读副本：本地网页控制台直接读，避免解析 HTML
  try { writeJsonAtomic(path.join(outDir, 'status.json'), data); } catch (_) {}
  return file;
}

/** 手动刷新（npm run report）：无本轮数据，仅呈现历史 */
async function generateReportStandalone() {
  const cfg = loadConfig(ROOT, log);
  return generateReport(ROOT, cfg, null, null);
}

export { generateReport, generateReportStandalone };

// 直接执行本文件时也刷新一次
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  generateReportStandalone()
    .then(f => console.log(`看板已生成: ${f}`))
    .catch(e => { console.error('看板生成失败:', e.message); process.exitCode = 1; });
}
