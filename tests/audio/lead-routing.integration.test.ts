/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir,mkdtemp,readFile,rm,writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { CoverPipeline, COVER_PIPELINE_VERSION } from "../../src/audio/pipeline.ts";
import { ProcessRunner, type ProcessRunRequest } from "../../src/audio/runner.ts";
import type { CoverInput } from "../../src/audio/types.ts";

const rate=44100,leadHz=440,backHz=880,accompHz=2300,convertedHz=660;
const cmd=(process.env.WHALE_SONG_DSP_FFMPEG ?? "ffmpeg");
const probe=(process.env.WHALE_SONG_DSP_FFPROBE ?? "ffprobe");
const available=spawnSync(cmd,["-version"]).status===0 && spawnSync(probe,["-version"]).status===0;

function wav(tones: Array<[number,number]>) {
  const frames=rate*2, size=frames*4, b=Buffer.alloc(size+44);
  b.write("RIFF");b.writeUInt32LE(size+36,4);b.write("WAVEfmt ",8);
  b.writeUInt32LE(16,16);b.writeUInt16LE(1,20);b.writeUInt16LE(2,22);
  b.writeUInt32LE(rate,24);b.writeUInt32LE(rate*4,28);b.writeUInt16LE(4,32);b.writeUInt16LE(16,34);
  b.write("data",36);b.writeUInt32LE(size,40);
  for(let i=0;i<frames;i++){
    const value=tones.reduce((sum,[hz,amp])=>sum+amp*Math.sin(2*Math.PI*i*hz/rate),0);
    const n=Math.round(value*32767);b.writeInt16LE(n,44+i*4);b.writeInt16LE(n,46+i*4);
  }
  return b;
}

function amplitude(wave: Buffer,hz: number) {
  // Canonical PCM from actual FFmpeg. Take one whole second away from edges.
  const slice=wave.subarray(rate*4/2,rate*4*3/2);
  let re=0, im=0;
  for(let i=0;i<rate;i++){
    const sample=slice.readInt16LE(i*4)/32768;
    re+=sample*Math.cos(2*Math.PI*i*hz/rate);
    im+=sample*Math.sin(2*Math.PI*i*hz/rate);
  }
  return Math.hypot(re,im)*2/rate;
}

