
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
  const found = findBoxes(Mail, input.account, input.mailbox);
  if (!found.length) return JSON.stringify({ error: "mailbox" });
  for (const f of found) {
    const m = f.box.messages.byId(input.id);
    try { m.subject(); } catch (e) { continue; }
    m.readStatus = input.read;
    return JSON.stringify({ id: input.id, read: m.readStatus() });
  }
  return JSON.stringify({ error: "message" });
}
