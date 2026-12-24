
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
  const out = [];
  let more = false;
  for (const account of Mail.accounts()) {
    const all = [];
    boxesOf(account.mailboxes, "", 0, all);
    const name = account.name();
    for (const entry of all) {
      if (out.length >= input.max) { more = true; break; }
      out.push({ account: name, mailbox: entry.path, unread: entry.box.unreadCount() });
    }
    if (more) break;
  }
  return JSON.stringify({ mailboxes: out, more: more });
}