test("real FFmpeg on overlapping synthetic lead/backing proves input and mix routing, not model quality",{
  skip: !available && process.env.WHALE_SONG_DSP_REQUIRED!=="1" ? "FFmpeg/FFprobe missing" : false,
},async t=>{
  assert.ok(available);
  const root=await mkdtemp(join(tmpdir(),"whale-lead-split-"));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const source=join(root,"synthetic.wav"), model=join(root,"fake-model.pth");
  await writeFile(source,wav([[leadHz,.18],[backHz,.13],[accompHz,.06]]));
  await writeFile(model,"fixture only; no real voice");
  const runner=new ProcessRunner();
  const msst={executable:"fixture-music",root,script:"fixture",modelType:"fixture",configPath:"fixture",checkpointPath:"fixture"};
  const sha=createHash("sha256").update("fixture only; no real voice").digest("hex");
  const signal=new AbortController().signal;
  const decode=(file:string)=>{
    const result=spawnSync(cmd,["-v","error","-i",file,"-ar","44100","-ac","2","-c:a","pcm_s16le","-f","s16le","-"]);
    assert.equal(result.status,0,String(result.stderr));return result.stdout;
  };
  let variant: "lead"|"combined"|"bad"|"ambiguous" = "lead";
  const converterFiles: Buffer[]=[];
  const performFilter=async (path:string,target:string,expression:string)=>{
    const result=await runner.run({executable:cmd,args:["-v","error","-y","-i",path,"-af",expression,"-c:a","pcm_s16le",target],timeoutMs:15000,signal});
    assert.equal(result.exitCode,0,result.stderr);return result;
  };
  const pipeline=new CoverPipeline({runner:{
    async run(request:ProcessRunRequest){
      const args=[...(request.args ?? [])];
      const arg=(key:string)=>args[args.indexOf(key)+1]!;
      if(request.executable==="fixture-music"){
        const folder=arg("--store_dir"), input=join(arg("--input_folder"),"synthetic.wav");
        assert.ok(args.includes("--extract_instrumental"));
        await performFilter(input,join(folder,"synthetic_vocals.wav"),"lowpass=f=1550:p=2,lowpass=f=1550:p=2");
        return await performFilter(input,join(folder,"synthetic_instrumental.wav"),"bandpass=f="+accompHz+":width_type=h:width=35");
      }
      if(request.executable==="fixture-karaoke"){
        assert.ok(!args.includes("--extract_instrumental"));
        const folder=arg("--store_dir"), input=join(arg("--input_folder"),"original-voices.wav");
        const lead=join(folder,"original-voices_Vocals.wav");
        // Simulated separator filters the actual same mixed input, no voice training or cloning.
        await performFilter(input,lead,variant==="bad"?"anull":`bandpass=f=${leadHz}:width_type=h:width=30,bandpass=f=${leadHz}:width_type=h:width=30`);
        if(variant==="ambiguous") await writeFile(join(folder,"lead.wav"),await readFile(lead));
        return await performFilter(input,join(folder,"original-voices_Instrumental.wav"),`bandpass=f=${backHz}:width_type=h:width=30,bandpass=f=${backHz}:width_type=h:width=30`);
      }
      if(request.executable==="fixture-converter"){
        const input=arg("--input"), out=arg("--output");
        converterFiles.push(decode(input));
        // Detect what arrived, then emit a different synthetic frequency as a stand-in.
        await writeFile(out,wav([[convertedHz,.18]]));
        return await runner.run({executable:cmd,args:["-version"],timeoutMs:15000,signal});
      }
      return await runner.run(request);
    },
  } as ProcessRunner});
  const cover=(name:string,preserveHarmony:boolean):CoverInput=>({
    sourcePath:source,sourceSha256:"a".repeat(64),toolFingerprint:"c".repeat(64),workDir:join(root,"work-"+name),finalRoot:join(root,"exports"),
    artifactId:name,selection:{kind:"full"},voice:{kind:"rvc",id:"dummy",name:"Synthetic",modelPath:model,modelSha256:sha,fingerprint:sha},
    voiceOptions:{pitchSemitones:0,speakerId:0,indexRate:0,protect:.33,rmsMixRate:.75,preset:"none"},
    mix:{leadGain:1,harmonyGain:1,instrumentalGain:1,preserveHarmony,alignLeadToOriginal:false,limiterLimit:.95,sampleRate:rate,channels:2},
    toolchain:{ffmpeg:cmd,ffprobe:probe,msst,karaoke:{...msst,executable:"fixture-karaoke"},rvc:{executable:"fixture-converter",root,cliPath:"fixture"}},
    exportMp3:false,
  });
  const good=await pipeline.run(cover("separate-vocals",true),{signal});
  assert.equal(good.recipe.pipelineVersion,COVER_PIPELINE_VERSION);
  assert.ok(amplitude(converterFiles[0]!,leadHz)>.1,"lead arrives at converter");
  assert.ok(amplitude(converterFiles[0]!,backHz)<.005,"harmony stays out of converter");
  const mixed=decode(good.wavPath);
  assert.ok(amplitude(mixed,convertedHz)>.1,"converter's new lead arrives in final mix");
  assert.ok(amplitude(mixed,backHz)>.07,"original harmony remains in the final mix");
  variant="combined";
  await pipeline.run(cover("explicitly-combined",false),{signal});
  assert.ok(amplitude(converterFiles[1]!,backHz)>.08,"former implicit fallback or explicit combined mode supplies the backing to the converter");
  for (const rejected of ["bad","ambiguous"] as const) {
    variant=rejected;
    await assert.rejects(pipeline.run(cover("rejected-"+rejected,true),{signal}),{code:"HARMONY_UNRELIABLE"});
  }
  assert.equal(converterFiles.length,2,"unreliable stems never reach the converter");
});
