// Offline renderer smoke: fake clock and network result, real clock math, artwork and header.
import { build } from 'esbuild';
import { strict as assert } from 'node:assert';
import { chromium } from '@playwright/test';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const result = await build({
  absWorkingDir: root, write: false, bundle: true, format: 'iife', jsx: 'automatic', outdir: 'out',
  define: { 'process.env.NODE_ENV': '"production"' },
  stdin: { resolveDir: root, loader: 'tsx', contents: `
    import { createRoot } from 'react-dom/client';
    import { InboxDaybreak } from './src/InboxDaybreak';
    const root = createRoot(document.body.appendChild(document.createElement('main')));
    const original = Date.now;
    window.show = (hour, code, active, mode, events = []) => {
      const at = Date.UTC(2026, 11, 12, hour);
      Date.now = () => at;
      document.documentElement.style.setProperty('--canvas', mode === 'dark' ? '#13151b' : '#fff');
      document.documentElement.style.setProperty('--ink', mode === 'dark' ? '#fff' : '#151525');
      document.documentElement.style.setProperty('--surface', mode === 'dark' ? '#202530' : '#f2f5f8');
      document.documentElement.style.setProperty('--muted', mode === 'dark' ? '#adb7c7' : '#54647b');
      document.documentElement.style.setProperty('--accent', mode === 'dark' ? '#8fcefe' : '#226ba8');
      const alerts = events.map(event => ({ id: event, event, expires: at + 3600000, area: 'Example County',
        instruction: 'Example instructions', description: 'Example details' }));
      window.demoReading = {alerts, status:code < 0 ? 'denied' : 'ready', weather: code < 0 ? null : {
        observedAt: at, code, tempC: 16, lowC: 10, highC: 18, precipChance: 70, zone: 'UTC',
        provider: code === 63 ? 'brightSky' : 'nws',
        days: [63, 2, 0, 0, 95, 3, 73].map((code, i) => ({ code,
          key: new Date(at + i * 86400000).toISOString().slice(0, 10), lowC: [10,12,14,16,9,5,-1][i],
          highC: [18,19,24,25,20,13,4][i], chance: [70,0,0,null,80,0,35][i] })),
        cloudPct: code ? 90 : 0, windDegrees: 270, windKmh: 25, gustKmh: 60, precipMm: code ? 3 : 0,
        sunrise: Date.UTC(2026,11,12,6), sunset: Date.UTC(2026,11,12,18)
      }, refresh: () => { window.didRefresh = true; }, enable: () => { window.didEnable = true; }, disable: () => { window.didDisable = true; }};
      root.render(<InboxDaybreak key={hour+'-'+code+'-'+active} state={{profile:{profile:{name:'Alex Chen'}},
        settings:{timezones:{home:'UTC'},appearance:{avatarAnimations:active}}}}>
        <button type="button" style={{height:40}}>New</button>
      </InboxDaybreak>);
    };
  ` },
  plugins: [{ name: 'inbox-weather-source', setup(plugin) {
    plugin.onResolve({ filter: /\/useInboxWeather$/ }, () => ({ path: 'test', namespace: 'weather' }));
    plugin.onLoad({ filter: /.*/, namespace: 'weather' }, () => ({ contents: `
      export const useInboxWeather = (active = true) => active ? window.demoReading : { status: 'idle', weather: null };
    ` }));
  } }],
});
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || chromium.executablePath() });
try {
  const page = await browser.newPage({ offline: true, locale: 'en-US', reducedMotion: 'reduce' });
  const errors = [];
  page.on('dialog', dialog => dialog.accept());
  page.on('pageerror', error => errors.push(error.message));
  await page.setContent('<!doctype html><meta charset="utf-8"><style>html {font:16px system-ui;background:var(--canvas)}*{box-sizing:border-box}body{margin:0}main{min-height:250vh}button{font:inherit}</style>');
  await page.addStyleTag({ content: result.outputFiles.find(f => f.path.endsWith('.css')).text });
  await page.addScriptTag({ content: result.outputFiles.find(f => f.path.endsWith('.js')).text });
  const header = page.locator('.daybreak');
  const color = () => page.locator('.daybreak-art stop').first().getAttribute('stop-color');
  for (const width of [320, 760, 1220]) {
    await page.setViewportSize({width, height: 700});
    const palette = [];
    for (const [hour, code] of [[6,0],[12,0],[18,0],[23,0],[15,99],[16,75],[17,45],[14,-1]]) {
      for (const mode of ['light','dark']) {
        await page.evaluate(args => window.show(...args), [hour, code, true, mode]);
        await page.waitForFunction(() => document.querySelectorAll('.daybreak-art svg path').length > 5);
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
        assert.deepEqual(errors, []);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
        assert.equal(await page.evaluate(() => document.getAnimations().some(a => a.playState === 'running')), false);
        const sky = await color();
        if (mode === 'light') palette.push(sky);
        else assert.equal(sky, palette.at(-1), 'appearance changed daylight');
        if (process.env.INBOX_CAPTURES) await header.screenshot({ path: resolve(process.env.INBOX_CAPTURES, `header-${width}-${hour}-${mode}.png`) });
      }
    }
    assert.equal(new Set(palette.slice(0, 4)).size, 4);
    await page.evaluate(() => window.show(15, 95, true, 'dark', ['Tornado Warning', 'Flash Flood Warning']));
    const refresh = page.getByRole('button', { name: 'Refresh weather' });
    assert.equal(await refresh.count(), 1);
    await refresh.click();
    assert.equal(await page.evaluate(() => window.didRefresh), true);
    assert.equal(await page.getByRole('dialog').count(), 0);
    const warning = page.getByRole('button', { name: 'Tornado Warning +1' });
    await warning.waitFor();
    assert.ok(await warning.evaluate(el => el.getBoundingClientRect().top >= el.previousElementSibling.getBoundingClientRect().bottom));
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    if (process.env.INBOX_CAPTURES) await header.screenshot({path:resolve(process.env.INBOX_CAPTURES, `warning-${width}.png`)});
    await warning.click();
    const alerts = page.getByRole('dialog', { name: 'Weather alerts' });
    assert.equal(await alerts.getByRole('article').count(), 2);
    await alerts.getByText('Flash Flood Warning').waitFor();
    await page.evaluate(() => window.show(15, 95, true, 'dark'));
    await alerts.getByText(/no longer available/).waitFor();
    assert.equal(await alerts.getByRole('article').count(), 0);
    await page.keyboard.press('Escape');
    await page.evaluate(() => window.show(14, -1, true, 'dark'));
    await page.getByText('Location off').waitFor();
    assert.equal(await refresh.count(), 0);
    await page.locator('.daybreak-weather').click();
    await page.getByRole('dialog').getByText('Location off').waitFor();
    await page.getByRole('button', { name: 'Turn off local weather' }).click();
    assert.equal(await page.evaluate(() => window.didDisable), true);
    await page.keyboard.press('Escape');
    assert.equal(await page.getByRole('dialog').count(), 0);
    for (const mode of ['dark','light']) {
      await page.evaluate(args => window.show(...args), [18, 2, true, mode]);
      await page.locator('.daybreak-weather').click();
      const dialog = page.getByRole('dialog', { name: '7-day forecast' });
      await dialog.locator('.weather-scenery svg').first().waitFor();
      assert.equal(await dialog.getByRole('listitem').count(), 7);
      assert.equal(await dialog.locator('.weather-track i').count(), 1);
      assert.equal(await dialog.getByRole('link').getAttribute('href'), 'https://www.weather.gov/');
      assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth && el.lastElementChild.tagName === 'A'));
      assert.ok(await dialog.getByRole('link').evaluate(el => el.scrollWidth <= el.clientWidth));
      if (process.env.INBOX_CAPTURES) await dialog.screenshot({path:resolve(process.env.INBOX_CAPTURES, `forecast-${width}-${mode}.png`)});
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => !document.querySelector('.weather-current'));
    }
  }
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.evaluate(() => window.show(10, 63, true, 'light'));
  await page.waitForFunction(() => document.getAnimations().some(a => a.playState === 'running'));
  const forecast = page.locator('.daybreak-weather');
  const label = await forecast.innerText();
  assert.match(label, /Rain/);
  const credit = page.getByRole('link', { name: /Deutscher Wetterdienst/ });
  assert.equal(await credit.isVisible(), false);
  await page.evaluate(() => window.scrollTo(0, 850));
  await page.waitForFunction(() => !document.getAnimations().some(a => a.playState === 'running'));
  assert.equal(await forecast.innerText(), label);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForFunction(() => document.getAnimations().some(a => a.playState === 'running'));
  assert.equal(await forecast.innerText(), label);
  await forecast.click();
  assert.equal(await credit.isVisible(), true);
  assert.equal(await page.getByRole('dialog').getByRole('button', { name: /Deutscher Wetterdienst/ }).count(), 0);
  assert.deepEqual(errors, []);
  console.log('Daybreak passed: 48 width, theme and condition combinations; sheet; motion; offscreen pause and resume.');
} finally { await browser.close(); }
