'use strict';
/**
 * notify/index.js —— 通知分发器：按 process.platform 自动选择平台实现
 * 统一签名：toast(title, bodyLines, cfg.notify, launchUrl?) → {ok, via, error?}
 */

import * as windows from './windows.js';
import * as macos from './macos.js';
import * as linux from './linux.js';

const byPlatform = { win32: windows, darwin: macos, linux };

export async function toast(title, bodyLines, cfg, launchUrl) {
  const mod = byPlatform[process.platform];
  if (!mod) {
    return { ok: false, via: 'unsupported', error: `不支持的平台: ${process.platform}（支持 win32/darwin/linux）` };
  }
  try {
    return await mod.toast(title, bodyLines, cfg, launchUrl);
  } catch (e) {
    return { ok: false, via: mod === windows ? 'powershell-toast' : 'native', error: String((e && e.message) || e) };
  }
}
