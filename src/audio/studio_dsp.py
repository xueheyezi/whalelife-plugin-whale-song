# Copyright (c) 2026 Whale Song contributors.
# SPDX-License-Identifier: AGPL-3.0-only
# Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
"""Bounded-memory float PCM processing in the existing RVC NumPy environment."""
import sys
import numpy as np


def deess(source, destination, depth):
    x = np.memmap(source, "<f4", "r")
    size, hop, batch = 1024, 256, 768
    window = np.sqrt(np.hanning(size + 1)[:-1] / 2).astype("f")
    mask = np.interp(np.fft.rfftfreq(size, 1 / 40000),
                     [0, 3900, 5700, 9000, 12800, 20000], [0, 0, 1, 1, 0, 0]).astype("f")
    count = (len(x) + size) // hop + 1

    def spectra():
        for i in range(0, count, batch):
            n = min(batch, count - i)
            start = i * hop - size
            end = start + (n - 1) * hop + size
            block = np.pad(x[max(start, 0):end], (max(0, -start), max(end - len(x), 0)))
            frames = np.lib.stride_tricks.sliding_window_view(block, size)[::hop]
            yield i, np.fft.rfft(frames * window)

    # Only reduce strong sibilants. Quiet breaths and the rest of the spectrum stay intact.
    reduction = np.empty(count)
    for i, spec in spectra():
        power = np.abs(spec) ** 2
        high = np.sum(power * mask, axis=1)
        ratio = high / (np.sum(power, axis=1) + 1e-12)
        level = 10 * np.log10(high * 8 / size ** 2 + 1e-12)
        reduction[i:i+len(spec)] = (depth * np.clip((ratio - .055) / .27, 0, 1)
                                    * np.clip((level + 43) / 17, 0, 1))
    smooth = np.convolve(reduction, [.10, .16, .28, .19, .12, .08, .04, .03], mode="same")
    tail = np.zeros(size - hop, dtype="f")
    with open(destination, "wb") as out:
        for i, spec in spectra():
            gain = 10 ** (-smooth[i:i+len(spec), None] * mask[None, :] / 20)
            frames = np.fft.irfft(spec * gain) * window
            span = len(spec) * hop
            y = np.zeros(span + len(tail), dtype="f")
            y[:len(tail)] = tail
            for j, frame in enumerate(frames):
                y[j*hop:j*hop+size] += frame
            tail = y[span:].copy()
            start = i * hop - size
            y[max(-start, 0):max(0, min(span, len(x) - start))].astype("<f4").tofile(out)


def room(source, destination, send_db):
    pair = np.memmap(source, "<f4", "r").reshape(-1, 2)
    wet = np.memmap(destination, "<f4", "w+", shape=pair.shape)
    rng = np.random.default_rng(20261221)
    block, fft = 32768, 65536
    # Deterministic, decorrelated early reflections with a 580 ms diffuse tail.
    for channel in range(2):
        ir = np.zeros(26000, "f")
        decay = rng.standard_normal(len(ir)-1200).astype("f") * np.exp(
            -np.arange(len(ir)-1200) * 6.91 / (44100 * .58))
        ir[1200:] = decay / np.linalg.norm(decay)
        ir[844+channel*104], ir[1451-channel*77], ir[2025+channel*295] = .45, -.28, .19
        impulse = np.fft.rfft(ir, n=fft)
        tail = np.zeros(block)
        for i in range(0, len(pair), block):
            signal = pair[i:i+block, 1]
            y = np.fft.irfft(impulse * np.fft.rfft(signal, n=fft))
            y[:block] += tail
            wet[i:i+block, channel] = y[:len(signal)]
            tail = y[block:]
    # Match the wet energy before applying the user send, then centre the lead.
    dry_energy = wet_energy = 0.
    for i in range(0, len(pair), block):
        dry_energy += np.sum(pair[i:i+block, 0] ** 2, dtype="d")
        wet_energy += np.sum(wet[i:i+block] ** 2, dtype="d") / 2
    factor = np.sqrt(dry_energy / max(wet_energy, 1e-16)) * 10 ** (send_db / 20)
    for i in range(0, len(pair), block):
        part = wet[i:i+block]
        part[:] = (pair[i:i+block, :1] + part * factor) * np.float32(2 ** -.5)
    wet.flush()


if __name__ == "__main__":
    mode, src, dest, value = sys.argv[1:]
    {"deess": deess, "room": room}[mode](src, dest, float(value))
