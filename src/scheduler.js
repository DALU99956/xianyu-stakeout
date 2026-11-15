'use strict';
/**
 * scheduler.js —— 进程内调度器（跨平台，替代系统计划任务）
 *
 * 为什么不用 setInterval：interval 固定且可能堆叠（上一轮没跑完又触发下一轮）。
 * 这里用"顺序循环 + 随机抖动间隔"：每轮跑完再等 [minIntervalMinutes, intervalMinutes]
 * 的随机时长，天然防堆叠，间隔抖动让访问节奏拟人化（防风控）。
 *
 * 运行：npm run watch（Ctrl+C 退出）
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
const minMinutes = g.minIntervalMinutes ?? 15;
const maxMinutes = g.intervalMinutes ?? 30;
if (minMinutes > maxMinutes) {
  log.w(`minIntervalMinutes(${minMinutes}) 大于 intervalMinutes(${maxMinutes})，已自动交换`);
}

let stopping = false;
process.on('SIGINT', () => { stopping = true; log.i('收到退出信号（Ctrl+C），本轮结束后退出...'); });
process.on('SIGTERM', () => { stopping = true; log.i('收到 SIGTERM，本轮结束后退出...'); });

/** 可中断的等待：每秒醒一次检查 stopping，Ctrl+C 后最迟 1 秒响应 */
async function interruptibleSleep(ms) {
  const until = Date.now() + ms;
  while (!stopping && Date.now() < until) await sleep(Math.min(1000, until - Date.now()));
}

async function loop() {
  const lo = Math.min(minMinutes, maxMinutes);
  const hi = Math.max(minMinutes, maxMinutes);
  log.i(`调度器启动：每轮间隔 ${lo}~${hi} 分钟（随机抖动），关闭本终端或 Ctrl+C 退出`);
  let round = 0;

  while (!stopping) {
    round += 1;
    try {
      await runOnce();
      log.i(`[调度] 第 ${round} 轮完成`);
    } catch (e) {
      log.e(`[调度] 第 ${round} 轮异常（不影响后续轮次）`, e);
    }
    if (stopping) break;

    const delayMs = randomBetween([lo * 60000, hi * 60000]);
    const nextAt = new Date(Date.now() + delayMs).toLocaleTimeString('zh-CN', { hour12: false });
    log.i(`[调度] 下一轮约 ${Math.round(delayMs / 60000)} 分钟后（≈${nextAt}）`);
    await interruptibleSleep(delayMs);
  }
  log.i('调度器已退出');
}

loop().catch(e => {
  log.e('调度器 fatal', e);
  process.exitCode = 1;
});
