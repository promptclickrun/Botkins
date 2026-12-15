import { randomUUID } from 'node:crypto';
import { ShopClient } from './shop-client.mjs';
import { ShopLedger, digest, money, shopHost } from './shop-ledger.mjs';

const periodCode = { week: 'P1W', month: 'P1M', total: undefined };
const iso = code => typeof code === 'string' && Intl.supportedValuesOf('currency').includes(code);
const check = (ok, message = 'Review this order in the merchant checkout.') => { if (!ok) throw new Error(message); };
const ref = id => `shop-receipt-${id}`;
const unique = rows => Array.isArray(rows) && rows.length === 1 ? rows[0] : null;
const clean = s => typeof s === 'string' && s.length > 0 && s.length <= 240 && !/[\x00-\x1f\x7f]/.test(s);
const total = doc => unique(doc?.totals?.filter(t => t.type === 'total'))?.amount;
const orderStatus = doc => ['canceled','refunded','partially_refunded'].includes(doc.order.status) ? doc.order.status : 'ordered';
const validIntent = t => typeof t === 'string' && t.trim().length >= 100 && t.length <= 500 && !/https?:|www\.|@|\d{12,}/i.test(t);
const matching = (p,s) => s?.status === 'active' && unique(s.shops) === p.shop && s.currency === p.currency &&
  s.approval_limit === p.limit && s.per_purchase_limit === p.perOrder && (s.period?.interval ?? undefined) === periodCode[p.period] &&
  (!p.providerId || p.providerId === s.id);

export function confirmShopOrder(doc, expected) {
  if (doc?.id !== expected.id || doc?.currency !== expected.currency || total(doc) !== expected.amount || doc?.status !== 'completed') return;
  const id = doc.order?.id;
  if (typeof id !== 'string' || !/^gid:\/\/shopify\/Order\/\d+$/.test(id)) return;
  if (doc.order.checkout_id && doc.order.checkout_id !== expected.id) return;
  if (doc.order.currency && doc.order.currency !== expected.currency) return;
  if (doc.order.totals && total(doc.order) !== expected.amount) return;
  if (doc.line_items && fingerprintLines(doc) !== expected.lines) return;
  return id.split('/').pop();
}

