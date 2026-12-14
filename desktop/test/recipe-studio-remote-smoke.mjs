// npm run build && xvfb-run -a node test/recipe-studio-remote-smoke.mjs [synthetic-link-file]
// A real Electron client and a separate LinkHost. Both have a bot with the same ID.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron, expect } from '@playwright/test';
import { LinkHost } from '../desktop/link/index.mjs';
import { REMOTE_HOSTS } from '../desktop/remotehosts.mjs';
import { deviceCall } from '../desktop/device-call.mjs';
import { RecipeMarketHost } from '../desktop/recipe-market-host.mjs';
import { readRecipePreferences } from '../desktop/recipe-preferences.mjs';
import { studioLink } from '../desktop/recipe-link.mjs';
import { Workspace, seedApp } from './starter.mjs';
import { fakeClient } from './fake-copilot.mjs';
import { home } from './welcome-helper.mjs';

const demo = JSON.parse(readFileSync(new URL('../desktop/a2ui-recipes/flight-status.recipe.json', import.meta.url)));
const url = process.argv[2] ? readFileSync(process.argv[2], 'utf8').trim() :
  'botkins://recipe/import#' + Buffer.from(JSON.stringify({ ...demo, id:'local/flight-example', author:{id:'local',name:'You'} })).toString('base64url');
const input = studioLink(url);
const dir = mkdtempSync(join(tmpdir(), 'studio-remote-'));
let link, app, page;
try {
  const watchers = new Set();
  const ws = new Workspace(join(dir,'other'),fakeClient().client,()=>watchers.forEach(f=>f()));
  ws.state.bots.find(b=>b.id==='pip').name='Remote Pip';
  const market = new RecipeMarketHost({dir:ws.dir, workspace:ws});
  const calls = [];
  const handlers = {
    'market.recipeDraftPreview': (...args) => market.draftPreview(...args),
    'market.recipeDraftInstall': (...args) => market.draftInstall(...args),
    'market.recipeDraftExport': (...args) => market.draftExport(...args),
  };
  const call = deviceCall({workspace:ws,handlers});
  link = new LinkHost({dir:join(dir,'link'),port:0,managerSearchPath:[],backend:{
    info:()=>({app:'botkins',version:'9.9.9',platform:'linux'}),
    capabilities:[REMOTE_HOSTS,'a2ui-recipe-drafts-v1','a2ui-recipe-workflows-v1'],
    snapshot:()=>ws.snapshot(),subscribe:fn=>(watchers.add(fn),()=>watchers.delete(fn)),
    call:async (name,args,ctx)=>{
      if(!Object.hasOwn(handlers,name))throw Error('Not in fixture: '+name);
      calls.push(name);
      return call(name,args,ctx);
    },
  }});
  await link.start();await link.setEnabled(true);link.renameHost('Studio Cloud');
  const client = join(dir,'client');seedApp(client);
  const env={...process.env,HOME:dir,BOTKINS_DATA_DIR:client,BOTKINS_PROVIDERS:'copilot'};
  delete env.ELECTRON_RUN_AS_NODE;
  app=await _electron.launch({args:['.'],env});page=await home(app);page.setDefaultTimeout(7000);
  const host=await page.evaluate(async options=>{
    const paired=await window.botkins.pairRemoteHost(options);
    await window.botkins.useRemoteHost(paired.id);
    return paired.id;
  },{address:'127.0.0.1:'+link.status().port,code:link.startPairing().code});
  await expect.poll(()=>page.evaluate(async()=> (await window.botkins.snapshot()).remote.using?.state),{timeout:20000}).toBe('online');
  const dialog=page.locator('dialog.studio-review');
  const click=name=>dialog.getByRole('button',{name,exact:true}).click();
  const pip=dialog.getByLabel('Remote Pip',{exact:true});
  async function open(event){
    await app.evaluate(({app},{event,url})=>{
      if(event==='open-url')app.emit(event,{preventDefault(){}},url);
      else app.emit(event,{},['botkins',url]);
    },{event,url});
    await expect(dialog).toContainText('Check this recipe on Studio Cloud');
    await click('Check on host');
    await expect(pip).toBeVisible();
    await expect(dialog.getByLabel('Pip',{exact:true})).toHaveCount(0);
  }
  await open('open-url');await pip.check();await click('Install recipe');
  await expect(dialog).toContainText('is ready on Studio Cloud');
  assert.deepEqual(await market.draftExport(input.id),JSON.parse(input.raw));
  assert.deepEqual(readRecipePreferences(ws,input.id).botIds,['pip']);
  await click('Close');
  await page.evaluate(async id=>{await window.botkins.setUnifiedHosts(true);await window.botkins.setSettingsHost(id)},host);
  await expect.poll(()=>page.evaluate(async id=>(await window.botkins.snapshot()).remote.unifiedHosts?.find(h=>h.id===id)?.state,host),{timeout:20000}).toBe('online');
  await open('second-instance');await expect(pip).toBeChecked();
  await dialog.getByLabel(/^Replace local\//).check();await click('Replace recipe');
  await expect(dialog).toContainText('is ready on Studio Cloud');await click('Close');
  await open('open-url');await page.evaluate(()=>window.botkins.setSettingsHost('local'));
  await expect(dialog).toHaveCount(0);
  await assert.rejects(page.evaluate(({raw,host})=>window.botkins['market.recipeDraftPreview'](raw,host),{raw:input.raw,host}),/computer changed/);
  await assert.rejects(page.evaluate(id=>window.botkins['market.recipeDraftExport'](id),input.id),/Local recipe not found/i);
  assert.equal(calls.filter(n=>n==='market.recipeDraftInstall').length,2);
  console.log('PASS remote-only install, unified scoped replacement, host switch cancellation, no local copy');
} catch(error) {
  if(page&&!page.isClosed())console.error((await page.locator('body').innerText()).slice(-460));
  throw error;
} finally {
  await app?.close();await link?.stop();rmSync(dir,{recursive:true,force:true});
}
