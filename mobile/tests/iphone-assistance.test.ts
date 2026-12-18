import assert from 'node:assert/strict';
import test from 'node:test';
import {phoneModule} from './render-phone';

test('iOS decisions bind the host, destination and path; denial and withdrawal fail closed',async()=>{
  let saved='', prompts=0,accept=true;
  const policy=phoneModule('../src/state/aiChoice',{
    'react-native':{Platform:{OS:'ios'},AppState:{currentState:'active'},Alert:{alert:(_title:string,_text:string,buttons:any[])=>{prompts++;buttons[accept?1:0].onPress();}}},
    './keep':{keep:async(_key:string,value:string)=>{saved=value},readKept:async()=>saved},
  });
  assert.ok(await policy.authorizeAI('a','one','voice'));
  assert.ok(await policy.authorizeAI('a','one','voice'));
  assert.equal(prompts,1);
  accept=false;
  for(const [host,service,scope] of [['b','one','voice'],['a','two','voice'],['a','one','screen']])assert.equal(await policy.authorizeAI(host,service,scope),false);
  let stopped=0;
  policy.onWithdrawal(()=>stopped++);
  await policy.withdrawAI();
  assert.equal(stopped,1);
  assert.equal(await policy.authorizeAI('a','one','voice'),false);
});

test('voice and typing share a goal but a new screen, selected still and interrupted turn stay distinct',async()=>{
  let changed=false,paused=false,frame='A';
  const requests:any[]=[];
  let delay: (()=>void)|undefined;
  const session={generation:1,current:()=>true,stop:async()=>{},onReturned:()=>{},changedSince:()=>changed,
    frame:async()=>({jpeg:frame,generation:1}),still:async()=>({jpeg:'held',generation:1})};
  const ui=phoneModule('../src/state/assist',{
    './unified':{unscopeId:(v:string)=>v},'./aiChoice':{authorizeAI:async()=>true,onWithdrawal:()=>{}},
    './devicePrefs':{loadDevicePrefs:async()=>{},useDevicePrefs:{getState:()=>({limits:[]}),subscribe:()=>{}}},
    './screenCapture':{screenCapture:{start:async()=>session,subscribe:()=>{},view:()=>({status:paused?'paused':'live'})}},
    './link':{callHost:async(_h:string,_method:string,input:any)=>{
      if(input.action!=='ask')return {route:'vision'};
      requests.push(input);
      if(input.question==='Wait')await new Promise<void>(done=>{delay=done});
      return {route:'vision',answer:input.jpeg==='A'?'Export':input.jpeg==='held'?'Selected':'Save to Files'};
    }},
  });
  await ui.beginAssist({host:'h',chatId:'c',botId:'b'},'display');
  const s=ui.activeFor('h','c','b');
  assert.equal(ui.activeFor('other','c','b'),undefined);
  assert.equal(await ui.visualTurn(s,'What now?'),'Export');
  frame='B';
  assert.equal(await ui.visualTurn(s,'What now?',true),'Save to Files');
  assert.match(requests[1].context,/Export/);
  assert.ok(!requests[1].context.includes('jpeg'));
  ui.useAssist.setState({still:'chosen'});
  assert.equal(await ui.visualTurn(s,'Which one?'),'Selected');
  changed=true;
  await assert.rejects(ui.visualTurn(s,'Now?',true),/changed/);
  changed=false;paused=true;
  await assert.rejects(ui.visualTurn(s,'Now?',true),/see/);
  paused=false;
  const pending=ui.visualTurn(s,'Wait',true);
  await Promise.resolve();
  ui.stopAssist();delay?.();
  await assert.rejects(pending,/stopped/);
  assert.equal(ui.useAssist.getState().reply,undefined);
});
