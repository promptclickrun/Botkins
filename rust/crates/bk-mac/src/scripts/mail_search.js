
function boxesOf(boxes, prefix, depth, out) {
  const names = boxes.name();
  for (let i = 0; i < names.length; i++) {
    const path = prefix + names[i];
    out.push({ name: names[i], path: path, box: boxes[i] });
    if (depth < 3) boxesOf(boxes[i].mailboxes, path + "/", depth + 1, out);
  }
}
function findBoxes(Mail, accountName, wanted) {
  const found = [];
  const want = wanted.toLowerCase();
  for (const account of Mail.accounts()) {
    if (accountName && account.name().toLowerCase() !== accountName.toLowerCase()) continue;
    const all = [];
    boxesOf(account.mailboxes, "", 0, all);
    for (const entry of all)
      if (entry.path.toLowerCase() === want || entry.name.toLowerCase() === want) found.push({ account: account.name(), box: entry.box });
  }
  return found;
}
function clip(text, max) {
  const value = text == null ? "" : String(text);
  return value.length > max ? value.slice(0, max) : value;
}

function run(argv) {
  const input = JSON.parse(argv[0]);
  const Mail = Application("Mail");
  const conditions = [{ dateReceived: { _greaterThan: new Date(input.since) } }];
  if (input.before != null) conditions.push({ dateReceived: { _lessThan: new Date(input.before) } });
  if (input.sender) conditions.push({ sender: { _contains: input.sender } });
  if (input.subject) conditions.push({ subject: { _contains: input.subject } });
  let sources;
  if (input.mailbox) {
    const found = findBoxes(Mail, input.account, input.mailbox);
    if (!found.length) return JSON.stringify({ error: "mailbox" });
    sources = found.map(function (f) { return f.box.messages; });
  } else {
    sources = [Mail.inbox.messages];
  }
  const hits = [];
  for (const messages of sources) {
    const matches = messages.whose({ _and: conditions });
    const refs = matches();
    const dates = matches.dateReceived();
    for (let i = 0; i < refs.length; i++) hits.push({ ref: refs[i], at: dates[i] });
  }
  hits.sort(function (a, b) { return b.at - a.at; });
  const out = hits.slice(0, input.limit).map(function (hit) {
    const m = hit.ref;
    let mailbox = "";
    let account = "";
    try {
      const box = m.mailbox();
      mailbox = box.name();
      account = box.account().name();
    } catch (e) {}
    return {
      id: m.id(),
      account: account,
      mailbox: mailbox,
      from: clip(m.sender(), 300),
      subject: clip(m.subject(), 300),
      date: hit.at.toISOString(),
      read: m.readStatus()
    };
  });
  return JSON.stringify({ total: hits.length, messages: out });
}
