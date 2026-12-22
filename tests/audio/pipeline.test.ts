/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { NATURAL_EFFECTS, singingEffects } from "../../src/audio/effects.ts";
import {
  computeRecipeHash,
  CoverPipeline,
} from "../../src/audio/pipeline.ts";
import type { ProcessRunRequest, ProcessRunResult } from "../../src/audio/runner.ts";
import type { CoverInput, RuntimeToolchain } from "../../src/audio/types.ts";

const toolchain: RuntimeToolchain = {
  ffmpeg: "ffmpeg",
  ffprobe: "ffprobe",
  msst: {
    executable: "python-msst",
    root: "msst",
    script: "inference.py",
    modelType: "mel_band_roformer",
    configPath: "configs/vocals.yaml",
    checkpointPath: "pretrain/vocals.ckpt",
  },
  karaoke: {
    executable: "python-karaoke",
    root: "msst",
    script: "inference.py",
    modelType: "mel_band_roformer",
    configPath: "configs/harmony.yaml",
    checkpointPath: "pretrain/harmony.ckpt",
  },
  rvc: {
    executable: "python-rvc",
    root: "rvc",
    cliPath: "infer/cli.py",
  },
};

function commandResult(request: ProcessRunRequest, overrides: Partial<ProcessRunResult> = {}): ProcessRunResult {
  return {
    exitCode: 0,
    terminatingSignal: null,
    stdout: "",
    stderr: "",
    durationMs: 1,
    timedOut: false,
    cancelled: false,
    outputTruncated: false,
    spawnError: null,
    ...overrides,
  };
}

function fakeRunner(options: { failSeparate?: boolean; writeTail?: string } = {}) {
  const calls: ProcessRunRequest[] = [];
  return {
    calls,
    async run(request: ProcessRunRequest): Promise<ProcessRunResult> {
      calls.push(request);
      const args = [...(request.args ?? [])];
      if (request.executable === "ffprobe" || request.executable.endsWith("ffprobe")) {
        const target = args.at(-1)!;
        let clipped = false;
        if (target.endsWith("final.wav")) {
          try {
            clipped = (await stat(join(dirname(target), "clip_source.wav"))).isFile();
          } catch {
            clipped = false;
          }
        }
        return commandResult(request, { stdout: clipped ? "8\n" : "12.5\n" });
      }
      if (args.includes("-hash")) {
        const target = args[args.indexOf("-i")+1]!;
        return commandResult(request,{stdout:"SHA256="+createHash("sha256").update(await readFile(target)).digest("hex")+"\n"});
      }
      if (args.includes("--store_dir")) {
        if (options.failSeparate) return commandResult(request, { exitCode: 2, stderr: "separation failed" });
        const output = args[args.indexOf("--store_dir") + 1]!;
        const karaoke = request.executable === "python-karaoke";
        if (karaoke) {
          await mkdir(join(output, "hsrc"), { recursive: true });
          await writeFile(join(output, "hsrc", "Vocals.wav"), `lead:${request.executable}`);
          await writeFile(join(output, "harmony.wav"), `harmony:${request.executable}`);
        } else {
          await mkdir(join(output, "song"), { recursive: true });
          await writeFile(join(output, "song", "vocals.wav"), `vocals:${request.executable}`);
          await writeFile(join(output, "song", "instrumental.wav"), `inst:${request.executable}`);
        }
        return commandResult(request);
      }
      if (args.includes("--output")) {
        const output = args[args.indexOf("--output") + 1]!;
        await mkdir(dirname(output), { recursive: true });
        await writeFile(output, `rvc:${args.join("|")}`);
        return commandResult(request);
      }
      if (args.includes("ebur128=framelog=quiet")) {
        return commandResult(request, {
          stderr: args.some((arg) => arg.endsWith("lead_clean.wav"))
            ? "I: -18.0 LUFS"
            : "I: -22.0 LUFS",
        });
      }
      const output = args.at(-1);
      if (output && output !== "-" && (output.endsWith(".wav") || output.endsWith(".mp3"))) {
        await mkdir(dirname(output), { recursive: true });
        await writeFile(output, options.writeTail ?? `fake-audio:${args.join("|")}`);
      }
      return commandResult(request, output?.endsWith("mix-float.wav") ? { stderr: "Peak level dB: -0.446" } : {});
    },
  };
}

