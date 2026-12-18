'use strict';
/**
 * core/load-config.js —— 统一配置加载（含缺失兜底 + 最小 schema 校验）
 *
 * 为什么需要：config.json 含个人关键词策略，被 .gitignore 排除，
 * 但开源用户 clone 后没有该文件，直接读会抛 ENOENT 崩掉。
 * 这里统一处理：缺失时自动从 config.example.json 复制一份并提示。
 *
 * 2026-11-23 审查 P0-3 加固：
 * - strip BOM（Windows 记事本编辑后常见，裸 JSON.parse 会报莫名其妙的语法错）
 * - 最小 schema 校验（tasks/keywords/engine/notify 等），坏配置给出可读错误而非
 *   让炸点延迟到 monitor.js 深处的 TypeError
 */

import fs from 'node:fs';
import path from 'node:path';

/** 去除 UTF-8 BOM（记事本产物）后解析 JSON，失败给可读错误 */
function parseJsonSafe(text, file) {
  const clean = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  try {
    return JSON.parse(clean);
  } catch (e) {
    throw new Error(
      `config.json 解析失败（${String(e.message || e).slice(0, 100)}）。` +
      `常见原因：JSON 语法错误（多余/缺少逗号）、文件被另存为 UTF-16、或带 BOM 的编码问题。请对照 config.example.json 修复。`
    );
  }
}

/** 最小 schema 校验：保证下游 monitor/scheduler 不会踩到结构缺失的 TypeError */
function validate(cfg) {
  const problems = [];
  if (!cfg || typeof cfg !== 'object') problems.push('根节点必须是对象');
  if (!Array.isArray(cfg.tasks)) problems.push('缺少 tasks 数组');
  else {
    cfg.tasks.forEach((t, i) => {
      if (!t || typeof t !== 'object') { problems.push(`tasks[${i}] 不是对象`); return; }
      if (!t.label) problems.push(`tasks[${i}]（id=${t.id || '?'}）缺少 label`);
      if (!Array.isArray(t.keywords) || t.keywords.length === 0) {
        problems.push(`tasks[${i}]（${t.label || t.id || '?'}）缺少 keywords 数组`);
      }
    });
  }
  if (cfg.engine && typeof cfg.engine !== 'object') problems.push('engine 必须是对象');
  if (cfg.global && typeof cfg.global !== 'object') problems.push('global 必须是对象');
  if (problems.length) {
    throw new Error(
      `config.json 校验未通过（${problems.length} 处）：\n  - ` +
      problems.slice(0, 8).join('\n  - ') +
      (problems.length > 8 ? `\n  - …等共 ${problems.length} 处` : '') +
      `\n请对照 config.example.json 修正后重试。`
    );
  }
  return cfg;
}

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
  const cfg = parseJsonSafe(fs.readFileSync(file, 'utf8'), file);
  return validate(cfg);
}

export { loadConfig };
