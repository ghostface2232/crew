import { test, expect } from '@playwright/test';
import { cardHtml } from '../../plugin/bridge/card.ts';

// Whole-pixel parts make every card's content a whole number of pixels, whatever the platform's fonts: the heights at which
// rounding noise once turned one answer into two.
const html = cardHtml().replace('</style>', '.head,.track,.row,footer{height:20px;overflow:hidden}</style>');

// Both hosts set the frame to the height the card reports, so a report that follows the frame's height feeds back and shakes the chat.
test('the progress card reports one height whatever its frame\'s on a scaled display', async ({ page }) => {
  expect(await page.evaluate(() => devicePixelRatio)).toBe(1.5);
  for (let count = 0; count <= 6; count++) {
    const heights = await page.evaluate(async ({ html, count }) => {
      const jobs = Array.from({ length: count }, (_, i) => ({ agent: 'codex', title: `Job ${i}`, state: 'running', startedAt: 0, endedAt: null }));
      const view = { asOf: 50_000, missions: [{ id: 'm', title: 'Mission', state: 'active', at: 1, jobs, steps: [0, 1, 2].map((stop) => ({ stop, label: null })) }], jobs: [] };
      const frame = document.createElement('iframe');
      frame.style.cssText = 'display:block;border:0;width:700px;height:0';
      const seen: number[] = [];
      const send = (message: object) => frame.contentWindow!.postMessage({ jsonrpc: '2.0', ...message }, '*');
      const host = ({ source, data }: MessageEvent) => {
        if (source !== frame.contentWindow) return;
        if (data.method === 'ui/initialize') send({ id: data.id, result: { hostCapabilities: {}, hostContext: {} } });
        if (data.method === 'ui/notifications/initialized') send({ method: 'ui/notifications/tool-result', params: { structuredContent: view } });
        if (data.method === 'ui/notifications/size-changed') seen.push(data.params.height);
      };
      window.addEventListener('message', host);
      frame.srcdoc = html;
      document.body.replaceChildren(frame);
      while (!seen.length) await new Promise(requestAnimationFrame);
      for (let extra = 0; extra < 40; extra++) {
        frame.style.height = `${seen[0] + extra}px`;
        await new Promise(requestAnimationFrame);
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
      window.removeEventListener('message', host);
      return seen;
    }, { html, count });
    expect(heights.length, `${count} jobs`).toBeGreaterThan(1);
    expect(new Set(heights).size, `${count} jobs: ${heights.join(', ')}`).toBe(1);
  }
});
