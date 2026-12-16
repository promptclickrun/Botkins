// Three original responses to plain requests, with fictional readings. This is
// test data, not an app catalog. Only the JSON generated here goes to the tool.
const tone = (light, dark, tinted) => ({ light, dark, tinted });
const frame = (width = 'max', height = 'max') => ({ frame: { width, height } });
const high = h => frame('max', h);
const col = (children, props) => ({ type: 'VStack', children, ...props });
const row = (children, props) => ({ type: 'HStack', children, ...props });
const grid = (columns, children, props) => ({ type: 'Grid', columns, children, ...props });
const stack = (children, props) => ({ type: 'ZStack', children, alignment: 'center', ...props });
const label = (text, size, weight, props, design = 'default') => ({ type: 'Text', text, font: { size, weight, design, monospacedDigits: true }, ...props });
const rule = (color, opacity = .3) => ({ type: 'Divider', foreground: color, opacity, ...high(1) });
const end = { alignment: 'trailing' }, center = { alignment: 'center' };
const icon = (name, size, foreground, symbol) => ({ type: 'Icon', name, symbol, accent: true, foreground, ...frame(size, size) });

// Rain: the dry window is the answer. The chart is a minute-by-minute
// intensity profile; the hourly probabilities below it measure a different thing.
const sky = tone('#e5f4ff', '#102440', '#1d2c40');
const haze = tone('#cde6ff', '#183766', '#233956');
const ocean = tone('#063058', '#f4faff', '#ffffff');
const blue = tone('#075592', '#82ddff', '#a3e3ff');
const rain = { background: { colors: [sky, haze], angle: 70 }, foreground: ocean, padding: 18, spacing: 6 };
const storm = size => icon('cloud-rain', size, blue, 'cloud.rain.fill');
const showers = h => ({ type: 'Chart', values: '{{rain}}', style: 'bar', fill: blue, accent: true, ...high(h) });
const window = (size, h) => label('{{clears}}', size, 700, { ...high(h) }, 'rounded');
const hours = (size, h) => row([label('Now', size, 600), label('+30m', size, 500, center), label('+60m', size, 500, end)], high(h));
const probability = size => row([label('{{item.time}}', size, 600, frame(66)),
  { type: 'Bar', value: '{{item.chance}}', thickness: 6, fill: blue }, label('{{item.chance}}%', size, 700, { ...end, ...frame(54) })],
{ repeat: '{{hours}}', spacing: 12 });
const minute = { type: 'Ring', value: '{{minutes}}', max: 60, fill: blue, thickness: 10, accent: true };
const rainData = {
  place: 'Harbor Point', clears: '3:25 PM', minutes: 25, temp: 62, chance: 82,
  rain: [8, 11, 16, 13, 15, 18, 14, 13, 8, 5, 4, 3, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  hours: [{ time: '3 PM', chance: 82 }, { time: '4 PM', chance: 16 }, { time: '5 PM', chance: 12 }, { time: '6 PM', chance: 22 }],
};
const weather = {
  request: 'Show me when the rain will let up.',
  args: { title: 'Rain break', data: rainData, layout: {
    small: col([row([storm(24), label('Dry by', 15, 600)], { spacing: 7, ...high(26) }), window(32, 42), showers(31), hours(10, 14)],
      { ...rain, padding: 14, spacing: 5 }),
    medium: row([col([label('RAIN EASES BY', 12, 700, high(17)), window(31, 45), label('In {{minutes}} min', 14, 600, high(20))], frame(133)),
      col([row([storm(29), label('{{temp}}°F', 18, 700, end)], high(31)), showers(50), hours(11, 17)], { spacing: 7 })], { ...rain, spacing: 15 }),
    large: col([row([label('{{place}}', 16, 600), label('{{temp}}°F', 19, 700, end)], high(25)),
      row([col([label('Rain eases by', 16, 500, high(22)), window(46, 60)]), storm(74)], high(92)),
      showers(63), hours(12, 18), rule(blue), label('Chance of rain', 13, 700, high(20)),
      grid(4, [col([label('{{item.time}}', 12, 600), label('{{item.chance}}%', 18, 700, { foreground: blue })], { repeat: '{{hours}}' })])], rain),
    extraLarge: row([
      col([row([storm(42), label('{{place}}', 20, 600), label('{{temp}}°F', 20, 700, { ...end, ...frame(63) })], { spacing: 8, ...high(46) }),
        label('Rain eases by', 18, 500, high(25)), window(55, 70), showers(84), hours(13, 20)], { spacing: 7 }),
      col([label('Chance of rain', 20, 700, high(30)), probability(15)], { padding: 19, background: sky, cornerRadius: 22, ...frame(290) }),
    ], { ...rain, padding: 27, spacing: 32 }),
    tall: col([row([storm(38), label('{{place}}', 18, 700), label('{{temp}}°F', 19, 700, { ...frame(63), ...end })], { spacing: 10, ...high(48) }),
      stack([minute, col([label('{{minutes}}', 65, 700, high(80)), label('min of rain', 16, 600, high(25))], center)], high(192)),
      label('Dry by {{clears}}', 26, 700, { ...center, ...high(38) }), showers(72), hours(13, 20), rule(blue),
      row([label('Chance now', 16, 600), label('{{chance}}%', 22, 800, { ...end, foreground: blue })], high(35)), probability(16)],
      { ...rain, padding: 25, spacing: 11 }),
  } },
  nextData: { ...rainData, clears: '3:30 PM', minutes: 20, chance: 67, temp: 63, rain: [12, 8, 10, 6, 5, 4, 3, 2, 2, 1, ...Array(20).fill(0)] },
};

// A railway ticket with a perforation, destination stamp, rising sun and a
// purely decorative striped stub. Nothing in this fixture is a scannable ticket.
const stock = tone('#fff2d0', '#251c19', '#242e42');
const warm = tone('#f7db9e', '#443029', '#35435c');
const charcoal = tone('#30261f', '#fff4dc', '#ffffff');
const stamp = tone('#9a281b', '#ffae85', '#ffdfb2');
const ticket = { background: stock, foreground: charcoal, padding: 19, spacing: 9 };
const train = n => icon('train', n, stamp, 'tram.fill');
const destination = (size, height) => label('{{to}}', size, 700, { foreground: stamp, ...high(height) }, 'serif');
const departure = (size, height) => label('{{days}} days', size, 800, high(height));
const tear = { type: 'Shape', shape: 'path', d: Array.from({ length: 20 }, (_, i) => `M ${5*i} 50 L ${5*i+2.5} 50`).join(' '),
  stroke: charcoal, strokeWidth: 1.5, ...high(4), opacity: .55 };
const stripes = { type: 'Shape', shape: 'path', fill: charcoal, ...high(28),
  d: [0, 2, 6, 9, 10, 13, 17, 21, 23, 27, 31, 33, 37, 41, 44, 48, 52, 56, 57, 59, 64, 66, 70, 74, 77, 81, 84, 87, 89, 93, 96, 99]
    .map((x, i) => { const r = x + [.55, 1.2, 2, .45][i % 4]; return `M ${x} 0 L ${r} 0 L ${r} 100 L ${x} 100 Z`; }).join(' ') };
const bridge = h => stack([
  { type: 'Shape', shape: 'circle', fill: stamp, ...frame(h * .55, h * .55), offset: { x: 48, y: -h * .15 }, accent: true },
  { type: 'Shape', shape: 'path', fill: warm, d: 'M 0 55 L 20 32 L 33 47 L 53 16 L 82 65 L 100 44 L 100 100 L 0 100 Z' },
  { type: 'Shape', shape: 'path', fill: charcoal, d: 'M 0 84 Q 27 54 52 74 Q 78 90 100 61 L 100 100 L 0 100 Z' },
], high(h));
const journey = { from: 'Tokyo', to: 'Kyoto', days: 12, date: 'APR 18', time: '08:12', service: 'Hikari 503', coach: '07', seat: '14 A', duration: '2h 34m' };
const detail = (caption, value) => col([label(caption, 12, 700, high(18)), label(value, 20, 700, high(29), 'monospaced')]);
const trip = {
  request: 'How long till my train trip to Kyoto? Make it feel like a ticket.',
  args: { title: 'Kyoto by rail', data: journey, layout: {
    small: col([row([train(20), label('{{date}}', 12, 700, end)], high(23)), destination(35, 44), tear, departure(24, 35)],
      { ...ticket, padding: 15, spacing: 5 }),
    medium: row([col([label('{{from}} to', 14, 500, high(21)), destination(43, 54), label('{{date}}  /  {{time}}', 13, 700, high(22), 'monospaced')]),
      col([train(26), departure(23, 34), stripes], { ...frame(120), ...center, spacing: 6, padding: 9, background: warm, cornerRadius: 15 })],
      { ...ticket, padding: 14, spacing: 6 }),
    large: col([row([train(25), label('{{service}}', 16, 700), label('{{date}}', 14, 700, { ...frame(76), ...end })], { spacing: 9, ...high(28) }),
      row([destination(46, 59), label('{{days}} days', 23, 800, { ...frame(110), ...end })], high(62)), bridge(91), tear,
      row([detail('DEPART', '{{time}}'), detail('CAR', '{{coach}}'), detail('SEAT', '{{seat}}')]), stripes], { ...ticket, spacing: 6 }),
    extraLarge: row([col([row([train(32), label('{{from}}   /   {{service}}', 18, 600)], { ...high(37), spacing: 10 }),
      destination(64, 86), bridge(126)], { spacing: 7 }), { type: 'Divider', foreground: charcoal, opacity: .4, frame: { width: 1 } },
      col([label('DEPARTURE IN', 14, 700, high(21)), departure(46, 58), tear, grid(2, [detail('DATE', '{{date}}'), detail('TIME', '{{time}}'), detail('CAR', '{{coach}}'), detail('SEAT', '{{seat}}')]), stripes],
        { spacing: 8, ...frame(256) })], { ...ticket, spacing: 24, padding: 26 }),
    tall: col([row([train(35), label('RAIL PASS', 18, 800, end)], high(40)), label('{{from}} to', 22, 500, high(29)), destination(68, 89),
      bridge(144), tear, col([label('DEPARTURE IN', 13, 700, high(20)), departure(43, 55)], { ...high(99), ...center, background: warm, cornerRadius: 16 }),
      grid(2, [detail('SERVICE', '{{service}}'), detail('JOURNEY', '{{duration}}'), detail('DATE', '{{date}}'), detail('TIME', '{{time}}'),
        detail('CAR', '{{coach}}'), detail('SEAT', '{{seat}}')], { spacing: 5 }), stripes], { ...ticket, padding: 24, spacing: 7 }),
  } }, nextData: { ...journey, days: 11 },
};

// Ticker: a consistent time axis and an explicit sign, not just red or green.
const terminal = tone('#e9faf3', '#0b201e', '#152737');
const panel = tone('#c8f1e2', '#113730', '#203b50');
const main = tone('#09342c', '#f3fff8', '#ffffff');
const move = tone('#00654b', '#5df5c7', '#95eeff');
const market = { background: terminal, foreground: main, spacing: 8, padding: 19 };
const equity = { code: 'BAY', company: 'Bay Robotics', price: '148.72', change: '+2.46%', delta: '+3.57',
  high: '149.21', low: '143.68', open: '145.15', volume: '1.82M', time: '15:22',
  line: [145.15, 145.82, 145.21, 143.68, 144.8, 145.1, 144.9, 146.4, 146.6, 145.9, 146.6, 146.1, 147.2, 148.8, 147, 148.1, 147.7, 149.21, 148.72],
  trades: [13, 12, 5, 8, 7, 3, 6, 6, 3, 10, 8, 5, 4, 16, 19, 8, 12, 14, 6],
};
const chip = (size, w, h) => label('{{change}}', size, 800, { ...center, ...frame(w, h), foreground: move, background: panel, cornerRadius: h / 2 });
const price = (size, h) => label('${{price}}', size, 700, high(h));
const trace = (style, h, thickness = 3) => ({ type: 'Chart', style, thickness, values: '{{line}}', fill: move, accent: true, ...high(h) });
const volume = h => ({ type: 'Chart', style: 'bar', values: '{{trades}}', fill: move, opacity: .65, ...high(h) });
const ticks = s => row([label('09:30', s, 500), label('12:30', s, 500, center), label('{{time}}', s, 500, end)], high(19));
const numbers = () => [detail('OPEN', '{{open}}'), detail('VOLUME', '{{volume}}'), detail('LOW', '{{low}}'), detail('HIGH', '{{high}}')];
const ticker = {
  request: 'Track my stock at a glance, especially the intraday swings.',
  args: { title: 'BAY intraday', data: equity, layout: {
    small: col([row([label('{{code}}', 18, 800), chip(12, 68, 24)], high(26)), price(28, 37), trace('line', 44, 2.5),
      label('Today  /  {{time}}', 11, 500, high(15))], { ...market, spacing: 3, padding: 14 }),
    medium: row([col([label('{{code}}', 16, 800, high(23)), price(31, 43), chip(14, 94, 28)], { spacing: 6, ...frame(129) }),
      col([trace('area', 83), ticks(10)], { spacing: 7 })], { ...market, spacing: 16 }),
    large: col([row([label('{{code}}  /  {{company}}', 17, 700), chip(15, 89, 29)], high(31)),
      row([price(42, 56), label('{{delta}}', 20, 700, { ...end, ...frame(87), foreground: move })], high(60)), trace('area', 90), ticks(13), rule(main),
      row([detail('DAY LOW', '{{low}}'), detail('DAY HIGH', '{{high}}')])], { ...market, padding: 22 }),
    extraLarge: row([col([row([label('{{code}}', 25, 800), chip(16, 99, 32)], high(35)), price(44, 61),
      label('{{company}}', 16, 500, high(24)), rule(main), grid(2, numbers(), { spacing: 10 })], { ...frame(243), spacing: 8 }),
      col([row([label('INTRADAY', 13, 700), label('{{delta}} USD', 15, 700, { ...end, foreground: move })], high(24)), trace('line', 141),
        volume(54), ticks(12)], { spacing: 10 })], { ...market, padding: 26, spacing: 35 }),
    tall: col([row([label('{{code}}', 30, 800), chip(17, 106, 36)], high(41)), label('{{company}}', 18, 600, high(27)),
      price(62, 82), label('{{delta}} USD today', 19, 700, { ...high(28), foreground: move }), trace('area', 175, 4), ticks(14),
      row([label('VOLUME', 13, 700), label('{{volume}}', 15, 700, end)], high(20)), volume(61), rule(main), grid(2, numbers(), { spacing: 8 })],
      { ...market, padding: 24, spacing: 10 }),
  } }, nextData: { ...equity, price: '149.02', delta: '+3.87', change: '+2.67%', volume: '1.89M', time: '15:40', line: [...equity.line, 149.02], trades: [...equity.trades, 9] },
};

export const designs = { weather, trip, ticker };
