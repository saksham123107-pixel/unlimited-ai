#!/usr/bin/env python3
"""Prime AI launch film — 30s beat-synced synth track (120 BPM, drop @ 11.0s).

Timeline (locked with the Remotion composition):
  0-6   terminal setup (sparse, sub swell)
  6-11  opencode.json cascade (build + riser 8-11)
  11.0  DROP  -> chat scene snap (impact + full groove)
  14-15.5 reply streams (soft chimes), reveal glow @ 15.5 (bell sparkle)
  18-24 model montage (full groove, chords move Am -> F)
  24    end-card boom, pad thins out
  26    CTA pop (soft bell), 29-30 global fade
"""
import numpy as np
from scipy.signal import lfilter

SR = 44100
DUR = 30.0
N = int(SR * DUR)
BEAT = 0.5          # 120 BPM
DROP = 11.0

rng = np.random.default_rng(7)

L = np.zeros(N)
R = np.zeros(N)


def t_arr(start, dur):
    i0 = max(0, int(start * SR))
    i1 = min(N, int((start + dur) * SR))
    n = i1 - i0
    return np.arange(n) / SR


def add(start, sig, vol=1.0, wide=False):
    """Add mono signal at `start` seconds. wide=True delays R by 6 samples."""
    i0 = max(0, int(start * SR))
    n = min(len(sig), N - i0)
    if n <= 0:
        return
    s = sig[:n] * vol
    L[i0:i0 + n] += s
    off = 6 if wide else 0
    j0 = i0 + off
    if j0 + n <= N:
        R[j0:j0 + n] += s


def env_ad(n, a, d, hold=0.0):
    """attack-decay envelope in seconds over n samples."""
    t = np.arange(n) / SR
    e = np.ones(n)
    na = max(1, int(a * SR))
    if na < n:
        e[:na] = np.linspace(0, 1, na)
    nd = max(1, int(d * SR))
    nd = min(nd, n)
    tail = e[n - nd:]
    e[n - nd:] = tail * np.linspace(1, 0, nd)
    return e


def kick(vol=1.0):
    dur = 0.30
    t = t_arr(0, dur)
    f = 110 * np.exp(-t * 28) + 42
    ph = 2 * np.pi * np.cumsum(f) / SR
    return np.sin(ph) * np.exp(-t * 16) * vol


def sub_note(freq, dur, decay=6.0, vol=1.0):
    t = t_arr(0, dur)
    return np.sin(2 * np.pi * freq * t) * np.exp(-t * decay) * vol


def snare(vol=1.0):
    dur = 0.22
    n = int(dur * SR)
    t = t_arr(0, dur)
    noise = rng.standard_normal(n)
    # cheap high-pass: first difference
    noise = np.diff(noise, prepend=0.0)
    body = np.sin(2 * np.pi * 195 * t) * np.exp(-t * 40)
    return (noise * np.exp(-t * 22) * 0.8 + body * 0.5) * vol


def hat(vol=1.0):
    dur = 0.05
    n = int(dur * SR)
    t = t_arr(0, dur)
    noise = np.diff(rng.standard_normal(n), prepend=0.0)
    return noise * np.exp(-t * 90) * vol


def bell(freq, dur=1.2, vol=1.0):
    t = t_arr(0, dur)
    s = (np.sin(2 * np.pi * freq * t)
         + 0.4 * np.sin(2 * np.pi * freq * 2.01 * t) * np.exp(-t * 6)
         + 0.2 * np.sin(2 * np.pi * freq * 2.7 * t) * np.exp(-t * 9))
    return s * np.exp(-t * 3.2) * vol


def tick(vol=1.0):
    dur = 0.006
    n = int(dur * SR)
    noise = np.diff(rng.standard_normal(n), prepend=0.0)
    return noise * vol


def saw_pad(freq, dur, vol=1.0, detune=0.0025, bright=1.15):
    """band-limited-ish detuned saw pair via additive harmonics."""
    t = t_arr(0, dur)
    s = np.zeros(len(t))
    for h in range(1, 11):
        amp = 1.0 / (h ** bright)
        for dt in (-detune, detune):
            f = freq * (1 + dt) * h
            if f < 15000:
                s += amp * np.sin(2 * np.pi * f * t + rng.uniform(0, 6.28))
    s /= 2.4
    return s * vol


def whoosh(dur=0.3, vol=1.0):
    n = int(dur * SR)
    t = t_arr(0, dur)
    noise = np.diff(rng.standard_normal(n), prepend=0.0)
    noise = lfilter([1.0], [1.0, -0.85], noise)  # gentle low-pass
    return noise * (t / dur) ** 2 * vol


def riser(dur=3.0, vol=1.0):
    n = int(dur * SR)
    t = t_arr(0, dur)
    noise = np.diff(rng.standard_normal(n), prepend=0.0)
    noise = noise / np.abs(noise).max() * (t / dur) ** 2.2
    f = 150 * (800 / 150) ** (t / dur)
    sweep = np.sin(2 * np.pi * np.cumsum(f) / SR) * (t / dur) ** 2
    return (noise * 0.7 + sweep * 0.5) * vol


