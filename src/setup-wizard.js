'use strict';
/**
 * setup-wizard.js —— 零依赖终端问答向导 → 生成 config.json
 *
 * Windows 管道坑的解法（流式行队列）：
 * 不用 readline.question()（PS 5.1 管道喂入时序不稳），而是全程只挂一个
 * stdin 'line' 监听器把行推入队列，ask() 从队列取/挂起等待——终端交互和
 * `echo "答案" | node ...` 管道自动化两种方式都稳定。
 *
 * 运行：npm run setup（或 node bin/cli.js setup）
 */

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const ROOT = path.resolve(import.meta.dirname, '..');
const CONFIG_FILE = path.join(ROOT, 'config.json');

/* ============ 流式行队列（Windows 管道安全） ============ */

const lineQueue = [];
let pendingResolve = null;
let stdinClosed = false;

const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on('line', line => {
  const trimmed = line.trim();
  if (pendingResolve) { const r = pendingResolve; pendingResolve = null; r(trimmed); }
  else lineQueue.push(trimmed);
});
rl.on('close', () => {
  stdinClosed = true;
  if (pendingResolve) { const r = pendingResolve; pendingResolve = null; r(null); }
});

function nextLine() {
  return new Promise(resolve => {
    if (lineQueue.length) return resolve(lineQueue.shift());
    if (stdinClosed) return resolve(null);
    pendingResolve = resolve;
  });
}

/** 提问：required 且无默认值时空答案重问；def 直接回车取默认 */
async function ask(question, opts = {}) {
  const { def = '', required = false } = opts;
  for (;;) {
    const hint = def !== '' && def !== undefined ? `（回车=默认 ${def}）` : '';
    process.stdout.write(`\n  ${question}${hint}\n  > `);
    const line = await nextLine();
    if (line === null) { // stdin 结束（管道输入完毕 / Ctrl+Z）
      if (def !== '') return String(def);
      console.log('\n  [输入流已结束，向导退出]');
      process.exit(1);
    }
    if (!line) {
      if (!required || def !== '') return String(def ?? '');
      console.log('  ⚠ 此项必填');
      continue;
    }
    return line;
  }
}

const toNum = (v, def) => {
  const n = parseFloat(String(v).replace(/[^\d.]/g, ''));
  return Number.isFinite(n) ? n : def;
};

/** 把 "mac mini m7，充电头" 之类的输入拆成关键词数组：只按逗号/分号分隔，词组内保留空格 */
const toList = v => String(v || '')
  .split(/[,，;；]+/).map(s => s.trim()).filter(Boolean);

/** 规格词等短词条：逗号/空格/分号均可分隔 */
const toWords = v => String(v || '')
  .split(/[,，;；\s]+/).map(s => s.trim()).filter(Boolean);

const toBool = (v, def = true) => {
  if (v === '' || v === undefined) return def;
  return /^[yY1是]/.test(v);
};

/* ============ 默认配置骨架（向导生成全量配置） ============ */

const DEFAULT_CONFIG = {
  engine: { name: 'playwright', headless: false, channel: 'chrome', userDataDir: 'user-data' },
  global: {
    intervalMinutes: 30, minIntervalMinutes: 15,
    randomDelayMs: [1000, 3000], maxPages: 3, toastOnError: true, pageSettleMs: 2500,
    minPrice: 10,
    excludeKeywords: ['租赁', '出租', '租借', '起拍', '租用'],
    fakeGoodsBlacklist: [
      '不需要拍下', '无需拍下', '不用拍下', '不要直接拍', '直接拍不发', '非代购',
      '本店不发货', '拍下不发货', '优惠券', '领券', '领卷', '券后', '代金券', '补贴券',
      '高价回收', '专业回收', '长期回收', '上门回收', '回收闲置', '收闲置', '高价收',
    ],
  },
  site: {
    homeUrl: 'https://www.goofish.com',
    searchUrlTemplate: 'https://www.goofish.com/search?q={keyword}&page={page}',
    itemUrlTemplate: 'https://www.goofish.com/item?id={itemId}',
  },
  extract: {
    api: { enabled: true, urlPattern: 'idlemtopsearch' },
    priceRegex: '(?:¥|￥|￥|价格\\s*)\\s*([0-9]+(?:\\.[0-9]{1,2})?)',
    itemIdRegex: '[?&]id=([0-9]+)',
    urlRegex: "https?://[^\\s\"'<>]+",
    titleMinLength: 6, titleMaxLength: 160, blockWindowSize: 320,
    domAnchorHrefRegex: 'id=[0-9]+',
    titleNoiseWords: ['包邮', '秒杀', '闲鱼', '猜你喜欢', '广告', '浏览', '人想要', '回复超快'],
  },
  login: {
    waitMinutes: 5, pollIntervalMs: 5000,
    successTextHints: ['我的', '消息', '发布'],
    wallTextHints: ['扫码登录', '登录后即可', '请登录', '登录闲鱼', '立即登录', '登录后可以更懂你'],
  },
  risk: { sliderHints: ['滑块', '拖动滑块', '安全验证', '验证码'], zeroItemsThreshold: 2 },
  notify: { usePowerShellToast: true, fallbackMsgExe: false },
  sellerCheck: {
    enabled: true,
    nicknameBlacklist: ['店', '电脑', '数码', '专业', '科技', '工作室', '批发', '严选', '优品', '回收', '官方', '自营'],
    maxSameItemCount: 3, maxSellerCheckPerRound: 5, checkDelayMs: [2000, 5000],
    sellerLinkRegex: 'personal|shop|user', onCheckFail: 'notify',
  },
  tasks: [],
};

