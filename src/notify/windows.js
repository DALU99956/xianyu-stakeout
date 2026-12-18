'use strict';
/**
 * notify/windows.js —— 零依赖 Windows Toast（PowerShell 5.1 内置 WinRT）
 *
 * 2026-11-23 审查 P1-6 修复：
 * - 注入值先做 PowerShell 转义（$ 与反引号在可展开 here-string @"..."@ 中会被
 *   当变量展开，闲鱼 URL/标题含 $ 时 launch 属性静默损坏）再 xmlEscape；
 * - 成功判定改用 try/catch + $ErrorActionPreference='Stop'：原先 SilentlyContinue
 *   下 WinRT 调用失败（系统策略禁用/Focus Assist）$? 仍为 true → 假阳性 ok:true。
 */

import { execFile } from 'node:child_process';

function xmlEscape(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** PowerShell 可展开 here-string 内的注入防护：$ 与反引号转义（先于 xmlEscape 执行） */
function psEscape(s) {
  return String(s || '').replace(/`/g, '``').replace(/\$/g, '`$');
}

function buildToastScript(title, bodyLines, launchUrl) {
  const lines = bodyLines.slice(0, 4).map(l => xmlEscape(psEscape(l)));
  const body = lines.join('\n') || '（无内容）';
  const titleSafe = xmlEscape(psEscape(title));
  const launchAttr = launchUrl ? ` launch="${xmlEscape(psEscape(launchUrl))}" activationType="protocol"` : '';
  return `
$ErrorActionPreference = 'Stop'
try {
  [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
  [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null
  $xml = @"
<toast scenario="reminder"${launchAttr}>
  <visual>
    <binding template="ToastGeneric">
      <text>${titleSafe}</text>
      <text>${body}</text>
    </binding>
  </visual>
  <audio src="ms-winsoundevent:Notification.Default"/>
</toast>
"@
  $doc = New-Object Windows.Data.Xml.Dom.XmlDocument
  $doc.LoadXml($xml)
  $toast = New-Object Windows.UI.Notifications.ToastNotification($doc)
  $appId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'
  [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show($toast)
  exit 0
} catch {
  Write-Error $_
  exit 1
}
`.trim();
}

function toast(title, bodyLines, cfg, launchUrl) {
  cfg = cfg || {};
  const titleSafe = String(title || '闲鱼盯梢');
  const lines = Array.isArray(bodyLines) ? bodyLines.map(String) : [String(bodyLines || '')];

  if (cfg.usePowerShellToast === false) {
    return Promise.resolve({ ok: false, via: 'disabled', error: 'usePowerShellToast=false' });
  }

  return new Promise(resolve => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', buildToastScript(titleSafe, lines, launchUrl)],
      { timeout: 15000, windowsHide: true },
      (err, stdout, stderr) => {
        // exit 0 = toast 真实弹出；非零 = WinRT 调用/解析失败（catch 分支显式 exit 1）
        if (!err) return resolve({ ok: true, via: 'powershell-toast' });
        if (cfg.fallbackMsgExe) {
          execFile('msg.exe', [process.env.SESSIONNAME || '*', `${titleSafe} ${lines.join(' | ')}`],
            { timeout: 10000, windowsHide: true }, err2 => {
              resolve({ ok: !err2, via: 'msg.exe', error: err2 ? String(err2.message) : undefined });
            });
          return;
        }
        resolve({ ok: false, via: 'none', error: String((err && err.message) || stderr || 'toast failed') });
      }
    );
  });
}

export { toast };
