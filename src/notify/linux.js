'use strict';
/** notify/linux.js —— Linux 桌面通知（notify-send，零依赖） */

import { execFile } from 'node:child_process';

function toast(title, bodyLines, cfg, launchUrl) {
  void cfg;
  const body = (Array.isArray(bodyLines) ? bodyLines.slice(0, 4).join('\n') : String(bodyLines || '')) || '（无内容）';
  const args = [String(title || '闲鱼盯梢'), body, '--app-name=xianyu-stakeout', '--expire-time=10000'];
  // notify-send 不支持点击跳转；通知里带上链接文本
  if (launchUrl) args[1] = body + '\n' + launchUrl;
  return new Promise(resolve => {
    execFile('notify-send', args, { timeout: 10000 }, err => {
      resolve(err ? { ok: false, via: 'notify-send', error: String(err.message) } : { ok: true, via: 'notify-send' });
    });
  });
}

export { toast };
