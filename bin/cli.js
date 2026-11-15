#!/usr/bin/env node
'use strict';
/**
 * bin/cli.js —— 统一命令入口
 *
 *   node bin/cli.js setup    终端问答生成 config.json
 *   node bin/cli.js start    立即跑一轮监控（未登录会弹浏览器等你扫码）
 *   node bin/cli.js watch    挂机持续监控（每轮间隔+抖动）
 *   node bin/cli.js report   手动刷新看板 data/status.html
 *   node bin/cli.js smoke    引擎冒烟测试（诊断用）
 *
 * 也可通过 npm scripts 使用：npm run setup / start / watch / report / smoke
 */

const cmd = (process.argv[2] || '').toLowerCase();

const HELP = `
  闲鱼盯梢 xianyu-stakeout —— 让个人卖家的闲置第一时间弹到你桌面

  用法：node bin/cli.js <命令>

    setup    终端问答生成配置（第一次从这里开始）
    start    立即跑一轮监控（首次运行会弹浏览器扫码登录）
    watch    挂机持续监控（每轮间隔随机抖动，Ctrl+C 退出）
    report   手动刷新监控看板（data/status.html）
    smoke    引擎冒烟测试（排查"抓不到"时用）

  提示：也可以用 npm run setup / start / watch / report / smoke
`;

async function main() {
  switch (cmd) {
    case 'setup':
      await import('../src/setup-wizard.js');
      break;
    case 'start': {
      const { runOnce } = await import('../src/core/monitor.js');
      const stats = await runOnce();
      if (stats) process.exitCode = 0;
      break;
    }
    case 'watch':
      await import('../src/scheduler.js');
      break;
    case 'report': {
      const { generateReportStandalone } = await import('../src/report.js');
      const file = await generateReportStandalone();
      console.log(`看板已生成: ${file}`);
      break;
    }
    case 'smoke':
      await import('../scripts/smoke-test.js');
      break;
    default:
      console.log(HELP);
      if (cmd && cmd !== 'help' && cmd !== '-h' && cmd !== '--help') process.exitCode = 1;
  }
}

main().catch(e => {
  console.error('命令执行失败:', (e && e.message) || e);
  process.exitCode = 1;
});
