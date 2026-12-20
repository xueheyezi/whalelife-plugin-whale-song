/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 */
import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  cleanVocalCommand,
  exportMp3Command,
  mixCommand,
  msstSeparateCommand,
  parseIntegratedLufs,
  resolveDefaultMsstRoots,
  rvcConvertCommand,
} from "../../src/audio/toolchain.ts";

const msstRoot = join("tools", "msst");
const rvcRoot = join("tools", "rvc");
const toolchain = resolveDefaultMsstRoots(msstRoot, rvcRoot);

test("MSST and RVC commands are argv arrays with explicit model paths", async () => {
  const separation = msstSeparateCommand(toolchain.msst, "input dir", "output dir");
  assert.equal(separation.cwd, msstRoot);
  assert.deepEqual(separation.args.slice(-6), [
    "--input_folder",
    "input dir",
    "--store_dir",
    "output dir",
    "--extract_instrumental",
    "--disable_detailed_pbar",
  ]);

  const converted = rvcConvertCommand(toolchain.rvc!, {
    modelPath: "voice/model.pth",
    indexPath: "voice/index.faiss",
    input: "lead.wav",
    output: "converted.wav",
    voice: { pitchSemitones: 12, speakerId: 0, indexRate: 0.75, protect: 0.33, rmsMixRate: 0.25, preset: "clean" },
  });
  assert.equal(converted.executable, join(rvcRoot, "env", "python.exe"));
  assert.equal(converted.args[converted.args.indexOf("--pitch") + 1], "12");
  assert.equal(converted.args[converted.args.indexOf("--speaker-id") + 1], "0");
  assert.equal(converted.args[converted.args.indexOf("--index-rate") + 1], "0.75");
  assert.equal(converted.args[converted.args.indexOf("--protect") + 1], "0.33");
  assert.equal(converted.args[converted.args.indexOf("--rms-mix-rate") + 1], "0.25");
  assert.throws(
    () =>
      rvcConvertCommand(toolchain.rvc!, {
        modelPath: "voice/model.pth",
        input: "lead.wav",
        output: "converted.wav",
        voice: { pitchSemitones: 50, speakerId: -1, indexRate: 2, protect: 0.9, rmsMixRate: 2, preset: "clean" },
      }),
    /pitchSemitones/,
  );
  const staged = rvcConvertCommand(toolchain.rvc!, {
    modelPath: "model.pth",
    indexPath: "voice.index",
    input: "lead.wav",
    output: "converted.wav",
    voice: { pitchSemitones: 0, speakerId: 0, indexRate: 0.75, protect: 0.33, rmsMixRate: 0.25, preset: "clean" },
    cwd: "stages",
  });
  assert.equal(staged.cwd, "stages");
  assert.equal(
    staged.args[0],
    fileURLToPath(new URL("../../src/audio/rvc-inference.py", import.meta.url)),
  );
  assert.equal(staged.args[1], resolve(rvcRoot, "infer", "cli.py"));
  assert.equal(staged.args[staged.args.indexOf("--model") + 1], resolve("stages", "model.pth"));
  assert.equal(staged.args[staged.args.indexOf("--index") + 1], resolve("stages", "voice.index"));
  assert.equal(staged.args[staged.args.indexOf("--input") + 1], resolve("stages", "lead.wav"));
  assert.equal(staged.args[staged.args.indexOf("--output") + 1], resolve("stages", "converted.wav"));
  await access(staged.args[0]!);
  const shim = await readFile(staged.args[0]!, "utf8");
  assert.match(shim, /faiss\.deserialize_index/);
  assert.match(shim, /Path\(value\)\.read_bytes\(\)/);
});

test("audio effects, mix and export produce deterministic filter graphs", () => {
  const clean = cleanVocalCommand(toolchain, "in.wav", "out.wav", "none");
  assert.equal(clean.args.includes("-af"), false);
  assert.equal(clean.args.at(-1), "out.wav");

  const mixed = mixCommand(toolchain, {
    lead: "lead.wav",
    instrumental: "inst.wav",
    harmony: "harmony.wav",
    output: "final.wav",
    leadGain: 1,
    instrumentalGain: 0.95,
    harmonyGain: 0.85,
    limiterLimit: 0.95,
    sampleRate: 44100,
    channels: 2,
  });
  assert.equal(mixed.args.filter((arg) => arg === "-i").length, 3);
  assert.ok(
    mixed.args.some((arg) =>
      arg.includes("amix=inputs=3:duration=longest:dropout_transition=0:normalize=0,alimiter=limit=0.95"),
    ),
  );
  assert.equal(mixed.args.at(-1), "final.wav");

  const exported = exportMp3Command(toolchain, "final.wav", "final.mp3");
  assert.equal(exported.args[exported.args.indexOf("-b:a") + 1], "320k");
});

test("LUFS parser uses the final integrated measurement", () => {
  assert.equal(parseIntegratedLufs("I: -20.1 LUFS\nI: -17.25 LUFS"), -17.25);
  assert.equal(parseIntegratedLufs("no integrated value"), null);
});