function atomicWriteJson(file, obj) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  JSON.parse(fs.readFileSync(tmp, 'utf8')); // 自校验
  fs.renameSync(tmp, file);
}

/* ============ 问答流程 ============ */

async function askOneTask(index) {
  console.log(`\n───── 第 ${index} 个监控任务 ─────`);
  const label = await ask('① 任务名（显示在通知里）', { def: `目标${index}`, required: true });
  const keywords = toList(await ask('② 搜索关键词（多个用逗号分隔，词组内可含空格，如：mac mini m7,iphone 17 充电头）', { required: true }));
  const minPrice = toNum(await ask('③ 最低价（滤¥1起拍占位，全局下限另设）'), undefined);
  const maxPrice = toNum(await ask('④ 最高价（回车=不限）'), undefined);
  const mustInclude = toWords(await ask('⑤ 必含规格词（如 24G 24GB 24+256，回车=不限规格）'));
  const mustExclude = toWords(await ask('⑥ 必排除规格词（如 16G 16GB，回车=不排除）'));
  const pages = Math.min(Math.max(toNum(await ask('⑦ 每轮扫描页数', { def: 3 }), 3), 1), 3);
  const interval = toNum(await ask('⑧ 本任务独立扫描间隔（分钟，回车=用全局间隔）'), undefined);

  return {
    id: `task-${index}-${Date.now().toString(36)}`,
    type: 'keyword',
    label,
    enabled: true,
    keywords,
    ...(minPrice != null ? { minPrice } : {}),
    ...(maxPrice != null ? { maxPrice } : {}),
    ...(mustInclude.length ? { mustInclude } : {}),
    ...(mustExclude.length ? { mustExclude } : {}),
    pages,
    ...(interval != null ? { intervalMinutes: interval } : {}),
    notifyDesktop: true,
  };
}

async function main() {
  console.log('\n╔══════════════════════════════════════════╗');
  console.log('║   闲鱼盯梢 · 配置向导（xianyu-stakeout）   ║');
  console.log('╚══════════════════════════════════════════╝');
  console.log('\n回答问题生成 config.json，括号里直接回车用默认值。');

  // 已有配置：合并 or 重来
  let base;
  if (fs.existsSync(CONFIG_FILE)) {
    console.log('\n检测到已有 config.json。');
    const mode = await ask('选择：1=保留任务并追加  2=全部重新配置  回车=保留并追加', { def: '1' });
    if (mode === '2') {
      base = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
    } else {
      base = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
      base.global = { ...DEFAULT_CONFIG.global, ...(base.global || {}) };
      base.engine = { ...DEFAULT_CONFIG.engine, ...(base.engine || {}) };
      if (!Array.isArray(base.tasks)) base.tasks = [];
    }
  } else {
    base = JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  }

  // 全局项（仅全部重来或新装时问）
  if (base.tasks.length === 0) {
    base.global.intervalMinutes = toNum(await ask('\n扫描间隔上限（分钟）', { def: base.global.intervalMinutes }), base.global.intervalMinutes);
    base.global.minIntervalMinutes = toNum(await ask('扫描间隔下限（分钟，抖动用）', { def: base.global.minIntervalMinutes }), base.global.minIntervalMinutes);
    base.global.minPrice = toNum(await ask('全局最低价（滤占位商品）', { def: base.global.minPrice }), base.global.minPrice);
    base.global.excludeKeywords = toWords(await ask('全局排除词（滤租赁等，空格分隔）', { def: base.global.excludeKeywords.join(' ') }));
    base.sellerCheck.enabled = toBool(await ask('开启卖家背景审查（深挖主页防贩子）？y/n', { def: 'y' }));
  }

  // 任务循环
  let idx = base.tasks.length;
  for (;;) {
    idx += 1;
    base.tasks.push(await askOneTask(idx));
    const more = await ask('\n还要再盯一件吗？y/N', { def: 'n' });
    if (!toBool(more, false)) break;
  }

  atomicWriteJson(CONFIG_FILE, base);
  console.log(`\n✔ 配置已写入 ${CONFIG_FILE}（共 ${base.tasks.length} 个任务）`);
  console.log('\n下一步：');
  console.log('  1. npm start          # 立即跑一轮（首次会弹浏览器等你扫码登录）');
  console.log('  2. npm run watch      # 挂机持续监控（每轮自动间隔+抖动）');
  console.log('  3. npm run report     # 打开监控看板 data/status.html');
  rl.close();
}

main().catch(e => {
  console.error('向导异常:', e.message);
  process.exitCode = 1;
});
