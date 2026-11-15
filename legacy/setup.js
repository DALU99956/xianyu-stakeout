#!/usr/bin/env node
'use strict';
/**
 * setup.js —— 交互式配置向导（零依赖，Node 内置模块）
 *
 * 运行：node setup.js
 * 功能：问答式生成/修改 config.json 的监控任务，支持多任务并存。
 * 铁律：已有任务只做「修改/暂停/删除（需二次确认）」，新增一律追加，绝不静默替换。
 * 每次保存前自动备份 config.json.bak。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const CFG_PATH = path.join(ROOT, 'config.json');

// ---------- 自实现行读取（不用 readline.question：Windows 管道下它会挂起） ----------
class LineSource {
  constructor() {
    this.queue = [];
    this.waiter = null;
    this.done = false;
    let rest = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', d => {
      rest += d;
      let i;
      while ((i = rest.indexOf('\n')) >= 0) {
        const line = rest.slice(0, i).replace(/\r$/, '');
        rest = rest.slice(i + 1);
        this.queue.push(line);
        if (this.waiter) { const w = this.waiter; this.waiter = null; w(this.queue.shift()); }
      }
    });
    process.stdin.on('end', () => {
      this.done = true;
      if (this.waiter) { const w = this.waiter; this.waiter = null; w(this.queue.shift() ?? ''); }
    });
  }
  next() {
    if (this.queue.length) return Promise.resolve(this.queue.shift());
    if (this.done) return Promise.resolve('');
    return new Promise(r => { this.waiter = r; });
  }
}
const lineSource = new LineSource();
const ask = prompt => { process.stdout.write(prompt); return lineSource.next(); };

const DEFAULT_CONFIG = {
  global: {
    intervalMinutes: 30,
    minIntervalMinutes: 15,
    randomDelayMs: [1000, 3000],
    maxPages: 3,
    toastOnError: true,
    pageSettleMs: 2500,
    minPrice: 10,
    excludeKeywords: ['租赁', '出租', '租借', '起拍', '租用'],
  },
  site: {
    homeUrl: 'https://www.goofish.com',
    searchUrlTemplate: 'https://www.goofish.com/search?q={keyword}&page={page}',
    itemUrlTemplate: 'https://www.goofish.com/item?id={itemId}',
  },
  extract: {},
  login: {},
  risk: { sliderHints: ['滑块', '拖动滑块', '安全验证', '验证码'], zeroItemsThreshold: 2 },
  notify: { usePowerShellToast: true, fallbackMsgExe: false },
  sellerCheck: {
    enabled: true,
    nicknameBlacklist: ['店', '电脑', '数码', '专业', '科技', '工作室', '批发', '严选', '优品', '回收', '官方', '自营'],
    maxSameItemCount: 3,
    maxSellerCheckPerRound: 5,
    checkDelayMs: [2000, 5000],
    sellerLinkRegex: 'personal|shop|user',
    onCheckFail: 'notify',
  },
  tasks: [],
};

const RAM_SIZES = ['8G', '12G', '16G', '24G', '32G'];
const DISK_SIZES = ['256', '512', '1T'];


// ---------- 工具函数 ----------
function loadConfig() {
  try {
    const raw = JSON.parse(fs.readFileSync(CFG_PATH, 'utf8'));
    // 浅合并默认值，保留用户已有字段
    return { ...structuredClone(DEFAULT_CONFIG), ...raw, global: { ...DEFAULT_CONFIG.global, ...(raw.global || {}) } };
  } catch (_) {
    console.log('（未找到 config.json，将使用默认模板创建）\n');
    return structuredClone(DEFAULT_CONFIG);
  }
}

function saveConfig(cfg) {
  if (fs.existsSync(CFG_PATH)) {
    fs.copyFileSync(CFG_PATH, CFG_PATH + '.bak'); // 保存前自动备份
  }
  fs.writeFileSync(CFG_PATH, JSON.stringify(cfg, null, 2), 'utf8');
  console.log(`✔ 已保存 config.json（旧版备份在 config.json.bak）\n`);
}

function askNumber(prompt, { fallback = null, min = 0 } = {}) {
  return (async () => {
    for (;;) {
      const raw = (await ask(prompt)).trim();
      if (!raw && fallback !== null) return fallback;
      const n = Number(raw.replace(/[^0-9.]/g, ''));
      if (Number.isFinite(n) && n >= min) return n;
      console.log('  请输入有效数字');
    }
  })();
}

async function askYesNo(prompt, defaultYes = true) {
  const raw = (await ask(`${prompt}${defaultYes ? ' (Y/n)' : ' (y/N)'}: `)).trim().toLowerCase();
  if (!raw) return defaultYes;
  return raw === 'y' || raw === 'yes' || raw === '是';
}

/** 按内存规格生成 mustInclude / mustExclude（边界安全的完整组合词） */
function buildSpec(size, disk) {
  const n = size.replace(/G$/i, '');
  const include = [size, `${size}B`];
  if (disk) include.push(`${n}+${disk}`, `${n}G${disk}`);
  const exclude = [];
  for (const other of RAM_SIZES) {
    if (other.toUpperCase() === size.toUpperCase()) continue;
    const on = other.replace(/G$/i, '');
    exclude.push(other, `${other}B`, `${on}+256`, `${on}+512`, `${on}+1T`);
  }
  return { mustInclude: include, mustExclude: exclude };
}

