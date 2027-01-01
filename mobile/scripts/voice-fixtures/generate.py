"""Synthetic voiced pulses, right channel only to check actual stereo downmix."""
import math
import pathlib
import struct
import sys
import wave

folder = pathlib.Path(sys.argv[1])
folder.mkdir(exist_ok=True, parents=True)
for rate, seconds, name in [(44100, 16, "stereo44100"), (48000, 23, "stereo48000"), (48000, 1, "short")]:
    with wave.open(str(folder / (name + ".wav")), "wb") as audio:
        audio.setparams((2, 2, rate, 0, "NONE", ""))
        samples = bytearray()
        for i in range(rate * seconds):
            t = i / rate
            pitch = 2 * math.pi * 128 * t
            pulse = math.sin(pitch) + 0.5 * math.sin(4 * pitch) + 0.25 * math.sin(10 * pitch)
            # A loud tone after the cutoff must never reach ASR or the voice encoder.
            value = 31000 * math.sin(2 * math.pi * 900 * t) if t >= 20 else 12000 * pulse * math.sin(2 * math.pi * t) ** 2
            samples.extend(struct.pack("<hh", 0, int(value)))
        audio.writeframes(samples)
