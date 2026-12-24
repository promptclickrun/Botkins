"""Runs a program on a pseudo terminal of a given size, sends it keys, and prints what it wrote after each step as JSON.

Input (JSON on standard input): { "argv": [...], "env": {...}, "cwd": "...", "size": [columns, rows], "steps": [[keys, seconds_to_wait], ...],
                          "until": text the first step also waits for }
Output (JSON on standard output): { "outputs": [text after each step], "code": exit code or null, "termios": [before, after] }
The keys of a step are sent as they are. A step waits until the program has been quiet for `seconds_to_wait`.
After the last step, a program that has given the screen back is ending: "ending" is written to standard error, so that the
service can drop the requests it holds open. (The JavaScript program stays alive while one is pending.)
"""
import fcntl, json, os, pty, select, signal, struct, subprocess, sys, termios, time

spec = json.load(sys.stdin)
master, slave = pty.openpty()
columns, rows = spec["size"]
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, columns, 0, 0))
before = termios.tcgetattr(slave)[:4]


def own_terminal():
    os.setsid()
    fcntl.ioctl(0, termios.TIOCSCTTY, 0)


process = subprocess.Popen(spec["argv"], stdin=slave, stdout=slave, stderr=slave, env=spec["env"], cwd=spec.get("cwd"), preexec_fn=own_terminal, close_fds=True)
os.close(slave)


def drain(quiet, limit=8.0, until=b""):
    out = b""
    start = time.time()
    last = time.time()
    while time.time() - start < limit:
        ready, _, _ = select.select([master], [], [], 0.05)
        if ready:
            try:
                data = os.read(master, 65536)
            except OSError:
                break
            if not data:
                break
            out += data
            last = time.time()
        elif time.time() - last >= quiet and until in out:
            break
    return out.decode("utf-8", "replace")


outputs = []
for index, (keys, quiet) in enumerate(spec["steps"]):
    if keys:
        try:
            os.write(master, keys.encode("utf-8"))
        except OSError:
            pass  # it ended already
    # A program takes a while to start on a busy computer: the first step waits for what it is asked to see.
    outputs.append(drain(quiet, 30.0, spec.get("until", "").encode("utf-8")) if index == 0 else drain(quiet))
everything = "".join(outputs)
if everything.rfind("\x1b[?1049l") > everything.rfind("\x1b[?1049h"):
    print("ending", file=sys.stderr, flush=True)
deadline = time.time() + 5
while process.poll() is None and time.time() < deadline:
    outputs[-1] += drain(0.1, 0.3)
code = process.poll()
if code is None:
    process.send_signal(signal.SIGKILL)
after = termios.tcgetattr(master)[:4]
print(json.dumps({"outputs": outputs, "code": code, "termios": [before, after]}))
