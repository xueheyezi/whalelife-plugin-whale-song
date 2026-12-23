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
import { renderStudioMix, rebalanceHarmony } from "../../src/audio/studio.ts";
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
  const dry = await runMix("dry",{deEssDb:0,softenDb:0,roomDb:-60},1,2);
  const effects = await runMix("effects",{deEssDb:8,softenDb:0,roomDb:-19},.8,2);
  const mono = await runMix("mono",{stereo:false,deEssDb:0,softenDb:0,roomDb:-60},.4,1);
  const soft = await runMix("soft",{deEssDb:0,softenDb:4,roomDb:-60},1,2);
  assert.ok(paths[3].includes("soften"));
  assert.equal(soft.v.length,dry.v.length);
  assert.ok(signal(soft.v,2,0,2000,17000,6800)<.9*signal(dry.v,2,0,2000,17000,6800));
  assert.ok(Math.abs(signal(soft.v,2,0,2000,17000,430)/signal(dry.v,2,0,2000,17000,430)-1)<.01);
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

test("智能和声只纠正混入和声的主唱，独立和声和静音不触发", {
  skip: !ready && !required ? "FFmpeg and NumPy required" : false,
},async t=>{
  const root=await mkdtemp(join(tmpdir(),"whale-smart-"));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const runner=new ProcessRunner();
  const lead=join(root,"lead.wav"), harmony=join(root,"backing.wav");
  const tools={ffmpeg,ffprobe:"ffprobe",msst:{executable:python,root,script:"none",modelType:"none",configPath:"none",checkpointPath:"none"},
    rvc:{executable:python,root,cliPath:"none"}};
  const run=()=>rebalanceHarmony(tools,root,lead,harmony,async (_,spec)=>{
    const out=await runner.run({...spec,timeoutMs:30000});
    assert.equal(out.exitCode,0,out.stderr);
    return out;
  });
  const wave=(i:number,hz:number)=>Math.sin(i*2*Math.PI*hz/rate);
  await writeFile(lead,wav(2,()=>0));
  await writeFile(harmony,wav(2,()=>0));
  assert.equal(await run(),undefined);
  await writeFile(lead,wav(2,i=>.2*wave(i,340)));
  await writeFile(harmony,wav(2,(i,c)=>.28*wave(i,c?550:770)));
  assert.equal(await run(),undefined);
  await writeFile(harmony,wav(2,i=>.68*wave(i,550)));
  assert.equal(await run(),undefined);
  await writeFile(harmony,wav(2,(i,c)=>i<rate/2?.38*wave(i,340):.18*wave(i,c?550:770)));
  const result=await run();
  assert.ok(result && result.seconds>.25 && result.seconds<.85);
  const mono=(file:string)=>{
    const out=spawnSync(ffmpeg,["-v","error","-i",file,"-ac","1","-f","f32le","-"]);
    assert.equal(out.status,0);
    return Float64Array.from(new Float32Array(out.stdout.buffer,out.stdout.byteOffset,out.stdout.length/4));
  };
  const a=mono(lead), b=mono(harmony), x=mono(result.lead), y=mono(result.harmony);
  assert.equal(x.length,a.length);
  assert.ok(signal(y,1,0,1000,10000,340)<.1*signal(b,1,0,1000,10000,340));
  assert.ok(signal(x,1,0,1000,10000,340)>2*signal(a,1,0,1000,10000,340));
  for(let i=0;i<a.length;i++)assert.ok(Math.abs(a[i]+b[i]-x[i]-y[i])<.00001);
  for(let i=40000;i<a.length;i++)assert.ok(Math.abs(y[i]-b[i])<.0001);
});

// Synthetic regression: the independent backing is equally centred, with no vocal data from third parties.
test("智能和声不把主唱休止时的独立中置和声送去换声，也不吞掉同段独立声部", {
  skip: !ready && !required ? "FFmpeg and NumPy required" : false,
},async t=>{
  const root=await mkdtemp(join(tmpdir(),"whale-harmony-conservative-"));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const runner=new ProcessRunner();
  const a=join(root,"original-lead.wav"), b=join(root,"original-backing.wav");
  const tools={ffmpeg,ffprobe:"ffprobe",msst:{executable:python,root,script:"none",modelType:"none",configPath:"none",checkpointPath:"none"},
    rvc:{executable:python,root,cliPath:"none"}};
  const adjust=()=>rebalanceHarmony(tools,root,a,b,async (_,spec)=>{
    const out=await runner.run({...spec,timeoutMs:30000});
    assert.equal(out.exitCode,0,out.stderr);
    return out;
  });
  const wave=(i:number,hz:number)=>Math.sin(i*2*Math.PI*hz/rate);
  const solo=(i:number)=>.32*wave(i,557)+.07*wave(i,1114);
  await writeFile(a,wav(2,i=>i<rate*.22 || i>rate*.78 ? .20*wave(i,337):0));
  await writeFile(b,wav(2,solo));
  assert.equal(await adjust(),undefined,"independent centre backing in rests must remain intact");

  await writeFile(a,wav(2,i=>.17*wave(i,337)));
  await writeFile(b,wav(2,i=>.31*wave(i,337)+solo(i)));
  const pass=await adjust();
  assert.ok(pass,"actual shared lead bleed remains eligible");
  const read=(file:string)=>{
    const out=spawnSync(ffmpeg,["-v","error","-i",file,"-ac","1","-f","f32le","-"]);
    assert.equal(out.status,0);
    return Float64Array.from(new Float32Array(out.stdout.buffer,out.stdout.byteOffset,out.stdout.length/4));
  };
  const x0=read(a), y0=read(b), x1=read(pass.lead), y1=read(pass.harmony);
  const take=(s:Float64Array,hz:number)=>signal(s,1,0,8000,34000,hz);
  assert.ok(take(y1,337)<.18*take(y0,337),"shared bleed is reduced");
  assert.ok(take(x1,557)<.01*take(y0,557),"unshared component must not reach RVC");
  assert.ok(Math.abs(take(y1,557)/take(y0,557)-1)<.01,"centred harmony remains in original backing");
  for(let i=0;i<x0.length;i++) assert.ok(Math.abs(x0[i]+y0[i]-x1[i]-y1[i])<.00001);
});
