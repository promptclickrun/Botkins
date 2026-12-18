import test from 'node:test';
import assert from 'node:assert/strict';
import {phoneAssist} from '../desktop/phone-assist.mjs';
import {cleanPolicy,resolve,allowsLevel} from '../desktop/link/device-policy.mjs';

test('one grant never widens phone or other agent access',()=>{
  const policy=cleanPolicy({v:2,ceiling:{contacts:'read',messages:'interact'},overrides:[{agent:'b',source:'contacts',choice:'off',person:'owner'},{agent:'*',source:'messages',person:'owner',choice:'ask'}]});
  assert.equal(allowsLevel(resolve(policy,'contacts',{agent:'a'}),'read'),true);
  assert.equal(allowsLevel(resolve(policy,'contacts',{agent:'b'}),'read'),false);
  assert.equal(allowsLevel(resolve(policy,'contacts',{agent:'a'}),'interact'),false);
  assert.equal(resolve(policy,'messages',{agent:'b'}).ask,true);
  assert.equal(resolve(policy,'messages',{agent:'a'}).ask,true);
  assert.equal(resolve(cleanPolicy({...policy,overrides:[null]}),'contacts',{agent:'a'}).level,'off');
});
const chat={id:'c',botId:'a',messages:[]};
const ws={state:{bots:[{id:'a',name:'Guide'}],chats:[chat],settings:{computerUseModel:{provider:'local',model:'vision'}}}};
const input={action:'ask',id:'turn',chatId:'c',botId:'a',route:'local / vision',question:'What now?',context:'Save this document',jpeg:'/9j/AA=='};
test('a paired phone can ask and follow up on a headerless ChatGPT Responses stream', async () => {
  const model = {provider:'codex',model:'fixture-vision'};
  const calls = [];
  const owner = {
    state: {...ws.state, settings: {}, runs: []},
    effectiveModel: () => model,
    chosenModel: () => ({provider:'router',model:'unresolved'}),
    saveSoon() {},
    providers: {
      byId: new Map([['codex',{id:'codex',metered:false}]]), isEnabled:()=>true,
      status:async()=>({connected:true,installed:true}),
      models:async()=>[{provider:'codex',id:model.model,vision:true,available:true,efforts:[]}],
    },
    harness:{gateway:{chatgpt:{signIn:()=>({token:'fixture'})},fetch:async(_,init)=>{
      const body = JSON.parse(init.body);
      calls.push(body.input.at(-1).content[1].image_url);
      const delta = calls.length===1 ? 'Tap Export.' : 'Tap Save.';
      const frames = [{type:'response.output_text.delta',delta},{type:'response.completed',response:{status:'completed'}}];
      const text = frames.map(e=>`event: ${e.type}\r\ndata: ${JSON.stringify(e)}\r\n\r\n`).join('');
      return new Response(new TextEncoder().encode(text));
    }}},
  };
  const assist = phoneAssist(owner);
  const {route} = await assist('phone',{...input,action:'route'});
  assert.equal(route,'codex / fixture-vision');
  assert.equal((await assist('phone',{...input,route})).answer,'Tap Export.');
  assert.equal((await assist('phone',{...input,id:'follow',route,jpeg:'/9j/AQ=='})).answer,'Tap Save.');
  assert.deepEqual(calls,['data:image/jpeg;base64,/9j/AA==','data:image/jpeg;base64,/9j/AQ==']);
  assert.deepEqual(chat.messages,[]);
  const unfinished = new TextEncoder().encode(`data: ${JSON.stringify({type:'response.output_text.delta',delta:'private'.repeat(250)})}\n\n`);
  for (const response of [Response.json({error:'private'}),new Response(unfinished)]) {
    owner.harness.gateway.fetch=async()=>response;
    await assert.rejects(assist('phone',{...input,route}),e=>/model/.test(e.message)&&!e.message.includes('private'));
  }
});
test('identical words with different images reach different grounded answers without persisting images', async()=>{
  const assist=phoneAssist(ws,async(_,model)=>model,async function*(_,choice,{images,prompt}){
    assert.ok(prompt.includes('Save this document'));assert.equal(images.length,1);
    yield images[0].data==='/9j/AA=='?'Tap Export':'Tap Save to Files';
  });
  assert.equal((await assist('p',input)).answer,'Tap Export');
  assert.equal((await assist('p',{...input,jpeg:'/9j/AQ=='})).answer,'Tap Save to Files');
  assert.deepEqual(chat.messages,[]);
  await assert.rejects(assist('p',{...input,route:'new'}),/changed/);
  await assert.rejects(assist('p',{...input,botId:'other'}),/private/);
});
test('stop invalidates a delayed answer, even when provider ignores cancellation',async()=>{
  const {promise,resolve:release}=Promise.withResolvers();
  const assist=phoneAssist(ws,async(_,model)=>model,async function*(){await promise;yield 'late';});
  const pending=assist('p',input);
  await Promise.resolve();await assist('p',{id:'turn',action:'cancel'});release();
  await assert.rejects(pending,/ended|changed/);
});
