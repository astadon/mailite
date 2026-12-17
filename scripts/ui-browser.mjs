import { chromium, webkit } from 'playwright-core';

// 默认使用本机 Chrome，可额外用与 playwright-core 版本匹配的 WebKit 验证桌面阅读体验。
export function launchUiBrowser() {
  return process.env.MAILITE_UI_BROWSER === 'webkit'
    ? webkit.launch()
    : chromium.launch({ channel: 'chrome' });
}
