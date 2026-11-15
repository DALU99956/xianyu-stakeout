'use strict';
/** notify/macos.js —— macOS 通知（osascript display notification，零依赖） */

import { execFile } from 'node:child_process';

function esc(s) {
  return String(s || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function toast(title, bodyLines, cfg, launchUrl) {
  void cfg; void launchUrl; // macOS 通知不支持点击直达链接，忽略
  const body = (Array.isArray(bodyLines) ? bodyLines.slice(0, 4).join('\n') : String(bodyLines || '')) || '（无内容）';
  const script = `display notification "${esc(body)}" with title "${esc(title)}" sound name "Glass"`;
  return new Promise(resolve => {
    execFile('osascript', ['-e', script], { timeout: 10000 }, err => {
      resolve(err ? { ok: false, via: 'osascript', error: String(err.message) } : { ok: true, via: 'osascript' });
    });
  });
}

export { toast };
