import { readFileSync } from 'node:fs';
import { getClientFormattersScript } from './pb.mjs';
import { getMonitorDisplayScript } from './monitor_display.mjs';
import { getClientUsageHelpersScript } from './usage_stats.mjs';

const readAsset = (relPath) => readFileSync(new URL(`./sidebar/${relPath}`, import.meta.url), 'utf8');

const SIDEBAR_CSS = readAsset('sidebar.css');
const SIDEBAR_SCRIPTS = [
  readAsset('i18n.js'),
  readAsset('views.js'),
  readAsset('usage.js'),
  readAsset('app.js'),
].join('\n');

export function renderSidebarHtml() {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>AGY监控</title>
  <script src="/preload.js"></script>
  <style>
${SIDEBAR_CSS}
  </style>
</head>
<body>
  <div class="wrap">
    <div class="nav">
      <div class="tabs" role="tablist">
        <button type="button" class="tab-btn" data-tab="overview" aria-selected="true"></button>
        <button type="button" class="tab-btn" data-tab="turns" aria-selected="false"></button>
        <button type="button" class="tab-btn" data-tab="usage" aria-selected="false"></button>
        <button type="button" class="tab-btn" data-tab="settings" aria-selected="false"></button>
      </div>
    </div>
    <div id="view-overview" class="view"></div>
    <div id="view-turns" class="view" hidden></div>
    <div id="view-usage" class="view" hidden></div>
    <div id="view-settings" class="view" hidden></div>
  </div>
  <div id="u-tip" class="u-tip" hidden></div>
  <script>
${getClientFormattersScript()}
${getMonitorDisplayScript()}
${getClientUsageHelpersScript()}
${SIDEBAR_SCRIPTS}
  </script>
</body>
</html>`;
}
