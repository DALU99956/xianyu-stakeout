'use strict';
/**
 * login.js —— 首次登录 / 会话失效后重新扫码（手动运行，不进计划任务）
 *
 * 按 ego-browser 指南的标准登录流程实现，分两个阶段（同一条命令自动识别）：
 *   阶段一（空间不存在或还在 agent 控制中）：打开闲鱼首页 → 未登录则
 *          task.handOff() 把页面交给你扫码 → 本轮结束，提示你操作。
 *   阶段二（你扫码后再次运行）：takeOverTaskSpace 接管空间 → 检查登录态
 *          → 成功则确认并清理空间（登录态存于浏览器 Profile，跨空间有效）。
 *
 * 运行：run.ps1 -Login  或  bash run.sh --login
 * 退出码：0 已登录 / 2 等待用户扫码（阶段一结束）或仍未登录
 */

import fs from 'node:fs';
import path from 'node:path';
import { EgoAdapter, SPACE_NAME } from './ego-adapter.js';
import * as desktop from './notify/desktop.js';

const ROOT = import.meta.dirname || path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));

function makeLogger() {
  const dir = path.join(ROOT, 'logs');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, new Date().toISOString().slice(0, 10) + '.log');
  const write = (level, msg) => {
    const line = `[${new Date().toISOString()}] [${level}] ${msg}`;
    try { fs.appendFileSync(file, line + '\n', 'utf8'); } catch (_) {}
    console.log(line);
  };
  return { i: m => write('INFO ', m), w: m => write('WARN ', m) };
}
const log = makeLogger();

async function main() {
  const adapter = new EgoAdapter(cfg, log);
  await adapter.openSpace();

  if (await adapter.isLoggedIn()) {
    log.i('登录态确认成功，登录信息保存在 ego lite 浏览器 Profile 中');
    await desktop.toast('闲鱼盯梢：登录成功', ['登录态已就绪，计划任务将正常抓取'], cfg.notify);
    process.exitCode = 0;
    return;
  }

  // 未登录：打开首页，handOff 交给用户扫码，结束本轮
  await adapter.gotoHome();
  log.i('检测到未登录。已把页面交给您：请在 ego lite 的「xianyu-stakeout」任务空间中扫码登录');
  log.i('完成后再次运行 run.ps1 -Login（或 bash run.sh --login）确认登录态');
  await adapter.handOff();
  await desktop.toast('闲鱼盯梢：等待扫码', ['请在 ego lite 任务空间中扫码登录闲鱼', '完成后再次运行 run.ps1 -Login 确认'], cfg.notify);
  process.exitCode = 2;
}

main().catch(e => {
  log.e('登录流程 fatal', e);
  process.exitCode = 1;
});
