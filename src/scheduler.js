'use strict';
/**
 * scheduler.js —— 进程内调度器（跨平台，替代系统计划任务）
 *
 * 设计要点：
 * 1. 顺序循环而非 setInterval：一轮跑完再排下一次，天然防堆叠；
 * 2. 间隔随机抖动（[minIntervalMinutes, intervalMinutes]）拟人化防风控；
 * 3. 支持**任务级独立间隔**：task.intervalMinutes 优先于 global.intervalMinutes，
 *    到期的任务合并成一轮扫描（runOnce({taskIds})），未到期的继续等；
 * 4. 可中断 sleep：Ctrl+C 最迟 1 秒响应，绝不硬杀浏览器会话。
 *
 * 运行：npm run watch
 */

import fs from 'node:fs';
import path from 'node:path';
import { runOnce } from './core/monitor.js';
import { makeLogger } from './core/logger.js';
import { sleep, randomBetween } from './core/util.js';
import * as riskState from './core/risk-state.js';
import { loadConfig } from './core/load-config.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const log = makeLogger(ROOT);
const cfg = loadConfig(ROOT, log);

const g = cfg.global || {};
const riskCfg = cfg.risk || {};
const enabledTasks = (cfg.tasks || []).filter(t => t.enabled && t.type === 'keyword');

/** 任务的基础间隔（分钟）：任务级优先于全局 */
function baseIntervalMinutes(task) {
  return task.intervalMinutes ?? g.intervalMinutes ?? 30;
}

/**
 * 下一次间隔 = 基础间隔 × 退避倍数 × (1 ± intervalJitter)
 * - 抖动：默认 ±15%（拟人化，避免"每 30 分钟整"这种机器节律）
 * - 下限：minIntervalMinutes（任务级优先）
 * - 上限：backoffMaxMinutes（默认 4 小时），退避翻倍不会无限增长
 */
function nextDelayMs(task) {
  const base = baseIntervalMinutes(task);
  const jitter = Number(g.intervalJitter ?? 0.15);
  const mult = riskState.multiplierOf(ROOT, task.id);
  let minutes = base * mult * (1 + (Math.random() * 2 - 1) * jitter);
  const floorMin = task.minIntervalMinutes ?? g.minIntervalMinutes ?? 15;
  minutes = Math.max(floorMin, Math.min(riskCfg.backoffMaxMinutes || 240, minutes));
  return Math.round(minutes * 60000);
}

let stopping = false;
process.on('SIGINT', () => { stopping = true; log.i('收到退出信号（Ctrl+C），本轮结束后退出...'); });
process.on('SIGTERM', () => { stopping = true; log.i('收到 SIGTERM，本轮结束后退出...'); });

/* ---- 单实例锁：防"双击脚本两次 / 开机自启 + 手动启动"导致多进程重复扫描 ---- */
const LOCK_FILE = path.join(ROOT, 'data', 'watch.lock');
let lockFd = null;

function acquireLock() {
  try {
    lockFd = fs.openSync(LOCK_FILE, 'wx');
    fs.writeFileSync(LOCK_FILE, String(process.pid));
    return true;
  } catch (_) {
    // 锁已存在：持有进程还活着 → 退出；死锁（上次没清理）→ 接管
    let pid = NaN;
    try { pid = parseInt(fs.readFileSync(LOCK_FILE, 'utf8').trim(), 10); } catch (_) {}
    let alive = false;
    if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
      try { process.kill(pid, 0); alive = true; } catch (_) { alive = false; }
    }
    if (alive) return false;
    log.w(`发现陈旧锁（持有进程 ${pid} 已不在），自动接管`);
    try { fs.rmSync(LOCK_FILE, { force: true }); } catch (_) {}
    try {
      lockFd = fs.openSync(LOCK_FILE, 'wx');
      fs.writeFileSync(LOCK_FILE, String(process.pid));
      return true;
    } catch (_) {
      return false;
    }
  }
}

function releaseLock() {
  try { fs.rmSync(LOCK_FILE, { force: true }); } catch (_) {}
  try { if (lockFd != null) fs.closeSync(lockFd); } catch (_) {}
  lockFd = null;
  clearBeat();
}

/* ---- 心跳：让控制台能区分"进程活着"和"真的在工作" ---- */
const HEARTBEAT_FILE = path.join(ROOT, 'data', 'heartbeat.json');
function beat(extra) {
  try {
    fs.writeFileSync(HEARTBEAT_FILE, JSON.stringify({
      at: new Date().toISOString(), pid: process.pid, ...extra,
    }));
  } catch (_) { /* 心跳写失败不影响主流程 */ }
}
function clearBeat() {
  try { fs.rmSync(HEARTBEAT_FILE, { force: true }); } catch (_) {}
}

if (!acquireLock()) {
  // 注意：这里不用 process.exit(0)——非 TTY 下 stdout 异步缓冲会被 exit 丢弃，
  // 提示信息看不到；走正常结束流程让缓冲落盘
  log.e('另一个闲鱼盯梢后台进程已在运行（data/watch.lock），本次启动退出。');
  log.i('如需重启：先运行 scripts/stop-background.bat 停掉旧进程。');
} else {
  process.on('exit', releaseLock);
  loop().catch(e => {
    log.e('调度器 fatal', e);
    process.exitCode = 1;
  });
}

