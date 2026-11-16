'use strict';
/**
 * core/risk-state.js —— 风控状态持久化（熔断 + 任务退避）
 *
 * data/risk-state.json 结构：
 * {
 *   "status": "normal" | "circuit",
 *   "circuitUntil": "ISO 时间" | null,   // 熔断解除时间
 *   "reason": "触发原因",
 *   "at": "ISO 时间",
 *   "taskBackoff": { "<taskId>": { "fails": 2, "multiplier": 4, "updatedAt": "ISO" } }
 * }
 *
 * 为什么落盘：进程可能被重启（改配置、断电、手动停止），熔断与退避必须跨重启保留，
 * 否则"刚被风控标记 → 重启 → 立刻全速扫描"是最危险的组合。
 */

import fs from 'node:fs';
import path from 'node:path';

const fileOf = root => path.join(root, 'data', 'risk-state.json');

const EMPTY = {
  status: 'normal',
  circuitUntil: null,
  reason: '',
  at: null,
  taskBackoff: {},
};

function read(root) {
  try {
    const j = JSON.parse(fs.readFileSync(fileOf(root), 'utf8'));
    return { ...EMPTY, ...j, taskBackoff: (j && j.taskBackoff) || {} };
  } catch (_) {
    return { ...EMPTY, taskBackoff: {} };
  }
}

function write(root, state) {
  try {
    fs.mkdirSync(path.join(root, 'data'), { recursive: true });
    const file = fileOf(root);
    const tmp = file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
    fs.renameSync(tmp, file);
  } catch (_) { /* 状态写失败不影响主流程 */ }
}

/**
 * 触发熔断：从现在起暂停扫描 minutes 分钟。
 * 只暂停 + 告警，绝不尝试自动过验证（风控纪律）。
 */
function openCircuit(root, minutes, reason) {
  const state = read(root);
  state.status = 'circuit';
  state.circuitUntil = new Date(Date.now() + Math.max(1, minutes) * 60000).toISOString();
  state.reason = String(reason || '').slice(0, 300);
  state.at = new Date().toISOString();
  write(root, state);
  return state;
}

/** 查询熔断状态；已过期则自动恢复 normal 并落盘 */
function circuitInfo(root) {
  const state = read(root);
  if (state.status !== 'circuit' || !state.circuitUntil) {
    return { open: false, state, leftMs: 0 };
  }
  const leftMs = new Date(state.circuitUntil).getTime() - Date.now();
  if (!Number.isFinite(leftMs) || leftMs <= 0) {
    state.status = 'normal';
    state.circuitUntil = null;
    state.reason = '';
    state.at = new Date().toISOString();
    write(root, state);
    return { open: false, state, leftMs: 0 };
  }
  return { open: true, state, leftMs };
}

function clearCircuit(root, reason) {
  const state = read(root);
  state.status = 'normal';
  state.circuitUntil = null;
  state.reason = reason || '';
  state.at = new Date().toISOString();
  write(root, state);
  return state;
}

/**
 * 记录某任务一轮的结果，实现"连续失败自动退避"。
 * - 成功（有命中且无报错）：计数与倍数全部复位；
 * - 失败：fails+1；累计达 threshold 次 → multiplier 翻倍并重新计数；
 * - multiplier 上限由调用方按"最长间隔"换算后传入（默认 8）。
 * 返回 { fails, multiplier, escalated }
 */
function recordResult(root, taskId, ok, opt) {
  const threshold = (opt && opt.threshold) || 3;
  const maxMultiplier = (opt && opt.maxMultiplier) || 8;
  const state = read(root);
  const cur = state.taskBackoff[taskId] || { fails: 0, multiplier: 1 };
  let escalated = false;

  if (ok) {
    cur.fails = 0;
    cur.multiplier = 1;
  } else {
    cur.fails += 1;
    if (cur.fails >= threshold) {
      cur.fails = 0; // 重新计数：再连续失败 threshold 次才继续翻倍
      if (cur.multiplier < maxMultiplier) {
        cur.multiplier = Math.min(maxMultiplier, cur.multiplier * 2);
        escalated = true;
      }
    }
  }
  cur.updatedAt = new Date().toISOString();
  state.taskBackoff[taskId] = cur;
  write(root, state);
  return { ...cur, escalated };
}

/** 取某任务当前的退避倍数（默认 1） */
function multiplierOf(root, taskId) {
  const st = read(root);
  const b = st.taskBackoff[taskId];
  return (b && Number(b.multiplier)) || 1;
}

export { read as readRiskState, openCircuit, circuitInfo, clearCircuit, recordResult, multiplierOf };