# ---------------------------------------------------------------- drums
t_beats = np.arange(0, 29.5, BEAT)
for tb in t_beats:
    if tb >= 28.0:
        break
    if tb < 6:
        v = 0.34
    elif tb < DROP:
        v = 0.5 if tb % 1.0 < 0.01 else 0.38
    elif tb < 24:
        v = 0.85 if tb % 1.0 < 0.01 else 0.6
    else:
        v = 0.5
    add(tb, kick(), v)

for tb in np.arange(DROP, 24.0, 1.0):
    add(tb, snare(), 0.32)

for tb in np.arange(DROP + 0.25, 24.0, BEAT):
    add(tb, hat(), 0.10, wide=True)

# ---------------------------------------------------------------- bass / sub
add(0.0, sub_note(55, 3.2, decay=1.1, vol=1.0), 0.26)          # opening sub swell
for tb in np.arange(3.0, 28.0, BEAT):
    if tb >= 24:
        v = 0.22
    elif tb >= DROP:
        v = 0.42 if tb % 1.0 < 0.01 else 0.26
    else:
        v = 0.18 if tb % 1.0 < 0.01 else 0.12
    f = 55.0
    if DROP <= tb < 18 and tb % 1.0 >= 0.49:
        f = 110.0                                              # octave pop
    if 18 <= tb < 24:
        f = 87.31 if tb % 2.0 < 0.01 else 55.0                 # F under-bar
    add(tb, sub_note(f, 0.46, decay=7.0), v)

# ---------------------------------------------------------------- pads
A = [110.0, 130.81, 164.81]        # Am
F = [87.31, 110.0, 130.81]         # F
pad_blocks = [
    (0.0, 6.0, A, 0.045, 1.8, 0.6),
    (6.0, DROP, A, 0.10, 0.9, 0.4),
    (DROP, 18.0, A, 0.16, 0.25, 0.25),
    (18.0, 24.0, F, 0.16, 0.25, 0.25),
    (24.0, 30.0, A, 0.085, 0.6, 1.6),
]
for (p0, p1, chord, vol, atk, rel) in pad_blocks:
    dur = p1 - p0
    seg = np.zeros(int(dur * SR))
    for fq in chord:
        seg += saw_pad(fq, dur)
    t = t_arr(0, dur)
    e = np.minimum(1.0, t / atk) * np.minimum(1.0, (dur - t) / rel)
    add(p0, seg * e, vol, wide=True)

# ---------------------------------------------------------------- build + hits
add(8.0, riser(3.0), 0.30)
add(DROP, sub_note(42, 1.4, decay=3.0), 0.95)                  # drop boom
crash_n = int(0.6 * SR)
crash = np.diff(rng.standard_normal(crash_n), prepend=0.0)
add(DROP, crash * env_ad(crash_n, 0.005, 0.6), 0.30, wide=True)
add(24.0, sub_note(45, 1.0, decay=4.0), 0.5)                   # end-card boom

for tc in (5.7, 17.7, 23.7):
    add(tc, whoosh(), 0.16, wide=True)

# ---------------------------------------------------------------- bells
add(14.0, bell(659.26), 0.22, wide=True)                       # reply starts
add(15.5, bell(880.0), 0.26, wide=True)                        # "Prime AI" glow snap
add(15.62, bell(1046.5), 0.18, wide=True)
add(26.0, bell(880.0, dur=0.9), 0.16, wide=True)               # CTA pop

# ---------------------------------------------------------------- UI ticks
for i in range(46):                                            # terminal line 1
    add(0.5 + i * (1.7 / 45), tick(), 0.11)
for i in range(43):                                            # terminal line 2
    add(2.3 + i * (1.5 / 42), tick(), 0.11)
for ln in range(6):                                            # json cascade
    base = 6.3 + ln * (3.2 / 6)
    for k, v in ((0.0, 0.12), (0.14, 0.08), (0.27, 0.08)):
        add(base + k, tick(), v)
add(12.0, tick(), 0.16)                                        # "hlo" send
for wt in (12.7, 13.0, 13.3):                                  # typing dots
    add(wt, tick(), 0.06)
for wt in (14.0, 14.4, 14.8, 15.2):                            # reply words
    add(wt, tick(), 0.08)

# ---------------------------------------------------------------- master
mix_l, mix_r = L.copy(), R.copy()
fade = np.ones(N)
fi = int(0.05 * SR)
fade[:fi] = np.linspace(0, 1, fi)
fo = int(1.0 * SR)
fade[-fo:] = np.linspace(1, 0, fo)
mix_l *= fade
mix_r *= fade

peak = max(np.abs(mix_l).max(), np.abs(mix_r).max())
mix_l = np.tanh(mix_l / peak * 1.1) / 1.1 * peak                # soft clip
mix_r = np.tanh(mix_r / peak * 1.1) / 1.1 * peak
mix_l *= 0.95 / max(np.abs(mix_l).max(), 1e-9)
mix_r *= 0.95 / max(np.abs(mix_r).max(), 1e-9)

stereo = np.stack([mix_l, mix_r], axis=1)
pcm = (stereo * 32767).astype(np.int16)

import wave
out = "/home/z/my-project/video/public/music.wav"
with wave.open(out, "wb") as w:
    w.setnchannels(2)
    w.setsampwidth(2)
    w.setframerate(SR)
    w.writeframes(pcm.tobytes())
print("wrote", out, f"{pcm.shape[0]/SR:.1f}s")
