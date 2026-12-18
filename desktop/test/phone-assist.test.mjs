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
