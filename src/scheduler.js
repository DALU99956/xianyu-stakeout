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

const ROOT = path.resolve(import.meta.dirname, '..');
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
const log = makeLogger(ROOT);

const g = cfg.global || {};
const enabledTasks = (cfg.tasks || []).filter(t => t.enabled && t.type === 'keyword');

/** 任务独立间隔（分钟）→ 毫秒；task.intervalMinutes 优先，抖动下限同样支持任务级覆盖 */
function nextDelayMs(task) {
  const lo0 = task.minIntervalMinutes ?? g.minIntervalMinutes ?? 15;
  const hi0 = task.intervalMinutes ?? g.intervalMinutes ?? 30;
  const lo = Math.min(lo0, hi0);
  const hi = Math.max(lo0, hi0);
  return randomBetween([lo * 60000, hi * 60000]);
}

let stopping = false;
process.on('SIGINT', () => { stopping = true; log.i('收到退出信号（Ctrl+C），本轮结束后退出...'); });
process.on('SIGTERM', () => { stopping = true; log.i('收到 SIGTERM，本轮结束后退出...'); });

/** 可中断的等待：每秒醒一次检查 stopping */
async function interruptibleSleep(ms) {
  const until = Date.now() + ms;
  while (!stopping && Date.now() < until) await sleep(Math.min(1000, until - Date.now()));
}

const fmtTime = ts => new Date(ts).toLocaleTimeString('zh-CN', { hour12: false });

async function loop() {
  if (enabledTasks.length === 0) {
    log.e('没有启用中的 keyword 任务（config.tasks），请先运行 npm run setup');
    process.exitCode = 1;
    return;
  }

  log.i('调度器启动：关闭本终端或 Ctrl+C 退出');
  for (const t of enabledTasks) {
    const d = nextDelayMs(t);
    log.i(`  任务[${t.label || t.id}] 关键词=${(t.keywords || []).join('/')} 间隔≈${Math.round(d / 60000)} 分钟`);
  }

  // nextRunAt: id -> 下一次应扫时间戳（首轮全部立即执行）
  const nextRunAt = new Map(enabledTasks.map(t => [t.id, 0]));
  let round = 0;

  while (!stopping) {
    const now = Date.now();
    const due = enabledTasks.filter(t => (nextRunAt.get(t.id) || 0) <= now);

    if (due.length > 0) {
      round += 1;
      log.i(`[调度] 第 ${round} 轮：到期任务 [${due.map(t => t.label || t.id).join(', ')}]`);
      try {
        await runOnce(due.map(t => t.id));
        log.i(`[调度] 第 ${round} 轮完成`);
      } catch (e) {
        log.e(`[调度] 第 ${round} 轮异常（不影响后续轮次）`, e);
      }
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
}

loop().catch(e => {
  log.e('调度器 fatal', e);
  process.exitCode = 1;
});
