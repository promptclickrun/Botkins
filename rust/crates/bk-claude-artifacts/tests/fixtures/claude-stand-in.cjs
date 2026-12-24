// The stand-in of `claude-stand-in.sh` for Windows, which starts no shell script. It takes the same script in $SCEN, but for
// the lines that only the tests of Unix write (SPAWN, TRAP and FLOOD).
const fs = require('node:fs');

const input = require('node:readline').createInterface({ input: process.stdin })[Symbol.asyncIterator]();
// Reads one line it is told and appends it to $LOG. False when nothing more comes.
const heard = async () => {
  const { value, done } = await input.next();
  if (!done) fs.appendFileSync(process.env.LOG, value + '\n');
  return !done;
};
const write = (to, text) => new Promise((done) => to.write(text + '\n', done));

(async () => {
  await heard();
  let code = 0;
  for (const line of fs.readFileSync(process.env.SCEN, 'utf8').split('\n').slice(0, -1)) {
    if (line === 'WAIT') {
      if (!(await heard())) { code = 3; break; }
    } else if (line.startsWith('EXIT:')) {
      code = Number(line.slice(5));
      break;
    } else if (line.startsWith('ERR:')) {
      await write(process.stderr, line.slice(4));
    } else if (line.startsWith('SLEEP:')) {
      await new Promise((done) => setTimeout(done, Number(line.slice(6)) * 1000));
    } else {
      await write(process.stdout, line);
    }
  }
  process.exit(code);
})();
