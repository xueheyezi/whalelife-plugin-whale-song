/*! Copyright (c) 2026 Whale Song contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 */
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Context, ToolDefinition, ToolSession } from "whalelife";
import {
  BUILTIN_DFY_VOICE_ID,
  builtinDfyVoice,
} from "../src/core/model.ts";
import { MemoryConfigAccess, StateRepository } from "../src/core/store.ts";
import { JobQueue, type CoverWorker } from "../src/jobs/queue.ts";
import { registerQQTools } from "../src/qq/tools.ts";
import { explicitMusicSite } from "../src/sources/configured-site.ts";

const logger = {
  log() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
};

function toolContext(failOn?: string) {
  const tools = new Map<string, ToolDefinition<any, any>>();
  const ctx = {
    tools: {
      register(definition: ToolDefinition<any, any>) {
        if (definition.name === failOn) throw new Error(`registration failed: ${definition.name}`);
        tools.set(definition.name, definition);
        return () => {
          if (tools.get(definition.name) === definition) tools.delete(definition.name);
        };
      },
    },
  } as unknown as Context;
  return { ctx, tools };
}

function qqSession(overrides: Partial<ToolSession> = {}): ToolSession {
  return {
    id: "session-123",
    permission: "full",
    channel: "qq",
    account: "robot",
    peer: "direct:123456",
    sender: "123456",
    personaId: "persona-1",
    ...overrides,
  };
}

function callTool(
  tools: Map<string, ToolDefinition<any, any>>,
  name: string,
  args: Record<string, unknown>,
  session: ToolSession,
) {
  const definition = tools.get(name);
  assert.ok(definition);
  return definition.run(args, session);
}

async function installBuiltinVoice(repo: StateRepository): Promise<void> {
  await repo.update((state) => {
    const index = state.voices.findIndex(
      (voice) => voice.id === BUILTIN_DFY_VOICE_ID,
    );
    state.voices[index] = builtinDfyVoice("2026-12-20T01:02:03.000Z", {
      storageRoot: join(tmpdir(), "whale-song-qq-builtin-voices"),
    });
  });
}