const fingerprintLines = doc => digest(doc.line_items.map(l => [l.item?.id,l.item?.price,l.quantity]).sort());
const display = i => i.display ?? i.card ?? {};
const digits = i => display(i).last_digits ?? display(i).last4 ?? display(i).last_four;
export function shopQuote(doc, source) {
  const browser = source.tabId != null;
  if (browser && doc.webmcp?.step) {
    const {current,all}=doc.webmcp.step;
    check(Array.isArray(all) && all.at(-1)===current && ['payment','review'].includes(current));
  }
  const warnings = doc.messages ?? [];
  const summary = unique(warnings.filter(m => m.code === 'checkout_summary'))?.content;
  const reviewedPage = browser && doc.status === 'requires_escalation' && warnings.some(m => m.code === 'buyer_review_required');
  check(doc.status === 'ready_for_complete' || reviewedPage);
  check(warnings.every(m => m.type !== 'error' || (reviewedPage && m.code === 'buyer_review_required')));
  check(browser || (typeof summary === 'string' && summary.trim() && summary.length <= 8000));
  check(typeof doc.id === 'string' && doc.id.startsWith('gid://shopify/Checkout/') && doc.id.length < 4096 && iso(doc.currency) && money(total(doc)));
  check(!doc.expires_at || Date.parse(doc.expires_at) > Date.now());
  check(Array.isArray(doc.line_items) && doc.line_items.length && doc.line_items.length <= 50);
  const lineItems = doc.line_items.map(({item,quantity}) => {
    check(clean(item?.title) && clean(item.id) && Number.isSafeInteger(quantity) && quantity >= 1 && quantity <= 99 && Number.isSafeInteger(item.price) && item.price >= 0);
    return { name:item.title, quantity, unitAmount:item.price, sku:item.id };
  });
  const offered = (doc.payment?.instruments ?? []).filter(i => clean(i.id) && /^(shop_pay|card)$/.test(i.type) &&
    (browser ? i.selected === true : i.handler_id === 'shop_pay') && /^\d{4}$/.test(digits(i)));
  check(offered.length > 0 && offered.length <= 12);
  const cards = offered.map(i => ({key:randomUUID(),brand:clean(display(i).brand) ? display(i).brand : 'Shop Pay',last4:String(digits(i))}));
  check(new Set(cards.map(c=>[c.brand,c.last4].join(':'))).size === cards.length);
  const disclosures = warnings.map(m=>m.content).filter(Boolean);
  for (const l of doc.links ?? []) {
    const url = new URL(l.url);
    check(url.protocol === 'https:' && !url.username && !url.password);
    disclosures.push(`${l.title || l.type || 'Merchant terms'}: ${url.href}`);
  }
  check(disclosures.every(d=>typeof d === 'string') && disclosures.join('\n').length <= 12000);
  const amounts = doc.totals.filter(t=>t.type !== 'total').map(t=>{
    check(Number.isSafeInteger(t.amount) && clean(t.display_text || t.type));
    return {label:t.display_text || t.type,amount:t.amount};
  });
  const binding = { id:doc.id,amount:total(doc),currency:doc.currency,lines:fingerprintLines(doc) };
  const fingerprint = digest([binding,doc.line_items,doc.totals,doc.buyer,doc.fulfillment,doc.discounts,doc.messages,doc.links,doc.webmcp,doc.continue_url,
    offered.map(i=>[i.id,i.handler_id,i.type,display(i),i.selected]),doc.status]);
  return { ...binding, fingerprint, cards, offered, disclosures, raw:doc,
    order:{ origin:source.origin, merchantName:source.shop, currency:doc.currency.toLowerCase(), amount:binding.amount, checkoutId:digest(doc.id),
      delivery:browser ? 'As shown on the current Shopify checkout page' : 'As shown in the Shop checkout summary', lineItems, costs:amounts } };
}

