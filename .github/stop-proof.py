"""stop-proof.py gap|deaf: changes the engine, to see what the test says."""
import sys
def change(p, a, b):
    s = open(p).read(); assert s.count(a) == 1, (p, s.count(a)); open(p, 'w').write(s.replace(a, b))
if sys.argv[1] == 'gap':
    # The thread that stops a turn is held up for 50 ms right after it called the message off.
    change('crates/bk-engine/src/stop.rs', '        turn.cancel.cancel();\n        let session = self.open', '        turn.cancel.cancel();\n        tokio::time::sleep(std::time::Duration::from_millis(50)).await;\n        let session = self.open')
else:
    # The message is not called off when its turn is stopped.
    change('crates/bk-engine/src/session.rs', 'self.engine.harness.call(call::SEND, params, turn.cancel.clone())', 'self.engine.harness.call(call::SEND, params, CancellationToken::new())')