async function fixture(
  t: { after(fn: () => unknown): void },
  overrides: Partial<CoverInput> = {},
  options: { failSeparate?: boolean } = {},
) {
  const root = await mkdtemp(join(process.cwd(), ".audio-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "source.mp3");
  await writeFile(source, "source audio fixture");
  const runner = fakeRunner(options);
  const input: CoverInput = {
    sourcePath: source,
    sourceSha256: "a".repeat(64),
    toolFingerprint: "1".repeat(64),
    workDir: join(root, "work"),
    finalRoot: join(root, "output"),
    artifactId: "cover-12345678",
    selection: { kind: "clip", startSec: 1, durationSec: 8 },
    voice: {
      kind: "source-passthrough",
      id: "source-vocal",
      name: "清澈原声",
      fingerprint: "2".repeat(64),
    },
    voiceOptions: { pitchSemitones: 0, speakerId: 0, indexRate: 0.75, protect: 0.33, rmsMixRate: 0.25, preset: "clean" },
    mix: {
      leadGain: 1,
      instrumentalGain: 0.95,
      harmonyGain: 0.95,
      preserveHarmony: false,
      alignLeadToOriginal: false,
      limiterLimit: 0.95,
      sampleRate: 44100,
      channels: 2,
    },
    toolchain,
    exportMp3: true,
    ...overrides,
  };
  const pipeline = new CoverPipeline({ runner: runner as never });
  return { root, source, runner, input, pipeline };
}

test("CoverPipeline runs all stages, records argv, and publishes only validated final artifacts", async (t) => {
  const { input, runner, pipeline } = await fixture(t);
  const progress: string[] = [];
  const result = await pipeline.run(input, {
    signal: new AbortController().signal,
    onProgress: (event) => progress.push(event.stage),
  });
  assert.equal(result.durationSec, 8);
  assert.match(result.recipeHash, /^[a-f0-9]{64}$/);
  assert.equal(result.recipeHash, computeRecipeHash(input));
  assert.ok(result.wavBytes > 0);
  assert.equal(result.wavSha256.length, 64);
  assert.equal(result.mp3Sha256?.length, 64);
  assert.equal(result.recipe.selection.kind, "clip");
  assert.match(await readFile(result.wavPath, "utf8"), /^fake-audio:/);
  assert.match(await readFile(result.mp3Path!, "utf8"), /^fake-audio:/);
  assert.deepEqual([...new Set(progress)], [
    "probe",
    "clip",
    "separate",
    "harmony",
    "convert",
    "postprocess",
    "mix",
    "export",
  ]);
  assert.ok(runner.calls.every((call) => Array.isArray(call.args)));
  assert.ok(runner.calls.some((call) => call.executable === "python-msst"));
});

test("CoverPipeline failure never publishes a partial artifact", async (t) => {
  const { input, pipeline } = await fixture(t, {}, { failSeparate: true });
  await assert.rejects(
    pipeline.run(input, { signal: new AbortController().signal }),
    /分离.*执行失败|separate.*执行失败|执行失败/,
  );
  await assert.rejects(stat(join(input.finalRoot, input.artifactId)), /ENOENT/);
});

test("CoverPipeline rejects missing harmony configuration before publishing", async (t) => {
  const { input, pipeline, runner } = await fixture(t, {
    mix: {
      leadGain: 1,
      instrumentalGain: 0.95,
      harmonyGain: 0.95,
      preserveHarmony: true,
      alignLeadToOriginal: false,
      limiterLimit: 0.95,
      sampleRate: 44100,
      channels: 2,
    },
    toolchain: { ...toolchain, karaoke: undefined },
  });
  await assert.rejects(
    pipeline.run(input, { signal: new AbortController().signal }),
    /主唱\/和声分离模型/,
  );
  // The check happens before any expensive separation command.
  assert.ok(runner.calls.some((call) => call.executable === "ffprobe"));
  assert.ok(runner.calls.every((call) => call.executable !== "python-msst"));
});

test("recipe hash changes with source, selection, voice options and runtime", async (t) => {
  const { input } = await fixture(t);
  const baseline = computeRecipeHash(input);
  assert.equal(baseline, computeRecipeHash(structuredClone(input)));
  assert.notEqual(baseline, computeRecipeHash({ ...input, sourceSha256: "b".repeat(64) }));
  assert.notEqual(baseline, computeRecipeHash({ ...input, toolFingerprint: "f".repeat(64) }));
  assert.notEqual(
    baseline,
    computeRecipeHash({ ...input, selection: { kind: "clip", startSec: 2, durationSec: 8 } }),
  );
  assert.notEqual(
    baseline,
    computeRecipeHash({ ...input, voiceOptions: { ...input.voiceOptions, pitchSemitones: 2 } }),
  );
});

test("CoverPipeline honors a pre-aborted signal without spawning or publishing", async (t) => {
  const { input, pipeline, runner } = await fixture(t);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    pipeline.run(input, { signal: controller.signal }),
    /取消/,
  );
  assert.equal(runner.calls.length, 0);
  await assert.rejects(stat(join(input.finalRoot, input.artifactId)), /ENOENT/);
});

test("CoverPipeline runs RVC with harmony, aligns lead loudness, and mixes three inputs", async (t) => {
  const { root, input, pipeline, runner } = await fixture(t, {
    selection: { kind: "full" },
    mix: {
      leadGain: 1,
      instrumentalGain: 0.95,
      harmonyGain: 0.9,
      preserveHarmony: true,
      alignLeadToOriginal: true,
      limiterLimit: 0.95,
      sampleRate: 44100,
      channels: 2,
    },
    exportMp3: false,
  });
  const voiceDir = join(root, "voices", "voice_12345678");
  await mkdir(voiceDir, { recursive: true });
  const modelPath = join(voiceDir, "model.pth");
  const indexPath = join(voiceDir, "index.faiss");
  await writeFile(modelPath, "model-bytes");
  await writeFile(indexPath, "index-bytes");
  const digest = (value: string) => createHash("sha256").update(value).digest("hex");
  input.voice = {
    kind: "rvc",
    id: "voice_12345678",
    name: "我的声音",
    modelPath,
    modelSha256: digest("model-bytes"),
    indexPath,
    indexSha256: digest("index-bytes"),
    fingerprint: "3".repeat(64),
  };
  const result = await pipeline.run(input, { signal: new AbortController().signal });
  assert.equal(result.durationSec, 12.5);
  assert.equal(result.mp3Path, null);
  const rvc = runner.calls.find((call) => call.executable === "python-rvc");
  assert.ok(rvc);
  const stageRoot = join(input.workDir, "stages");
  assert.ok(rvc.args?.includes(join(stageRoot, "model.pth")));
  assert.ok(rvc.args?.includes(join(stageRoot, "voice.index")));
  assert.equal(rvc.cwd, stageRoot);
  assert.match(String(rvc.args?.[rvc.args.indexOf("--input")+1]),/verified-harmony-.*[\\/]Vocals\.wav$/i);
  assert.equal(runner.calls.find(call=>call.executable==="python-karaoke")?.args?.includes("--extract_instrumental"),false);
  assert.match(String(rvc.args?.[0]), /rvc-inference\.py$/);
  const normalize = runner.calls.find((call) =>
    call.args?.some((arg) => typeof arg === "string" && arg.startsWith("volume=")),
  );
  assert.ok(normalize);
  assert.ok(normalize.args?.includes("volume=-4.000dB"));
  const mix = runner.calls.find((call) => call.args?.includes("-filter_complex"));
  assert.ok(mix);
  assert.equal(mix.args?.filter((arg) => arg === "-i").length, 3);
  assert.ok(mix.args?.some((arg) => typeof arg === "string" && arg.includes("amix=inputs=3")));
});

test("natural mix uses a stereo bus, freezes effects in the cache and skips disabled DSP", async (t) => {
  const { root, input, pipeline, runner } = await fixture(t);
  const modelPath = join(root, "voice.pth");
  await writeFile(modelPath, "model");
  const digest = createHash("sha256").update("model").digest("hex");
  input.voice = { kind:"rvc", id:"studio", name:"test", modelPath, modelSha256:digest, fingerprint:digest };
  input.voiceOptions = { pitchSemitones:0, speakerId:0, indexRate:0, rmsMixRate:.75, protect:.33, f0Method:"rmvpe", preset:"natural" };
  input.mix.effects = { ...NATURAL_EFFECTS };
  const key = computeRecipeHash(input);
  const first = await pipeline.run(input, { signal: new AbortController().signal });
  assert.equal(first.recipeHash, key);
  assert.ok(runner.calls.some(c => c.args?.includes("room") && c.args.at(-1) === "-32"));
  assert.ok(runner.calls.some(c => c.args?.includes("soften") && c.args.at(-2) === "3.2" && c.args.at(-1) === "2.5"));
  assert.ok(runner.calls.some(c => c.args?.some(a => a.includes("channel_layouts=stereo") && a.includes("alimiter"))));
  const rvc = runner.calls.find(c => c.args?.includes("--model"))!;
  assert.ok(rvc.args?.includes("rmvpe") && !rvc.args.includes("--index"));
  runner.calls.length = 0;
  input.artifactId = "cover-22345678";
  input.mix.effects = singingEffects({ roomDb:-60, deEssDb:0, softenDb:0 });
  assert.notEqual(key, computeRecipeHash(input));
  await pipeline.run(input, { signal: new AbortController().signal });
  assert.equal(runner.calls.some(c => c.args?.includes("room") || c.args?.includes("deess") || c.args?.includes("soften")), false);
  assert.notEqual(key,computeRecipeHash({...input,mix:{...input.mix,effects:singingEffects({smartHarmony:false})}}));
  assert.throws(()=>singingEffects({smartHarmony:1}));
  assert.throws(()=>singingEffects({softenDb:6.1}));
});

test("CoverPipeline refuses to overwrite an existing artifact", async (t) => {
  const { input, pipeline } = await fixture(t);
  const first = await pipeline.run(input, { signal: new AbortController().signal });
  const original = await readFile(first.wavPath, "utf8");
  await assert.rejects(
    pipeline.run(input, { signal: new AbortController().signal }),
    /已存在.*拒绝覆盖/,
  );
  assert.equal(await readFile(first.wavPath, "utf8"), original);
});
