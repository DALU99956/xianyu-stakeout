'use strict';
/**
 * test/risk-state.test.js —— 风控熔断与失败退避
 * 运行：npm test
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  readRiskState, openCircuit, circuitInfo, clearCircuit, recordResult, multiplierOf,
} from '../src/core/risk-state.js';

/** 每个用例独立临时目录，互不干扰 */
function tmpRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'xs-risk-'));
}

test('熔断：开启后 circuitInfo 返回 open 与剩余时间', () => {
  const root = tmpRoot();
  openCircuit(root, 120, '检测到拖动滑块');
  const ci = circuitInfo(root);
  assert.equal(ci.open, true);
  assert.ok(ci.leftMs > 119 * 60000 && ci.leftMs <= 120 * 60000);
  assert.equal(ci.state.status, 'circuit');
  assert.match(ci.state.reason, /滑块/);
});

test('熔断：到期自动恢复 normal 并落盘', () => {
  const root = tmpRoot();
  openCircuit(root, 120, 'x');
  // 手工把解封时间改到过去，模拟到期
  const file = path.join(root, 'data', 'risk-state.json');
  const st = JSON.parse(fs.readFileSync(file, 'utf8'));
  st.circuitUntil = new Date(Date.now() - 1000).toISOString();
  fs.writeFileSync(file, JSON.stringify(st), 'utf8');

  const ci = circuitInfo(root);
  assert.equal(ci.open, false);
  assert.equal(readRiskState(root).status, 'normal');
});

test('熔断：clearCircuit 可手动解除', () => {
  const root = tmpRoot();
  openCircuit(root, 60, 'y');
  assert.equal(circuitInfo(root).open, true);
  clearCircuit(root, '人工已处理');
  assert.equal(circuitInfo(root).open, false);
});

test('退避：连续 3 轮失败后翻倍，且间隔增长符合预期', () => {
  const root = tmpRoot();
  assert.equal(multiplierOf(root, 'task-1'), 1); // 初始 1 倍

  let r = recordResult(root, 'task-1', false, { threshold: 3, maxMultiplier: 8 });
  assert.equal(r.multiplier, 1, '第 1 次失败不翻倍');
  assert.equal(r.fails, 1);

  r = recordResult(root, 'task-1', false, { threshold: 3, maxMultiplier: 8 });
  assert.equal(r.multiplier, 1, '第 2 次失败不翻倍');

  r = recordResult(root, 'task-1', false, { threshold: 3, maxMultiplier: 8 });
  assert.equal(r.multiplier, 2, '第 3 次失败翻倍到 ×2');
  assert.equal(r.escalated, true);
  assert.equal(multiplierOf(root, 'task-1'), 2);
});

test('退避：成功一次立即复位', () => {
  const root = tmpRoot();
  recordResult(root, 't', false, { threshold: 3, maxMultiplier: 8 });
  recordResult(root, 't', false, { threshold: 3, maxMultiplier: 8 });
  recordResult(root, 't', false, { threshold: 3, maxMultiplier: 8 });
  assert.equal(multiplierOf(root, 't'), 2);

  const r = recordResult(root, 't', true, { threshold: 3, maxMultiplier: 8 });
  assert.equal(r.multiplier, 1);
  assert.equal(r.fails, 0);
  assert.equal(multiplierOf(root, 't'), 1);
});

test('退避：倍数不超过上限（4 小时封顶由调用方换算）', () => {
  const root = tmpRoot();
  for (let i = 0; i < 12; i++) recordResult(root, 't', false, { threshold: 3, maxMultiplier: 8 });
  assert.equal(multiplierOf(root, 't'), 8, '上限 8 倍（30 分钟基础间隔 → 240 分钟）');
});

test('退避：不同任务互不影响', () => {
  const root = tmpRoot();
  recordResult(root, 'a', false, { threshold: 3, maxMultiplier: 8 });
  recordResult(root, 'a', false, { threshold: 3, maxMultiplier: 8 });
  recordResult(root, 'a', false, { threshold: 3, maxMultiplier: 8 });
  assert.equal(multiplierOf(root, 'a'), 2);
  assert.equal(multiplierOf(root, 'b'), 1);
});

test('状态文件损坏时安全降级为默认值（不崩溃）', () => {
  const root = tmpRoot();
  fs.mkdirSync(path.join(root, 'data'), { recursive: true });
  fs.writeFileSync(path.join(root, 'data', 'risk-state.json'), 'not-json{{{', 'utf8');
  const st = readRiskState(root);
  assert.equal(st.status, 'normal');
  assert.deepEqual(st.taskBackoff, {});
  assert.equal(circuitInfo(root).open, false);
});
