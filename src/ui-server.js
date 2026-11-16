'use strict';
/**
 * src/ui-server.js —— 本地网页控制台（Node 原生 http，零第三方依赖）
 *
 * 设计要点：
 * - 只监听 127.0.0.1，不暴露局域网；
 * - 监控进程管理：spawn detached 子进程跑 scheduler，本服务退出不影响监控；
 * - 运行状态判定复用 scheduler 的单实例锁（data/watch.lock PID 存活检测）；
 * - 端口被占：若占用者就是本控制台（探测 /api/status 标记）→ 提示已运行后退出；
 *   否则自动尝试 +1 端口（最多到 +9）；
 * - 保存配置采用"默认值合并 + 原子写"，前端漏传字段不会弄坏 config.json。
 *
 * 运行：npm run ui（或双击 scripts/start-ui.vbs）
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const HOST = '127.0.0.1';
const BASE_PORT = parseInt(process.env.UI_PORT || '3000', 10);
const CONFIG_FILE = path.join(ROOT, 'config.json');
const LOCK_FILE = path.join(ROOT, 'data', 'watch.lock');
const LOG_DIR = path.join(ROOT, 'logs');
const DASHBOARD_FILE = path.join(ROOT, 'data', 'status.html');
const UI_TEMPLATE = path.join(ROOT, 'templates', 'ui.html');

/* ============ 配置读写（默认值合并 + 原子写） ============ */

const DEFAULTS = {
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

function readConfig() {
  const cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  // 深合并默认值（tasks 不合并，完全以文件为准）
  return {
    ...DEFAULTS, ...cfg,
    engine: { ...DEFAULTS.engine, ...(cfg.engine || {}) },
    global: { ...DEFAULTS.global, ...(cfg.global || {}) },
    sellerCheck: { ...DEFAULTS.sellerCheck, ...(cfg.sellerCheck || {}) },
    extract: { ...DEFAULTS.extract, ...(cfg.extract || {}), api: { ...DEFAULTS.extract.api, ...((cfg.extract || {}).api || {}) } },
    login: { ...DEFAULTS.login, ...(cfg.login || {}) },
    risk: { ...DEFAULTS.risk, ...(cfg.risk || {}) },
    notify: { ...DEFAULTS.notify, ...(cfg.notify || {}) },
    tasks: Array.isArray(cfg.tasks) ? cfg.tasks : [],
  };
}

function atomicWrite(file, text) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, text, 'utf8');
  JSON.parse(fs.readFileSync(tmp, 'utf8')); // 写后自校验
  fs.renameSync(tmp, file);
}

/** 校验并规范化前端提交的配置（容忍缺字段，绝不允许写坏 config.json） */
function normalizeConfig(input) {
  if (!input || typeof input !== 'object' || !Array.isArray(input.tasks)) {
    throw new Error('配置格式不正确（缺少 tasks 数组）');
  }
  const cfg = readConfig(); // 以磁盘上的为基底，只覆盖 UI 管理的字段
  const g = input.global || {};
  cfg.global.intervalMinutes = clampInt(g.intervalMinutes, 5, 720, cfg.global.intervalMinutes);
  cfg.global.minIntervalMinutes = clampInt(g.minIntervalMinutes, 1, 720, cfg.global.minIntervalMinutes);
  cfg.global.minPrice = clampInt(g.minPrice, 0, 1000000, cfg.global.minPrice);
  if (Array.isArray(g.excludeKeywords)) cfg.global.excludeKeywords = g.excludeKeywords.map(String).filter(Boolean);
  if (Array.isArray(g.fakeGoodsBlacklist)) cfg.global.fakeGoodsBlacklist = g.fakeGoodsBlacklist.map(String).filter(Boolean);
  if (input.sellerCheck && typeof input.sellerCheck.enabled === 'boolean') {
    cfg.sellerCheck.enabled = input.sellerCheck.enabled;
  }

  const now = Date.now().toString(36);
  cfg.tasks = input.tasks.map((t, i) => {
    const keywords = (Array.isArray(t.keywords) ? t.keywords : String(t.keywords || '').split(','))
      .map(s => String(s).trim()).filter(Boolean);
    if (!t.label || !keywords.length) throw new Error(`第 ${i + 1} 个任务缺少任务名或关键词`);
    return {
      id: String(t.id || `task-${i + 1}-${now}`),
      type: 'keyword',
      label: String(t.label).slice(0, 40),
      enabled: t.enabled !== false,
      keywords,
      ...(numOrNull(t.minPrice) != null ? { minPrice: numOrNull(t.minPrice) } : {}),
      ...(numOrNull(t.maxPrice) != null ? { maxPrice: numOrNull(t.maxPrice) } : {}),
      ...(arrOfWords(t.mustInclude).length ? { mustInclude: arrOfWords(t.mustInclude) } : {}),
      ...(arrOfWords(t.mustExclude).length ? { mustExclude: arrOfWords(t.mustExclude) } : {}),
      pages: clampInt(t.pages, 1, 3, 3),
      ...(numOrNull(t.intervalMinutes) != null ? { intervalMinutes: clampInt(t.intervalMinutes, 1, 1440, 30) } : {}),
      notifyDesktop: t.notifyDesktop !== false,
    };
  });
  return cfg;
}