export class ShopWallet {
  constructor(ws, client = new ShopClient(ws), now = Date.now) {
    this.ws = ws; this.client = client; this.now = now; this.epoch = 0;
    this.checking = new Map();
  }
  get ledger() { return this.store ??= new ShopLedger(this.ws.dir,this.now); }
  recover() {
    if (this.timer) return;
    void this.scan();
    this.timer = setInterval(()=>void this.scan(),60000);
    this.timer.unref?.();
  }
  close() { clearInterval(this.timer); this.closed = true; this.epoch++; this.client.close?.(); this.store?.close(); }
  async scan() {
    if (this.closed || this.scanning || !this.ws.vault || this.ws.vault.locked) return;
    this.scanning = true;
    try { for (const r of this.ledger.due()) {
      if (this.closed) break;
      try { await this.verify(r.id,true); } catch { if (!this.closed) this.ledger.checked(r.id); }
    } }
    catch { /* The pending row remains available for a manual read. */ }
    finally { this.scanning = false; }
  }
  async status() {
    const state = await this.client.status().catch(()=>({connected:false,canConnect:false,canPay:false,canGrant:false,notice:'Shop is unavailable. Use the built-in browser.'}));
    return { ...state, canGrant:state.canGrant && state.canPay, permissions:this.ledger.grants().map(g=>this.ledger.balance({...g,active:g.active && state.connected && state.canPay})),orders:this.ledger.list() };
  }
  async sync() {
    const epoch = this.epoch;
    const grants = this.ledger.grants();
    const account = await this.client.call('get_account',{});
    check(this.epoch === epoch && !this.closed);
    for (const p of grants) {
      const s = unique((account.spend_permissions ?? []).filter(s=>matching(p,s)));
      const available = s?.remaining_allowance ?? s?.remaining ?? s?.remaining_amount;
      this.ledger.saveGrant({...p,active:!!s,providerId:s?.id ?? p.providerId,
        available:Number.isSafeInteger(available) ? Math.max(0,available) : undefined,
        cardId:s?.instrument_ids?.length ? unique(s.instrument_ids) : account.preferred_instrument_id});
    }
  }
  async action(a) {
    check(a && typeof a === 'object');
    let extra = {};
    switch(a.action) {
      case 'connect': extra = await this.client.connect(); this.epoch++; this.ledger.clearGrants(); break;
      case 'disconnect': this.epoch++; this.ledger.clearGrants(); await this.client.disconnect(); break;
      case 'refresh': if ((await this.client.status()).connected) await this.sync(); break;
      case 'verify': await this.verify(a.id); break;
      case 'revoke': {
        const p = this.ledger.grants().find(g=>g.id === a.id); check(p);
        this.epoch++; this.ledger.forget(p.shop); extra.notice = 'Stopped on this computer. Remove the permission in Shop to revoke it there.'; break;
      }
      case 'grant': {
        const {shop,currency,perOrder,limit,period,intent} = a;
        check(shopHost(shop) && iso(currency) && money(limit) && money(perOrder) && perOrder<=limit && Object.hasOwn(periodCode,period), 'Check the store, currency and limits.');
        check(validIntent(intent),'Describe the intended purchases in 100 to 500 characters, without personal details or links.');
        const epoch = ++this.epoch;
        const caps = await this.client.status(); check(caps.canPay && caps.canGrant && caps.connected && epoch===this.epoch);
        await this.sync(); check(epoch===this.epoch);
        const response = await this.client.call('create_spend_permission',{spend_permission:{currency,approval_limit:limit,per_purchase_limit:perOrder,
          ...(period !== 'total' && {period:{interval:periodCode[period]}}),shops:[shop],context:{intent}}});
        check(epoch === this.epoch && response.status === 'pending');
        const url = new URL(response.continue_url);
        check(url.protocol==='https:' && !url.username && !url.password && !url.port && ['shop.app','shop.com','pay.shopify.com'].includes(url.hostname));
        this.ledger.saveGrant({id:randomUUID(),shop,currency,limit,perOrder,period,active:false,providerId:response.id});
        extra = {approvalUrl:response.continue_url,notice:'Approve in Shop, then refresh Wallet.'}; break;
      }
      default: throw new Error('Choose a Wallet action.');
    }
    this.ws.notify?.(); return {...await this.status(),...extra};
  }
  async permission(shop,currency,amount) {
    if (!this.ledger.grants().some(p=>p.shop===shop)) return;
    await this.sync();
    const p = this.ledger.grants().find(p=>p.shop===shop && p.active && p.currency===currency);
    if (p && p.perOrder>=amount && this.ledger.balance(p).remaining>=amount) return p;
  }
  async read(source,signal) {
    if (source.tabId) return this.ws.browser.source().paymentShopCheckout('native',{tabId:source.tabId,origin:source.origin,operation:'get_checkout',args:{}},{signal});
    return this.client.call('get_checkout',{shop:source.shop,id:source.id},{signal});
  }
  async complete(source,quote,key,ctx,active,dispatch=()=>{},escalate=()=>{}) {
    const signal = AbortSignal.timeout(35000);
    const epoch = this.epoch;
    const p = source.permission ? await this.permission(source.shop,quote.currency,quote.amount) : null;
    check(!source.permission || p?.id === source.permission, 'The store allowance changed. Review the order in Shop.');
    const fresh = shopQuote(await this.read(source,signal),source);
    check(epoch===this.epoch && fresh.fingerprint===quote.fingerprint, 'Checkout changed. Review the new total.');
    const index = p ? fresh.offered.findIndex(i=>i.id===p.cardId) : quote.cards.findIndex(c=>c.key===key);
    const chosen = fresh.offered[index];
    check(chosen && (!p || chosen.handler_id==='shop_pay'));
    check(this.ws.vault && !this.ws.vault.locked,'Unlock Wallet before placing this order.');
    active();
    const {chat,bot} = ctx;
    const owner = digest([chat.id,bot.id,chat.activeFork]);
    const id = this.ledger.reserve({checkout:digest(quote.id.split('?')[0]),owner,shop:source.shop,amount:quote.amount,currency:quote.currency},source.permission);
    const binding = {source:{id:quote.id,shop:source.shop,origin:source.origin,tabId:source.tabId},
      expected:{id:quote.id,currency:quote.currency,amount:quote.amount,lines:quote.lines},chatId:chat.id,botId:bot.id,
      ...(!source.tabId && {account:digest(this.ws.vault.get('shop-wallet-session'))})};
    try { this.ws.vault.put(JSON.stringify(binding),{owner:'shop-receipts',kind:'shop-receipt',label:'Shop order status'},ref(id)); }
    catch { this.ledger.abandonBeforeDispatch(id); throw new Error('Open Wallet before placing this order.'); }
    dispatch();
    let result;
    try {
      if (source.tabId) result = await this.ws.browser.source().paymentShopCheckout('native',{tabId:source.tabId,origin:source.origin,operation:'complete_checkout',args:{},expected:fresh.raw},{signal});
      else result = await this.client.call('complete_checkout',{shop:source.shop,id:quote.id,checkout:{context:source.context,payment:{instruments:[{...chosen,selected:true}]}}},{signal});
    } catch { /* A lost response is never a reason to write twice. */ }
    if (this.closed) return {id,status:'uncertain',ordered:false};
    const orderId = confirmShopOrder(result,binding.expected);
    if (orderId) this.ledger.finish(id,orderStatus(result),orderId);
    else if (result?.status==='requires_escalation' && !source.tabId && result.id===quote.id && !result.order) {
      this.ledger.finish(id,'declined'); escalate(result.continue_url || fresh.raw.continue_url);
    }
    else { this.ledger.finish(id,'uncertain'); await this.verify(id); }
    this.ws.notify?.();
    return this.outcome(id);
  }
  outcome(id) {
    const r = this.ledger.get(id); check(r);
    return {id,status:r.status,ordered:r.status==='ordered',...(r.orderId && {orderId:r.orderId}),retry:false};
  }
  async verify(id, scheduled=false) {
    if (this.checking.has(id)) return this.checking.get(id);
    const work = this.checkReceipt(id,scheduled).finally(()=>this.checking.delete(id));
    this.checking.set(id,work); return work;
  }
  async checkReceipt(id,scheduled) {
    const row=this.ledger.get(id); check(row);
    if (!['pending','uncertain','ordered','partially_refunded'].includes(row.status)) return;
    const binding=JSON.parse(this.ws.vault.get(ref(id))); check(binding);
    if (!binding.source.tabId) check(binding.account===digest(this.ws.vault.get('shop-wallet-session')),'Reconnect the original Shop account to verify this order.');
    const epoch=this.epoch;
    let result;
    try { result=await this.read(binding.source,AbortSignal.timeout(12000)); } catch { /* Never guess from a missing page. */ }
    if (this.closed || this.epoch!==epoch) return;
    const orderId=confirmShopOrder(result,binding.expected);
    if (orderId) {
      const status=orderStatus(result);
      this.ledger.finish(id,status,orderId);
    } else if (scheduled) this.ledger.checked(id);
    const after=this.ledger.get(id);
    if (scheduled && (after.status==='ordered' || !after.due)) {
      const chat=this.ws.state.chats.find(c=>c.id===binding.chatId);
      if (chat && !chat.archived && !chat.botIds && !chat.channel && !chat.externalAgentIds?.length && chat.botId===binding.botId && (chat.createdBy??'owner')==='owner' &&
          this.ws.peopleOf?.(chat.id)?.invited?.length===0 && digest([chat.id,binding.botId,chat.activeFork])===row.owner) {
        chat.time=this.now(); chat.unread=true;
        const text=after.orderId ? `${row.shop} order ${after.orderId}: ${after.status.replaceAll('_',' ')}.` : `No matching receipt from ${row.shop}. Check your orders before buying again.`;
        chat.messages.push({role:'assistant',time:chat.time,botId:binding.botId,text});
        this.ws.save();
      }
    }
    this.ws.notify?.();
  }
}

export { validIntent };
