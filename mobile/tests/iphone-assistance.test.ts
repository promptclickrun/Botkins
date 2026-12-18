import assert from 'node:assert/strict';
import test from 'node:test';
import {act, createElement} from 'react';
import {create} from 'zustand';
import {mount, phoneModule} from './render-phone';

function sharing(saved: string | null = null) {
  const state = { saved, prompts: 0, accept: true, active: 'active', platform: 'ios', fail: false };
  function launch() {
    return phoneModule('../src/state/aiChoice', {
      'react-native': {
        Platform: { OS: state.platform }, AppState: { get currentState() { return state.active; } },
        Alert: { alert: (_title: string, _text: string, buttons: any[]) => { state.prompts++; buttons[state.accept ? 1 : 0].onPress(); } },
      },
      './keep': {
        keep: async (_key: string, value: string) => { if (state.fail) throw Error('locked'); state.saved = value; },
        readKept: async () => state.saved,
      },
    }, state.platform === 'android' ? 'android' : 'ios');
  }
  return { state, launch };
}

test('one app decision covers simultaneous requests, model switches, different computers, voice, screen and restarts', async () => {
  const { state, launch } = sharing();
  const policy = launch();
  const initial = await Promise.all(['chat', 'screen', 'voice'].map(scope => policy.authorizeAI('a', 'one', scope)));
  assert.deepEqual(initial, [true, true, true]);
  assert.equal(state.prompts, 1);
  state.accept = false;
  for (let i = 0; i < 32; i++) assert.ok(await policy.authorizeAI(`host-${i}`, `provider-${i} / model-${i}`, 'chat'));
  assert.ok(await launch().authorizeAI('b', 'another', 'voice'));
  assert.equal(state.prompts, 1);
  assert.deepEqual(JSON.parse(state.saved!), {v: 2, app: 'allow'});
});

test('upgrading retains a prior approval across models without silently adding a new recipient', async () => {
  const { state, launch } = sharing(JSON.stringify([JSON.stringify(['a', 'provider / one / direct', 'chat'])]));
  const policy = launch();
  assert.ok(await policy.authorizeAI('a', 'provider / two / direct', 'chat'));
  assert.equal(state.prompts, 0);
  assert.ok(await policy.authorizeAI('b', 'another', 'voice'));
  assert.ok(await launch().authorizeAI('c', 'third', 'screen'));
  assert.equal(state.prompts, 1);
});

test('decline and withdrawal stay off until explicitly enabled; no repeat popups', async () => {
  const { state, launch } = sharing();
  state.accept = false;
  assert.equal(await launch().authorizeAI('a','one','chat'),false);
  const policy = launch();
  state.accept = true;
  assert.equal(await policy.authorizeAI('a','two','screen'),false);
  assert.equal(state.prompts, 1);
  assert.ok(await policy.enableAI());
  let stopped = 0;
  policy.onWithdrawal(() => stopped++);
  await policy.withdrawAI();
  assert.equal(stopped, 1);
  assert.equal(await launch().authorizeAI('b','three','voice'),false);
  assert.equal(state.prompts, 2);
});

test('a delayed answer cannot undo withdrawal or re-enable access on the next launch', async () => {
  let saved: string | null = null;
  let allow!: () => void;
  let shown!: () => void;
  const visible = new Promise<void>(resolve => { shown = resolve; });
  const policy = phoneModule('../src/state/aiChoice', {
    'react-native': {
      Platform: { OS: 'ios' }, AppState: { currentState: 'active' },
      Alert: { alert: (_title: string, _text: string, buttons: any[]) => { allow = buttons[1].onPress; shown(); } },
    },
    './keep': { keep: async (_key: string, value: string) => { saved = value; }, readKept: async () => saved },
  });
  const request = policy.authorizeAI('a','one','chat');
  await visible;
  await policy.withdrawAI();
  allow();
  assert.equal(await request, false);
  const next = sharing(saved);
  assert.equal(await next.launch().authorizeAI('a','two','voice'), false);
  assert.equal(next.state.prompts, 0);
});

test('background, unreadable and unsaved choices cannot grant access; Android is unchanged', async () => {
  const { state, launch } = sharing();
  state.active = 'background';
  assert.equal(await launch().authorizeAI('a','one','chat'),false);
  state.saved = 'bad';
  state.active = 'active';
  assert.equal(await launch().authorizeAI('a','one','chat'),false);
  assert.equal(state.prompts, 0);
  state.saved = null;
  state.fail = true;
  assert.equal(await launch().authorizeAI('a','one','chat'),false);
  state.platform = 'android';
  assert.ok(await launch().authorizeAI('a','one','chat'));
  assert.equal(state.prompts, 1);
});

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