/** 可中断的等待：每秒醒一次检查 stopping，顺带每分钟打一次心跳 */
async function interruptibleSleep(ms) {
  const until = Date.now() + ms;
  let lastBeat = Date.now();
  while (!stopping && Date.now() < until) {
    await sleep(Math.min(1000, until - Date.now()));
    if (Date.now() - lastBeat > 60000) { beat({ phase: 'idle' }); lastBeat = Date.now(); }
  }
}

const fmtTime = ts => new Date(ts).toLocaleTimeString('zh-CN', { hour12: false });

async function loop() {
  if (enabledTasks.length === 0) {
    log.e('没有启用中的 keyword 任务（config.tasks），请先运行 npm run setup');
    process.exitCode = 1;
    return;
  }

  log.i('调度器启动：关闭本终端或 Ctrl+C 退出');
  const jitterPct = Math.round(Number(g.intervalJitter ?? 0.15) * 100);
  for (const t of enabledTasks) {
    const mult = riskState.multiplierOf(ROOT, t.id);
    log.i(`  任务[${t.label || t.id}] 关键词=${(t.keywords || []).join('/')} 基础间隔 ${baseIntervalMinutes(t)} 分钟` +
      `${mult > 1 ? ` ×退避 ${mult}` : ''}（±${jitterPct}% 抖动，页间 ${(g.randomDelayMs || [2000, 4000]).map(x => x / 1000).join('-')} 秒）`);
  }

  // nextRunAt: id -> 下一次应扫时间戳（首轮全部立即执行）
  const nextRunAt = new Map(enabledTasks.map(t => [t.id, 0]));
  let round = 0;
  beat({ phase: 'idle', round });

  while (!stopping) {
    // 熔断闸门：熔断期间不扫描，只等解封（每 5 分钟复查，用户中途处理完可提前恢复）
    const ci = riskState.circuitInfo(ROOT);
    if (ci.open) {
      const until = new Date(ci.state.circuitUntil).getTime();
      for (const t of enabledTasks) nextRunAt.set(t.id, Math.max(nextRunAt.get(t.id) || 0, until));
      const mins = Math.max(1, Math.ceil(ci.leftMs / 60000));
      log.e(`🛑 风控熔断中：剩余 ${mins} 分钟，跳过扫描（${String(ci.state.reason || '').slice(0, 50)}）`);
      beat({ phase: 'circuit', round, circuitUntil: ci.state.circuitUntil });
      await interruptibleSleep(Math.min(5 * 60000, Math.max(30000, ci.leftMs)));
      continue;
    }

    const now = Date.now();
    const due = enabledTasks.filter(t => (nextRunAt.get(t.id) || 0) <= now);

    if (due.length > 0) {
      round += 1;
      log.i(`[调度] 第 ${round} 轮：到期任务 [${due.map(t => t.label || t.id).join(', ')}]`);
      beat({ phase: 'scanning', round });
      let stats = null;
      try {
        stats = await runOnce(due.map(t => t.id));
        log.i(`[调度] 第 ${round} 轮完成`);
      } catch (e) {
        log.e(`[调度] 第 ${round} 轮异常（不影响后续轮次）`, e);
      }
      const circuit = !!(stats && stats.circuit);

      // 退避记账：熔断轮次不计入（那是被主动暂停，不是"没抓到"）
      if (!circuit) {
        const threshold = riskCfg.backoffThreshold || 3;
        const maxMin = riskCfg.backoffMaxMinutes || 240;
        for (const t of due) {
          const failed = !stats || (stats.errors || 0) > 0 || (stats.hits || 0) === 0;
          const cap = Math.max(1, Math.floor(maxMin / baseIntervalMinutes(t)));
          const r = riskState.recordResult(ROOT, t.id, !failed, { threshold, maxMultiplier: cap });
          if (failed) {
            if (r.escalated) {
              log.w(`[退避] [${t.label || t.id}] 连续 ${threshold} 轮无命中/报错 → 间隔翻倍 ×${r.multiplier}（下次约 ${Math.round(baseIntervalMinutes(t) * r.multiplier)} 分钟）`);
            } else {
              log.i(`[退避] [${t.label || t.id}] 本轮无命中（连续 ${r.fails}/${threshold}）`);
            }
          } else if (r.multiplier === 1) {
            log.i(`[退避] [${t.label || t.id}] 本轮成功，退避已复位`);
          }
        }
      }
      beat({ phase: 'idle', round });
      // 排下一次（无论本轮成败都重排，避免异常任务被无限重试打爆）
      for (const t of due) {
        const d = nextDelayMs(t);
        nextRunAt.set(t.id, Date.now() + d);
        log.i(`[调度] [${t.label || t.id}] 下一轮约 ${Math.round(d / 60000)} 分钟后（≈${fmtTime(nextRunAt.get(t.id))}）`);
      }
    }

    if (stopping) break;

    // 没有到期任务 → 睡到最近一个到期点（逐秒可中断）
    const earliest = Math.min(...nextRunAt.values());
    await interruptibleSleep(Math.max(1000, earliest - Date.now()));
  }
  log.i('调度器已退出');
  clearBeat();
  releaseLock();
}
