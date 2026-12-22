/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import { join } from "node:path";
import { rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { singingEffects } from "./effects.ts";
import { measureLufsCommand, parseIntegratedLufs } from "./toolchain.ts";
import { AudioPipelineError, type CommandSpec, type CoverInput } from "./types.ts";
import type { ProcessRunResult } from "./runner.ts";

const dsp = fileURLToPath(new URL("./studio_dsp.py", import.meta.url));
const mono = ["-f", "f32le", "-ar", "40000", "-ac", "1"];
const stereo = ["-f", "f32le", "-ar", "44100", "-ac", "2"];

/** Inspect copies only. Keep the verified original stems when there is no spill. */
export async function rebalanceHarmony(
  tools: CoverInput["toolchain"], dir: string, lead: string, harmony: string,
  run: (stage: "harmony", spec: CommandSpec) => Promise<ProcessRunResult>,
) {
  const a = join(dir,"primary.f32"), b = join(dir,"backing.f32");
  const ff = (args:string[]) => run("harmony", {
    executable:tools.ffmpeg, args:["-nostdin","-v","error","-y",...args],
  });
  try {
    await ff(["-i",lead,...stereo,a]);
    await ff(["-i",harmony,...stereo,b]);
    const result=await run("harmony",{
      executable:tools.rvc!.executable, cwd:dir, args:["-I","-B",dsp,"harmony",a,b],
    });
    const seconds=Number(result.stdout.trim());
    if(!Number.isFinite(seconds) || seconds<0 || !result.stdout.trim()) {
      throw new AudioPipelineError("TOOL_FAILED","智能和声检测未返回有效结果。",{stage:"harmony"});
    }
    if(!seconds) return;
    const adjusted = {lead:join(dir,"smart-lead.wav"),harmony:join(dir,"smart-backing.wav"),seconds};
    await ff([...stereo,"-i",a,"-c:a","pcm_f32le",adjusted.lead]);
    await ff([...stereo,"-i",b,"-c:a","pcm_f32le",adjusted.harmony]);
    return adjusted;
  } finally {
    for(const path of [a,b]) await rm(path,{force:true}).catch(()=>{});
  }
}

interface StudioTask {
  input: CoverInput;
  stageRoot: string;
  converted: string;
  reference: string;
  instrumental: string;
  harmony?: string;
  output: string;
  run: (stage: "postprocess" | "mix", spec: CommandSpec) => Promise<ProcessRunResult>;
  onMix: () => void;
}

/** Keep intermediate audio in float. The renderer never launches a shell or a nested encoder. */
export async function renderStudioMix(task: StudioTask): Promise<void> {
  const { input, run, stageRoot } = task;
  const { toolchain, mix } = input;
  const fx = singingEffects(mix.effects);
  const ff = (args: string[]) => ({
    executable: toolchain.ffmpeg,
    args: ["-nostdin", "-hide_banner", "-nostats", "-y", ...args],
  });
  const process = (mode: string, src: string, dest: string, value: number) =>
    run("postprocess", {
      executable: toolchain.rvc!.executable,
      args: ["-I", "-B", dsp, mode, src, dest, String(value)],
      cwd: stageRoot,
    });
  const dry = join(stageRoot, "dry.f32");
  const clean = join(stageRoot, "clean.f32");
  const roomInput = join(stageRoot, "room-input.f32");
  const lead = join(stageRoot, "lead-stereo.f32");
  const mixFile = join(stageRoot, "mix-float.wav");
  const eq = input.voiceOptions.preset !== "none";
  const filters = eq ? [
    `highpass=f=${fx.highPassHz}`, `lowpass=f=${fx.lowPassHz}`,
    `equalizer=f=3200:width_type=q:w=1.2:g=${fx.presenceDb}`,
    ...(fx.gateThreshold > 0 ? [`agate=threshold=${fx.gateThreshold}:ratio=2:attack=3:release=230`] : []),
  ] : [];
  const deEss = eq && (fx.deEssDb > 0 || fx.softenDb > 0);
  await run("postprocess", ff(["-i", task.converted, "-af", filters.join(",") || "anull",
    ...mono, deEss ? dry : clean]));
  if (eq && fx.softenDb>0) {
    await run("postprocess", {
      executable:toolchain.rvc!.executable, cwd:stageRoot,
      args:["-I","-B",dsp,"soften",dry,clean,String(fx.deEssDb),String(fx.softenDb)],
    });
  } else if (deEss) await process("deess", dry, clean, fx.deEssDb);
  let gain = 0;
  if (mix.alignLeadToOriginal) {
    const original = await run("postprocess", measureLufsCommand(toolchain, task.reference));
    const result = await run("postprocess", ff([...mono, "-i", clean,
      "-af", "ebur128=framelog=quiet", "-f", "null", "-"]));
    const target = parseIntegratedLufs(original.stderr);
    const actual = parseIntegratedLufs(result.stderr);
    if (target !== null && actual !== null && actual > -70 && target > -70) {
      gain = Math.max(-18, Math.min(18, target - actual));
    }
  }
  const prep = `volume=${gain.toFixed(3)}dB,aresample=44100`;
  if (fx.roomDb > -60) {
    // Dry and band-limited room send share one interleaved scratch file.
    const graph = `[0:a]${prep},asplit=2[d][s];[s]highpass=f=260,lowpass=f=6300[w];` +
      "[d][w]join=inputs=2:channel_layout=stereo:map=0.0-FL|1.0-FR[pair]";
    await run("postprocess", ff([...mono, "-i", clean, "-filter_complex", graph,
      "-map", "[pair]", ...stereo, roomInput]));
    await process("room", roomInput, lead, fx.roomDb);
  } else {
    await run("postprocess", ff([...mono, "-i", clean, "-af", prep, ...stereo, lead]));
  }

  task.onMix();
  // Negotiate stereo BEFORE amix. A mono first input otherwise collapses all the stems.
  const stems = [lead, task.instrumental, ...(task.harmony ? [task.harmony] : [])];
  const gains = [mix.leadGain, mix.instrumentalGain, mix.harmonyGain];
  const routes = stems.map((_, i) =>
    `[${i}:a]aresample=44100,aformat=sample_fmts=flt:channel_layouts=stereo,volume=${gains[i]}[s${i}]`);
  const sum = stems.map((_, i) => `[s${i}]`).join("") +
    `amix=inputs=${stems.length}:duration=longest:dropout_transition=0:normalize=0`;
  const output = [
    sum, `alimiter=limit=${mix.limiterLimit}:level=0:attack=5:release=50`,
    ...(mix.channels === 1 ? ["pan=mono|c0=0.5*c0+0.5*c1"] : []),
    `aresample=${mix.sampleRate}`, "astats=measure_perchannel=none:measure_overall=Peak_level",
  ].join(",");
  const mixed = await run("mix", ff([...stereo, ...stems.flatMap(path => ["-i", path]),
    "-filter_complex", [...routes, output + "[out]"].join(";"), "-map", "[out]",
    "-c:a", "pcm_f32le", mixFile]));
  const peakDb = mixed.stderr.match(/Peak level dB:\s*(-?[\d.]+)/)?.[1];
  if (peakDb === undefined || !Number.isFinite(Number(peakDb))) {
    throw new AudioPipelineError("TOOL_FAILED", "混音无有效信号，请检查音轨音量。", { stage: "mix" });
  }
  const peak = 10 ** (Number(peakDb) / 20);
  const scale = Math.min(1 / 0.95, (mix.limiterLimit + 0.005) / peak);
  await run("mix", ff(["-i", mixFile, "-af", `volume=${scale}`, "-c:a", "pcm_s16le", task.output]));
}
