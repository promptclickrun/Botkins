import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createShopExchange } from './exchange.mts';
import { Vault } from '../../desktop/desktop/vault.mjs';
import { ShopClient } from '../../desktop/desktop/shop-client.mjs';
import { ShopWallet } from '../../desktop/desktop/shop-wallet.mjs';

for(const grants of [false,true]) test(`Wallet connects through a phone callback and restores a desktop sign-in after restart (store limits: ${grants})`,async t=>{
  const dir=mkdtempSync(join(tmpdir(),'wallet-exchange-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const ws={dir,vault:new Vault(dir)};
  const config={clientId:'fixture-app',exchangeUrl:'https://auth.example.test/shop/v1'};
  const server=createShopExchange({...config,clientSecret:'fixture-only',database:':memory:',key:randomBytes(32).toString('base64url'),
    capabilities:grants?['complete_checkout','create_spend_permission']:['complete_checkout'],
    fetch:async url=>url.endsWith('/revoke')?new Response(null,{status:200}):Response.json({access_token:'test-access',refresh_token:'test-refresh',
      token_type:'Bearer',scope:'shop_app:user:openid shop_app:user:personal_agent',expires_in:600})});
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>server[Symbol.asyncDispose]());
  const base=`http://127.0.0.1:${server.address().port}/shop/v1`;
  const make=()=>new ShopWallet(ws,new ShopClient(ws,{...config,fetch:async(url,init)=>{
    if(url.startsWith(config.exchangeUrl+'/'))return fetch(base+url.slice(config.exchangeUrl.length),init);
    assert.equal(url,'https://mcp.shop.com/');
    const {id,method,params}=JSON.parse(init.body);
    const tools=['get_account','create_checkout','get_checkout','complete_checkout','create_spend_permission'].map(name=>({name}));
    if(method!=='tools/list')assert.equal(params.name,'get_account');
    return Response.json({jsonrpc:'2.0',id,result:method==='tools/list'?{tools}:{structuredContent:{spend_permissions:[]}}});
  }}));
  let wallet=make();t.after(()=>wallet.close());
  const start=await wallet.action({action:'connect'});
  assert.equal(start.connected,false);
  const state=new URL(start.approvalUrl).searchParams.get('state');
  const callback=await fetch(base+'/callback?'+new URLSearchParams({state,iss:'https://accounts.shop.app',code:'fixture-code'}));
  assert.equal(callback.status,200);
  const linked=await wallet.action({action:'refresh'});
  assert.ok(linked.connected && linked.canPay);
  assert.equal(linked.canGrant,grants);
  wallet.close();wallet=make();
  assert.equal((await wallet.status()).connected,true);
  assert.equal((await wallet.action({action:'disconnect'})).connected,false);
});
