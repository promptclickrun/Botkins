# Optional shortcuts: native kinds

Read this only when a shortcut is clearly enough, or the person asks for one of these exact views. A designed `layout` is the default. A shortcut skips the image review: `render_widget` shows the card in one step and returns `{displayed, saved}`. Older phones that cannot draw a layout also fall back to a plain list.

Each example is a complete call. Use plain text, a `title` of up to 60 characters and at most 40 `items`. Never copy sample numbers into a real widget.

## Forecast

Give 1 to 10 local days in date order. Set `unit` to `°C` or `°F`. Each day needs `label`, numeric `high` and `low`, and one `condition`: `sun`, `partly-cloudy`, `cloud`, `rain`, `storm`, `snow`, `fog` or `wind`. Put today's observed temperature in `value` only when you have it.

```json
{"title":"Montréal","kind":"forecast","size":"large","unit":"°C","items":[
  {"label":"Today","condition":"snow","value":-3,"high":-1,"low":-7},
  {"label":"Thu","condition":"partly-cloudy","high":1,"low":-5},
  {"label":"Fri","condition":"rain","high":6,"low":2},
  {"label":"Sat","condition":"wind","high":3,"low":-2}
]}
```

## Agenda

Use real start `at` and end `until` in Unix milliseconds, sorted by start, without cancellations. Keep the time out of the name. `url` is only for a verified HTTPS meeting link.

```json
{"title":"Studio day","kind":"agenda","size":"medium","items":[
  {"label":"Print review","at":1894093200000,"until":1894095000000,"detail":"Bring color proofs"},
  {"label":"Lighting rehearsal","at":1894097700000,"until":1894100400000},
  {"label":"Portrait session","at":1894107600000,"until":1894111200000}
]}
```

## Progress and metric

`progress` needs a positive `goal` and a nonnegative first `value`. `shape` is `marks` for countable steps, `bar` for distance or `ring` for a cycle. `metric` is a reading without a target and may be signed. Later rows are history, oldest first, for the line chart.

```json
{"title":"Spring reading","kind":"progress","size":"medium","goal":8,"unit":"books","shape":"marks","items":[
  {"label":"Finished","value":5},
  {"label":"W1","value":1},{"label":"W2","value":2},{"label":"W3","value":2},
  {"label":"W4","value":4},{"label":"W5","value":5}
]}
```

```json
{"title":"Grid power","kind":"metric","size":"large","unit":"kW","items":[
  {"label":"Exporting","value":-1.2,"detail":"Negative means export"},
  {"label":"08:00","value":1.5},{"label":"09:00","value":0.7},
  {"label":"10:00","value":-0.4},{"label":"11:00","value":-1.2}
]}
```

## Score, groceries and list

`score` is exactly two sides with whole numbers from 0 to 9999. The person changes it on the phone, so it never refreshes. `groceries` takes an optional known `aisle`. `list` puts the most urgent item first.

```json
{"title":"Table tennis","kind":"score","size":"small","items":[{"label":"Mina","value":9},{"label":"Leo","value":7}]}
```

```json
{"title":"Taco night","kind":"groceries","size":"medium","items":[
  {"label":"Corn tortillas","aisle":"Bakery"},{"label":"Black beans","aisle":"Pantry"},
  {"label":"Limes","aisle":"Produce"},{"label":"Cilantro","aisle":"Produce"}
]}
```

```json
{"title":"Before the train","kind":"list","size":"small","items":[
  {"label":"Download tickets","detail":"No signal at the station"},{"label":"Pack chargers","value":2}
]}
```

## Styling a shortcut

`style` is `ink`, `meadow`, `lilac` or `coast`. `icon` takes a Phosphor `name`, an optional `weight`, `color` (`#rrggbb`), `size` from 12 to 96 and `position` (`left`, `right` or `ring`).

`art` draws vector scenes behind the native text. Each of `small`, `medium`, `large`, `extraLarge` and `tall` is a complete scene with its own `palette` (`bg`, `fg`, `accent` as `#rrggbb`, `fg` at least 4.5:1 on `bg`), an optional `reserve` that keeps text off one side, and up to 48 `layers` (`rect`, `circle`, `path`, `text`, `ring`). Scene boxes default to the family's design points with `fit: contain`. Keep the whole `art` object under 12 KB. A layout replaces all of this with real nodes.

```json
{"title":"Piano practice","kind":"list","size":"medium","items":[
  {"label":"G major scale","detail":"Two octaves, hands together"},
  {"label":"Waltz, bars 9 to 16","detail":"Left hand at 72 bpm"},
  {"label":"Record one take"}
],"art":{
  "palette":{"bg":"#fffaf0","fg":"#202338","accent":"#80382f"},
  "small":{"palette":{"bg":"#fffaf0","fg":"#202338","accent":"#80382f"},"reserve":{"side":"top","fraction":0.18},"layers":[
    {"type":"path","d":"M48 0V21H59V0Z M75 0V21H86V0Z","fill":"#202338"}
  ]},
  "medium":{"palette":{"bg":"#fffaf0","fg":"#202338","accent":"#80382f"},"reserve":{"side":"right","fraction":0.2},"layers":[
    {"type":"path","d":"M340 20H295V30H340Z M340 42H295V52H340Z M340 86H295V96H340Z M340 108H295V118H340Z M340 130H295V140H340Z","fill":"#202338"}
  ]},
  "large":{"palette":{"bg":"#fffaf0","fg":"#202338","accent":"#80382f"},"reserve":{"side":"bottom","fraction":0.23},"layers":[
    {"type":"path","d":"M45 340V278H65V340Z M91 340V278H111V340Z M183 340V278H203V340Z M229 340V278H249V340Z M275 340V278H295V340Z","fill":"#202338"}
  ]},
  "extraLarge":{"palette":{"bg":"#fffaf0","fg":"#202338","accent":"#80382f"},"reserve":{"side":"bottom","fraction":0.18},"layers":[
    {"type":"path","d":"M82 340V295H104V340Z M140 340V295H162V340Z M395 340V295H417V340Z M453 340V295H475V340Z M511 340V295H533V340Z","fill":"#202338"}
  ]},
  "tall":{"palette":{"bg":"#fffaf0","fg":"#202338","accent":"#80382f"},"reserve":{"side":"left","fraction":0.16},"layers":[
    {"type":"path","d":"M0 72H40V92H0Z M0 130H40V150H0Z M0 354H40V374H0Z M0 412H40V432H0Z M0 470H40V490H0Z","fill":"#202338"}
  ]}
}}
```

For a scheduled refresh of a shortcut widget, publish only `items`. A score never refreshes.