// ---------- 任务问答 ----------
async function taskWizard(cfg) {
  console.log('\n─── 新增监控任务 ───');
  const keyword = (await ask('1/6 盯什么？（搜索关键词，如 mac mini m6）: ')).trim();
  if (!keyword) { console.log('✘ 关键词不能为空，已取消'); return; }

  const label = (await ask(`2/6 任务显示名（弹窗标题用，回车默认「${keyword}」）: `)).trim() || keyword;

  console.log('3/6 预算：');
  const maxPrice = await askNumber('    预算上限（元，必填）: ', { min: 1 });
  const minRaw = (await ask('    预算下限（元，回车=不设下限）: ')).trim();
  const minPrice = minRaw ? Number(minRaw.replace(/[^0-9.]/g, '')) || null : null;

  console.log('4/6 规格硬匹配（过滤模糊搜索的利器）：');
  console.log('    1) 不限规格，标题含关键词即可');
  console.log('    2) 按内存规格精确匹配（如只要 16G，排除 8G/24G/32G）');
  const specChoice = (await ask('    选择 [1/2]（回车=1）: ')).trim() || '1';
  let spec = {};
  if (specChoice === '2') {
    console.log(`    可选内存规格: ${RAM_SIZES.join(' / ')}（也可输入自定义，如 48G）`);
    const size = (await ask('    必须是哪个内存规格？: ').then(s => s.trim().toUpperCase()));
    const sizeFinal = /^\d+G$/.test(size) ? size : `${size.replace(/G$/i, '')}G`;
    const wantDisk = await askYesNo('    还要锁定硬盘容量吗（如 24G+256 只认 256）？', false);
    let disk = null;
    if (wantDisk) {
      console.log(`    可选硬盘: ${DISK_SIZES.join(' / ')}（也可输入自定义数字）`);
      disk = (await ask('    硬盘容量: ').then(s => s.trim()));
    }
    spec = buildSpec(sizeFinal, disk);
    console.log(`    → 必含词: ${spec.mustInclude.join(' / ')}`);
    console.log(`    → 排除词: ${spec.mustExclude.join(' / ')}`);
  }

  const pages = await askNumber('5/6 每轮扫几页（1-3，回车=3）: ', { fallback: 3, min: 1 });
  const notifyDesktop = await askYesNo('6/6 命中后弹桌面通知？', true);

  // 同关键词去重提示
  const dup = cfg.tasks.find(t => (t.keywords || []).includes(keyword));
  if (dup) {
    console.log(`ℹ 已有任务「${dup.label || dup.id}」使用相同关键词，将共享同一次扫描（不会重复访问，放心加）`);
  }

  const id = 'task-' + String(cfg.tasks.length + 1).padStart(2, '0') + '-' + Date.now().toString(36).slice(-4);
  cfg.tasks.push({
    id,
    type: 'keyword',
    label,
    enabled: true,
    keywords: [keyword],
    ...(minPrice ? { minPrice } : {}),
    maxPrice,
    ...(spec.mustInclude ? { mustInclude: spec.mustInclude } : {}),
    ...(spec.mustExclude ? { mustExclude: spec.mustExclude } : {}),
    pages: Math.min(pages, 3),
    notifyDesktop,
  });
  saveConfig(cfg);
}

