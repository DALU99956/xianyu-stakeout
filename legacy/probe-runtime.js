'use strict';
/**
 * probe-runtime.js —— ego 运行时冒烟校准（手动运行一次）
 *
 * 验证真实链路：TaskSpace 创建/复用 → page.goto → page.snapshot(语义快照) →
 * page.evaluate(DOM 提取) → 输出能力清单。全部通过说明抓取链路就绪。
 * 运行：run.ps1 -Probe  或  bash run.sh --probe
 */

import fs from 'node:fs';
import path from 'node:path';
import { EgoAdapter, SPACE_NAME } from './ego-adapter.js';

const ROOT = import.meta.dirname || path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const cfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));

async function main() {
  const adapter = new EgoAdapter(cfg, { i: console.log, w: console.warn, e: console.error });
  await adapter.openSpace();

  const probeUrl = 'https://example.com';
  await adapter.goto(probeUrl);
  const snap = await adapter.snapshotText();
  const dom = await adapter.domSnapshot();
  const url = await adapter.page.url();
  const title = await adapter.page.title();

  const report = {
    timestamp: new Date().toISOString(),
    spaceId: adapter.task.spaceId,
    spaceName: SPACE_NAME,
    pageLabel: adapter.page.label,
    probeUrl,
    resolvedUrl: url,
    pageTitle: title,
    snapshotChars: snap.text.length,
    snapshotHead: snap.text.slice(0, 300),
    domFallbackChars: dom.text.length,
    verdict: title.includes('Example') ? 'PASS: 抓取链路全部就绪' : 'CHECK: 页面标题与预期不符，请人工查看 ego lite',
  };
  console.log('===== ego 冒烟校准报告 =====');
  console.log(JSON.stringify(report, null, 2));
  fs.writeFileSync(path.join(ROOT, 'probe-report.json'), JSON.stringify(report, null, 2), 'utf8');
  console.log('已写入 probe-report.json');
}

main().catch(e => {
  console.error('[probe] 失败:', e && (e.stack || e.message || e));
  process.exitCode = 1;
});