test("QQ keeps song and singer separate and refuses unconfigured public platforms without queuing", async () => {
  const repo = new StateRepository(new MemoryConfigAccess());
  await installBuiltinVoice(repo);
  const lifetime = new AbortController();
  const queue = new JobQueue({
    repo,
    worker: { async run() { throw new Error("no real audio in this test"); } },
    logger,
    lifetime: lifetime.signal,
  });
  const { ctx, tools } = toolContext();
  const dispose = registerQQTools(ctx, {
    repo, queue,
    qqHealth: async () => ({ available: true, voiceApi: true, detail: "fixture" }),
  });
  try {
    const definition = tools.get("whale_song_sing")!;
    const schema = definition.schema as {
      additionalProperties?: boolean;
      properties: Record<string, { maxLength?: number; description?: string }>;
    };
    assert.equal(schema.additionalProperties, false);
    assert.ok(schema.properties.artist);
    assert.ok(schema.properties.source_hint);
    assert.equal(schema.properties.song.maxLength, 120);
    assert.equal(schema.properties.artist.maxLength, 120);
    assert.match(definition.description, /原样保留用户点到的歌名.*禁止翻译、改写成别名/);
    assert.match(schema.properties.song.description ?? "", /原样保留.*不得翻译、改写或猜测/);
    assert.match(definition.description, /queued 只表示请求已收到并进入原曲查找/);
    for (const [args, expected] of [
      [{ song: "海辺のテスト曲 例の歌手 网易云" }, /不能自动从.*取歌.*不会改用别的版本/],
      [{ song: "海辺のテスト曲", artist: "例の歌手", source_hint: "netease" }, /不能自动从.*取歌.*不会改用别的版本/],
      [{ song: "海辺のテスト曲", artist: "例の歌手", source_hint: "qq_music" }, /不能自动从.*取歌.*不会改用别的版本/],
      [{ song: "海辺のテスト曲", artist: "例の歌手", random: true }, /不能再设为随机/],
      [{ artist: "例の歌手" }, /指定歌手时也请提供歌名/],
      [{ song: "海辺のテスト曲", source_hint: "kugou" }, /只能描述网易云音乐或 QQ 音乐/],
    ] as Array<[Record<string, unknown>, RegExp]>) {
      const response = await callTool(tools, "whale_song_sing", args, qqSession());
      assert.equal(response.ok, false);
      assert.match(response.message, expected);
    }
    const contradiction = await callTool(tools, "whale_song_sing", { song: "海辺のテスト曲", random: true }, qqSession());
    assert.equal(contradiction.ok, false);
    assert.equal((await repo.read()).jobs.length, 0);
    const profile={version:1,name:"Owned fixture",documentationUrl:"https://fixture.example.net/docs",auth:"none",
      search:{method:"GET",path:"/search",queryParam:"q",itemsPointer:"/songs",
        fields:{id:"/id",title:"/title",artist:"/artist",downloadAllowed:"/allowed"}},
      download:{method:"GET",path:"/tracks/{id}/audio"}};
    const primary=explicitMusicSite("https://fixture.example.net/",true,true,false,"json-api",profile,true);
    const backup=explicitMusicSite("https://second.example.net/",true,true,false);
    await repo.update(s=>{s.settings.musicSite=primary;s.settings.musicSiteBackup=backup;});
    const response = await callTool(tools, "whale_song_sing", {
      song: "《海辺のテスト曲》", artist: "例の歌手", delivery_format: "player",
    }, qqSession());
    assert.equal(response.ok, true);
    const job = (await repo.read()).jobs.find(job => job.id === response.jobId);
    assert.equal(job?.request.songQuery, "《海辺のテスト曲》");
    assert.equal(job?.request.songArtist, "例の歌手");
    assert.equal(job?.request.random, false);
    assert.equal(job?.request.musicSiteRevision,primary.revision);
    assert.equal(job?.request.musicSiteBackupRevision,backup.revision);
    assert.match(response.message, /已收到点歌请求.*正在查找并核对原曲版本.*找到合适版本后才会开始制作/);
    assert.doesNotMatch(response.message, /已经开始制作|排上了|已经进队列|唱完会送来/);

    await repo.update(s=>{s.settings.musicSite={...primary,qqFallback:false};
      s.settings.musicSiteBackup={...backup,qqFallback:false};});
    const withoutConsent = await callTool(tools, "whale_song_sing", {
      song: "Different Fixture Song", artist: "Fixture Artist", delivery_format: "player",
    }, qqSession());
    assert.equal(withoutConsent.ok, true);
    const withoutConsentJob = (await repo.read()).jobs.find(job=>job.id===withoutConsent.jobId);
    assert.equal(withoutConsentJob?.request.songQuery,"Different Fixture Song");
    assert.equal(withoutConsentJob?.request.musicSiteRevision,undefined);
    assert.equal(withoutConsentJob?.request.musicSiteBackupRevision,undefined);
  } finally {
    dispose();
    lifetime.abort();
  }
});

test("partially registered QQ tools are removed when host registration fails", async () => {
  const repo = new StateRepository(new MemoryConfigAccess());
  const queue = new JobQueue({
    repo,
    worker: { async run() { throw new Error("must not run"); } },
    logger,
    lifetime: new AbortController().signal,
  });
  const { ctx, tools } = toolContext("whale_song_status");
  assert.throws(
    () =>
      registerQQTools(ctx, {
        repo,
        queue,
        qqHealth: async () => ({ available: true, voiceApi: true, detail: "ready" }),
      }),
    /registration failed: whale_song_status/,
  );
  assert.equal(tools.size, 0);
  queue.stop();
});

