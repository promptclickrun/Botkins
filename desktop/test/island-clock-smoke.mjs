// Live work has no ticking rail clock. Verify the actual disclosure, detail targets,
// Ripple continuity, and transition to a stationary finished fold in Chromium.
import { chromium, expect } from "@playwright/test";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { renderKitStub } from "./render-kit-stub.mjs";

const bundle = await build({
  stdin: { resolveDir: fileURLToPath(new URL("../src/", import.meta.url)), loader: "tsx", contents: `
    import { createRoot } from 'react-dom/client';
    import { LiveSegment } from './LiveSegment';
    import { Ripple } from './Ripple';
    import { WorkStory } from './WorkStory';
    import { backgroundWork, WorkNotices } from './WorkJobs';
    const root = createRoot(document.getElementById('root'));
    const read = id => ({id, name:'read', label:'Read ' + id, started:1, finished:2, status:'Done', output:'Contents of ' + id});
    window.showTurn = ({live=true, writing=false, worker='running', tools=true, active=true, intent, thinking=true}) => {
      const run = {id:'r1', chatId:'c1', time:0, status:live?'Working':'Completed', finished:live?undefined:42000,
        steps:[read('first'), read('second'),
          {id:'job', label:'Build', name:'bash', status:'Running', background:true, started:3},
          ...(active?[{id:'test', name:'bash', label:'bash', input:JSON.stringify({description:'Testing rotation',command:'do-not-display'}), status:live?'Running':'Done', started:5}]:[])]};
      const jobs = backgroundWork(run,[{id:'w', label:'Glory', runId:'r1', chatId:'c1', status:worker, started:1}]);
      const props = {run,jobs,open:key=>window.opened=key,openJob:job=>window.opened=job.id,showTools:tools,showThinking:thinking,intent};
      root.render(<>{live ? <LiveSegment {...props} writing={writing}><Ripple animate /></LiveSegment> : <WorkStory {...props} chatId='c1' updates={[]} persons={[]} />}
        <WorkNotices jobs={jobs} open={props.openJob}/></>);
    };` },
  write: false, bundle: true, jsx: "automatic", loader: { ".css": "empty" }, define: { "process.env.NODE_ENV": '"production"' },
  plugins: [renderKitStub, { name: "omit-unmounted-components", setup(b) {
    b.onResolve({ filter: /^\.\/(Avatar|Pages|Backdrop|RichText)$/ }, args => ({ path: args.path, namespace: "stub" }));
    b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "export const BotAvatar = null, useAsk = null, Backdrop = null, BackdropPreview = null, RichText = null;" }));
  } }],
});
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || chromium.executablePath() });
try {
  const page = await browser.newPage({ reducedMotion: "reduce", viewport: {width: 320, height: 640} });
  page.on("pageerror", error => console.error(error));
  await page.route("http://rail.test/", route => route.fulfill({ contentType: "text/html", body: '<main id="root"></main>' }));
  await page.goto("http://rail.test/");
  await page.addStyleTag({ path: fileURLToPath(new URL("../src/chat.css", import.meta.url)) });
  await page.addStyleTag({ content: ":root{--text-scale:1;--warning:#ae6400}" });
  await page.evaluate(() => {
    window.botkins = {};
    window.clocks = 0;
    const start = window.setInterval;
    window.setInterval = (...args) => { if (args[1] === 1000) window.clocks++; return start(...args); };
  });
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const show = props => page.evaluate(p => window.showTurn(p), props);
  const action = page.locator(".work-story-line");
  const bubble = page.locator(".ripple");
  await show({});
  await expect(action).toContainText("Testing rotation");
  await expect(action).toContainText("2 in background");
  await expect(bubble).toBeVisible();
  const original = await bubble.elementHandle();
  expect((await bubble.boundingBox()).x).toBeLessThan((await action.boundingBox()).x);
  await action.click();
  await expect(page.getByText("Testing rotation")).toHaveCount(1);
  await expect(page.locator("body")).not.toContainText("do-not-display");
  await page.getByRole("button", {name:/Read 2 files/}).click();
  await expect(page.locator('.step-detail')).toHaveCount(0);
  await page.getByRole("button", {name:"Read second"}).click();
  await expect(page.locator('.step-detail')).toContainText('Contents of second');
  await page.getByRole('button', {name:/Open in Activity/}).click();
  expect(await page.evaluate(() => window.opened)).toBe("step-second");
  expect((await action.boundingBox()).y).toBeLessThan((await bubble.boundingBox()).y);
  await page.getByRole("button", {name:/Glory/}).click();
  expect(await page.evaluate(() => window.opened)).toBe("w");
  await page.getByRole("button", {name:/Build/}).click();
  expect(await page.evaluate(() => window.opened)).toBe("job");
  await action.click();
  await show({writing:true, active:false});
  // ChatView owns the fold above the stream. The footer keeps just the same Ripple.
  await expect(action).toHaveCount(0);
  await expect(page.locator('.live-work-label, .live-work-history')).toHaveCount(0);
  await expect(bubble).toBeVisible();
  expect(await original.evaluate(el => el.isConnected)).toBe(true);
  await show({active:false});
  await expect(action).toContainText("Thinking");
  await show({tools:false});
  await expect(action).toHaveCount(0);
  await show({tools:false,thinking:false,intent:'Checking   rotation…'});
  await expect(page.locator('.live-work-label')).toHaveText('Checking rotation');
  await show({intent:'Other work'});
  await expect(action).toContainText('Testing rotation');
  await expect(action).not.toContainText('Other work');
  expect(await original.evaluate(el => el.isConnected)).toBe(true);
  await show({live:false});
  await expect(bubble).toHaveCount(0);
  await expect(action).toContainText("Worked for 42s · 2 still running");
  await show({live:false, worker:'waiting'});
  await expect(action).toContainText("1 still running");
  await expect(page.locator('.work-notice')).toHaveText('Glory needs you');
  await expect(page.locator('.work-notice')).toHaveCSS('color','rgb(174, 100, 0)');
  await show({live:false, worker:'failed'});
  await expect(page.locator('.work-notice')).toHaveText('Glory failed');
  await action.click();
  await expect(page.locator('.work-jobs button')).toHaveCount(2);
  expect(await page.evaluate(() => window.clocks)).toBe(0);
  console.log("Desktop live and finished history, background transitions, and zero rail clocks passed");
} finally { await browser.close(); }
