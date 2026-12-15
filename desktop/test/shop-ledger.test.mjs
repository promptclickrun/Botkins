import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ShopLedger,periodStart} from '../desktop/shop-ledger.mjs';
import {ShopWallet,shopQuote,confirmShopOrder} from '../desktop/shop-wallet.mjs';
import {Vault} from '../desktop/vault.mjs';

const shop='tea.myshopify.com';
const p={id:'coffee',shop,currency:'USD',limit:5000,perOrder:3000,period:'week',active:true};
function setup(t){
  const dir=mkdtempSync(join(tmpdir(),'shop-ledger-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return dir;
}
test('weekly and monthly resets use UTC, with unresolved orders carried forward',t=>{
  const dir=setup(t);let now=Date.parse('2026-11-01T23:59:59Z');
  const a=new ShopLedger(dir,()=>now), b=new ShopLedger(dir,()=>now);
  t.after(()=>{a.close();b.close();});
  a.saveGrant(p);
  const row={checkout:'a',owner:'owner',shop,currency:'USD',amount:2600};
  const id=a.reserve(row,p.id);
  assert.throws(()=>b.reserve({...row,checkout:'b'},p.id),/individual review/);
  assert.throws(()=>b.reserve(row),/Already attempted/);
  assert.throws(()=>b.reserve({...row,currency:'EUR'},p.id));
  assert.throws(()=>b.reserve({...row,amount:3100},p.id));
  now+=2000;
  assert.equal(periodStart('week',now),Date.parse('2026-11-02T00:00:00Z'));
  assert.equal(periodStart('month',now),Date.parse('2026-11-01T00:00:00Z'));
  assert.equal(a.balance(p).remaining,2400);
  a.finish(id,'declined');assert.equal(b.balance(p).remaining,5000);
  const second=b.reserve({...row,checkout:'b'},p.id);
  b.finish(second,'ordered','42');b.finish(second,'refunded','42');
  assert.equal(a.balance(p).remaining,2400);
  assert.equal(a.get(second).status,'refunded');
  now+=7*86400000;assert.equal(a.balance(p).remaining,5000);
  assert.equal(a.balance({...p,period:'total'}).remaining,2400);
});

const source={shop,origin:`https://${shop}`,id:'gid://shopify/Checkout/example'};
const doc={id:source.id,status:'ready_for_complete',currency:'USD',totals:[{type:'total',amount:2100}],
  messages:[{type:'warning',code:'checkout_summary',content:'**One bag**'}],
  line_items:[{item:{id:'gid://shopify/ProductVariant/17',price:2100,title:'Tea'},quantity:1}],
  payment:{instruments:[{id:'selected',type:'shop_pay',handler_id:'shop_pay',display:{last_digits:'1111'}}]}};
const receipt={...doc,status:'completed',order:{id:'gid://shopify/Order/58'}};
test('only a matching completed order confirms payment; stale and changed checkouts stop',()=>{
  const q=shopQuote(doc,source);
  assert.equal(confirmShopOrder(receipt,q),'58');
  for(const patch of [{id:'other'},{currency:'CAD'},{order:null},{status:'ready_for_complete'},{line_items:[]},{totals:[{type:'total',amount:2300}]}]){
    assert.equal(confirmShopOrder({...receipt,...patch},q),undefined);
  }
  assert.throws(()=>shopQuote({...doc,expires_at:'2000-01-01'},source));
  assert.notEqual(q.fingerprint,shopQuote({...doc,fulfillment:{method:'other'}},source).fingerprint);
});
test('manual verification refreshes order state, never replays, and rejects another order ID',async t=>{
  const dir=setup(t),calls=[];let current=doc;
  const svc=new ShopWallet({dir,vault:new Vault(dir)},{call:async name=>{calls.push(name);return name==='complete_checkout'?receipt:current;}});
  t.after(()=>svc.close());
  const q=shopQuote(doc,source),ctx={bot:{id:'b'},chat:{id:'c'}};
  current={...doc,fulfillment:{destination:'changed'}};
  await assert.rejects(svc.complete(source,q,q.cards[0].key,ctx,()=>{}),/changed/);
  current=doc;
  const r=await svc.complete(source,q,q.cards[0].key,ctx,()=>{});
  for(const [order,status] of [[{id:'gid://shopify/Order/59',status:'canceled'},'ordered'],[{...receipt.order,status:'partially_refunded'},'partially_refunded'],[{...receipt.order,status:'refunded'},'refunded']]){
    current={...receipt,order};await svc.verify(r.id);assert.equal(svc.outcome(r.id).status,status);
  }
  assert.equal(calls.filter(n=>n==='complete_checkout').length,1);
});
