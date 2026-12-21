/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { NATURAL_EFFECTS } from "../../src/audio/effects.ts";
import { ProcessRunner } from "../../src/audio/runner.ts";
import { renderStudioMix } from "../../src/audio/studio.ts";
import type { CoverInput } from "../../src/audio/types.ts";

const python = process.env.WHALE_SONG_DSP_PYTHON ?? (process.platform === "win32" ? "python" : "python3");
const ffmpeg = process.env.WHALE_SONG_DSP_FFMPEG ?? "ffmpeg";
const ready = spawnSync(ffmpeg, ["-version"]).status === 0 &&
  spawnSync(python, ["-I", "-B", "-c", "import numpy"]).status === 0;
const required = process.env.WHALE_SONG_DSP_REQUIRED === "1";
const rate = 44100;

function wav(channels: number, samples: (frame: number, channel: number) => number) {
  const size = rate * channels * 2;
  const b = Buffer.alloc(44 + size);
  b.write("RIFF"); b.writeUInt32LE(36 + size, 4); b.write("WAVEfmt ", 8);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(channels, 22);
  b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * channels * 2, 28);
  b.writeUInt16LE(channels * 2, 32); b.writeUInt16LE(16, 34);
  b.write("data", 36); b.writeUInt32LE(size, 40);
  for (let f = 0; f < rate; f++) for (let c = 0; c < channels; c++) {
    b.writeInt16LE(Math.round(samples(f, c) * 32760), 44 + 2 * (f * channels + c));
  }
  return b;
}
function pcm(file: Buffer) {
  let p = 12; let channels = 0;
  while (p + 8 <= file.length) {
    const id = file.toString("ascii", p, p + 4);
    const len = file.readUInt32LE(p + 4);
    if (id === "fmt ") {
      channels = file.readUInt16LE(p + 10);
      assert.equal(file.readUInt32LE(p + 12), rate);
      assert.equal(file.readUInt16LE(p + 22), 16);
    }
    if (id === "data") {
      assert.ok(channels === 1 || channels === 2);
      const v = new Float64Array(len / 2);
      for (let n = 0; n < v.length; n++) v[n] = file.readInt16LE(p + 8 + n * 2) / 32768;
      return { channels, v };
    }
    p += 8 + len + (len & 1);
  }
  throw new Error("WAV 无 data chunk");
}
function signal(v: Float64Array, stride: number, channel: number, from: number, to: number, frequency?: number) {
  let sum = 0, quad = 0;
  for (let i = from; i < to; i++) {
    const x = v[i * stride + channel];
    if (frequency) {
      const a = i * frequency * Math.PI * 2 / rate;
      sum += x * Math.cos(a); quad += x * Math.sin(a);
    } else sum += x * x;
  }
  return frequency ? Math.hypot(sum, quad) * 2 / (to - from) : Math.sqrt(sum / (to - from));
}
test("studio mix renders real FFmpeg/NumPy: stereo, de-ess, wet tail, gain and mono", {
  skip: !ready && !required ? "FFmpeg or Python/NumPy unavailable" : false,
}, async (t) => {
  assert.ok(ready, "studio DSP test requires FFmpeg and Python with NumPy");
  const root = await mkdtemp(join(tmpdir(), "whale-studio-dsp-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const lead = join(root, "lead.wav"), backing = join(root, "backing.wav");
  const tone = (i: number, hz: number) => Math.sin(i * 2 * Math.PI * hz / rate);
  await writeFile(lead, wav(1, i => i < rate / 2 ? .14 * tone(i, 430) + .35 * tone(i, 6800) : 0));
  await writeFile(backing, wav(2, (i, c) => .12 * tone(i, c === 0 ? 310 : 1220)));
  const msst = { executable: python, root, script: "not invoked", modelType: "not invoked", configPath: "not invoked", checkpointPath: "not invoked" };
  const runner = new ProcessRunner();
  const paths: string[][] = [];
  async function runMix(name: string, patch: Partial<typeof NATURAL_EFFECTS>, gain: number, channels: 1 | 2) {
    const stageRoot = join(root, name); await mkdir(stageRoot);
    const output = join(stageRoot, "out.wav");
    const input: CoverInput = { sourcePath: lead, sourceSha256:"synthetic",toolFingerprint:"test-tools",
      workDir: stageRoot, finalRoot: stageRoot, artifactId:"synthetic", selection: { kind:"full" },
      voice: {kind:"rvc", id:"synthetic", name:"synthetic", modelPath:"not invoked", modelSha256:"not invoked", fingerprint:"synthetic"},
      voiceOptions: {pitchSemitones:0,speakerId:0,indexRate:0,protect:.33,rmsMixRate:.75,preset:"natural"},
      mix: { effects:{...NATURAL_EFFECTS,presenceDb:0,gateThreshold:0,...patch},
        leadGain:gain, instrumentalGain:1, harmonyGain:1,preserveHarmony:false,alignLeadToOriginal:false,limiterLimit:.95,sampleRate:rate,channels},
      toolchain: {ffmpeg,ffprobe:"ffprobe",msst,rvc:{executable:python,root,cliPath:"not invoked"}}, exportMp3:false };
    const args: string[] = [];paths.push(args);
    await renderStudioMix({
      input,stageRoot,converted:lead,reference:lead,instrumental:backing,output,onMix(){},
      async run(stage, spec) {
        const result = await runner.run({...spec,timeoutMs:30_000});
        assert.equal(result.exitCode,0,`${stage}: ${result.stderr}`);
        args.push(...spec.args);
        return result;
      },
    });
    return pcm(await readFile(output));
  }
  const dry = await runMix("dry",{deEssDb:0,roomDb:-60},1,2);
  const effects = await runMix("effects",{deEssDb:8,roomDb:-19},.8,2);
  const mono = await runMix("mono",{stereo:false,deEssDb:0,roomDb:-60},.4,1);
  assert.equal(dry.channels,2); assert.equal(effects.channels,2); assert.equal(mono.channels,1);
  const dryHigh = signal(dry.v,2,0,2000,17000,6800);
  const wetHigh = signal(effects.v,2,0,2000,17000,6800);
  assert.ok(wetHigh < dryHigh * .75, `sibilance residual: ${wetHigh}/${dryHigh}`);
  assert.ok(signal(dry.v,2,0,1000,17000,310) > signal(dry.v,2,1,1000,17000,310)*5);
  assert.ok(signal(dry.v,2,1,1000,17000,1220) > signal(dry.v,2,0,1000,17000,1220)*5);
  const afterVocal = effects.v.map((v, i) => v - dry.v[i]);
  assert.ok(signal(afterVocal,2,0,23000,29000) > .002, "real room effect adds energy after dry lead");
  assert.ok(signal(mono.v,1,0,1000,15000,430) < .55 * signal(dry.v,2,0,1000,15000,430));
  assert.ok(paths[1].includes("room") && paths[1].includes("deess"));
  assert.ok(!paths[0].includes("room") && !paths[0].includes("deess"));
  for (const v of effects.v) assert.ok(Math.abs(v) < .96, "real limiter caps the result");
});
