"""Run with Python 3 and ffmpeg built with flite, on Linux. No microphone input."""
import base64, ctypes, json, pathlib, resource, subprocess, sys, time
lib = ctypes.CDLL(sys.argv[1])
lib.bk_asr.restype = ctypes.c_void_p
lib.bk_asr_free.argtypes = [ctypes.c_void_p]
root = sys.argv[2].encode()

def call(op, **kw):
    reply = lib.bk_asr(root, json.dumps(dict(op=op, id=1, **kw)).encode())
    try:
        value = json.loads(ctypes.string_at(reply))
        assert not value.get("error"), op
        return value
    finally:
        lib.bk_asr_free(reply)

assert call("check")["installed"]
for text in ["the quick brown fox jumps over the lazy dog", "please read my next message", "turn on the lights in the kitchen"]:
    pcm = subprocess.check_output(["ffmpeg", "-loglevel", "error", "-f", "lavfi", "-i",
        f"flite=text='{text}':voice=slt", "-ar", "16000", "-f", "s16le", "-"])
    start = time.monotonic()
    cpu = time.process_time()
    call("open")
    ready = time.monotonic()
    first = None
    for i in range(0, len(pcm), 3200):
        part = call("push", pcm=base64.b64encode(pcm[i:i+3200]).decode())
        if part["text"] and first is None:
            first = (i+3200)/32000
    stop = time.monotonic()
    final = call("finish")["text"]
    end = time.monotonic()
    print(text, "=>", final, dict(length=len(pcm)/32000, first_audio_s=first,
        open_ms=round(1000*(ready-start)), decode_ms=round(1000*(end-ready)),
        finish_ms=round(1000*(end-stop)), cpu_s=round(time.process_time()-cpu,3),
        peak_KiB=resource.getrusage(resource.RUSAGE_SELF).ru_maxrss))