const clampInt = (v, lo, hi, def) => {
  const n = parseInt(v, 10);
  if (!Number.isFinite(n)) return def;
  return Math.min(hi, Math.max(lo, n));
};
const numOrNull = v => {
  if (v === '' || v === null || v === undefined) return null;
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : null;
};
const arrOfWords = v => (Array.isArray(v) ? v : String(v || '').split(/[,，;；\s]+/)).map(s => String(s).trim()).filter(Boolean);

/* ============ 监控进程管理（锁 = 真相源） ============ */

function monitorState() {
  let pid = NaN;
  try { pid = parseInt(fs.readFileSync(LOCK_FILE, 'utf8').trim(), 10); } catch (_) {}
  if (!Number.isInteger(pid) || pid <= 0) return { running: false };
  try { process.kill(pid, 0); return { running: true, pid }; }
  catch (_) { return { running: false, stale: true }; }
}

function startMonitor() {
  const st = monitorState();
  if (st.running) return { ok: false, msg: `监控已在运行（PID ${st.pid}），无需重复启动` };
  try { fs.rmSync(LOCK_FILE, { force: true }); } catch (_) {} // 清陈旧锁
  if (!fs.existsSync(CONFIG_FILE)) return { ok: false, msg: '还没有配置文件，请先在页面下方添加任务并保存' };
  const cfg = readConfig();
  if (!cfg.tasks.some(t => t.enabled)) return { ok: false, msg: '没有启用中的任务，请先添加任务并保存' };

  const child = spawn(process.execPath, ['bin/cli.js', 'watch'], {
    cwd: ROOT, detached: true, stdio: 'ignore', windowsHide: true,
  });
  child.unref(); // 本服务退出不影响监控进程
  return { ok: true, pid: child.pid, msg: '监控已启动（首次启动会弹出浏览器，若提示登录请扫码）' };
}

async function stopMonitor() {
  const st = monitorState();
  if (!st.running) {
    try { fs.rmSync(LOCK_FILE, { force: true }); } catch (_) {}
    return { ok: false, msg: '监控未在运行' };
  }
  try { process.kill(st.pid, 'SIGTERM'); } catch (_) {}
  // 等 PID 消失（最多 2 秒），然后清锁
  for (let i = 0; i < 8; i++) {
    await new Promise(r => setTimeout(r, 250));
    try { process.kill(st.pid, 0); } catch (_) { break; }
  }
  try { fs.rmSync(LOCK_FILE, { force: true }); } catch (_) {}
  const gone = !(() => { try { process.kill(st.pid, 0); return true; } catch (_) { return false; } })();
  return gone
    ? { ok: true, msg: `监控已停止（PID ${st.pid}）` }
    : { ok: false, msg: `停止信号已发送但进程 ${st.pid} 仍在，请在任务管理器手动结束` };
}

/* ============ 日志尾部 ============ */

