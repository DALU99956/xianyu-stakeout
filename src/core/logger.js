'use strict';
/**
 * core/logger.js —— 按日分文件日志器 + 自动轮转（防无限增长拖垮磁盘）
 *
 * 策略：
 * - 按日分文件：logs/YYYY-MM-DD.log
 * - 单文件超 5MB → 切分为 YYYY-MM-DD.log.1 / .2 ...（单日超量保护）
 * - 启动时清扫：删除 7 天前的日志（按文件名日期判定）
 */

import fs from 'node:fs';
import path from 'node:path';

const MAX_LOG_BYTES = 5 * 1024 * 1024; // 5MB
const RETENTION_DAYS = 7;

const pad = n => String(n).padStart(2, '0');
/** 本地日期 YYYY-MM-DD（按用户时区切日，避免 UTC 时区凌晨写进前一天文件） */
const localDate = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
/** 本地时间戳 YYYY-MM-DD HH:mm:ss（日志给人看，必须本地时间） */
const localStamp = (d = new Date()) =>
  `${localDate(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;

/** 启动时清扫过期日志（YYYY-MM-DD.log[.N]） */
function sweepOldLogs(dir) {
  try {
    const cutoff = Date.now() - RETENTION_DAYS * 86400000;
    for (const f of fs.readdirSync(dir)) {
      const m = f.match(/^(\d{4}-\d{2}-\d{2})\.log/);
      if (!m) continue;
      if (new Date(`${m[1]}T00:00:00`).getTime() < cutoff) {
        fs.rmSync(path.join(dir, f), { force: true });
      }
    }
  } catch (_) { /* 清扫失败不影响运行 */ }
}

/** 当前日志文件超 5MB → 重命名为 .N 序号切分 */
function rotateIfOversize(dir, file) {
  try {
    if (!fs.existsSync(file)) return;
    const st = fs.statSync(file);
    if (st.size < MAX_LOG_BYTES) return;
    const name = path.basename(file);
    let i = 1;
    while (fs.existsSync(path.join(dir, `${name}.${i}`))) i += 1;
    fs.renameSync(file, path.join(dir, `${name}.${i}`));
  } catch (_) { /* 轮转失败不影响运行 */ }
}

function makeLogger(root) {
  const dir = path.join(root, 'logs');
  fs.mkdirSync(dir, { recursive: true });
  sweepOldLogs(dir);
  const file = path.join(dir, localDate() + '.log');
  const write = (level, msg) => {
    const line = `[${localStamp()}] [${level}] ${msg}`;
    try {
      rotateIfOversize(dir, file);
      fs.appendFileSync(file, line + '\n', 'utf8');
    } catch (_) {}
    console.log(line);
  };
  return {
    i: m => write('INFO ', m),
    w: m => write('WARN ', m),
    e: (m, e) => write('ERROR', m + (e ? ' :: ' + (e.stack || e.message || e) : '')),
    file,
  };
}

export { makeLogger };
