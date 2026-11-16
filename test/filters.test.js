'use strict';
/**
 * test/filters.test.js —— 规格硬匹配（核心资产）边界用例
 * 运行：npm test
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchesSpec, tokenRegex, relevanceRatio } from '../src/core/filters.js';

const T = (mustInclude, mustExclude) => ({ mustInclude: mustInclude || [], mustExclude: mustExclude || [] });

// ---- 必含词基础行为 ----

test('必含词正常命中', () => {
  assert.equal(matchesSpec('Mac mini M6 24G 512G 全新未拆封', T(['24G', '24GB'])).ok, true);
});

test('必含词缺失则拦截', () => {
  assert.equal(matchesSpec('Mac mini M6 16G 512G 全新', T(['24G'])).ok, false);
  assert.match(matchesSpec('Mac mini M6 16G', T(['24G'])).reason, /缺必含词/);
});

test('未配置规格要求时默认通过', () => {
  assert.equal(matchesSpec('任意标题都能通过', T([], [])).ok, true);
  assert.equal(matchesSpec('任意标题', {}).ok, true);
});

// ---- 数字边界：核心防误匹配 ----

test('24G 绝不能命中 2024G（词首数字保护）', () => {
  assert.equal(matchesSpec('2024G限量纪念款周边手办', T(['24G'])).ok, false);
  assert.equal(matchesSpec('编号2024G的商品', T(['24G'])).ok, false);
});

test('16G 绝不能命中 116G / 816G（前缀数字保护）', () => {
  assert.equal(matchesSpec('型号116G老款设备', T(['16G'])).ok, false);
  assert.equal(matchesSpec('816G硬盘勿拍', T(['16G'])).ok, false);
});

test('24G 可以命中 24GB（词尾字母不受限，语义正确）', () => {
  assert.equal(matchesSpec('全新Mac mini M6 24GB/512G', T(['24G'])).ok, true);
});

test('24G 不会命中 24G Pro 之外的 240G（词尾数字保护）', () => {
  assert.equal(matchesSpec('移动硬盘240G大容量', T(['24G'])).ok, false);
  assert.equal(matchesSpec('硬盘24G高速', T(['24G'])).ok, true); // 24G 本体命中
});

// ---- 拆字容错：快照/描述里 "24G" 可能被写成 "2 4G" ----

test('容错：拆字 "2 4G" 也能命中 24G', () => {
  assert.equal(matchesSpec('全新未拆封 2 4G 顶配版本', T(['24G'])).ok, true);
});

test('容错拆字不越界：2 4G 不命中 2024G 场景', () => {
  assert.equal(matchesSpec('2024 年发布的纪念款 2 024G', T(['24G'])).ok, false);
});

// ---- 排除词优先级 ----

test('排除词优先于必含词（先判排除）', () => {
  const r = matchesSpec('Mac mini 24G 但实际是 16G 冒充', T(['24G'], ['16G']));
  assert.equal(r.ok, false);
  assert.match(r.reason, /命中排除词 16G/);
});

test('排除词直接拦截', () => {
  assert.equal(matchesSpec('16G+256G 官方标配', T([], ['16G'])).ok, false);
});

// ---- 组合规格词 ----

test('组合词 24+256 正常匹配', () => {
  assert.equal(matchesSpec('Mac mini M6 24+256 官保', T(['24+256', '24G'])).ok, true);
});

test('全角＋号归一化后可匹配', () => {
  assert.equal(matchesSpec('Mac mini 24＋256 全新', T(['24+256'])).ok, true);
});

// ---- tokenRegex 自身行为 ----

test('tokenRegex 对特殊字符做转义', () => {
  const re = tokenRegex('24+256');
  assert.equal(re.test('24+256'), true);
  assert.equal(re.test('24＋256'), false); // 全角不在此层处理（matchesSpec 里归一）
});

test('tokenRegex 允许词间任意空白', () => {
  assert.equal(tokenRegex('24G').test('2\n4\tG'), true);
});

/* ---------------- 登录失效检测：搜索结果相关度 ---------------- */

test('relevanceRatio: 正常搜索结果相关度为 1', () => {
  const items = [
    { title: 'Mac mini M6 24G 512G 国行' },
    { title: 'macmini m6 24+256 准新' },
    { title: '苹果 Mac mini M6 迷你主机' },
  ];
  assert.equal(relevanceRatio(items, 'mac mini m6'), 1);
});

test('relevanceRatio: 推荐流污染（搜 mac mini 返回果干/夹克）相关度为 0', () => {
  const items = [
    { title: '菠萝蜜果干 500g 独立包装 [hot]' },
    { title: 'ZARA 女士夹克 全新带吊牌' },
    { title: 'ONLY 连衣裙 夏季新款' },
  ];
  assert.equal(relevanceRatio(items, 'mac mini m6'), 0);
});

test('relevanceRatio: 中文标题只含型号也能判为相关（不误报登录失效）', () => {
  const items = [{ title: '苹果迷你主机 M6 24G 内存 国行在保' }];
  assert.equal(relevanceRatio(items, 'mac mini m6'), 1);
});

test('relevanceRatio: 纯数字短词不参与匹配（防 iPhone 17 误命中一切）', () => {
  const items = [{ title: '罗技鼠标 M170 无线' }];
  // "17" 被过滤，只剩 iphone/充电头 → 不相关
  assert.equal(relevanceRatio(items, 'iPhone 17 充电头'), 0);
});

test('relevanceRatio: 空输入安全返回 1（不产生虚假告警）', () => {
  assert.equal(relevanceRatio([], 'mac mini'), 1);
  assert.equal(relevanceRatio([{ title: 'x' }], ''), 1);
});
