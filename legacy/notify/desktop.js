'use strict';
/**
 * notify/desktop.js —— 零依赖 Windows 桌面 Toast 通知
 *
 * 方案：Node child_process 调用 Windows PowerShell 5.1 内置的
 * WinRT Toast API（Windows.UI.Notifications），弹窗固定显示在屏幕右下角，
 * 无需安装任何 npm 包，后台计划任务唤醒也能正常弹出。
 * Toast 失败时可选用 msg.exe 兜底（config.notify.fallbackMsgExe）。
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
  // launch + activationType=protocol：点击弹窗直接用默认浏览器打开链接
  const launchAttr = launchUrl ? ` launch="${xmlEscape(launchUrl)}" activationType="protocol"` : '';
  // AppId 用 PowerShell 自身注册的应用标识，免注册即可弹 Toast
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

/**
 * 发送桌面通知
 * @param {string} title    通知标题
 * @param {string[]} bodyLines 通知正文行数组
 * @param {object} cfg      config.notify
 * @param {string} [launchUrl] 点击弹窗时用默认浏览器打开的链接（可省略）
 * @returns {Promise<{ok: boolean, via: string, error?: string}>}
 */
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
        // Toast 失败 → msg.exe 兜底（可选）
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

export { toast, buildToastScript, xmlEscape };
