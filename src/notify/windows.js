'use strict';
/**
 * notify/windows.js —— 零依赖 Windows Toast（原 notify/desktop.js 原样迁移）
 * PowerShell 5.1 内置 WinRT Toast API，弹窗右下角，点击可直达商品页。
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

function buildToastScript(title, bodyLines, launchUrl) {
  const lines = bodyLines.slice(0, 4).map(l => xmlEscape(l));
  const body = lines.join('\n') || '（无内容）';
  const launchAttr = launchUrl ? ` launch="${xmlEscape(launchUrl)}" activationType="protocol"` : '';
  return `
$ErrorActionPreference = 'SilentlyContinue'
[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null
$xml = @"
<toast scenario="reminder"${launchAttr}>
  <visual>
    <binding template="ToastGeneric">
      <text>${xmlEscape(title)}</text>
      <text>${xmlEscape(body)}</text>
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
if ($?) { exit 0 } else { exit 1 }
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
