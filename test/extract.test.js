'use strict';
/**
 * test/extract.test.js —— 提取层用例：文本兜底解析 + mtop 深度扫描
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSnapshot } from '../src/extract/snapshot-parser.js';
import { deepScanItems, parseMtopBody, findPrice, toNumber } from '../src/extract/api-extract.js';

const cfg = { extract: {} };

// ---- 模式B：text ||| href 文本兜底 ----

test('text|||href 行解析出商品（价格在 URL 之后）', () => {
  const text = [
    '全新Mac mini M6 24G 512G ||| https://www.goofish.com/item?id=1098509240367',
    '¥5399',
    '513人想要 上海',
  ].join('\n');
  const items = parseSnapshot(text, cfg, {});
  assert.equal(items.length, 1);
  assert.equal(items[0].itemId, '1098509240367');
  assert.equal(items[0].price, 5399);
  assert.match(items[0].title, /Mac mini M6 24G/);
});

test('价格在 URL 之前（就近向前取最近值）', () => {
  const text = [
    '¥2999',
    '95新iPad Air 5 蓝色 64G ||| https://www.goofish.com/item?id=1234567890123',
  ].join('\n');
  const items = parseSnapshot(text, cfg, {});
  assert.equal(items.length, 1);
  assert.equal(items[0].price, 2999);
});

test('无价格的商品节点被丢弃', () => {
  const text = '纯文字商品没有价格 ||| https://www.goofish.com/item?id=999999999999';
  assert.equal(parseSnapshot(text, cfg, {}).length, 0);
});

test('无 URL 时价格+标题兜底生成 hash id', () => {
  const text = '¥199 全新蓝牙耳机未拆封';
  const items = parseSnapshot(text, cfg, {});
  assert.equal(items.length, 1);
  assert.match(items[0].itemId, /^hash/);
});

// ---- mtop 深度扫描 ----

test('deepScanItems 从嵌套 JSON 中扫出商品', () => {
  const json = {
    api: 'mtop.taobao.idlemtopsearch.pc.search',
    data: {
      resultList: [
        { data: { item: { main: { id: '1098509240367', title: 'Mac mini M6 24G 512G 全新', soldPrice: '5399' } } } },
        { data: { item: { main: { id: '1098509240368', title: '95新iPad Air 5', soldPrice: '2999.5' } } } },
      ],
    },
  };
  const items = deepScanItems(json, {});
  assert.equal(items.length, 2);
  assert.equal(items[0].itemId, '1098509240367');
  assert.equal(items[0].price, 5399);
});

test('短 id / 用户节点 / 无价节点被过滤', () => {
  const json = {
    data: {
      user: { id: '2200612345678', title: '某用户主页', nickname: '张三' },          // 有 id+title 无价格
      msg: { id: '12345', title: '消息太短不算商品' },                                // 短 id
      item: { id: '1098509240369', title: '正常商品无价格字段' },                     // 无价格
      ok: { id: '1098509240370', title: '正常商品有价格', priceInfo: { price: '123' } },
    },
  };
  const items = deepScanItems(json, {});
  assert.equal(items.length, 1);
  assert.equal(items[0].price, 123);
});

test('嵌套价格对象 {priceInfo:{price:"9.9"}} 可解析', () => {
  assert.equal(findPrice({ priceInfo: { price: '9.9' } }), 9.9);
  assert.equal(toNumber('¥1,299.00'), 1299.0);
});

test('标题过短的节点被过滤', () => {
  const items = deepScanItems({ data: [{ id: '1098509240371', title: '太短', soldPrice: '1' }] }, { titleMinLength: 6 });
  assert.equal(items.length, 0);
});

test('parseMtopBody 支持纯 JSON 与 JSONP 包装', () => {
  assert.equal(parseMtopBody('{"a":1}').a, 1);
  assert.equal(parseMtopBody('mtopjsonp3({"b":2})').b, 2);
  assert.equal(parseMtopBody('not json at all'), null);
  assert.equal(parseMtopBody(''), null);
});

// ---- 第五级漏斗依赖：描述/卖家昵称随商品一起带出（真实案例回归） ----

test('exContent.title 的描述文本与卖家昵称一并提取（优惠券引流商品）', () => {
  const json = {
    data: {
      resultList: [{
        data: {
          item: {
            main: {
              exContent: {
                itemId: '1101457156971',
                price: '5939.10',
                title: 'Apple/苹果/Mac mini M6 24G 512G 迷你主机MHQM4CH/A不需要拍下！不需要拍下！声明:本店非代购，直接拍不发哈数量有限',
                userNickName: '优惠分享',
              },
            },
          },
        },
      }],
    },
  };
  const items = deepScanItems(json, {});
  assert.equal(items.length, 1);
  assert.equal(items[0].sellerNick, '优惠分享');
  assert.match(items[0].description, /不需要拍下/);
  assert.match(items[0].description, /非代购/);
  assert.equal(items[0].price, 5939.1);
  // 标题取第一行（这里无换行 → 完整文本），过滤用 description 字段
  assert.match(items[0].title, /Mac mini M6 24G/);
});
