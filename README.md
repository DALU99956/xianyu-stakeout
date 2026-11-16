<div align="center">

# 🛰️ 闲鱼盯梢 xianyu-stakeout

**让个人卖家的闲置在它上架几分钟内弹到你桌面右下角，贩子靠边站。**

[![Platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-blue)](#)
[![Runtime](https://img.shields.io/badge/runtime-Node.js%20%E2%89%A520.11-green)](#)
[![Engine](https://img.shields.io/badge/engine-Patchright%20%28反检测%29-orange)](https://github.com/Kaliiiiiiiiii-Vinyzu/patchright-nodejs)
[![Tests](https://img.shields.io/badge/tests-25%20passing-brightgreen)](./test)
[![CI](https://github.com/Kaliiiiiiiiii-Vinyzu/patchright-nodejs/actions/workflows/test.yml/badge.svg)](#)
[![License](https://img.shields.io/badge/license-MIT-brightgreen)](./LICENSE)

*这里放项目动图（TODO：录制「扫码登录 → 命中弹窗 → 点击直达商品 → 看板」全过程 GIF）*

</div>

---

## 为什么做它

在闲鱼淘数码的两个真实痛点：

1. **闲鱼没有关键词订阅**。想等一台「Mac mini M6 24G」捡漏，只能一遍遍手动刷新搜索页。
2. **搜索是模糊的，结果是被污染的**。搜"mac mini m6 24g"，推给你一堆 16G；搜到真货，点进去一半是贩子——昵称带"数码""优品"，主页挂着 20 件同类。

市面上的"抢购监控"工具要么只做关键词提醒（等于帮你自动刷新），要么要求常驻服务器、部署门槛极高。**闲鱼盯梢把"监控"做成一个本地进程 + 五级漏斗**，推到你面前的只剩：`价格对 + 规格对 + 不是引流货 + 个人卖家`。

## 架构：它和"自动刷新脚本"的区别

```
┌─────────────────────────────────────────────────────────────┐
│                      Patchright 引擎层                        │
│   launchPersistentContext + channel:chrome/msedge + 有头模式  │
│   （登录态持久化 user-data/，webdriver 指纹已消除）             │
└──────────────────────────┬──────────────────────────────────┘
                           │ 被动监听 page.on('response')
┌──────────────────────────▼──────────────────────────────────┐
│                  三级降级数据提取链（核心壁垒）                  │
│  ① mtop API 网络拦截 —— 纯 JSON 结构化，DOM 改版免疫（最稳定）   │
│  ② DOM 结构化提取 —— 浏览器内 snippet，卡片级精读              │
│  ③ "text|||href" 文本解析 —— 零依赖启发式兜底                  │
│  三级全空 → 自动截图落盘 logs/shots/，等人工排查                 │
└──────────────────────────┬──────────────────────────────────┘
                           │
┌──────────────────────────▼──────────────────────────────────┐
│                          五级漏斗                             │
│  ①关键词搜索 → ②价格区间 → ③规格硬匹配（24G 必含/16G 必排除，   │
│   正则容错"2 4G"拆字）→ ④描述级过滤（优惠券引流/回收商，从 API   │
│   自带的描述文本零成本识别："不需要拍下""非代购""高价回收"等）  │
│   → ⑤卖家背景审查（深挖主页：昵称黑名单 + 在售同类计数，贩子    │
│   无处遁形）                                                  │
└──────────────────────────┬──────────────────────────────────┘
                           │
              ┌────────────┴────────────┐
              ▼                         ▼
    桌面通知（点击直达商品）        静态监控看板 status.html
    Win Toast / macOS / Linux     暗色卡片 · 卖家徽标 · 无需服务
```

**关键设计：①级快路径拦截的是闲鱼底层 mtop 接口返回的纯 JSON**——前端怎么改版、classname 怎么混淆都与我们无关，提取层天然免疫页面改版。②③级只作为降级保险。

## 三分钟上手

> 前置：Node.js ≥ 20.11，本机装有 Chrome 或 Edge（Windows 自带 Edge 即可）

```bash
# 1. 安装（唯一依赖：patchright，反检测版 Playwright）
git clone https://github.com/<you>/xianyu-stakeout.git
cd xianyu-stakeout
npm install

# 2. 生成配置（终端问答，全带默认值，回车即可）
npm run setup

# 3. 跑第一轮（会弹出浏览器 → 用手机闲鱼扫码，登录态持久化，之后免扫码）
npm start

# 4. 挂机监控（每轮 15~30 分钟随机间隔，防风控抖动）
npm run watch
```

每轮扫描结束自动刷新看板：**`data/status.html` 双击即看**，暗色卡片展示商品价格、卖家判定徽标、直达链接。

## 🖱️ 傻瓜式使用（Windows，推荐给不想碰命令行的你）

> **重要：本项目是纯本地运行的自动化工具。配置好之后，它就是电脑后台的一个静默服务——不需要开着 AI 助手、不需要开着编辑器、不需要任何终端窗口。** 关掉一切，它照样在抓。

**最短路径（3 步，前置条件：装过 Node.js ≥ 20）：**

1. **解压**项目到任意文件夹
2. **双击 `setup.bat`** → 终端问答配置监控目标（全程回车可用默认值）
3. **双击 `scripts\start-background.vbs`** → 完事！没有任何黑框框，它已在后台静默运行

**或者：网页控制台（完全零命令行）**

双击 `scripts\start-ui.vbs` → 默认浏览器自动打开 `http://localhost:3000` → 在网页上点点鼠标完成一切：

- **仪表盘**：本轮扫描量 / 本轮命中 / 累计扫描 / 累计命中四张 KPI 卡，一眼看清昨天到今天抓了多少、捡到几个
- **过滤明细**：抓取 → 滤低价 → 滤排除词 → 滤优惠券/回收 → 规格不符（缺必含/命中排除拆分）→ 最终命中，每级实际拦截数
- **风控状态**：健康 / 疑似异常 / 风控拦截三态，依据最近 5 轮空结果、抓取错误数与活动告警自动判定，命中滑块会直接告诉你“去浏览器窗口人工验证”
- **命中商品卡**：标题、价格、**上架时间（30 分钟内标绿）**、想要人数、地区、卖家类型徽标、一键打开商品
- **轮次趋势**：最近 18 轮扫描量柱状图，有命中的轮次柱体变绿并在顶部标出命中数
- **任务管理**：填表单添加任务（关键词/价格/必含词/排除词/独立间隔），卡片式增删改、一键启停单个任务
- **挂机控制**：显眼的「启动挂机 / 停止挂机」大按钮，实时状态徽标
- **实时日志**：页面内直接看最新 40 行日志，每 3 秒自动刷新
- **系统项**：开机自启开关（勾一下即可，不用再跑 bat）、命中记录导出 CSV

关闭网页**不会**停止后台扫描（它是独立进程）；网页上有明确的「停止挂机」按钮。控制台只监听 `127.0.0.1`，不暴露局域网。

**可选加分项：**

| 脚本 | 双击效果 |
|---|---|
| `scripts\install-autostart.bat` | 开机自启（加入 Windows 启动项，开机后自动静默抓） |
| `scripts\uninstall-autostart.bat` | 取消开机自启 |
| `scripts\stop-background.bat` | 停止后台监控 |
| `data\status.html` | 双击查看监控看板（每轮自动刷新） |
| `logs\` | 出问题时翻日志（自动保留最近 7 天） |

> 内置单实例锁：手滑双击两次、或"开机自启 + 手动启动"同时发生，也只会运行一个监控进程，不会双重扫描触发风控。

## 命令一览（进阶用户）

| 命令 | 作用 |
|---|---|
| `npm run setup` | 问答式生成/追加 `config.json` |
| `npm start` | 立即跑一轮（未登录自动弹浏览器等待扫码） |
| `npm run watch` | 进程内定时循环监控（跨平台，无需系统计划任务） |
| `npm run report` | 手动刷新看板 |
| `npm run smoke` | 引擎冒烟测试（排查"抓不到"时先用这个） |
| `npm run ui` | 启动本地网页控制台（等价于双击 `scripts\start-ui.vbs`） |
| `npm test` | 单元测试（25 个用例：规格匹配边界 / 提取层解析），CI 每次 push 自动跑 |
| `node bin/cli.js <cmd>` | 等价的统一 CLI 入口 |

## 配置速查（config.json）

| 字段 | 说明 |
|---|---|
| `tasks[].keywords` | 搜索关键词（多个词会合并扫描，商品分流到各任务） |
| `tasks[].minPrice / maxPrice` | 价格区间 |
| `tasks[].mustInclude` | 规格必含词（如 `["24G","24GB","24+256"]`） |
| `tasks[].mustExclude` | 规格必排除词（如 `["16G","16+256"]`），优先级高于必含 |
| `tasks[].pages` | 每轮扫描页数（风控上限 3 页） |
| `global.intervalMinutes / minIntervalMinutes` | 轮次间隔上下限（随机抖动） |
| `tasks[].intervalMinutes` | 任务级独立间隔（优先于全局；如"热点目标 15 分钟、长尾目标 60 分钟"） |
| `global.excludeKeywords` | 全局排除词（默认滤"租赁/起拍"等） |
| `global.fakeGoodsBlacklist` | 🚫 描述级黑名单：命中商品描述即拦（默认含"不需要拍下/非代购/优惠券/高价回收"等 21 词），可在网页控制台自由增删 |
| `sellerCheck.nicknameBlacklist` | 卖家昵称黑名单（命中即判商家） |
| `sellerCheck.maxSameItemCount` | 卖家主页同类在售超过此数 → 判贩子 |
| `engine.headless` | 默认 `false`（有头，反检测最佳实践） |

## 目录结构

```
src/
├── core/        monitor.js 主流程 · filters 规格匹配 · dedupe 去重 · logger
├── engines/     base.js 引擎契约 · playwright.js 默认引擎 · (ego.js 可选，仅 WorkBuddy 运行时)
├── extract/     api-extract.js mtop深度扫描 · snippets.js 浏览器内脚本 · snapshot-parser.js 兜底
├── notify/      index.js 平台分发 · windows(Toast) · macos(osascript) · linux(notify-send)
├── scheduler.js 进程内调度循环
├── ui-server.js 本地网页控制台（零依赖）
├── setup-wizard.js  配置向导
└── report.js    看板生成
templates/status.html  看板模板
bin/cli.js             统一命令入口
scripts/smoke-test.js  冒烟诊断
data/                  seen.json 去重档案 + status.html 看板（gitignore）
logs/                  按日日志 + 异常截图（gitignore）
legacy/                **旧版基于 ego-browser 的实现，已废弃**，仅作回滚/查阅参考，不参与运行
```

## 风控与使用须知

### 内置防御体系（v1.1）

| 机制 | 行为 | 配置项 |
|---|---|---|
| **节奏随机化** | 页间 2~4 秒、关键词间 5~9 秒、轮次间隔 ±15% 抖动 | `global.randomDelayMs` / `keywordDelayMs` / `intervalJitter` |
| **验证码熔断** | 每页导航后检测滑块/验证容器与强提示语；命中即**暂停 2 小时**，写告警到看板与桌面通知，到点自动恢复 | `risk.captchaCooldownMinutes` |
| **失败退避** | 连续 3 轮 0 命中或报错 → 该任务间隔翻倍（上限 4 小时），成功一次立即复位；计数持久化，重启不丢 | `risk.backoffThreshold` / `backoffMaxMinutes` |
| **指纹一致性** | 首选真 Chrome，`locale`/`timezoneId` 固定不随机（轮次间指纹跳变本身就是异常信号） | `engine.channel` / `locale` / `timezoneId` |

**熔断期间绝不尝试自动过验证**——自动解题是账号被重点标记最快的方式。系统只做三件事：停止访问、告警、等待人工。

风控状态同时显示在两处：本地控制台的风控卡（正常 / 警告 / 熔断倒计时）、看板顶部状态条。

### 使用纪律

- **节奏克制**：默认 15~30 分钟一轮、每关键词最多 3 页——这是防封号的第一道防线，请勿调激进；
- **登录**：首次 `npm start` 弹出浏览器扫码，登录态持久化；若失效会自动弹窗等待重扫；
- **滑块**：触发后自动熔断 2 小时并告警，人工处理完可等待自动恢复；
- **合规**：本项目仅供个人学习研究、监控**自己感兴趣**的闲置商品，不得用于商用抓取或干扰平台正常运行，使用产生的账号风险自负。

## Roadmap

- [x] v1.0 独立开源版：Patchright 引擎 + 三级提取 + 四级漏斗 + 看板 + 跨平台通知
- [ ] v1.1 SQLite 存储 + 本地 Web 服务，看板升级为动态 SPA
- [ ] v1.2 钉钉/飞书/Server酱 等推送渠道
- [ ] v2.0 AI 赋能：LLM 读取商品图与描述判断成色、生成砍价话术

## FAQ

**Q: 抓不到数据？** 先跑 `npm run smoke`——它会把 mtop 拦截数、每级提取命中数和页面截图打给你看，90% 的问题是未登录（搜索结果接口不下发商品）。

**Q: 为什么必须默认有头浏览器？** Patchright 官方最佳实践：headless 指纹更易暴露。确实需要无窗口运行时改 `engine.headless: true`，但风控风险自负。

**Q: Windows 弹窗点击能直达商品吗？** 能。Toast 用 `activationType=protocol` 点击后默认浏览器直接打开商品页；macOS/Linux 通知内含链接文本。

## License

[MIT](./LICENSE)
