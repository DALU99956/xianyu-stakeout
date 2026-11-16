'use strict';
/**
 * core/load-config.js —— 统一配置加载（含缺失兜底）
 *
 * 为什么需要：config.json 含个人关键词策略，被 .gitignore 排除，
 * 但开源用户 clone 后没有该文件，直接读会抛 ENOENT 崩掉。
 * 这里统一处理：缺失时自动从 config.example.json 复制一份并提示。
 */

import fs from 'node:fs';
import path from 'node:path';

function loadConfig(root, log) {
  const file = path.join(root, 'config.json');
  const example = path.join(root, 'config.example.json');

  if (!fs.existsSync(file)) {
    if (!fs.existsSync(example)) {
      throw new Error('缺少 config.json（仓库里也没有 config.example.json），无法启动');
    }
    fs.copyFileSync(example, file);
    const msg = '[config] 未找到 config.json，已按 config.example.json 生成默认配置。请修改任务关键词后重启。';
    if (log && log.w) log.w(msg); else console.warn(msg);
  }
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

export { loadConfig };
