# Copyright (c) 2026 Whale Song contributors.
# SPDX-License-Identifier: AGPL-3.0-only
# Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
"""Bounded-memory float PCM processing in the existing RVC NumPy environment."""
import sys
import numpy as np


def harmony(lead_path, backing_path):
    """Estimate shared, centred singing on 20 ms blocks. Never gate on volume alone."""
    lead = np.memmap(lead_path, "<f4", "r+").reshape(-1, 2)
    backing = np.memmap(backing_path, "<f4", "r+").reshape(-1, 2)
    length = min(len(lead), len(backing))
    hop = 882
    if length < hop * 15:
        return 0
    # Use bounded batches even for long tracks. Analysis uses mid and side power
    # and the zero-lag cross product of the two mid channels.
    count = (length + hop - 1) // hop
    stats = np.zeros((4, count), dtype="d")
    for i in range(0, count, 512):
        end = min(length, (i+512)*hop)
        a, b = lead[i*hop:end], backing[i*hop:end]
        x, y = a.mean(axis=1), b.mean(axis=1)
        side = (b[:, 0] - b[:, 1]) * .5
        for row, energy in enumerate((x*x, y*y, side*side, x*y)):
            values = np.add.reduceat(energy, np.arange(0, len(x), hop), dtype="d") / hop
            stats[row, i:i+len(values)] = values
    if not np.isfinite(stats).all():
        raise ValueError("invalid stem samples")

    def average(v, radius):
        w = np.hanning(2 * radius + 3)[1:-1]
        return np.convolve(np.pad(v, radius, mode="edge"), w / w.sum(), mode="valid")

    def ramp(v, low, high):
        return np.clip((v-low)/(high-low), 0, 1)

    a, b, side, cross = (average(v, 12) for v in stats)
    delta = 10*np.log10((b+1e-10)/(a+1e-10))
    centre = 10*np.log10((b+1e-10)/(side+1e-10))
    similarity = cross / np.sqrt((a+1e-10)*(b+1e-10))
    active = ramp(10*np.log10(b+1e-10), -46, -33)
    shared = ramp(similarity, .14, .42) * ramp(delta, -12, -3)
    # Require an audible, correlated local reference; a quiet or absent
    # lead alone is not evidence that a centred backing singer is the lead.
    raw_a, raw_b, _, raw_cross = stats
    reference = ramp(10*np.log10(raw_a+1e-10), -51, -36)
    instantaneous = raw_cross / np.sqrt((raw_a+1e-10)*(raw_b+1e-10))
    confirmed = reference * ramp(instantaneous, .18, .44)
    evidence = active * ramp(centre, 1, 4) * shared
    weight = average(ramp(average(evidence, 14), .16, .58), 7) * confirmed
    if not np.any(weight > .15):
        return 0

    # Subtract/add only the component projected onto the original lead
    # reference. Moving the entire backing centre would also move independent
    # harmonies that sing at the same time. Local lead silence yields zero.
    gain = .97 * np.clip(raw_cross / (raw_a+1e-10), 0, 3.) * weight
    for start in range(0, length, hop*512):
        end = min(length, start+hop*512)
        i, j = max(0, start//hop-1), min(count, end//hop+2)
        w = np.interp(np.arange(start, end), (np.arange(i, j)+.5)*hop,
                      gain[i:j]).astype("f")[:, None]
        x, y = lead[start:end], backing[start:end]
        matched = x.mean(axis=1, keepdims=True) * w
        x += matched
        y -= matched
    lead.flush()
    backing.flush()
    return round(float(weight.sum()) * .02, 2)


def deess(source, destination, depth, soften=0.):
    x = np.memmap(source, "<f4", "r")
    size, hop, batch = 1024, 256, 768
    window = np.sqrt(np.hanning(size + 1)[:-1] / 2).astype("f")
    mask = np.interp(np.fft.rfftfreq(size, 1 / 40000),
                     [0, 3900, 5700, 9000, 12800, 20000], [0, 0, 1, 1, 0, 0]).astype("f")
    # A separate, shallow dynamic cut for narrow, ringing upper harmonics.
    # Keep low formants, breath noise and the attacks of consonants intact.
    band = np.interp(np.fft.rfftfreq(size, 1 / 40000),
                     [0, 1850, 2900, 5900, 8000, 20000], [0, 0, 1, 1, 0, 0])
    envelope = np.zeros_like(band)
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
            if soften > 0:
                power = np.abs(spec)**2
                # Compare each peak against a roughly 1 kHz neighbourhood.
                acc = np.cumsum(np.pad(power, ((0, 0), (14, 13))), axis=1, dtype="d")
                local = (acc[:, 27:] - acc[:, :-27]) / 27
                prominence = 10*np.log10((power+1e-10)/(local+1e-10))
                level = 10*np.log10(power * 8 / size**2 + 1e-12)
                peaks = np.clip((prominence-6.)/5., 0, 1) * np.clip((level+57)/20, 0, 1)
                spread = np.pad(peaks, ((0, 0), (2, 2)))
                peaks = np.maximum.reduce([spread[:, j:j+len(band)] * v
                                           for j, v in enumerate((.4, .82, 1., .82, .4))])
                for k, target in enumerate(peaks):
                    envelope += (target-envelope)*np.where(target>envelope, .32, .115)
                    peaks[k] = envelope
                gain *= 10**(-soften*peaks*band/20)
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
    mode, src, dest, *values = sys.argv[1:]
    if mode == "harmony":
        print(harmony(src, dest))
    else:
        {"deess": deess, "room": room, "soften": deess}[mode](src, dest, *map(float, values))
