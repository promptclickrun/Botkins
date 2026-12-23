import assert from 'node:assert/strict';
import test from 'node:test';
import {act, createElement} from 'react';
import {create} from 'zustand';
import {mount, phoneModule} from './render-phone';

test('idle chat renders no canvas control; explicit selection starts only a supported scope, and Stop stays available', async t => {
  const target = { host: 'host', chatId: 'chat', botId: 'bot' };
  const useAssist = create<{active?: typeof target}>(() => ({}));
  const beginAssist = t.mock.fn(async () => {});
  const stopAssist = t.mock.fn();
  const alert = t.mock.fn();
  const { ScreenHelp, useScreenAction } = phoneModule('../src/features/chat/ScreenHelp', {
    'react-native': { Alert: { alert }, Platform: { OS: 'ios' }, View: 'View' },
    '@/state/assist': { useAssist, beginAssist, stopAssist, activeFor: () => useAssist.getState().active },
    '@/state/screenCapture': { screenCapture: { capabilities: async () => ({ supported: true, picker: true, inApp: true, fullDisplay: false }) } },
    '@/ui': { Button: 'Button', T: 'Text' }, '@/state/store': {},
  });
  let action: ReturnType<typeof useScreenAction>;
  function Chat() {
    action = useScreenAction(target);
    return createElement(ScreenHelp, target);
  }
  const tree = await mount(createElement(Chat));
  t.after(tree.unmount);
  assert.equal(tree.root.toJSON(), null);
  assert.equal(alert.mock.callCount(), 0);
  action.onPress();
  const options = alert.mock.calls[0].arguments[2];
  assert.deepEqual(options.map((o: {text: string}) => o.text), ['Cancel', 'Botkins only']);
  assert.equal(beginAssist.mock.callCount(), 0);
  options[1].onPress();
  assert.deepEqual(beginAssist.mock.calls[0].arguments, [target, 'app']);
  await act(async () => useAssist.setState({ active: target }));
  assert.equal(action.sharing, true);
  action.onPress();
  assert.equal(stopAssist.mock.callCount(), 1);
  assert.equal(alert.mock.callCount(), 1);
});

test('voice and typing share a goal but a new screen, selected still and interrupted turn stay distinct',async()=>{
  let changed=false,paused=false,frame='A',hostFailure=false;
  const requests:any[]=[];
  let delay: (()=>void)|undefined;
  const session={generation:1,current:()=>true,stop:async()=>{},onReturned:()=>{},changedSince:()=>changed,
    frame:async()=>({jpeg:frame,generation:1}),still:async()=>({jpeg:'held',generation:1})};
  const ui=phoneModule('../src/state/assist',{
    './unified':{unscopeId:(v:string)=>v},'./aiChoice':{authorizeAI:async()=>true,onWithdrawal:()=>{}},
    './devicePrefs':{loadDevicePrefs:async()=>{},useDevicePrefs:{getState:()=>({limits:[]}),subscribe:()=>{}}},
    './screenCapture':{screenCapture:{start:async()=>session,subscribe:()=>{},view:()=>({status:paused?'paused':'live'})}},
    './link':{callHost:async(_h:string,_method:string,input:any)=>{
      if(hostFailure)throw Error("That didn't work on your computer.");
      if(input.action!=='ask')return {route:'vision'};
      requests.push(input);
      if(input.question==='Wait')await new Promise<void>(done=>{delay=done});
      return {route:'vision',answer:input.jpeg==='A'?'Export':input.jpeg==='held'?'Selected':'Save to Files'};
    }},
  });
  hostFailure=true;
  await assert.rejects(ui.beginAssist({host:'h',chatId:'c',botId:'b'},'display'), /couldn’t start/);
  hostFailure=false;
  await ui.beginAssist({host:'h',chatId:'c',botId:'b'},'display');
  const s=ui.activeFor('h','c','b');
  assert.equal(ui.activeFor('other','c','b'),undefined);
  hostFailure=true;
  await assert.rejects(ui.visualTurn(s,'Now?'), /answer this screen question/);
  assert.equal(ui.useAssist.getState().busy,undefined);
  hostFailure=false;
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
