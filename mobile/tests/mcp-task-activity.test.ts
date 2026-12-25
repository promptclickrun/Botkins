import { test } from 'node:test';
import assert from 'node:assert/strict';
import { act, createElement as el, type ReactNode } from 'react';
import * as feedModel from '../src/features/chat/feedModel';
import { mount, phoneModule } from './render-phone';
import * as work from '../src/features/chat/childWork';

test('Activity and worker details confirm an MCP stop before sending its local ID, then hide Stop', async () => {
  const calls: string[][] = [];
  const dialogs: { message: string; buttons: { text: string; onPress?: () => void }[] }[] = [];
  let row: work.ChildWorkRow = { kind: 'mcp', label: 'Reports / export', chatId: 'chat', id: 'local', runId: 'run',
    botId: 'bot', started: 1, steps: 0, status: 'running', intent: 'Exporting', stoppable: true };
  const native = { Alert: { alert: (_: string, message: string, buttons: typeof dialogs[number]['buttons']) => dialogs.push({ message, buttons }) },
    View: 'View', Platform: { select: () => 'monospace' }, StyleSheet: { hairlineWidth: 1 } };
  const link = { api: { stopHelper: async (...args: string[]) => { calls.push(args); }, childWorkDetail: async () => ({ ...row, log: [] }) }, hostView: () => ({}) };
  const ui = { Button: 'Button', IconButton: 'IconButton', T: 'Text', Tap: 'Tap', Group: 'Group', Label: 'Label', Chip: 'Chip', space: {}, radius: {},
    Page: ({ footer, children }: { footer: ReactNode; children: ReactNode }) => el('Page', null, children, footer),
    useOnShow: () => true, useTheme: () => ({ colors: {} }) };
  const store = { showToast() {}, useApp: (pick: (s: unknown) => unknown) => pick({ parts: {}, pairing: null }) };
  const clock = { useElapsedClock: () => 1000 };
  const base = { 'react-native': native, '@/state/link': link, '@/state/store': store, '@/ui': ui, './useElapsedClock': clock,
    '@/state/useAppActive': { useAppActive: () => true }, '@/state/hooks': { useBots: () => [], useCan: () => true, useChats: () => [], useChat: () => ({}), useHostCapability: () => true, useWatchedChat: () => {} } };
  const crew = phoneModule('../src/features/chat/CrewCard', { ...base, './crew': {} });
  const workers = { WorkerMark: 'WorkerMark', useChatWorkers: () => [row], useChatWork: () => [row], useChildWork: () => [row], DOT: {} };
  const { WorkersList } = phoneModule('../src/features/work/Activity', { ...base, '@/features/chat/CrewCard': crew,
    'expo-router': {}, '@/features/bots/BotActivityItem': {}, '@/features/bots/botSettingsGroups': {}, '@/features/bots/FaceScroll': {}, '@/features/bots/OldLink': {},
    '@/features/chat/navigate': {}, '@/features/chat/ActivityWidgets': {}, '@/features/chat/activityModel': {}, '@/state/time': {},
    '@/features/chat/childWork': work, '@/features/chat/useElapsedClock': clock, '@/features/chat/workers': workers, './bits': {}, './notifyTargets': {} });
  const { default: WorkerThread } = phoneModule('../src/features/chat/WorkerThread', { ...base, '@/data/botLook': { colorOf: () => '#888888', lookOf: () => ({ head: 'clover', palette: 'original' }) }, '@/features/face/tokens': { useMoreContrast: () => false }, './CrewCard': crew, './workers': workers, './feedModel': feedModel,
    './childWork': work, './navigate': {}, './RequestPanel': {}, './RunActivity': {}, './WorkerChatRows': {}, 'lucide-react-native': { ChevronDown: 'Down', ChevronLeft: 'Back', Wrench: 'Wrench' },
    'expo-router': { router: {}, useLocalSearchParams: () => row }, 'react-native-safe-area-context': { useSafeAreaInsets: () => ({ bottom: 0 }) },
    'react-native-keyboard-controller': { KeyboardStickyView: 'Sticky', useKeyboardState: () => 0 }, '@react-native-menu/menu': { MenuView: 'Menu' }, '@/state/unified': { hostOfId: () => 'host' },
    '@legendapp/list/react-native': { LegendList: 'List' } });
  for (const [index, Component] of [WorkersList, WorkerThread].entries()) {
    row = { ...row, intent: 'Exporting', stoppable: true };
    const render = () => el(Component, { list: [{ ...row }] });
    const { root, unmount } = await mount(render());
    try {
      const stop = () => root.root.findAll(node => node.type === 'Button' && /stop/i.test(node.props.title));
      assert.equal(stop().length, 1);
      stop()[0].props.onPress();
      const { buttons, message } = dialogs[index];
      assert.match(message, /server may finish/);
      assert.deepEqual(buttons.map(b => b.text), ['Cancel', 'Request stop']);
      buttons[0].onPress?.();
      assert.equal(calls.length, index);
      buttons[1].onPress?.();
      assert.equal(calls.length, index + 1);
      assert.deepEqual(calls[index], ['chat', 'local']);
      row = { ...row, intent: 'Stopping', stoppable: false };
      await act(async () => root.update(render()));
      assert.equal(stop().length, 0);
    } finally { await unmount(); }
  }
});