test("QQ tool maps a named request or random request into a persistent cover task", async () => {
  const repo = new StateRepository(new MemoryConfigAccess());
  await installBuiltinVoice(repo);
  const worker: CoverWorker = {
    async run() {
      throw new Error("worker is not started in this mapping test");
    },
  };
  const queue = new JobQueue({
    repo,
    worker,
    logger,
    lifetime: new AbortController().signal,
  });
  const { ctx, tools } = toolContext();
  const remove = registerQQTools(ctx, {
    repo,
    queue,
    qqHealth: async () => ({
      available: true,
      voiceApi: true,
      detail: "ready",
    }),
  });
  try {
    const session = qqSession();
    const named = await callTool(
      tools,
      "whale_song_sing",
      {
        song: "夜航",
        kind: "auto",
        clip_seconds: 42,
        key: 2,
        keep_harmony: false,
      },
      session,
    );
    assert.equal(named.ok, true);
    assert.equal(named.status, "queued");
    let state = await repo.read();
    let job = state.jobs.find((entry) => entry.id === named.jobId);
    assert.ok(job);
    assert.equal(job.request.songQuery, "夜航");
    assert.equal(job.request.random, false);
    assert.equal(job.voiceId, BUILTIN_DFY_VOICE_ID);
    assert.equal(job.request.voiceMode, "rvc");
    assert.equal(job.request.outputKind, "voice");
    assert.equal(job.request.clipDurationSec, 42);
    assert.equal(job.request.keySemitones, 2);
    assert.equal(job.request.keepHarmony, false);
    assert.equal("siteUrl" in job.request, false);
    assert.deepEqual(job.request.qqTarget, {
      channel: "qq",
      account: "robot",
      peer: "direct:123456",
      sender: "123456",
      sessionId: "session-123",
      personaId: "persona-1",
    });

    await repo.update(s => { s.settings.effects.soloGain = .84; });
    const random = await callTool(
      tools,
      "whale_song_sing",
      { random: true, kind: "auto" },
      qqSession({ id: "session-random" }),
    );
    assert.equal(random.ok, true);
    state = await repo.read();
    job = state.jobs.find((entry) => entry.id === random.jobId);
    assert.ok(job);
    assert.equal(job.request.songQuery, undefined);
    assert.equal(job.request.random, true);
    assert.equal(job.request.effects?.soloGain, .84);
    assert.equal(job.request.effects?.rmsMixRate, .75);
    assert.equal(job.request.effects?.indexRate, 0);
    assert.equal(job.request.outputKind, "clip");

    const builtin = await callTool(
      tools,
      "whale_song_sing",
      { song: "海风", voice: "大肥鱼", kind: "voice" },
      qqSession({ id: "session-builtin" }),
    );
    assert.equal(builtin.ok, true);
    state = await repo.read();
    job = state.jobs.find((entry) => entry.id === builtin.jobId);
    assert.equal(job?.voiceId, BUILTIN_DFY_VOICE_ID);
    assert.equal(job?.request.voiceMode, "rvc");
  } finally {
    queue.stop();
    remove();
    assert.equal(tools.size, 0);
  }
});

test("QQ tool blocks untrusted targets, temporary context, unsupported sites and unavailable API", async () => {
  const repo = new StateRepository(new MemoryConfigAccess());
  await installBuiltinVoice(repo);
  const queue = new JobQueue({
    repo,
    worker: { async run() { throw new Error("must not run"); } },
    logger,
    lifetime: new AbortController().signal,
  });
  const { ctx, tools } = toolContext();
  let health = { available: true, voiceApi: true, detail: "ready" };
  const remove = registerQQTools(ctx, {
    repo,
    queue,
    qqHealth: async () => health,
  });
  try {
    const cases: Array<[Record<string, unknown>, ToolSession, RegExp]> = [
      [{ song: "夜航" }, qqSession({ permission: "ask" }), /完全执行权限/],
      [{ song: "夜航" }, qqSession({ transientContext: true }), /临时外部资料/],
      [{ song: "夜航" }, qqSession({ peer: "group:123456" }), /QQ 私聊/],
      [{ song: "夜航" }, qqSession({ sender: "abc" }), /QQ 私聊/],
      [{ song: "夜航" }, qqSession({ id: undefined }), /QQ 私聊/],
      [{ song: "夜航", site_url: "https://example.com/" }, qqSession(), /未知字段/],
      [{ song: "夜航", voice: "原声伴唱" }, qqSession(), /原声伴唱已停用/],
      [{ song: "夜航", voice: "source-passthrough" }, qqSession(), /原声伴唱已停用/],
    ];
    for (const [args, session, expected] of cases) {
      const result = await callTool(tools, "whale_song_sing", args, session);
      assert.equal(result.ok, false);
      assert.match(result.message, expected);
    }
    health = { available: true, voiceApi: false, detail: "需要新版 QQ 插件" };
    const unavailable = await callTool(
      tools,
      "whale_song_sing",
      { song: "夜航" },
      qqSession(),
    );
    assert.equal(unavailable.ok, false);
    assert.match(unavailable.message, /新版 QQ 插件|WAV/);
    assert.equal((await repo.read()).jobs.length, 0);
  } finally {
    queue.stop();
    remove();
  }
});

