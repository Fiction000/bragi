import { defineConfig } from '@playwright/test';
// The suite asserts the Japanese UI, so pin the browser to it; language-en.spec.ts opts in to English with ?lang=en.
export default defineConfig({ testDir: './test/e2e', timeout: 30000, fullyParallel: false, reporter: 'list', use: { browserName: 'chromium', headless: true, locale: 'ja-JP' } });
