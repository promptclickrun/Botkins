// Run after a desktop build. Use only a disposable profile and a fictional recipe.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _electron } from '@playwright/test';
import { seedApp } from './starter.mjs';
import { home } from './welcome-helper.mjs';
import { studioLink } from '../desktop/recipe-link.mjs';

const demo = JSON.parse(readFileSync(new URL('../desktop/a2ui-recipes/flight-status.recipe.json', import.meta.url)));
const url = process.argv[2] ? readFileSync(process.argv[2], 'utf8').trim() :
  'botkins://recipe/import#' + Buffer.from(JSON.stringify({ ...demo, id:'local/flight-example', author:{id:'local',name:'You'} })).toString('base64url');
const input = studioLink(url);
const dir = mkdtempSync(join(tmpdir(), 'botkins-studio-ui-'));
const env = { ...process.env, HOME:dir, BOTKINS_DATA_DIR:dir, BOTKINS_PROVIDERS:'copilot' };
delete env.ELECTRON_RUN_AS_NODE;
let app, page;
try {
  seedApp(dir);
  app = await _electron.launch({ args:['.'], env });
  page = await home(app);
  page.setDefaultTimeout(9000);
  await page.evaluate(link => window.botkins.openLink(link), url);
  const dialog = page.locator('dialog.studio-review');
  const click = name => dialog.getByRole('button', { name, exact:true }).click();
  await dialog.getByText(input.title,{exact:true}).first().waitFor();
  await click('Check on host');
  await dialog.getByLabel('All permitted bots').uncheck();
  await dialog.getByLabel('Pip',{exact:true}).check();
  await dialog.getByPlaceholder('For example, when I ask about deliveries').fill('Use for a sample review');
  await click('Install recipe');
  await dialog.getByText('Recipe installed',{exact:true}).waitFor();
  const exported = await page.evaluate(id => window.botkins['market.recipeDraftExport'](id), input.id);
  assert.deepEqual(exported, JSON.parse(input.raw));
  await click('Close');
  await page.evaluate(link => window.botkins.openLink(link), url);
  await click('Check on host');
  assert.equal(await dialog.getByLabel('All permitted bots').isChecked(),false);
  assert.equal(await dialog.getByLabel('Pip',{exact:true}).isChecked(),true);
  assert.equal(await dialog.getByPlaceholder('For example, when I ask about deliveries').inputValue(),'Use for a sample review');
  assert.equal(await dialog.getByRole('button',{name:'Replace recipe'}).isDisabled(),true);
  await click('Cancel');
  console.log('PASS desktop Studio link, review, scope, install, private export and replacement consent');
} catch (error) {
  if (page && !page.isClosed()) console.error((await page.locator('body').innerText()).slice(-450));
  throw error;
} finally {
  await app?.close();
  rmSync(dir,{recursive:true,force:true});
}