async function manageTasks(cfg) {
  const tasks = cfg.tasks;
  if (!tasks.length) { console.log('（还没有任务，先新增一个）'); return; }
  console.log('\n─── 当前任务 ───');
  tasks.forEach((t, i) => {
    const spec = t.mustInclude ? `，规格必含 ${t.mustInclude.join('/')}` : '';
    const range = `${t.minPrice ?? '不限'}~${t.maxPrice ?? '不限'}`;
    console.log(`  [${i + 1}] ${t.enabled ? '●' : '○'} ${t.label || t.id} | 关键词: ${t.keywords.join('+')} | ¥${range}${spec} | ${t.enabled ? '运行中' : '已暂停'}`);
  });
  const pick = await askNumber('输入要操作的序号（回车返回）: ', { fallback: 0 });
  if (!pick || pick > tasks.length) return;
  const t = tasks[pick - 1];
  console.log(`\n任务 ${t.label || t.id}：`);
  console.log('  1) 暂停 / 恢复');
  console.log('  2) 改价格区间');
  console.log('  3) 删除（需二次确认）');
  const op = (await ask('选择操作（回车返回）: ')).trim();
  if (op === '1') {
    t.enabled = !t.enabled;
    console.log(`✔ 已${t.enabled ? '恢复' : '暂停'}「${t.label || t.id}」`);
    saveConfig(cfg);
  } else if (op === '2') {
    const minRaw = (await ask(`新下限（回车=保持 ${t.minPrice ?? '不限'}）: `)).trim();
    if (minRaw) t.minPrice = Number(minRaw.replace(/[^0-9.]/g, '')) || undefined;
    const maxRaw = (await ask(`新上限（回车=保持 ${t.maxPrice ?? '不限'}）: `)).trim();
    if (maxRaw) t.maxPrice = Number(maxRaw.replace(/[^0-9.]/g, '')) || t.maxPrice;
    saveConfig(cfg);
  } else if (op === '3') {
    if (await askYesNo(`⚠ 确认删除任务「${t.label || t.id}」？`, false)) {
      if (await askYesNo('再次确认：真的删除？', false)) {
        cfg.tasks.splice(pick - 1, 1);
        console.log('✔ 已删除');
        saveConfig(cfg);
      }
    }
  }
}

function printScheduleGuide(cfg) {
  const interval = cfg.global.intervalMinutes || 30;
  const root = JSON.stringify(ROOT);
  console.log('\n─── 计划任务注册（复制到你自己的终端执行）───');
  const p = process.platform;
  if (p === 'win32') {
    console.log(`schtasks /Create /TN "XianyuStakeout" /SC MINUTE /MO ${interval} /TR "powershell.exe -NoProfile -ExecutionPolicy Bypass -File ${root.replace(/"/g, '')}\\run.ps1" /F`);
    console.log('（任务属性保持默认「只在用户登录时运行」即可）');
  } else {
    console.log(`crontab -e  然后加入：`);
    console.log(`*/${interval} * * * * cd ${ROOT} && ./run.sh >> logs/cron.log 2>&1`);
  }
  console.log(`\n风控红线：间隔最低 ${cfg.global.minIntervalMinutes || 15} 分钟，不要更频繁。\n`);
}

// ---------- 主菜单 ----------
async function main() {
  console.log('===============================================');
  console.log('   闲鱼盯梢 · 交互式配置向导（node setup.js）');
  console.log('===============================================');
  const cfg = loadConfig();
  console.log(`当前任务数: ${cfg.tasks.length}\n`);

  for (;;) {
    console.log('─────────────────────────────');
    console.log(' 1) 新增监控任务');
    console.log(' 2) 管理/暂停/删除任务');
    console.log(' 3) 查看完整配置');
    console.log(' 4) 计划任务注册指引');
    console.log(' 5) 退出');
    const choice = (await ask('选择: ')).trim();
    if (choice === '1') await taskWizard(cfg);
    else if (choice === '2') await manageTasks(cfg);
    else if (choice === '3') console.log(JSON.stringify(cfg, null, 2));
    else if (choice === '4') printScheduleGuide(cfg);
    else if (choice === '5') break;
  }
  console.log('再见！下一步：node probe-runtime.js 校准 → 扫码登录 → 注册计划任务（见 README）');
}

main().catch(e => { console.error('向导异常:', e); process.exit(1); });
