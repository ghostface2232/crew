import { defineConfig, devices } from '@playwright/test';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

// Each project gets its own fixture server on a free port, so projects run side by side and concurrent
// worktrees never collide. Workers inherit the ports the main process picked. Firefox and WebKit are left out, as
// neither starts on macOS 27: Playwright's Firefox 159 finds no profile folder, and its WebKit 2388 aborts at launch
// (`_WKBrowserContext` is missing from the system WebKit), raising a crash dialog each time.
const PROJECTS = [
  { name: 'chromium', use: devices['Desktop Chrome'] },
  // A development build keeps React's StrictMode checks, such as mounting effects twice.
  { name: 'development', use: devices['Desktop Chrome'], plugin: '.e2e/development' },
];
if (!process.env.CREW_E2E_PORTS) {
  const ports = [];
  for (const _ of PROJECTS) {
    const probe = net.createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    ports.push((probe.address() as net.AddressInfo).port);
    await new Promise<void>((resolve, reject) => probe.close((error) => (error ? reject(error) : resolve())));
  }
  process.env.CREW_E2E_PORTS = ports.join(',');
}
const ports = process.env.CREW_E2E_PORTS.split(',').map(Number);
const url = (index: number) => `http://127.0.0.1:${ports[index]}`;

export default defineConfig({
  testDir: './test/e2e',
  testMatch: '*.spec.ts',
  // The fixture server holds state, so tests within a project run one at a time.
  fullyParallel: false,
  workers: PROJECTS.length,
  outputDir: process.env.CREW_E2E_OUTPUT ?? path.join(os.tmpdir(), `crew-board-e2e-${process.pid}`),
  snapshotPathTemplate: '{testDir}/{testFileName}-snapshots/{arg}{-snapshotSuffix}{ext}',
  use: {
    viewport: { width: 1440, height: 1000 },
    // The board follows the browser's language; the regressions read its English text.
    locale: 'en-US',
    reducedMotion: 'reduce',
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
  },
  projects: [
    ...PROJECTS.map(({ name, use }, index) => ({
      name,
      testIgnore: 'card.spec.ts',
      use: { ...use, viewport: { width: 1440, height: 1000 }, baseURL: url(index) },
    })),
    // `deviceScaleFactor` lays a page out as at 100%, which hides the rounding a scaled display brings, so the browser itself
    // starts at 150%. That needs a page without an emulated size.
    { name: 'scaled', testMatch: 'card.spec.ts', use: { viewport: null, launchOptions: { args: ['--force-device-scale-factor=1.5'] } } },
  ],
  webServer: PROJECTS.map(({ plugin }, index) => ({
    command: 'node test/e2e/server.ts',
    url: `${url(index)}/api/state`,
    env: { CREW_E2E_PORT: String(ports[index]), ...(plugin ? { CREW_E2E_PLUGIN: plugin } : {}) },
    reuseExistingServer: false,
  })),
});
