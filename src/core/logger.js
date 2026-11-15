'use strict';
/** core/logger.js —— 按日分文件的极简日志器（logs/YYYY-MM-DD.log） */

import fs from 'node:fs';
import path from 'node:path';

function makeLogger(root) {
  const dir = path.join(root, 'logs');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, new Date().toISOString().slice(0, 10) + '.log');
  const write = (level, msg) => {
    const line = `[${new Date().toISOString()}] [${level}] ${msg}`;
    try { fs.appendFileSync(file, line + '\n', 'utf8'); } catch (_) {}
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