test("QQ tool selects file delivery only when v0.32 capability is present", async () => {
  const repo = new StateRepository(new MemoryConfigAccess());
  await installBuiltinVoice(repo);
  const queue = new JobQueue({
    repo,
    worker: { async run() { throw new Error("must not run"); } },
    logger,
    lifetime: new AbortController().signal,
  });
  const { ctx, tools } = toolContext();
  let fileApi = false;
  const remove = registerQQTools(ctx, {
    repo,
    queue,
    qqHealth: async () => ({
      available: true,
      voiceApi: true,
      fileApi,
      detail: "ready",
    }),
  });
  try {
    const blocked = await callTool(
      tools,
      "whale_song_sing",
      { song: "夜航", delivery_format: "file" },
      qqSession(),
    );
    assert.equal(blocked.ok, false);
    assert.match(blocked.message, /0\.32\.0/);

    fileApi = true;
    const file = await callTool(
      tools,
      "whale_song_sing",
      { song: "夜航", kind: "auto", delivery_format: "file" },
      qqSession(),
    );
    assert.equal(file.ok, true);
    assert.equal(file.deliveryFormat, "file");
    assert.match(file.message, /MP3 音频文件/);
    const state = await repo.read();
    const job = state.jobs.find((entry) => entry.id === file.jobId);
    assert.equal(job?.request.deliveryFormat, "file");
    assert.equal(job?.request.outputKind, "full");

    const contradictory = await callTool(
      tools,
      "whale_song_sing",
      { song: "夜航", kind: "voice", delivery_format: "file" },
      qqSession(),
    );
    assert.equal(contradictory.ok, false);
    assert.match(contradictory.message, /full 或 clip/);
  } finally {
    queue.stop();
    remove();
  }
});

test("active duplicate requests are deduplicated and status/cancel stay inside the originating private chat", async () => {
  const repo = new StateRepository(new MemoryConfigAccess());
  await installBuiltinVoice(repo);
  const lifetime = new AbortController();
  const started: string[] = [];
  const worker: CoverWorker = {
    async run(job, progress) {
      started.push(job.id);
      await new Promise<void>((_resolve, reject) => {
        progress.signal.addEventListener(
          "abort",
          () => reject(progress.signal.reason ?? new Error("aborted")),
          { once: true },
        );
      });
      throw new Error("unreachable");
    },
  };
  const queue = new JobQueue({
    repo,
    worker,
    logger,
    lifetime: lifetime.signal,
  });
  await queue.recover();
  queue.start();
  const { ctx, tools } = toolContext();
  const remove = registerQQTools(ctx, {
    repo,
    queue,
    qqHealth: async () => ({ available: true, voiceApi: true, detail: "ready" }),
  });
  try {
    const firstSession = qqSession();
    const [first, duplicate] = await Promise.all([
      callTool(tools, "whale_song_sing", { song: "夜航" }, firstSession),
      callTool(tools, "whale_song_sing", { song: "夜航" }, firstSession),
    ]);
    assert.equal(first.ok, true);
    assert.equal(duplicate.ok, true);
    assert.equal(first.jobId, duplicate.jobId);

    const other = await callTool(
      tools,
      "whale_song_sing",
      { song: "夜航" },
      qqSession({
        id: "session-other",
        peer: "direct:654321",
        sender: "654321",
      }),
    );
    assert.equal(other.ok, true);
    assert.notEqual(other.jobId, first.jobId);
    assert.equal((await repo.read()).jobs.length, 2);

    const ownStatus = await callTool(
      tools,
      "whale_song_status",
      { job_id: first.jobId },
      firstSession,
    );
    assert.equal(ownStatus.ok, true);
    const foreignStatus = await callTool(
      tools,
      "whale_song_status",
      { job_id: first.jobId },
      qqSession({
        id: "session-other",
        peer: "direct:654321",
        sender: "654321",
      }),
    );
    assert.equal(foreignStatus.ok, false);

    const ownCancel = await callTool(
      tools,
      "whale_song_cancel",
      {},
      firstSession,
    );
    assert.equal(ownCancel.ok, true);
    assert.ok(["queued", "resolving", "cancelled"].includes(ownCancel.status));
    const foreignCancel = await callTool(
      tools,
      "whale_song_cancel",
      { job_id: other.jobId },
      firstSession,
    );
    assert.equal(foreignCancel.ok, false);
  } finally {
    lifetime.abort(new DOMException("test shutdown", "AbortError"));
    queue.stop();
    // Let the in-memory queue observe cancellation before registrations are removed.
    await new Promise<void>((resolve) => setImmediate(resolve));
    remove();
  }
});