function tailLog(n = 40) {
  let files = [];
  try { files = fs.readdirSync(LOG_DIR).filter(f => /^\d{4}-\d{2}-\d{2}\.log/.test(f)).sort(); } catch (_) {}
  if (!files.length) return { file: '（暂无日志）', lines: [] };
  const file = files[files.length - 1];
  const full = path.join(LOG_DIR, file);
  let size = 0;
  try { size = fs.statSync(full).size; } catch (_) { return { file, lines: [] }; }
  const len = Math.min(size, 16 * 1024); // 只读尾部 16KB
  const buf = Buffer.alloc(len);
  const fd = fs.openSync(full, 'r');
  try { fs.readSync(fd, buf, 0, len, size - len); } finally { fs.closeSync(fd); }
  const lines = buf.toString('utf8').split('\n').filter(Boolean).slice(-n);
  return { file, lines };
}

/* ============ HTTP 路由 ============ */

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function sendFile(res, file, type) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    res.writeHead(200, { 'Content-Type': `${type}; charset=utf-8`, 'Cache-Control': 'no-store' });
    res.end(text);
  } catch (_) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404');
  }
}

function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > limit) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function handler(req, res) {
  const u = new URL(req.url, `http://${HOST}`);
  const p = u.pathname;
  try {
    if (req.method === 'GET' && p === '/') return sendFile(res, UI_TEMPLATE, 'text/html');
    if (req.method === 'GET' && p === '/dashboard') {
      if (!fs.existsSync(DASHBOARD_FILE)) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end('<!DOCTYPE html><html lang="zh-CN"><meta charset="utf-8"><body style="background:#0b0f14;color:#94a3b8;font-family:sans-serif;display:grid;place-items:center;height:100vh"><div>看板还没有生成——先点「启动挂机」跑一轮扫描。</div></body></html>');
      }
      return sendFile(res, DASHBOARD_FILE, 'text/html');
    }

    if (req.method === 'GET' && p === '/api/status') {
      const cfg = readConfig();
      const st = monitorState();
      return sendJson(res, 200, {
        app: 'xianyu-stakeout-ui',
        ...st,
        taskCount: cfg.tasks.filter(t => t.enabled).length,
        taskTotal: cfg.tasks.length,
        dashboardReady: fs.existsSync(DASHBOARD_FILE),
        log: tailLog(),
      });
    }

    if (req.method === 'GET' && p === '/api/config') return sendJson(res, 200, readConfig());

    if (req.method === 'POST' && p === '/api/config') {
      const body = JSON.parse((await readBody(req)) || '{}');
      const cfg = normalizeConfig(body);
      atomicWrite(CONFIG_FILE, JSON.stringify(cfg, null, 2));
      const st = monitorState();
      return sendJson(res, 200, {
        ok: true, msg: '配置已保存',
        warn: st.running ? '监控正在运行：正在跑的这轮仍用旧配置，请点「停止挂机」再「启动挂机」以应用新配置' : null,
      });
    }

    if (req.method === 'POST' && p === '/api/start') return sendJson(res, 200, startMonitor());
    if (req.method === 'POST' && p === '/api/stop') return sendJson(res, 200, await stopMonitor());

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404');
  } catch (e) {
    sendJson(res, 400, { ok: false, msg: String(e.message || e) });
  }
}

/* ============ 启动（端口占用自愈） ============ */

function tryListen(port, left) {
  const server = http.createServer(handler);
  server.on('error', err => {
    if (err.code !== 'EADDRINUSE') { console.error('[ui] fatal:', err.message); process.exit(1); }
    // 端口被占：先探测是不是本控制台自己
    const probe = http.get({ host: HOST, port, path: '/api/status', timeout: 1500 }, res => {
      let d = '';
      res.on('data', c => (d += c));
      res.on('end', () => {
        if (res.statusCode === 200 && d.includes('"app":"xianyu-stakeout-ui"')) {
          console.log(`[ui] 控制台已在运行：http://${HOST}:${port} （本进程退出，浏览器请直接打开该地址）`);
          process.exit(0);
        }
        retry(port);
      });
    });
    probe.on('error', () => retry(port));
    function retry() {
      if (left <= 0) { console.error(`[ui] 端口 ${BASE_PORT}~${port} 均不可用，退出`); process.exit(1); }
      console.log(`[ui] 端口 ${port} 被其他程序占用，尝试 ${port + 1}`);
      tryListen(port + 1, left - 1);
    }
  });
  server.listen(port, HOST, () => {
    console.log(`[ui] 闲鱼盯梢控制台已就绪: http://${HOST}:${port}`);
  });
}

tryListen(BASE_PORT, 9);