test("QQ tool requires the built-in DFY voice to be installed before queueing", async () => {
  const repo = new StateRepository(new MemoryConfigAccess());
  const queue = new JobQueue({
    repo,
    worker: { async run() { throw new Error("must not run"); } },
    logger,
    lifetime: new AbortController().signal,
  });
  const { ctx, tools } = toolContext();
  const remove = registerQQTools(ctx, {
    repo,
    queue,
    qqHealth: async () => ({
      available: true,
      voiceApi: true,
      detail: "ready",
    }),
  });
  try {
    const blocked = await callTool(
      tools,
      "whale_song_sing",
      { song: "夜航" },
      qqSession(),
    );
    assert.equal(blocked.ok, false);
    assert.match(blocked.message, /默认音色尚未就绪/);
    assert.equal((await repo.read()).jobs.length, 0);
  } finally {
    queue.stop();
    remove();
  }
});

test("whale_song_status redacts host paths from legacy job and delivery errors", async () => {
  const repo = new StateRepository(new MemoryConfigAccess());
  const secretPath = String.raw`C:\Users\alice\private\final.wav`;
  await repo.update((state) => {
    state.jobs.push({
      id: "legacy-path-error",
      createdAt: "2026-12-18T00:00:00.000Z",
      updatedAt: "2026-12-18T00:00:00.000Z",
      status: "ready",
      progress: 100,
      stage: { name: "qq-voice-not_sent", label: "未发送", progress: 100 },
      request: {
        outputKind: "voice",
        voiceId: "source-passthrough",
        deliverToQQ: true,
        deliveryFormat: "voice",
        qqTarget: {
          channel: "qq",
          account: "robot",
          peer: "direct:123456",
          sender: "123456",
          sessionId: "session-123",
          personaId: "persona-1",
        },
      },
      voiceId: "source-passthrough",
      cancelRequested: false,
      error: {
        code: "delivery",
        message: `open ${secretPath}`,
        retryable: true,
      },
      delivery: {
        state: "not_sent",
        actionId: "whale-song:legacy-path-error:voice",
        fileSha256: "a".repeat(64),
        format: "voice",
        error: `stat ${secretPath}`,
        updatedAt: "2026-12-18T00:00:00.000Z",
      },
    });
  });
  const queue = new JobQueue({
    repo,
    worker: { async run() { throw new Error("must not run"); } },
    logger,
    lifetime: new AbortController().signal,
  });
  const { ctx, tools } = toolContext();
  const remove = registerQQTools(ctx, {
    repo,
    queue,
    qqHealth: async () => ({ available: true, voiceApi: true, detail: "ready" }),
  });
  try {
    const status = await callTool(
      tools,
      "whale_song_status",
      { job_id: "legacy-path-error" },
      qqSession(),
    );
    assert.equal(status.ok, true);
    const serialised = JSON.stringify(status);
    assert.equal(serialised.includes("alice"), false);
    assert.equal(serialised.includes("final.wav"), false);
    assert.match(serialised, /\[本机路径\]/);
  } finally {
    queue.stop();
    remove();
  }
});
