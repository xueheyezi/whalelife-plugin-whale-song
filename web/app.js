import { createLyricsPlayer, lyricsMarkup } from "./player-lyrics.js";
(() => {
  "use strict";

  const BASE = "/plugins/whale-song";
  const API = `${BASE}/api`;
  const STAGES = ["first", "voices", "create", "player"];
  const AUDIO_EXTENSIONS = new Set(["mp3", "wav", "flac", "m4a", "ogg", "aac", "opus", "wma"]);
  const TERMINAL_JOB_STATES = new Set(["ready", "completed", "delivered", "failed", "cancelled", "uncertain"]);
  const ACTIVE_JOB_STATES = new Set(["queued", "resolving", "searching", "downloading", "running", "training", "delivering", "sending"]);
  const RUNTIME_ACTION_COMPONENTS = new Set(["ffmpeg", "python"]);
  const EXTERNAL_ENGINE_STATUSES = new Set(["unconfigured", "checking", "ready", "error"]);
  const EXTERNAL_ENGINE_MODES = new Set(["local-docker", "remote-https"]);
  const TRAINING_STEP_MIN = 500;
  const TRAINING_STEP_MAX = 5000;
  const TRAINING_STEP_DEFAULT = 1800;
  const BUILTIN_DFY_VOICE_ID = "builtin-dfy-yu01";
  const BUILTIN_DFY_SOURCE_URL = "https://modelscope.cn/models/seed200/MYSIR_DFY_YU1";
  // 局域网明文 HTTP（手机访问 NAS）不是安全上下文，crypto.randomUUID 可能不可用。
  function newClientId() {
    if (globalThis.crypto && typeof globalThis.crypto.randomUUID === "function") {
      try { return globalThis.crypto.randomUUID(); } catch {}
    }
    const bytes = new Uint8Array(16);
    if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === "function") {
      globalThis.crypto.getRandomValues(bytes);
    } else {
      for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
    }
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  const TRAINING_STEP_PRESETS = [
    [1000, "快速"],
    [1800, "推荐"],
    [3000, "细致"],
    [5000, "高质量"],
  ];
  const DIRECTORY_META = {
    tools: { label: "工具下载与安装目录", defaultHint: "默认应用数据目录\\tools", icon: "download" },
    downloads: { label: "原曲保存目录", defaultHint: "默认应用数据目录\\songs", icon: "folder" },
    exports: { label: "成品导出目录", defaultHint: "默认应用数据目录\\exports", icon: "export" },
    voices: { label: "音色模型目录", defaultHint: "默认应用数据目录\\voices", icon: "mic" },
  };
  const RUNTIME_PATH_GROUPS = [
    {
      id: "ffmpeg",
      title: "已有 FFmpeg",
      description: "保留你现在的可执行文件位置；FFmpeg 与 FFprobe 通常位于同一目录。",
      fields: [
        { key: "ffmpegPath", label: "FFmpeg 可执行文件", help: "主机上 FFmpeg 可执行文件的绝对路径。" },
        { key: "ffprobePath", label: "FFprobe 可执行文件", help: "主机上 FFprobe 可执行文件的绝对路径。" },
      ],
    },
    {
      id: "msst",
      title: "已有 MSST 人声分离",
      description: "指向已安装的 MSST 仓库、Python、推理脚本、配置和模型权重；插件不会移动这些文件。",
      fields: [
        { key: "msstPythonPath", label: "Python 可执行文件", help: "已安装 MSST 依赖的解释器绝对路径。" },
        { key: "msstRoot", label: "MSST 仓库根目录", help: "包含推理脚本的仓库或安装目录。" },
        { key: "msstScriptPath", label: "推理脚本路径", help: "例如仓库中的 inference.py，填写主机绝对路径。" },
        { key: "msstConfigPath", label: "模型配置路径", help: "已审核分离模型的 YAML 配置文件绝对路径。" },
        { key: "msstModelPath", label: "模型权重路径", help: "已审核分离模型的本地权重文件绝对路径。" },
      ],
    },
    {
      id: "rvc",
      title: "已有 RVC 转换引擎",
      description: "指向已安装的 RVC 仓库和环境；重训音色仍由音色库按任务管理。",
      fields: [
        { key: "rvcPythonPath", label: "Python 可执行文件", help: "已安装 RVC 依赖的解释器绝对路径。" },
        { key: "rvcRoot", label: "RVC 仓库根目录", help: "仓库或安装根目录的主机绝对路径。" },
        { key: "rvcCliPath", label: "推理 CLI 路径", help: "例如仓库中的 infer/cli.py，填写主机绝对路径。" },
      ],
    },
  ];
  const RUNTIME_PATH_KEYS = new Set(RUNTIME_PATH_GROUPS.flatMap((group) => group.fields.map((field) => field.key)));
  const MAX_TRAINING_FILES = 200;
  const app = document.getElementById("app");
  const audio = document.getElementById("audioEngine");
  const jobsDialog = document.getElementById("jobsDialog");
  const playlistDialog = document.getElementById("playlistDialog");
  const voiceDialog = document.getElementById("voiceDialog");
  const voiceImportDialog = document.getElementById("voiceImportDialog");
  const confirmDialog = document.getElementById("confirmDialog");
  const localSongInput = document.getElementById("localSongInput");
  const originalLrcInput = document.getElementById("originalLrcInput");
  let originalLrcTarget = null;
  const localSongFolderInput = document.getElementById("localSongFolderInput");
  const trainingAudioInput = document.getElementById("trainingAudioInput");
  const trainingFolderInput = document.getElementById("trainingFolderInput");

  let pendingLyricSeek = null;
  const lyricPlayer = createLyricsPlayer({
    audio,
    async loadEmbeddedLyrics(id) {
      const response = await fetch(`${BASE}/api/lyrics?id=${encodeURIComponent(id)}`, { cache: "no-store" });
      if (!response.ok) throw Error("内嵌歌词暂不可读取。");
      return (await response.json()).lyrics;
    },
    confirmRemove: (hasEmbedded, attached) => chooseConfirm(
      hasEmbedded ? (attached ? "恢复原曲歌词" : "恢复内嵌歌词") : "移除本地歌词",
      "只移除此浏览器中这首成品的自选歌词，不会删除音频或原歌词文件。",
      hasEmbedded ? (attached ? "恢复原曲歌词" : "恢复内嵌歌词") : "移除歌词",
    ),
    seekTo: (trackId, seconds) => {
      const track = currentTrack();
      if (!track || track.id !== trackId) return;
      if (audio.dataset.trackId !== track.id) loadTrack(track, false);
      if (audio.readyState < 1) {
        pendingLyricSeek = { id: track.id, seconds };
      } else {
        audio.currentTime = clamp(seconds, 0, Number.isFinite(audio.duration) ? audio.duration : track.durationSec);
        syncPlayerUi();
      }
    },
  });

  let viewState = null;
  let csrfToken = "";
  let stage = stageFromLocation();
  let pollTimer = 0;
  let pollFingerprint = "";
  let audioContext = null;
  let analyser = null;
  let audioSource = null;
  let spectrumFrame = 0;
  let confirmResolver = null;
  let toastTimer = 0;
  let runtimeClockTimer = 0;
  let pollBusy = false;

  const ui = {
    sourceTab: "file",
    musicDraft: null,
    musicBackupDraft: null,
    musicBackupProfile: null,
    musicApiProfile: null,
    musicApiAuthorized:false,
    musicBackupApiAuthorized:false,
    musicBackupMode: null,
    musicBackupEditing: false,
    musicBackupConfirm: false,
    musicBackupQQ: null,
    musicBackupLyrics: null,
    musicBackupQQLyrics: null,
    musicBackupProvider: null,
    musicActiveSlot: "",
    musicMode: null,
    musicEditing: false,
    musicError: "",
    musicConfirmed: false,
    musicQQ: null,
    musicStudioLyrics: null,
    musicQQLyrics: null,
    musicProvider: null,
    musicQuery: "",
    musicArtist: "",
    musicResults: [],
    songImporting: false,
    songImportProgress: 0,
    trainingName: "我的新声音",
    trainingSteps: TRAINING_STEP_DEFAULT,
    trainingVoiceMode: "default",
    trainingSource: "",
    trainingUploadIds: [],
    trainingCollectionId: "",
    trainingUploading: false,
    trainingUploadProgress: 0,
    trainingUploadNames: [],
    selectedVoiceId: "",
    currentTrackId: "",
    activePlaylistId: "all",
    queueCollapsed: false,
    queueSearch: "",
    repeatMode: "list",
    shuffle: false,
    shuffleOrder: [],
    shuffleOrderKey: "",
    playlistMode: "create",
    playlistEditingId: "",
    playlistQuickTrackId: "",
    voiceEditingId: "",
    voiceImporting: false,
    voiceImportProgress: 0,
    voiceImportStage: "",
    voiceImportModelFile: null,
    voiceImportIndexFile: null,
    draftDirty: false,
    busy: new Set(),
    notice: "",
    runtimeInstall: null,
    runtimeOutcome: null,
    builtinVoiceInstall: null,
    builtinVoiceDetect: false,
    builtinVoiceOutcome: null,
    existingRuntimeOpen: false,
    localEngineOpen: null,
    externalEngineOpen: null,
    externalEngineDraft: null,
  };

  try {
    const savedTrack = localStorage.getItem("whale-song:current-track");
    const savedPlaylist = localStorage.getItem("whale-song:playlist");
    const savedQueueCollapsed = localStorage.getItem("whale-song:queue-collapsed");
    const savedRepeat = localStorage.getItem("whale-song:repeat");
    const savedShuffle = localStorage.getItem("whale-song:shuffle");
    if (savedTrack) ui.currentTrackId = savedTrack;
    if (savedPlaylist) ui.activePlaylistId = savedPlaylist;
    ui.queueCollapsed = savedQueueCollapsed === "1";
    if (["off", "list", "one"].includes(savedRepeat)) ui.repeatMode = savedRepeat;
    ui.shuffle = savedShuffle === "1";
  } catch {}

  function safeStorage(key, value) {
    try {
      localStorage.setItem(key, value);
    } catch {}
  }

  function esc(value) {
    return String(value ?? "").replace(/[&<>"']/g, (character) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    })[character]);
  }

  function idAttr(value) {
    return esc(value).replace(/\s/g, "_");
  }

  function asNumber(value, fallback = 0) {
    const result = Number(value);
    return Number.isFinite(result) ? result : fallback;
  }

  function firstNonEmptyString(...values) {
    for (const value of values) {
      if (typeof value === "string" && value.trim()) return value.trim();
    }
    return "";
  }

  function directoryPathFromEntry(entry) {
    if (typeof entry === "string") return entry.trim();
    if (!entry || typeof entry !== "object") return "";
    return firstNonEmptyString(entry.path, entry.defaultPath, entry.absolutePath);
  }

  function clamp(value, minimum, maximum) {
    return Math.min(maximum, Math.max(minimum, value));
  }

  function stageFromLocation() {
    const fromQuery = new URLSearchParams(location.search).get("stage");
    return STAGES.includes(fromQuery) ? fromQuery : "first";
  }

  function formatTime(value) {
    const seconds = Math.max(0, Math.round(asNumber(value)));
    const minutes = Math.floor(seconds / 60);
    return `${minutes}:${String(seconds % 60).padStart(2, "0")}`;
  }

  function formatBytes(value) {
    const bytes = Math.max(0, asNumber(value));
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
    if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
    return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  }

  function icon(name, className = "") {
    return `<svg class="icon ${className}" aria-hidden="true"><use href="#i-${name}"/></svg>`;
  }

  function safeExternalUrl(value) {
    try {
      const url = new URL(String(value));
      return url.protocol === "https:" ? url.href : "";
    } catch {
      return "";
    }
  }

  function normalizeExternalEngine(raw, redactUrl = false) {
    const item = raw && typeof raw === "object" ? raw : {};
    const rawStatus = String(item.status ?? "").toLowerCase();
    const status = EXTERNAL_ENGINE_STATUSES.has(rawStatus) ? rawStatus : "unconfigured";
    const rawMode = String(item.mode ?? "");
    const mode = EXTERNAL_ENGINE_MODES.has(rawMode) ? rawMode : null;
    const capabilities = item.capabilities && typeof item.capabilities === "object" ? item.capabilities : {};
    const configured = Boolean(item.configured ?? status !== "unconfigured");
    const effectiveBackend = item.effectiveBackend === "external" || item.effectiveBackend === "local"
      ? item.effectiveBackend
      : configured || status !== "unconfigured"
        ? "external"
        : "local";
    const readyForCover = typeof item.readyForCover === "boolean"
      ? item.readyForCover
      : false;
    const capabilitiesTraining = Boolean(capabilities.training);
    const trainingBackend = item.trainingBackend === "external"
      ? "external"
      : item.trainingBackend === "local"
        ? "local"
        : configured && status === "ready" && capabilitiesTraining
          ? "external"
          : "local";
    const readyForTraining = typeof item.readyForTraining === "boolean"
      ? item.readyForTraining
      : trainingBackend === "external"
        ? status === "ready" && capabilitiesTraining
        : false;
    return {
      configured,
      effectiveBackend,
      readyForCover,
      readyForTraining,
      trainingBackend,
      status,
      mode,
      displayUrl: redactUrl ? "" : String(item.displayUrl ?? ""),
      version: String(item.version ?? ""),
      detail: String(item.detail ?? item.message ?? ""),
      reasonCode: String(item.reasonCode ?? ""),
      checkedAt: String(item.checkedAt ?? ""),
      busy: Boolean(item.busy),
      capabilities: {
        cover: Boolean(capabilities.cover),
        training: capabilitiesTraining,
        harmony: Boolean(capabilities.harmony),
        harmonyRouting: capabilities.harmonyRouting === "lead-only-v1" ? "lead-only-v1" : "",
        singingEffects: capabilities.singingEffects === true,
      },
    };
  }

  function normalizeState(raw) {
    const value = raw && typeof raw === "object" ? raw : {};
    const components = normalizeComponents(value.components ?? value.onboarding?.components);
    // The storefront UI keeps the old source-passthrough record only as an
    // internal migration fallback. It is not a user-selectable voice anymore:
    // the Q-version Dafeiyu voice is the ready-to-use default.
    const voices = (Array.isArray(value.voices) ? value.voices.map(normalizeVoice) : [])
      .filter((voice) => !voiceIsSource(voice));
    const tracks = Array.isArray(value.tracks) ? value.tracks.map(normalizeTrack) : [];
    const playlists = Array.isArray(value.playlists) ? value.playlists.map((playlist) => ({
      id: String(playlist.id ?? ""),
      name: String(playlist.name ?? "未命名歌单"),
      trackIds: Array.isArray(playlist.trackIds) ? playlist.trackIds.map(String) : [],
    })) : [];
    const config = value.config && typeof value.config === "object" ? value.config : {};
    const directories = config.directories && typeof config.directories === "object" ? config.directories : {};
    const configPaths = config.paths ?? config.dirs ?? {};
    const statePaths = value.paths && typeof value.paths === "object" ? value.paths : {};
    const defaultPaths = value.defaultPaths ?? value.defaults?.paths ?? {};
    const runtimeConfigured = config.runtime && typeof config.runtime === "object"
      ? Object.fromEntries(Object.entries(config.runtime).map(([key, item]) => [
          key,
          item === true || Boolean(item && typeof item === "object" && item.configured),
        ]))
      : {};
    const qq = value.qq && typeof value.qq === "object" ? value.qq : {};
    const lan = value.lan && typeof value.lan === "object" ? value.lan : {};
    const onboarding = value.onboarding && typeof value.onboarding === "object" ? value.onboarding : {};
    const onboardingInstalled = onboarding.installed ?? onboarding.ready ?? (
      components.filter((component) => component.required !== false).every((component) => component.status === "ready")
    );
    const remote = Boolean(value.remote ?? lan.remote ?? (!/^(localhost|127\.0\.0\.1|\[::1\])$/i.test(location.hostname)));
    const externalEngineRaw = value.externalEngine ?? config.externalEngine;
    const externalEngine = normalizeExternalEngine(externalEngineRaw, remote);
    if (!externalEngineRaw || typeof externalEngineRaw.readyForCover !== "boolean") {
      externalEngine.readyForCover = externalEngine.effectiveBackend === "external"
        ? externalEngine.status === "ready" && externalEngine.capabilities.cover
        : Boolean(onboardingInstalled);
    }
    if (!externalEngineRaw || typeof externalEngineRaw.readyForTraining !== "boolean") {
      externalEngine.readyForTraining = externalEngine.trainingBackend === "external"
        ? externalEngine.status === "ready" && externalEngine.capabilities.training
        : false;
    }
    return {
      ...value,
      components,
      onboarding: {
        ...onboarding,
        installed: Boolean(onboardingInstalled),
      },
      voices,
      songs: Array.isArray(value.songs) ? value.songs : [],
      tracks,
      playlists,
      jobs: Array.isArray(value.jobs) ? value.jobs.map(normalizeJob) : [],
      config,
      externalEngine,
      runtimeConfigured,
      paths: {
        tools: firstNonEmptyString(
          statePaths.tools,
          configPaths.tools,
          configPaths.toolsDir,
          directoryPathFromEntry(directories.tools),
          defaultPaths.tools,
        ),
        downloads: firstNonEmptyString(
          statePaths.downloads,
          configPaths.downloads,
          configPaths.songs,
          configPaths.songDownloads,
          configPaths.downloadDir,
          directoryPathFromEntry(directories.songs),
          directoryPathFromEntry(directories.downloads),
          defaultPaths.downloads,
          defaultPaths.songs,
        ),
        exports: firstNonEmptyString(
          statePaths.exports,
          configPaths.exports,
          configPaths.exportDir,
          configPaths.output,
          directoryPathFromEntry(directories.exports),
          defaultPaths.exports,
        ),
        voices: firstNonEmptyString(
          statePaths.voices,
          configPaths.voices,
          configPaths.voicesDir,
          configPaths.voiceDir,
          directoryPathFromEntry(directories.voices),
          defaultPaths.voices,
        ),
      },
      qq: {
        available: qq.available ?? qq.connected ?? false,
        version: String(qq.version ?? ""),
        voice: qq.voice ?? qq.voiceApi ?? qq.outboundVoiceApiVersion === "1.0.0",
        file: Boolean(qq.file ?? qq.fileApi ?? qq.outboundFileApiVersion),
        reason: String(qq.reason ?? ""),
      },
      lan: {
        ...lan,
        enabled: Boolean(lan.enabled),
        address: String(lan.address ?? ""),
        pairingCode: String(lan.pairingCode ?? ""),
      },
      remote,
    };
  }

  function normalizeComponents(raw) {
    const defaults = [
      ["gpu", "NVIDIA 显卡", "芯片图形与驱动", "cpu", true],
      ["python", "Python 运行环境", "用于推理与训练脚本", "code", true],
      ["ffmpeg", "FFmpeg 音频工具", "裁片、体检、混音与导出", "audio-lines", true],
      ["rvc", "RVC 转换引擎", "自训练音色与换声", "voice-pulse", true],
      ["msst", "MSST 人声分离", "拆分主唱、和声与伴奏", "split", true],
      ["qq", "官方 QQ 插件", "WAV 语音条与可靠回执", "chat", false],
    ];
    const aliases = { nvidia: "gpu", gpu: "gpu", python: "python", runtime: "python", ffmpeg: "ffmpeg", rvc: "rvc", msst: "msst", separation: "msst", qq: "qq" };
    const incoming = new Map();
    if (Array.isArray(raw)) {
      for (const item of raw) {
        if (!item || typeof item !== "object") continue;
        const key = aliases[String(item.id ?? item.key ?? "").toLowerCase()] ?? String(item.id ?? item.key ?? "").toLowerCase();
        incoming.set(key, item);
      }
    } else if (raw && typeof raw === "object") {
      for (const [key, item] of Object.entries(raw)) {
        incoming.set(aliases[key.toLowerCase()] ?? key.toLowerCase(), item && typeof item === "object" ? item : { status: item });
      }
    }
    return defaults.map(([id, name, description, iconName, required]) => {
      const item = incoming.get(id) ?? {};
      const statusRaw = String(item.status ?? item.state ?? "").toLowerCase();
      const status = ["ready", "installed", "ok", "available", "online"].includes(statusRaw)
        ? "ready"
        : statusRaw === "checking"
          ? "checking"
          : statusRaw === "error"
            ? "error"
            : "missing";
      return {
        id,
        name: String(item.name ?? name),
        description: String(item.description ?? item.detail ?? description),
        icon: iconName,
        required: item.required ?? required,
        status,
        version: String(item.version ?? item.install?.version ?? ""),
        detail: String(item.message ?? item.detail ?? item.error ?? ""),
        guideUrl: safeExternalUrl(item.guideUrl ?? item.installUrl ?? item.install?.sourcePage ?? ""),
        install: normalizeRuntimeOffer(item.install),
        ...(id === "rvc" ? { trainingReady: item.trainingReady !== false } : {}),
      };
    });
  }

  function directoryConfigured(state, key) {
    if (!state) return false;
    const entry = state.config?.directories?.[key];
    if (entry === true) return true;
    if (entry && typeof entry === "object" && entry.configured === true) return true;
    return Boolean(firstNonEmptyString(state.paths?.[key], directoryPathFromEntry(entry)));
  }

  function normalizeRuntimeOffer(raw) {
    const value = raw && typeof raw === "object" ? raw : {};
    const maxDownloadBytes = asNumber(value.maxDownloadBytes ?? value.maxArchiveBytes, 0);
    return {
      mode: value.mode === "managed" ? "managed" : "manual",
      packageId: String(value.packageId ?? ""),
      version: String(value.version ?? ""),
      license: String(value.license ?? ""),
      maxDownloadBytes: maxDownloadBytes > 0 ? maxDownloadBytes : 0,
      sourcePage: safeExternalUrl(value.sourcePage ?? ""),
      note: String(value.note ?? ""),
    };
  }

  function normalizeVoice(item) {
    const statusRaw = String(item.status ?? "ready").toLowerCase();
    const normalizedStatus = statusRaw === "failed" ? "unavailable" : statusRaw;
    const rawKind = String(item.kind ?? "").trim();
    const legacySource = rawKind === "source-passthrough" || rawKind === "source"
      || item.modelMode === "source-passthrough" || item.mode === "source-passthrough";
    const kind = legacySource
      ? "source-passthrough"
      : ["builtin-rvc", "custom-rvc"].includes(rawKind)
        ? rawKind
        : ["public", "builtin"].includes(rawKind) || item.origin === "builtin"
          ? "builtin-rvc"
          : "custom-rvc";
    const originRaw = String(item.origin ?? "").toLowerCase();
    const origin = ["source", "builtin", "trained", "imported"].includes(originRaw)
      ? originRaw
      : kind === "source-passthrough"
        ? "source"
        : kind === "builtin-rvc"
          ? "builtin"
          : "trained";
    const modelMode = kind === "source-passthrough" ? "source-passthrough" : "rvc";
    const stepCount = asNumber(item.stepCount ?? item.trainSteps ?? item.steps ?? item.stepCount);
    return {
      ...item,
      id: String(item.id ?? ""),
      name: kind === "builtin-rvc"
        ? "大肥鱼"
        : String(item.name ?? "未命名音色"),
      kind,
      origin,
      modelMode,
      status: ["ready", "training", "missing", "unavailable"].includes(normalizedStatus) ? normalizedStatus : "unavailable",
      deletable: item.deletable ?? (origin === "trained" || origin === "imported"),
      previewTrackId: item.previewTrackId ? String(item.previewTrackId) : "",
      sampleDurationSec: asNumber(item.sampleDurationSec ?? item.sourceDurationSec),
      clipCount: asNumber(item.clipCount),
      stepCount,
      trainSteps: stepCount,
      epochCount: asNumber(item.epochCount),
      modelVersion: String(item.modelVersion ?? ""),
      sampleRateHz: asNumber(item.sampleRateHz),
      speakerId: item.speakerId === undefined || item.speakerId === null ? null : asNumber(item.speakerId),
      author: String(item.author ?? ""),
      sourceUrl: String(item.sourceUrl ?? ""),
      license: String(item.license ?? ""),
      licenseUrl: String(item.licenseUrl ?? ""),
      description: String(item.description ?? ""),
      createdAt: String(item.createdAt ?? ""),
      sizeBytes: asNumber(item.sizeBytes),
    };
  }

  function voiceIsSource(voice) {
    return voice?.origin === "source" || voice?.modelMode === "source-passthrough" || voice?.kind === "source-passthrough";
  }

  function voiceIsBuiltin(voice) {
    return !voiceIsSource(voice) && (voice?.origin === "builtin" || voice?.kind === "builtin-rvc" || voice?.kind === "public" || voice?.kind === "builtin");
  }

  function voiceIsImported(voice) {
    return voice?.origin === "imported";
  }

  function voiceIsCustom(voice) {
    return Boolean(voice && !voiceIsSource(voice) && !voiceIsBuiltin(voice));
  }

  function voiceModeCopy(voice) {
    if (voiceIsSource(voice)) return "内置原声 · 无需训练";
    if (voiceIsBuiltin(voice)) return voice.status === "ready" ? "插件内置 · 已校验可用" : "插件内置 · 待下载安装";
    if (voiceIsImported(voice)) return "本机导入 · 已就绪";
    return "专属音色 · 已就绪";
  }

  function voiceInitial(voice) {
    return Array.from(String(voice?.name ?? "").trim())[0]?.toUpperCase() || "声";
  }

  function voiceAvatarMarkup(voice, alt = "") {
    if (voiceIsBuiltin(voice)) {
      return `<img src="/plugins/whale-song/assets/dfy-humming.png" alt="${esc(alt)}">`;
    }
    return `<span class="voice-initial" aria-hidden="true">${esc(voiceInitial(voice))}</span>`;
  }

  function safeAudioFilename(track) {
    const extension = String(track?.mimeType ?? "").toLowerCase() === "audio/mpeg" ? "mp3" : "wav";
    const base = String(track?.title ?? "鲸鱼歌声")
      .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_")
      .replace(/[.\s]+$/g, "")
      .trim()
      .slice(0, 80) || "鲸鱼歌声";
    return `${base}.${extension}`;
  }

  function normalizeTrack(item) {
    const durationSec = asNumber(item.durationSec ?? item.duration, 0);
    const deliveries = normalizeDeliveries(item);
    const latestDelivery = normalizeDelivery(item.delivery);
    return {
      ...item,
      id: String(item.id ?? ""),
      title: String(item.title ?? item.songTitle ?? "未命名作品"),
      artist: String(item.artist ?? ""),
      voiceName: String(item.voiceName ?? item.voice?.name ?? ""),
      createdAt: String(item.createdAt ?? ""),
      durationSec,
      voiceEligible: Boolean(item.voiceEligible ?? item.canSendVoice ?? item.voiceDeliverable),
      fileEligible: Boolean(item.fileEligible ?? item.canSendFile ?? false),
      qqDeliveryAvailable: Boolean(item.qqDeliveryAvailable ?? item.hasTrustedQqTarget),
      audioUrl: String(item.audioUrl ?? `${API}/audio?id=${encodeURIComponent(String(item.id ?? ""))}`),
      waveform: Array.isArray(item.waveform) ? item.waveform : [],
      delivery: latestDelivery ?? deliveries.file ?? deliveries.voice,
      deliveries,
    };
  }

  function normalizeDelivery(raw) {
    if (!raw || typeof raw !== "object") return null;
    const status = String(raw.status ?? raw.state ?? "").toLowerCase();
    return {
      ...raw,
      status,
      confirmed: Boolean(raw.confirmed ?? raw.messageId ?? (status === "sent" || status === "delivered")),
    };
  }

  function deliveryFormat(raw) {
    if (!raw || typeof raw !== "object") return "";
    const explicit = String(raw.format ?? "").toLowerCase();
    if (explicit === "voice" || explicit === "file") return explicit;
    const match = /:(voice|file)(?::|$)/.exec(String(raw.actionId ?? ""));
    return match?.[1] ?? "";
  }

  function normalizeDeliveries(owner) {
    const deliveries = {};
    if (owner?.deliveries && typeof owner.deliveries === "object" && !Array.isArray(owner.deliveries)) {
      for (const format of ["voice", "file"]) {
        const normalized = normalizeDelivery(owner.deliveries[format]);
        if (normalized) deliveries[format] = normalized;
      }
    }
    const legacy = normalizeDelivery(owner?.delivery);
    if (legacy) {
      const format = deliveryFormat(legacy) || "voice";
      if (!deliveries[format]) deliveries[format] = legacy;
    }
    return deliveries;
  }

  function normalizeJob(raw) {
    const item = raw && typeof raw === "object" ? raw : {};
    const deliveries = normalizeDeliveries(item);
    const delivery = normalizeDelivery(item.delivery) ?? deliveries.file ?? deliveries.voice;
    const stageValue = item.stage && typeof item.stage === "object" ? (item.stage.label ?? item.stage.name) : item.stage;
    const errorValue = item.error && typeof item.error === "object" ? item.error.message : item.error;
    return {
      ...item,
      id: String(item.id ?? ""),
      status: normalizeJobStatus(item.status),
      progress: asNumber(item.progress, 0),
      stage: String(stageValue ?? item.message ?? ""),
      error: errorValue ? String(errorValue) : "",
      errorCode: String(item.error?.code ?? item.errorCode ?? ""),
      delivery,
      deliveries,
    };
  }

  async function parseResponse(response) {
    let data = null;
    const text = await response.text();
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        throw new Error(`服务返回了无法识别的数据（HTTP ${response.status}）。`);
      }
    }
    if (!response.ok || data?.ok === false) {
      const error = data?.error ?? data?.message ?? `请求失败（HTTP ${response.status}）。`;
      const wrapped = new Error(String(error));
      wrapped.status = response.status;
      wrapped.code = data?.code;
      throw wrapped;
    }
    return data ?? {};
  }

  async function getState() {
    const response = await fetch(`${API}/state`, {
      method: "GET",
      credentials: "same-origin",
      headers: { Accept: "application/json" },
      cache: "no-store",
    });
    const data = await parseResponse(response);
    if (!data.state || typeof data.state !== "object") throw new Error("状态接口没有返回有效工作区。");
    csrfToken = String(data.state.csrfToken ?? csrfToken);
    viewState = normalizeState(data.state);
    return viewState;
  }

  async function runAction(action, payload = {}, signal) {
    if (!csrfToken) throw new Error("尚未取得会话令牌，请刷新页面。");
    const response = await fetch(`${API}/action`, {
      method: "POST",
      credentials: "same-origin",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
        "x-whale-song-csrf": csrfToken,
      },
      body: JSON.stringify({ action, ...payload }),
      ...(signal ? { signal } : {}),
    });
    return parseResponse(response);
  }

  function uploadFile(file, purpose, batch, relativePath = file.name, onProgress = () => {}) {
    if (!csrfToken) return Promise.reject(new Error("尚未取得会话令牌，请刷新页面。"));
    const query = new URLSearchParams({
      purpose,
      batch,
      name: file.name,
      relative: relativePath,
    });
    return new Promise((resolve, reject) => {
      const request = new XMLHttpRequest();
      request.open("POST", `${API}/upload?${query.toString()}`);
      request.withCredentials = true;
      request.setRequestHeader("x-whale-song-csrf", csrfToken);
      request.setRequestHeader("Content-Type", "application/octet-stream");
      request.upload.addEventListener("progress", (event) => {
        if (event.lengthComputable) onProgress(event.loaded / event.total);
      });
      request.addEventListener("load", () => {
        let data = null;
        try {
          data = request.responseText ? JSON.parse(request.responseText) : {};
        } catch {
          reject(new Error(`上传响应无法识别（HTTP ${request.status}）。`));
          return;
        }
        if (request.status < 200 || request.status >= 300 || data.ok === false) {
          reject(new Error(String(data.error ?? data.message ?? `上传失败（HTTP ${request.status}）。`)));
          return;
        }
        resolve(data.result ?? data);
      });
      request.addEventListener("error", () => reject(new Error("上传中断，请检查连接后重试。")));
      request.addEventListener("abort", () => reject(new Error("上传已取消。")));
      request.send(file);
    });
  }

  function isAudioFile(file) {
    const extension = String(file.name.split(".").pop() ?? "").toLowerCase();
    return AUDIO_EXTENSIONS.has(extension) || String(file.type ?? "").startsWith("audio/");
  }

  function setStage(nextStage, updateLocation = true) {
    if (!STAGES.includes(nextStage)) return;
    if (nextStage !== "player" && !audio.paused) audio.pause();
    stage = nextStage;
    document.body.dataset.stage = stage;
    if (updateLocation) {
      const url = new URL(location.href);
      url.searchParams.set("stage", stage);
      history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
    }
    renderStage();
    app.focus({ preventScroll: true });
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function renderStage(options = {}) {
    if (!viewState) return;
    const previousCover = app.querySelector("[data-cover-form]");
    if (previousCover && !previousCover.dataset.discard) rememberCover(previousCover);
    const focusKey = options.restoreFocus ? document.activeElement?.dataset?.focusKey : "";
    document.body.dataset.stage = stage;
    document.title = `${stageTitle(stage)} · 鲸鱼歌声`;
    const renderers = { first: renderFirst, voices: renderVoices, create: renderCreate, player: renderPlayer };
    app.innerHTML = renderers[stage]();
    bindStageEvents();
    updateChrome();
    lyricPlayer.mount(stage === "player" ? app.querySelector("[data-lyrics-panel]") : null, currentTrack());
    if (stage === "player") syncPlayerUi();
    if (focusKey) {
      const target = app.querySelector(`[data-focus-key="${CSS.escape(focusKey)}"]`);
      target?.focus({ preventScroll: true });
    }
  }

  function stageTitle(value) {
    return { first: "首次准备", voices: "音色库", create: "创作室", player: "成品播放器" }[value] ?? "鲸鱼歌声";
  }

  function updateChrome() {
    const mascot = document.querySelector(".rail-mascot-a");
    const playing = stage === "player";
    const portrait = playing ? "/plugins/whale-song/assets/dfy-trumpet.png" : "/plugins/whale-song/assets/dfy-hug.png";
    if (mascot && mascot.getAttribute("src") !== portrait) {
      mascot.src = portrait;
      mascot.alt = playing ? "大肥鱼吹小号" : "大肥鱼抱着蓝鲸玩偶";
    }
    document.querySelectorAll("[data-stage-nav]").forEach((button) => {
      const target = button.dataset.stageNav;
      button.classList.toggle("current", target === stage);
      button.classList.toggle("done", STAGES.indexOf(target) < STAGES.indexOf(stage));
      button.setAttribute("aria-current", target === stage ? "page" : "false");
    });
    if (viewState) {
      const ready = viewState.components.filter((component) => component.status === "ready").length;
      const headerEnv = document.getElementById("headerEnv");
      if (headerEnv) headerEnv.textContent = `${ready} / ${viewState.components.length} 项已就绪`;
    }
    const activeJobs = viewState.jobs.filter((job) => {
      const status = normalizeJobStatus(job.status);
      const deliveries = Object.values(job.deliveries ?? {});
      const legacyDelivery = String(job.delivery?.status ?? "").toLowerCase();
      return !TERMINAL_JOB_STATES.has(status) || status === "uncertain" || legacyDelivery === "uncertain" || deliveries.some((delivery) => ["pending", "submitting", "uncertain"].includes(delivery?.status)) || externalSubmissionUncertain(job);
    });
    const count = document.getElementById("taskCount");
    count.textContent = String(activeJobs.length);
    count.hidden = activeJobs.length === 0;
    document.querySelectorAll("[data-task-count]").forEach((badge) => {
      badge.textContent = String(activeJobs.length);
      badge.hidden = activeJobs.length === 0;
    });
    const notice = document.getElementById("globalNotice");
    notice.hidden = !ui.notice;
    notice.textContent = ui.notice;
  }

  function stageHero(eyebrow, title, description, statusLabel, statusDetail) {
    return `<header class="stage-hero">
      <div><p class="eyebrow">${esc(eyebrow)}</p><h1>${esc(title)}</h1><p>${esc(description)}</p></div>
      <aside class="hero-status"><b>${esc(statusLabel)}</b><span>${esc(statusDetail)}</span></aside>
    </header>`;
  }

  function isManagedRuntimeComponent(component) {
    return Boolean(
      component &&
      RUNTIME_ACTION_COMPONENTS.has(component.id) &&
      component.install?.mode === "managed"
    );
  }

  function runtimeActionLabel(component) {
    return component.status === "ready" || component.status === "error" ? "修复" : "一键安装";
  }

  function runtimeOfferText(component) {
    const offer = component.install ?? {};
    const facts = [
      offer.version ? `固定版本 ${offer.version}` : "",
      offer.license ? `许可证 ${offer.license}` : "",
      offer.maxDownloadBytes ? `下载上限 ${formatBytes(offer.maxDownloadBytes)}` : "",
    ].filter(Boolean);
    const note = offer.note || "";
    return `${note}${note && facts.length ? " " : ""}${facts.length ? `（${facts.join(" · ")}）` : ""}`.trim();
  }

  function runtimeActionMarkup(component, toolsConfigured, downloadsConfigured) {
    const managed = isManagedRuntimeComponent(component);
    if (component.status === "ready" && !managed) return "";
    if (viewState.remote) {
      const label = managed ? "仅主机可安装" : "仅主机可配置";
      return `<button class="outline-button runtime-action-button" type="button" disabled data-runtime-remote-disabled="${esc(component.id)}">${icon("download")}${label}</button>`;
    }
    if (!managed) {
      const fallbackGuide = component.id === "gpu"
        ? "https://www.nvidia.com/Download/index.aspx"
        : "";
      const guide = component.guideUrl
        ? `<a class="runtime-manual-link text-button" href="${esc(component.guideUrl)}" target="_blank" rel="noreferrer">${icon("download")}下载或查看说明</a>`
        : fallbackGuide
          ? `<a class="runtime-manual-link text-button" href="${esc(fallbackGuide)}" target="_blank" rel="noreferrer">${icon("download")}下载或查看说明</a>`
          : "";
      if (component.id === "qq") {
        return `<span class="runtime-manual-state" data-runtime-manual="${esc(component.id)}">由 WhaleLife 插件管理</span>`;
      }
      if (component.id === "gpu") return guide;
      return `${guide}<button class="outline-button runtime-action-button" type="button" data-prepare-runtime="${esc(component.id)}" data-runtime-mode="manual" data-focus-existing="${esc(component.id)}">${icon("folder")}已有目录</button>`;
    }
    if (ui.runtimeInstall?.componentId === component.id) {
      return `<button class="outline-button runtime-action-button" type="button" disabled>${icon("clock")}准备中</button>`;
    }
    if (!toolsConfigured) {
      return `<button class="outline-button runtime-action-button" type="button" data-focus-tools="${esc(component.id)}">${icon("folder")}先选工具目录</button>`;
    }
    if (!downloadsConfigured) {
      return `<button class="outline-button runtime-action-button" type="button" data-focus-downloads="${esc(component.id)}">${icon("folder")}先选下载目录</button>`;
    }
    if (ui.runtimeInstall) {
      return `<button class="outline-button runtime-action-button" type="button" disabled>${icon("clock")}等待其他安装</button>`;
    }
    const label = runtimeActionLabel(component);
    return `<button class="button runtime-action-button" type="button" data-prepare-runtime="${esc(component.id)}" data-runtime-mode="${component.status === "ready" || component.status === "error" ? "repair" : "install"}">${icon("download")}${label}</button>`;
  }

  function runtimeOfferMarkup(component) {
    if (component.status === "ready") return "";
    const managed = isManagedRuntimeComponent(component);
    if (!managed && component.install?.mode !== "manual") return "";
    const text = managed
      ? runtimeOfferText(component)
      : (component.install?.note || "此组件不提供通用一键安装包，请按安装说明选择已有目录或导入官方发布文件。");
    if (!text) return "";
    const offerAttribute = managed
      ? `data-runtime-offer="${esc(component.id)}"`
      : `data-runtime-manual="${esc(component.id)}"`;
    return `<p class="runtime-offer${managed ? "" : " manual"}" ${offerAttribute}>${icon(managed ? "info" : "link")}<span>${esc(text)}</span></p>`;
  }

  function renderEnvironmentCard(component, toolsConfigured, downloadsConfigured) {
    const operating = ui.runtimeInstall?.componentId === component.id;
    const action = runtimeActionMarkup(component, toolsConfigured, downloadsConfigured);
    const stateLabel = component.status === "ready"
      ? "已就绪"
      : component.status === "checking"
        ? "检查中"
        : component.status === "error"
          ? "检查失败"
          : operating ? "准备中" : "待准备";
    const detail = component.detail || component.description;
    return `<article class="environment-card env-item ${esc(component.status)}${operating ? " operating" : ""}">
      <span class="env-icon ${component.status === "ready" ? "" : "missing"}">${icon(component.icon)}</span>
      <div class="env-copy"><b>${esc(component.name)}</b><span>${esc(detail)}${component.version ? ` · ${esc(component.version)}` : ""}</span></div>
      <div class="env-side">
        <span class="env-state ${component.status === "ready" ? "" : "missing"}">${stateLabel}</span>
        <div class="env-actions">
          ${action}
        </div>
      </div>
    </article>`;
  }

  function runtimeElapsedSeconds(startedAt) {
    return Math.max(0, Math.floor((Date.now() - asNumber(startedAt, Date.now())) / 1000));
  }

  function updateRuntimeElapsedLabel() {
    const runtimeLabel = app.querySelector("[data-runtime-elapsed]");
    if (runtimeLabel && ui.runtimeInstall) {
      const startedAt = asNumber(runtimeLabel.dataset.runtimeElapsed, ui.runtimeInstall.startedAt);
      runtimeLabel.textContent = `已等待 ${runtimeElapsedSeconds(startedAt)} 秒`;
    }
    const builtinLabel = app.querySelector("[data-builtin-elapsed]");
    if (builtinLabel && ui.builtinVoiceInstall) {
      const startedAt = asNumber(builtinLabel.dataset.builtinElapsed, ui.builtinVoiceInstall.startedAt);
      builtinLabel.textContent = `已等待 ${runtimeElapsedSeconds(startedAt)} 秒`;
    }
  }

  function startRuntimeClock() {
    window.clearInterval(runtimeClockTimer);
    runtimeClockTimer = window.setInterval(updateRuntimeElapsedLabel, 1000);
  }

  function stopRuntimeClock() {
    if (ui.runtimeInstall || ui.builtinVoiceInstall) return;
    window.clearInterval(runtimeClockTimer);
    runtimeClockTimer = 0;
  }

  function renderRuntimeOperation() {
    const operation = ui.runtimeInstall;
    if (!operation) return "";
    const component = viewState.components.find((item) => item.id === operation.componentId);
    const elapsed = runtimeElapsedSeconds(operation.startedAt);
    return `<div class="runtime-operation" data-runtime-operation="${esc(operation.componentId)}" role="status" aria-live="polite">
      <span class="runtime-spinner" aria-hidden="true"></span>
      <div class="runtime-operation-copy">
        <b>${operation.mode === "repair" ? "正在修复" : "正在安装"} ${esc(component?.name || operation.componentId)}</b>
        <span><span data-runtime-elapsed="${esc(operation.startedAt)}">已等待 ${elapsed} 秒</span>。安装包会先核对固定哈希，再校验并原子启用；请保持主机在线。${operation.cancelling ? " 正在取消页面等待…" : ""}</span>
        <div class="progress-track runtime-progress"><div class="progress-fill"></div></div>
      </div>
      <button class="outline-button runtime-cancel-button" type="button" data-cancel-runtime ${operation.cancelling ? "disabled" : ""}>${icon("x")}${operation.cancelling ? "正在取消" : "取消"}</button>
    </div>`;
  }

  function renderRuntimeOutcome() {
    const outcome = ui.runtimeOutcome;
    if (!outcome) return "";
    const className = outcome.kind === "success"
      ? "success-box"
      : outcome.kind === "error"
        ? "error-box"
        : "summary-note";
    const iconName = outcome.kind === "success" ? "check" : outcome.kind === "error" ? "alert" : "info";
    return `<div class="runtime-outcome ${className}" data-runtime-outcome="${esc(outcome.kind)}" role="status" aria-live="polite">${icon(iconName)}<span>${esc(outcome.message)}</span></div>`;
  }

  function renderBuiltinVoiceOperation() {
    const operation = ui.builtinVoiceInstall;
    if (!operation) return "";
    const elapsed = runtimeElapsedSeconds(operation.startedAt);
    return `<div class="runtime-operation builtin-install-operation" data-builtin-install-operation role="status" aria-live="polite">
      <span class="runtime-spinner" aria-hidden="true"></span>
      <div class="runtime-operation-copy">
        <b>正在下载并安装大肥鱼</b>
        <span><span data-builtin-elapsed="${esc(operation.startedAt)}">已等待 ${elapsed} 秒</span>。约 158.7 MiB 的模型与索引将从作者固定来源下载，逐项核对大小与 SHA-256 后才会启用。${operation.cancelling ? " 正在取消下载…" : "断网或取消后，已完成部分可继续续传。"}</span>
        <div class="progress-track runtime-progress"><div class="progress-fill"></div></div>
      </div>
      <button class="outline-button runtime-cancel-button" type="button" data-cancel-builtin-voice ${operation.cancelling ? "disabled" : ""}>${icon("x")}${operation.cancelling ? "正在取消" : "取消"}</button>
    </div>`;
  }

  function renderBuiltinVoiceOutcome() {
    const outcome = ui.builtinVoiceOutcome;
    if (!outcome) return "";
    const className = outcome.kind === "success"
      ? "success-box"
      : outcome.kind === "error"
        ? "error-box"
        : "summary-note";
    const iconName = outcome.kind === "success" ? "check" : outcome.kind === "error" ? "alert" : "info";
    return `<div class="runtime-outcome builtin-install-outcome ${className}" data-builtin-install-outcome="${esc(outcome.kind)}" role="status" aria-live="polite">${icon(iconName)}<span>${esc(outcome.message)}</span></div>`;
  }

  function runtimePathConfigured(key) {
    return viewState?.runtimeConfigured?.[key] === true;
  }

  function renderRuntimePathField(field, locked) {
    const configured = runtimePathConfigured(field.key);
    const inputId = `runtime-path-${field.key}`;
    return `<div class="runtime-path-field">
      <div class="runtime-path-label">
        <label for="${esc(inputId)}">${esc(field.label)}</label>
        <span class="${configured ? "configured" : ""}">${configured ? "已配置" : "未配置"}</span>
      </div>
      <input id="${esc(inputId)}" name="${esc(field.key)}" data-focus-key="runtime-${esc(field.key)}" type="text" autocomplete="off" spellcheck="false" value="" placeholder="${configured ? "已配置；留空保持现状" : "主机绝对路径"}" ${locked ? "disabled" : ""}>
      <small>${esc(field.help)}${configured ? " 路径内容只在主机内部保存，页面不回显。" : ""}</small>
    </div>`;
  }

  function renderExistingRuntimePaths(locked) {
    return `<details class="first-drawer existing-runtime-paths" data-existing-runtime-paths ${ui.existingRuntimeOpen ? "open" : ""}>
      <summary>
        <span class="drawer-summary-a"><span class="drawer-icon-a">${icon("folder")}</span><span><b>直接使用已经安装好的工具</b><small>适合安装目录不在插件标准布局中的主机；留空的字段保持原值，不会被清除。</small></span></span>
        <span class="panel-tag">仅主机可见 · 展开</span>
      </summary>
      <div class="existing-runtime-body existing-runtime-body-a">
        <div class="runtime-paths-intro">
          <div><p class="eyebrow">已有环境</p><h2 id="runtimePathsTitle">填入主机里现有的工具位置</h2><p>输入主机绝对路径后重新检测。路径内容只在主机内部保存，页面不回显。</p></div>
          <span class="runtime-paths-note">${icon("check")}仅提交本次填写字段</span>
        </div>
        <div class="runtime-path-grid">
          ${RUNTIME_PATH_GROUPS.map((group) => {
            const groupIcon = group.id === "ffmpeg" ? "audio-lines" : group.id === "msst" ? "split" : "voice-pulse";
            return `<form class="runtime-path-card" data-runtime-path-form="${esc(group.id)}">
              <div class="runtime-path-head"><span class="runtime-path-icon">${icon(groupIcon)}</span><div><h3>${esc(group.title)}</h3><p>${esc(group.description)}</p></div></div>
              ${group.fields.map((field) => renderRuntimePathField(field, locked)).join("")}
              <button class="outline-button runtime-path-save" type="submit" ${locked ? "disabled" : ""}>${icon("check")}保存 ${esc(group.title.replace("已有 ", ""))} 路径</button>
            </form>`;
          }).join("")}
        </div>
        <p class="field-help runtime-paths-foot">只提交本次填写的字段；保存后会重新检测对应组件。远端手机会话不会加载这些路径输入。</p>
      </div>
    </details>`;
  }

  function externalEngineModeLabel(mode) {
    if (mode === "local-docker") return "HTTP 外部引擎";
    if (mode === "remote-https") return "HTTPS 外部引擎";
    return "使用本机引擎";
  }

  function coverBackendMeta(state = viewState) {
    const engine = state.externalEngine;
    const effectiveBackend = engine.effectiveBackend === "external" ? "external" : "local";
    const external = effectiveBackend === "external";
    const serviceReady = engine.status === "ready" && engine.capabilities.cover;
    const readyForCover = Boolean(engine.readyForCover) && (!external || serviceReady);
    return {
      engine,
      effectiveBackend,
      external,
      serviceReady,
      readyForCover,
      externalUnavailable: external && !readyForCover,
      label: external ? "外部翻唱引擎" : "本机引擎",
    };
  }

  function trainingBackendMeta(state = viewState) {
    const engine = state.externalEngine;
    const external = engine.trainingBackend === "external";
    const serviceReady =
      engine.status === "ready" &&
      Boolean(engine.capabilities.training) &&
      Boolean(engine.readyForTraining);
    return {
      engine,
      external,
      serviceReady,
      ready: external ? serviceReady : null,
      label: external ? "外部训练引擎" : "本机 RVC",
    };
  }

  function externalTrainingTransferCopy(engine) {
    if (engine.trainingBackend !== "external") return "声音训练仍在本机 RVC 执行。";
    if (engine.mode === "remote-https") {
      return "训练时会把人声样本发送到所配置的 HTTPS 外部引擎，完成并校验后再把音色模型下载回本机音色目录。";
    }
    if (engine.mode === "local-docker") {
      return "训练时会把人声样本发送到所配置的 HTTP 外部引擎，完成并校验后再保存到本机音色目录。";
    }
    return "外部训练模式会上传人声样本到已配置的外部引擎；开始前会再次明确确认发送位置。";
  }

  function coverBackendTransferNotice(meta) {
    const trainingCopy = externalTrainingTransferCopy(meta.engine);
    if (!meta.external) {
      return {
        title: "本机引擎处理",
        detail: `歌曲、分离、换声、混音与导出都在本机引擎完成；${trainingCopy}`,
      };
    }
    if (meta.engine.mode === "remote-https") {
      return {
        title: "HTTPS 外部引擎上传提示",
        detail: `提交翻唱后，歌曲以及所选 RVC 模型/索引会上传到该 HTTPS 外部引擎；${trainingCopy}`,
      };
    }
    if (meta.engine.mode === "local-docker") {
      return {
        title: "HTTP 外部引擎处理提示",
        detail: `歌曲以及所选 RVC 模型/索引会发送给所配置的 HTTP 外部引擎；${trainingCopy}`,
      };
    }
    return {
      title: "提交前请确认外部引擎模式",
      detail: `翻唱与可选训练会发送到已配置的外部引擎；${trainingCopy}`,
    };
  }

  function coverExecutionNotice(meta) {
    if (meta.externalUnavailable) {
      return "外部翻唱引擎当前不可用；修复外部引擎或改用本机引擎前，不会提交新的翻唱任务。";
    }
    if (meta.external && meta.engine.mode === "remote-https") {
      return "一次任务会由 WhaleLife 主机调度到 HTTPS 外部引擎：歌曲以及所选 RVC 模型/索引会发送过去，校验成功后才发布成品；可在任务中心取消。";
    }
    if (meta.external && meta.engine.mode === "local-docker") {
      return "一次任务会由 WhaleLife 主机调度到所配置的 HTTP 外部引擎：歌曲以及所选 RVC 模型/索引会发送过去，校验成功后才发布成品；可在任务中心取消。";
    }
    return "一次任务会先完整写临时目录，校验成功后才发布成品。取消会终止工具进程树并清理未发布文件。";
  }

  function coverImportProcessingCopy(meta) {
    if (meta.externalUnavailable) {
      return "当前外部翻唱引擎不可用；仍可导入原曲，但开始翻唱前请到首次准备页修复外部引擎或改用本机引擎。";
    }
    if (!meta.external) {
      return "文件由主机接收并校验音频魔数，翻唱由本机引擎处理，不经过外部服务。";
    }
    if (meta.engine.mode === "remote-https") {
      return "文件由主机接收并校验音频魔数；提交翻唱时，歌曲以及所选 RVC 模型/索引会上传到该 HTTPS 外部引擎。";
    }
    if (meta.engine.mode === "local-docker") {
      return "文件由主机接收并校验音频魔数；提交翻唱时，歌曲以及所选 RVC 模型/索引会发送给所配置的 HTTP 外部引擎。";
    }
    return "文件由主机接收并校验音频魔数；提交前请确认外部引擎地址，翻唱与可选训练会上传歌曲、模型/索引和样本到外部引擎。";
  }

  function renderCoverBackendBanner(meta, surface) {
    const transfer = coverBackendTransferNotice(meta);
    let tone;
    let iconName;
    let title;
    let detail;
    if (meta.externalUnavailable) {
      tone = "error";
      iconName = "alert";
      title = "当前翻唱后端：外部翻唱引擎不可用";
      const repair = surface === "first"
        ? "请在下方外部引擎面板重新检测或修复配置，或者停用外部引擎后恢复本机引擎。"
        : "请到首次准备页修复外部引擎，或停用外部引擎后恢复本机引擎。";
      const destination = meta.engine.mode ? ` ${transfer.detail}` : "";
      detail = `${meta.engine.detail || "外部翻唱引擎尚未通过可用性检查。"} ${repair}${destination}`;
    } else if (meta.external) {
      tone = "external";
      iconName = "link";
      title = "当前翻唱后端：外部翻唱引擎";
      detail = `${transfer.title}：${transfer.detail}`;
    } else if (meta.readyForCover) {
      tone = "local";
      iconName = "cpu";
      title = "当前翻唱后端：本机引擎";
      detail = transfer.detail;
    } else {
      tone = "error";
      iconName = "alert";
      title = "当前翻唱后端：本机引擎 · 尚未就绪";
      detail = "本机翻唱环境尚未通过检查，请先完成本机组件与目录准备；训练继续使用本机 RVC。";
    }
    return `<div class="cover-backend-banner tone-${tone}" data-cover-backend-banner data-surface="${esc(surface)}" data-effective-backend="${esc(meta.effectiveBackend)}" data-cover-ready="${meta.readyForCover}" data-external-mode="${esc(meta.engine.mode ?? "")}">
      <span class="cover-backend-icon">${icon(iconName)}</span>
      <div class="cover-backend-copy"><b>${esc(title)}</b><span>${esc(detail)}</span></div>
      ${surface === "create" ? `<button class="outline-aqua" type="button" data-stage-nav="first">${meta.externalUnavailable ? "到首次准备页修复" : "查看引擎设置"}</button>` : ""}
    </div>`;
  }

  function externalEngineTransferHint(engine, draft) {
    let mode = engine.mode ?? "";
    if (draft?.host.trim()) {
      const result = parseExternalEngineDraft(draft);
      if (result.error) return { mode: "", title: "请检查外部引擎地址", detail: result.error };
      mode = draft.protocol === "https" ? "remote-https" : "local-docker";
    }
    if (mode === "remote-https") {
      return {
        mode,
        title: "HTTPS 外部引擎上传提示",
        detail: "保存并启用后，翻唱会上传歌曲以及所选 RVC 模型/索引；若引擎声明训练能力，人声样本也会上传到该 HTTPS 外部引擎。",
      };
    }
    if (mode === "local-docker") {
      return {
        mode,
        title: "HTTP 外部引擎处理提示",
        detail: "保存并启用后，翻唱和可选训练会发送到所配置的外部 HTTP 引擎。令牌和文件以明文传输，请仅在可信私网或回环地址使用，公网请选择 HTTPS。",
      };
    }
    return {
      mode: "",
      title: "保存前请确认处理位置",
      detail: "翻唱会上传歌曲以及所选 RVC 模型/索引，若支持训练还会上传人声样本；本机引擎与外部引擎二选一。",
    };
  }

  function syncExternalEngineTransferNote(panel, engine, draft) {
    const note = panel?.querySelector("[data-external-engine-transfer-note]");
    if (!note) return;
    const hint = externalEngineTransferHint(engine, draft);
    note.dataset.transferMode = hint.mode;
    const title = note.querySelector("[data-external-transfer-title]");
    const detail = note.querySelector("[data-external-transfer-copy]");
    const glyph = note.querySelector("use");
    if (glyph) glyph.setAttribute("href", `#i-${hint.mode === "remote-https" ? "upload" : hint.mode === "local-docker" ? "home" : "info"}`);
    if (title) title.textContent = hint.title;
    if (detail) detail.textContent = hint.detail;
  }

  function externalEngineStatusMeta(engine) {
    if (busy("external-engine")) {
      return {
        state: "checking",
        label: "检测中",
        detail: "正在等待主机返回外部引擎检测结果…",
      };
    }
    if (engine.status === "checking") {
      return {
        state: "checking",
        label: "检测中",
        detail: engine.detail || "主机正在检测外部引擎；结果返回后页面会自动刷新。",
      };
    }
    const externalEffective = engine.effectiveBackend === "external";
    const coverReady = engine.capabilities.cover && (!externalEffective || engine.readyForCover);
    const trainingReady =
      engine.trainingBackend === "external" &&
      engine.capabilities.training &&
      engine.readyForTraining;
    if (engine.status === "ready") {
      if (externalEffective && !coverReady) {
        return {
          state: "error",
          label: "外部翻唱不可用",
          detail: engine.detail || "外部引擎已连接，但当前不能处理翻唱；请重新检测或停用外部引擎。",
        };
      }
      return {
        state: "ready",
        label: engine.busy
          ? "外部任务中"
          : externalEffective && coverReady && trainingReady
            ? "外部翻唱与训练已就绪"
            : externalEffective && coverReady
              ? "外部翻唱已就绪"
              : "外部引擎已连接",
        detail: engine.detail || "外部引擎已通过检测。",
      };
    }
    if (engine.status === "error") {
      return {
        state: "error",
        label: externalEffective ? "外部翻唱不可用" : "检测失败",
        detail: engine.detail || (externalEffective
          ? "外部翻唱引擎不可用；请到首次准备页修复，或停用外部引擎后恢复本机引擎。"
          : "外部引擎检测失败，请检查主机配置后重试。"),
      };
    }
    if (externalEffective) {
      return {
        state: "error",
        label: "外部翻唱不可用",
        detail: engine.detail || "当前翻唱后端指向外部引擎，但外部引擎尚未就绪；请到首次准备页修复或停用。",
      };
    }
    return {
      state: "unconfigured",
      label: "未启用",
      detail: engine.detail || "当前使用本机引擎；填写外部引擎地址与端口并保存后切换为外部引擎。",
    };
  }

  function splitExternalEngineUrl(value) {
    try {
      const url = new URL(String(value));
      const protocol = url.protocol === "https:" ? "https" : url.protocol === "http:" ? "http" : "";
      if (!protocol || !url.hostname) return null;
      const port = url.port || (protocol === "https" ? "443" : "80");
      return { protocol, host: url.hostname, port };
    } catch {
      return null;
    }
  }

  function parseExternalEngineDraft(draft) {
    const { protocol } = draft;
    let host = draft.host.trim();
    const port = draft.port.trim();
    if (!host) return { error: "请填写外部引擎地址（IP 或域名）。" };
    if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
      return { error: "端口需为 1–65535 的整数。" };
    }
    const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(host);
    if ((protocol !== "http" && protocol !== "https") || (scheme && scheme[1].toLowerCase() !== protocol)) {
      return { error: "地址中的协议必须与所选协议一致，仅支持 HTTP 或 HTTPS。" };
    }
    if (scheme) host = host.slice(scheme[0].length);
    host = host.replace(/\/$/, "");
    const withPort = /^(\[[^\]]+\]|[^:]+):(\d+)$/.exec(host);
    if (withPort) {
      if (Number(withPort[2]) !== Number(port)) return { error: "地址中的端口与填写的端口不一致。" };
      host = withPort[1];
    }
    if (!host || /[\s\\/@?#]/.test(host)) return { error: "地址只能填写 IP 或域名，请移除路径、凭据和参数。" };
    if (host.includes(":") && !host.startsWith("[")) host = "[" + host + "]";
    try {
      const url = new URL(protocol + "://" + host + ":" + port);
      return { url: url.origin };
    } catch {
      return { error: "外部引擎地址无效，请检查 IP 或域名。" };
    }
  }

  function externalEngineFormDraft(engine) {
    const draft = ui.externalEngineDraft;
    if (draft && typeof draft === "object") {
      return {
        protocol: draft.protocol === "https" ? "https" : "http",
        host: String(draft.host ?? ""),
        port: String(draft.port ?? ""),
      };
    }
    return splitExternalEngineUrl(engine.displayUrl || "") ?? { protocol: "http", host: "", port: "" };
  }

  function renderLocalEnginePanel() {
    const state = viewState;
    const backend = coverBackendMeta(state);
    const readyCount = state.components.filter((component) => component.status === "ready").length;
    const requiredReady = state.components.filter((component) => component.required !== false).every((component) => component.status === "ready");
    const toolsConfigured = directoryConfigured(state, "tools");
    const downloadsConfigured = directoryConfigured(state, "downloads");
    const canPaths = !state.remote;
    const runtimeLocked = Boolean(ui.runtimeInstall);
    const managedComponents = state.components.filter((component) => isManagedRuntimeComponent(component));
    const managedMissing = managedComponents.filter((component) => component.status !== "ready");
    const componentOffers = state.components
      .filter((component) => component.status !== "ready")
      .map((component) => runtimeOfferMarkup(component))
      .filter(Boolean)
      .join("");
    const open = ui.localEngineOpen ?? !backend.external;
    return `<details class="first-drawer engine-panel local-engine-panel" data-local-engine-panel data-engine-active="${backend.external ? "false" : "true"}" data-local-engine-status="${requiredReady ? "ready" : "incomplete"}" data-local-engine-effective-backend="${esc(backend.effectiveBackend)}" ${open ? "open" : ""}>
      <summary>
        <span class="drawer-summary-a"><span class="engine-radio ${backend.external ? "" : "is-on"}" aria-hidden="true"></span><span class="drawer-icon-a">${icon("cpu")}</span><span><b>本机引擎</b><small>显卡、Python、FFmpeg、RVC、MSST 与官方 QQ 都在本机检查并运行；重活吃这台主机的显卡。</small></span></span>
        <span class="engine-summary-tags"><span class="panel-tag engine-active-tag ${backend.external ? "" : "is-on"}">${backend.external ? "未启用" : "当前使用"}</span><span class="panel-tag">${readyCount} / ${state.components.length} 已就绪</span></span>
      </summary>
      <div class="local-engine-body">
        ${backend.external ? `<div class="info-box local-engine-standby" data-local-engine-standby>${icon("info")}本机引擎当前未启用：由外部引擎接管翻唱与训练。如需切回本机，请在主机页面展开「外部引擎」并点击「改用本机引擎」。</div>` : ""}
        ${renderRuntimeOutcome()}
        <div class="env-list environment-grid">
          ${state.components.map((component) => renderEnvironmentCard(component, toolsConfigured, downloadsConfigured)).join("")}
        </div>
        ${renderRuntimeOperation()}
        <div class="install-zone">
          <div class="install-copy">
            <strong>${managedMissing.length ? `只安装缺少的 ${managedMissing.length} 项受控工具` : "受控工具已经准备好"}</strong>
            <span>${managedMissing.length ? "固定版本 · SHA-256 校验 · 支持断点续传；RVC、MSST 与显卡驱动按官方说明或已有目录配置。" : "FFmpeg 与 Python 可通过固定清单安装或修复；其他组件使用已有目录与官方说明。"}</span>
            ${componentOffers ? `<div class="runtime-offer-list">${componentOffers}</div>` : ""}
          </div>
          <button class="primary-warm" type="button" data-prepare-runtime-batch ${runtimeLocked || state.remote || !managedMissing.length || !toolsConfigured || !downloadsConfigured ? "disabled" : ""}>${icon(managedMissing.length ? "download" : "check")}${state.remote ? "仅主机可安装" : managedMissing.length ? `安装缺少的 ${managedMissing.length} 项` : "环境已就绪"}</button>
        </div>
        <div class="button-row compact-actions">
          <button class="outline-aqua" type="button" data-action="refresh-state">${icon("check")}重新检查环境</button>
          ${state.components.some((component) => isManagedRuntimeComponent(component) && component.status !== "ready") ? `<span class="field-help">发行包只安装带固定哈希与许可证的受控组件；手动组件、模型和驱动不会自动下载。</span>` : ""}
        </div>
        ${canPaths ? renderExistingRuntimePaths(runtimeLocked) : ""}
      </div>
    </details>`;
  }

  function renderHttpsUpgrade(engine) {
    if (viewState.remote || !engine.busy || engine.reasonCode !== "address_blocked") return "";
    const source = splitExternalEngineUrl(engine.displayUrl);
    if (source?.protocol !== "http") return "";
    const disabled = busy("external-engine") ? "disabled" : "";
    return `<form class="external-engine-form" data-upgrade-https data-source-url="${esc(engine.displayUrl)}">
      <div class="runtime-path-field">
        <strong>将待恢复任务迁移到 HTTPS</strong>
        <p class="field-help">旧 HTTP 地址已被阻止。请先确认 https://${esc(source.host)} 仍是原服务。主机会核对已有任务编号，验证通过后才会更新地址。不会重新上传文件。</p>
        <label for="upgradeHttpsPort">原服务的 HTTPS 端口</label>
        <input id="upgradeHttpsPort" name="port" type="number" required min="1" max="65535" value="443" ${disabled}>
        <label for="upgradeHttpsToken">HTTPS 访问令牌（如需认证请重新输入）</label>
        <input id="upgradeHttpsToken" name="token" type="password" autocomplete="new-password" placeholder="留空将不使用令牌" ${disabled}>
      </div>
      <button class="primary-warm" type="submit" ${disabled}>验证并迁移到 HTTPS</button>
    </form>`;
  }

  function renderExternalEnginePanel() {
    const state = viewState;
    const engine = state.externalEngine;
    const backend = coverBackendMeta(state);
    const status = externalEngineStatusMeta(engine);
    const locked = engine.busy || busy("external-engine");
    const coverReady = backend.serviceReady && backend.readyForCover;
    const trainingBackend = trainingBackendMeta(state);
    const trainingReady = trainingBackend.external
      ? trainingBackend.serviceReady
      : false;
    const active = engine.configured || engine.status !== "unconfigured";
    const upgrade = renderHttpsUpgrade(engine);
    const detailClass = status.state === "ready"
      ? "success-box"
      : status.state === "error"
        ? "error-box"
        : "summary-note";
    const checkedAt = engine.checkedAt ? formatDate(engine.checkedAt) : "";
    const draft = externalEngineFormDraft(engine);
    const transfer = externalEngineTransferHint(engine, state.remote ? null : draft);
    const transferMode = transfer.mode;
    const open = ui.externalEngineOpen ?? backend.external;
    return `<details class="first-drawer engine-panel external-engine-panel" data-external-engine-panel data-external-engine-status="${esc(status.state)}" data-effective-backend="${esc(backend.effectiveBackend)}" data-cover-ready="${backend.readyForCover}" data-engine-active="${backend.external ? "true" : "false"}" ${open ? "open" : ""}>
      <summary>
        <span class="drawer-summary-a"><span class="engine-radio ${backend.external ? "is-on" : ""}" aria-hidden="true"></span><span class="drawer-icon-a">${icon("cloud")}</span><span><b>外部引擎</b><small>自由填写地址与端口（http/https）；翻唱与训练由外部引擎处理，本机只负责页面与上传下载。</small></span></span>
        <span class="engine-summary-tags"><span class="panel-tag engine-active-tag ${backend.external ? "is-on" : ""}">${backend.external ? "当前使用" : "未启用"}</span><span class="panel-tag external-engine-status" data-external-engine-status-label>${esc(status.label)}</span></span>
      </summary>
      <div class="external-engine-body">
        <div class="external-engine-meta engine-capabilities-a">
          <span class="external-engine-chip ${backend.external ? "ready" : "local"}" data-external-engine-effective-backend="${esc(backend.effectiveBackend)}">${icon(backend.external ? "link" : "cpu")}当前翻唱后端：${backend.label}</span>
          <span class="external-engine-chip ${coverReady ? "ready" : ""}" data-external-engine-capability="cover">${icon(coverReady ? "check" : "info")}${coverReady ? "外部翻唱可用" : active ? (backend.external ? "外部翻唱不可用" : "外部翻唱未就绪") : "外部翻唱未启用"}</span>
          <span class="external-engine-chip ${trainingReady ? "ready" : "local"}" data-external-engine-capability="training">${icon(trainingReady ? "check" : "cpu")}${trainingReady ? "外部声音训练可用" : engine.trainingBackend === "external" ? "外部声音训练未就绪" : "声音训练本机执行"}</span>
          ${engine.capabilities.harmonyRouting === "lead-only-v1" ? `<span class="external-engine-chip ready">${icon("audio-lines")}服务声明支持只换分轨主唱</span>` : ""}
          <span class="external-engine-chip">${icon("link")}${esc(externalEngineModeLabel(engine.mode))}</span>
        </div>
        <div class="external-engine-meta-line">
          ${engine.version ? `<span>版本 ${esc(engine.version)}</span>` : ""}
          ${checkedAt ? `<span>最近检测 ${esc(checkedAt)}</span>` : ""}
          ${engine.busy ? `<span>外部任务进行中</span>` : ""}
        </div>
        <div class="${detailClass} external-engine-result" data-external-engine-detail role="status" aria-live="polite">${esc(status.detail)}</div>
        <details class="external-engine-docker-help" data-external-engine-docker-help>
          <summary>Docker 引擎怎么用</summary>
          <p class="field-help">镜像：<code>youning86/whale-song-engine:cuda12</code>。镜像不含模型权重和声线，需单独下载后放到宿主机 <code>/models</code> 挂载目录（MSST/RVC 权重、<code>voices/dfy/</code>），并挂载 <code>/data</code>；启用 GPU 与共享内存 <code>--shm-size 2g</code>。同机可填 <code>http://whale-song-engine:9881</code>（同一 Docker 网络）或 <code>http://127.0.0.1:9881</code>，跨机器填 <code>http://&lt;宿主机IP&gt;:9880</code>。</p>
          <pre>docker pull youning86/whale-song-engine:cuda12
docker run -d --name whale-song-engine --restart unless-stopped --gpus all --shm-size 2g -p 9880:9880 -p 127.0.0.1:9881:9881 -v /宿主机/models:/models:ro -v /宿主机/engine-data:/data youning86/whale-song-engine:cuda12</pre>
          <p class="field-help">需单独下载并挂载到宿主机目录（挂载源必须是包含 <code>msst/</code>、<code>rvc/</code>、<code>voices/</code> 的那一层，<code>-v /宿主机/models:/models:ro</code>）：</p>
          <pre>/models/msst/MelBandRoformer_kim.ckpt
/models/rvc/pretrained_v2/f0G40k.pth + f0D40k.pth
/models/rvc/hubert_base/{config.json,preprocessor_config.json,pytorch_model.bin}
/models/rvc/rmvpe/rmvpe.pt
/models/voices/dfy/yu01.pth + yu01_added_IVF902_Flat_nprobe_4_yu01_v2.index</pre>
          <p class="field-help">下载来源：<a href="https://modelscope.cn/models/seed200/MYSIR_DFY_YU1" target="_blank" rel="noreferrer">大肥鱼声线（ModelScope）</a>、<a href="https://huggingface.co/KimberleyJSN/melbandroformer" target="_blank" rel="noreferrer">MSST 人声分离权重（Hugging Face）</a>、<a href="https://huggingface.co/lj1995/VoiceConversionWebUI" target="_blank" rel="noreferrer">RVC 基础权重（Hugging Face）</a>；README 有完整下载命令与固定 SHA-256。将大肥鱼声线放到引擎宿主机的 <code>models/voices/dfy/</code> 后，在本页保存外部引擎地址，到「首次准备」的大肥鱼卡片点击「检测声线」即可使用，无需在 WhaleLife 主机重复下载。</p>
        </details>
        ${upgrade || (engine.busy ? `<div class="info-box external-engine-busy" data-external-engine-busy>${icon("clock")}外部任务正在执行，请等待完成或在任务中心取消；完成前不能修改地址、端口、访问令牌或停用引擎。</div>` : "")}
        <div class="external-engine-transfer-note engine-transfer-a" data-external-engine-transfer-note data-transfer-mode="${esc(transfer.mode)}">
          ${icon(transferMode === "remote-https" ? "upload" : transferMode === "local-docker" ? "cloud" : "info")}
          <div><b data-external-transfer-title>${esc(transfer.title)}</b><span data-external-transfer-copy>${esc(transfer.detail)}</span></div>
        </div>
        ${state.remote
          ? `<div class="info-box" data-external-engine-remote-note>请在 WhaleLife 主机页面配置、测试或停用外部引擎。</div>`
          : `<form class="external-engine-form" data-external-engine-form>
          <div class="external-engine-address-grid">
            <div class="runtime-path-field external-engine-protocol-field engine-field-a">
              <div class="runtime-path-label"><label for="externalEngineProtocol">协议</label></div>
              <select id="externalEngineProtocol" name="protocol" data-focus-key="external-engine-protocol" aria-label="外部引擎协议" ${locked ? "disabled" : ""}>
                <option value="http" ${draft.protocol === "http" ? "selected" : ""}>http://</option>
                <option value="https" ${draft.protocol === "https" ? "selected" : ""}>https://</option>
              </select>
            </div>
            <div class="runtime-path-field external-engine-host-field engine-field-a">
              <div class="runtime-path-label">
                <label for="externalEngineHost">地址（IP 或域名）</label>
                <span class="${engine.configured ? "configured" : ""}">${engine.configured ? "已配置" : "未配置"}</span>
              </div>
              <input id="externalEngineHost" name="host" data-focus-key="external-engine-host" type="text" inputmode="url" autocomplete="off" spellcheck="false" required placeholder="192.168.1.11 或 engine.example.com" value="${esc(draft.host)}" ${locked ? "disabled" : ""}>
            </div>
            <div class="runtime-path-field external-engine-port-field engine-field-a">
              <div class="runtime-path-label"><label for="externalEnginePort">端口</label></div>
              <input id="externalEnginePort" name="port" data-focus-key="external-engine-port" type="number" min="1" max="65535" step="1" inputmode="numeric" required placeholder="9880" value="${esc(String(draft.port))}" ${locked ? "disabled" : ""}>
            </div>
          </div>
          <small class="field-help external-engine-address-help">可填写 IP 或域名，端口范围为 1–65535。粘贴完整地址时，协议和端口须与所选值一致。</small>
          <div class="runtime-path-field external-engine-token-field engine-field-a">
            <div class="runtime-path-label">
              <label for="externalEngineToken">访问令牌 token（可选）</label>
              <span>仅提交主机</span>
            </div>
            <input id="externalEngineToken" name="token" data-focus-key="external-engine-token" type="password" autocomplete="new-password" spellcheck="false" placeholder="${engine.configured ? "已有 token 时留空保留" : "如有鉴权令牌可在此填写"}" value="" ${locked ? "disabled" : ""}>
            <label class="external-engine-clear-token">
              <input type="checkbox" name="clearToken" value="1" ${locked ? "disabled" : ""}>
              <span>清除主机已保存的 token</span>
            </label>
            <small>留空保留已有 token；修改地址且留空时，后端会清除旧 token。页面不会在输入框之外保留或保存 token。</small>
          </div>
          <div class="external-engine-actions engine-actions-a">
            <button class="primary-warm" type="submit" data-external-engine-save ${locked ? "disabled" : ""}>${icon("check")}保存并启用</button>
            <button class="outline-button" type="button" data-external-engine-test ${locked || !engine.configured ? "disabled" : ""}>${icon("search")}重新检测</button>
            <button class="outline-button external-engine-clear" type="button" data-external-engine-clear ${locked || !active ? "disabled" : ""}>${icon("home")}${active ? "改用本机引擎" : "当前使用本机引擎"}</button>
          </div>
          ${active ? `<small class="field-help">改用本机引擎会清除已保存的外部地址、令牌和挂载声线记录。</small>` : ""}
        </form>`}
      </div>
    </details>`;
  }

  function renderFirst() {
    const state = viewState;
    const readyCount = state.components.filter((component) => component.status === "ready").length;
    const requiredReady = state.components.filter((component) => component.required !== false).every((component) => component.status === "ready");
    const onboardComplete = Boolean(state.onboarding.installed);
    const externalEngine = state.externalEngine;
    const backend = coverBackendMeta(state);
    const trainingBackend = trainingBackendMeta(state);
    const externalActive = backend.external || externalEngine.configured || externalEngine.status !== "unconfigured";
    const externalTrainingReady = trainingBackend.external && trainingBackend.serviceReady;
    const localTrainingRoute = !trainingBackend.external;
    const externalTrainingNotice = trainingBackend.external
      ? externalTrainingReady
        ? externalTrainingTransferCopy(externalEngine)
        : `外部训练引擎尚未就绪：${externalEngine.detail || "请到下方重新检测或修复外部引擎配置。"}`
      : externalActive
        ? "外部 URL 只声明了翻唱能力；声音训练继续使用本机 RVC，不会因外部翻唱就绪而跳过本机训练环境。"
        : "当前声音训练使用本机 RVC；样本、模型与设置会保存在 WhaleLife 数据目录。";
    const rvc = state.components.find((component) => component.id === "rvc");
    const rvcReady = rvc?.status === "ready";
    const rvcTrainingReady = rvcReady && rvc.trainingReady !== false;
    const toolsConfigured = directoryConfigured(state, "tools");
    const downloadsConfigured = directoryConfigured(state, "downloads");
    const voicesConfigured = directoryConfigured(state, "voices");
    const canPaths = !state.remote;
    const runtimeLocked = Boolean(ui.runtimeInstall);
    const activeTrainingJobs = state.jobs.filter((job) => ["training", "automatic_training"].includes(String(job.type ?? "").toLowerCase()) && !TERMINAL_JOB_STATES.has(normalizeJobStatus(job.status)));
    const managedComponents = state.components.filter((component) => isManagedRuntimeComponent(component));
    const managedMissing = managedComponents.filter((component) => component.status !== "ready");
    const componentOffers = state.components
      .filter((component) => component.status !== "ready")
      .map((component) => runtimeOfferMarkup(component))
      .filter(Boolean)
      .join("");
    const customVoices = state.voices.filter((voice) => voice.status === "ready" && voiceIsCustom(voice));
    const builtinVoice = state.voices.find((voice) => voice.id === BUILTIN_DFY_VOICE_ID)
      ?? state.voices.find((voice) => voiceIsBuiltin(voice))
      ?? null;
    const builtinReady = builtinVoice?.status === "ready";
    const builtinInstalling = Boolean(ui.builtinVoiceInstall);
    const builtinDetecting = Boolean(ui.builtinVoiceDetect);
    const externalBuiltinVoice = backend.external;
    const canDetectMount = externalBuiltinVoice && !builtinVoice?.externalMountId;
    let builtinDetail;
    if (builtinDetecting) {
      builtinDetail = "正在向外部引擎检测已挂载的大肥鱼声线。";
    } else if (canDetectMount) {
      builtinDetail = builtinReady
        ? "本机声线已就绪。检测外部挂载后，翻唱时无需重复上传模型与索引。"
        : "请先在外部引擎宿主机挂载大肥鱼模型与索引，再点击检测声线。";
    } else if (builtinReady) {
      builtinDetail = builtinVoice.externalMountId
        ? "已检测到外部引擎宿主机挂载的大肥鱼声线，可直接用于翻唱任务。"
        : "模型与索引已完成固定 SHA-256 校验，可以直接用于创作、QQ 点歌与翻唱任务。";
    } else {
      builtinDetail = builtinInstalling
        ? "正在从作者固定来源下载模型与索引，校验通过后会自动设为默认并立即启用。"
        : "第一次使用点一下即可自动下载并安装，无需自己打开网页保存文件。校验通过后会自动设为默认。";
    }
    const builtinSourceUrl = safeExternalUrl(builtinVoice?.sourceUrl) || BUILTIN_DFY_SOURCE_URL;
    const samplePortrait = builtinReady ? "dfy-ready.png" : "dfy-vinyl.png";
    const isTraining = ui.trainingVoiceMode === "train";
    const mobilePicker = matchMedia("(max-width:760px)").matches;
    const currentTrainingSource = ui.trainingSource === "folder" ? "folder" : "audio";
    const uploadReady = Boolean(ui.trainingUploadIds.length || ui.trainingCollectionId);
    const trainingDisabledReason = !voicesConfigured
      ? `${externalActive ? `${externalTrainingNotice} ` : ""}首次训练会使用即将保存的默认音色目录；当前尚未得到主机可写路径。`
      : trainingBackend.external && !externalTrainingReady
        ? `${externalTrainingNotice} 请修复外部引擎，或停用外部引擎后恢复本机训练。`
        : localTrainingRoute && !rvcReady
          ? `${externalActive ? `${externalTrainingNotice} ` : ""}本机 RVC 转换引擎尚未就绪，请先完成本机训练环境。`
          : localTrainingRoute && !rvcTrainingReady
            ? "RVC 推理入口已就绪；请补齐 RVC 训练脚本与预训练资源后再训练专属音色。"
            : !uploadReady
              ? "先选择一段长音频或一组样本；训练前会先体检时长、静音、底噪与削波。"
              : trainingBackend.external
                ? "训练样本会发送到已配置的外部训练服务，完成并校验后才保存到本机音色目录；点击开始时会再次确认。"
                : "训练会自动生成索引、标准试听和音色卡，模型只保存在这台电脑。";
    const trainingRouteReady = trainingBackend.external ? externalTrainingReady : rvcTrainingReady;
    const canStartTraining = trainingRouteReady && voicesConfigured && uploadReady && !ui.trainingUploading && activeTrainingJobs.length === 0;
    const nextReady = onboardComplete && backend.readyForCover;
    const nextCopy = backend.externalUnavailable
      ? "外部翻唱引擎不可用；请先修复外部引擎，或停用后恢复本机引擎，再开始翻唱"
      : !onboardComplete
        ? "准备完缺少的工具，再进入音色库"
        : backend.readyForCover
          ? backend.external
            ? "外部翻唱引擎已就绪，可以直接进入音色库；本机工具仍可补齐用于训练"
            : "本机引擎已就绪，下一步看看你的全部音色"
          : "翻唱环境尚未就绪，请先完成本机环境与目录检查";
    return `<div class="stage-shell first-page" data-view="first" data-effective-backend="${esc(backend.effectiveBackend)}" data-cover-ready="${backend.readyForCover}"><div class="first-inner">
      <header class="first-hero hero-a">
        <div class="first-hero-copy hero-copy-a">
          <div class="eyebrow">鲸鱼歌声 · 社区鲸鱼娘主题</div>
          <h1>把鲸鱼娘的<em>声音</em>，<br>唱成你的歌。</h1>
          <p>Q 版大肥鱼已经加入插件。先在主机上完成环境体检和各目录设置，再一键下载并校验大肥鱼声线；如果把长音频交给它，也会自动切片并训练成你的专属声线。</p>
          <div class="hero-actions-a">
            <button class="primary-warm" type="button" data-stage-nav="create" ${nextReady ? "" : "disabled"}>${icon("spark")}直接开始创作</button>
            <button class="outline-aqua" type="button" data-stage-nav="voices" ${nextReady ? "" : "disabled"}>${icon("mic")}查看音色库</button>
            <button class="outline-aqua" type="button" data-training-mode="train">${icon("upload")}训练我的声音</button>
          </div>
          <div class="hero-proof-a">
            <span>${icon("check")}工具与模型自动校验</span>
            <span>${icon("gpu")}显卡、本机与外部 URL 均可检查</span>
            <span>${icon("chat")}QQ 自动点歌与结果回执</span>
          </div>
        </div>
        <div class="mascot-stage-a" aria-label="Q 版大肥鱼鲸鱼娘">
          <img class="mascot-orb mascot-orb--chibi" src="/plugins/whale-song/assets/dfy-guide.png" alt="大肥鱼老师拿着星星教鞭和手册">
          <div class="mascot-note-a">
            <strong>${icon("audio-lines")}大肥鱼</strong>
            <span>内置 RVC v2 · 40 kHz<br>来源：ModelScope / @铭言sir</span>
          </div>
        </div>
      </header>

      ${state.remote ? `<div class="notice page-notice">${icon("info")} 当前是局域网设备会话。本机环境安装与主机目录只在主机页面开放；外部引擎配置仅主机可见，这里可以查看状态和检测挂载声线。</div>` : ""}

      <div class="first-grid">
        <article class="first-card first-env-card">
          <div class="card-head">
            <div><div class="card-title-row"><span class="card-index">1</span><h2>选择引擎并准备环境</h2></div><p>本机引擎与外部引擎二选一：本机引擎使用这台主机的显卡和工具；外部引擎只填地址与端口，翻唱与训练交给外部服务。</p></div>
            <span class="env-summary ${backend.external ? (backend.serviceReady ? "ready" : "") : requiredReady ? "ready" : ""}">${backend.external ? (backend.serviceReady ? "外部引擎已启用" : "外部引擎未就绪") : `${readyCount} / ${state.components.length} 已就绪${state.components.length - readyCount ? ` · 缺 ${state.components.length - readyCount} 项` : ""}`}</span>
          </div>
          ${renderCoverBackendBanner(backend, "first")}
          <div class="engine-choice-head">
            <strong>引擎二选一</strong>
            <span>${state.remote ? "可展开面板查看环境和引擎状态，切换引擎请使用主机页面。" : backend.external ? "当前使用外部引擎；展开「本机引擎」可查看本机环境，展开「外部引擎」可修改地址和端口。" : "当前使用本机引擎；展开「外部引擎」填写地址和端口即可切换为外部引擎。"}</span>
          </div>
          <div class="engine-choice-grid" data-engine-choice data-effective-backend="${esc(backend.effectiveBackend)}">
            ${renderLocalEnginePanel()}
            ${renderExternalEnginePanel()}
          </div>

          <div class="first-directory-section" aria-labelledby="dirTitle">
            <div class="directory-section-head"><strong id="dirTitle">下载与保存位置</strong><span>${canPaths ? "未设置时沿用主机默认目录，也可在首次安装前更改" : "远端会话已隐藏主机路径"}</span></div>
            ${canPaths ? `<div class="directory-grid">
              ${directoryForm("tools", "工具安装目录", "Python、FFmpeg 的受控安装位置。", state.paths.tools, "默认应用数据目录\\components", runtimeLocked)}
              ${directoryForm("downloads", "原曲保存目录", "保存从本地导入的原始音频。", state.paths.downloads, "默认应用数据目录\\songs")}
              ${directoryForm("exports", "成品导出目录", "整首、片段与可播放文件的最终输出。", state.paths.exports, "默认应用数据目录\\exports")}
              ${directoryForm("voices", "音色模型目录", "自训音色的模型、索引与试听文件。", state.paths.voices, "默认应用数据目录\\voices")}
            </div>` : `<div class="info-box">手机或局域网会话不能查看、修改主机的绝对目录。请回到主机上的 WhaleLife 页面配置。</div>`}
          </div>
        </article>

        <article class="first-card first-voice-card" aria-labelledby="trainTitle">
          <div class="card-head">
            <div><div class="card-title-row"><span class="card-index">2</span><h2 id="trainTitle">选择第一副声音</h2></div><p>普通音色无需训练；专属音色可由${trainingBackend.external ? "已配置的外部训练引擎" : "本机 RVC"}自动切片并训练。</p></div>
            <span class="env-summary ${builtinReady ? "ready" : ""}">${builtinReady ? "大肥鱼已就绪" : externalBuiltinVoice ? "大肥鱼待检测" : "大肥鱼待安装"}</span>
          </div>
          <div class="voice-modes">
            <button class="voice-mode ${!isTraining ? "active" : ""}" type="button" data-training-mode="default" aria-pressed="${!isTraining}"><span class="voice-face"><img src="/plugins/whale-song/assets/dfy-heart.png" alt=""></span><span><strong>大肥鱼</strong><span>${builtinReady ? "内置 Q 版大肥鱼声线 · 已校验可用" : externalBuiltinVoice ? (builtinDetecting ? "正在检测外部引擎挂载的声线" : "内置 Q 版大肥鱼声线 · 从外部引擎检测") : builtinInstalling ? "正在下载并校验声线模型" : "内置 Q 版大肥鱼声线 · 一键下载安装"}</span></span></button>
            <button class="voice-mode mine ${isTraining ? "active" : ""}" type="button" data-training-mode="train" aria-pressed="${isTraining}"><span class="voice-face voice-face--mine">${icon("mic")}</span><span><strong>训练我的声音</strong><span>${customVoices.length ? `已有 ${customVoices.length} 个专属或导入音色，还可继续添加` : "长音频自动切片 · 自动体检"}</span></span></button>
          </div>

          ${!isTraining ? `<div class="training-panel default-voice-panel" data-builtin-voice-state="${builtinReady ? "ready" : "missing"}" data-builtin-source-url="${esc(builtinSourceUrl)}">
            <div class="sample-row default-voice-sample">
              <span class="sample-icon"><img src="/plugins/whale-song/assets/${samplePortrait}" alt=""></span>
              <div class="sample-copy"><strong>先用大肥鱼唱一首</strong><span>${esc(builtinDetail)}</span></div>
              <div class="default-voice-actions">
                ${builtinReady
                  ? `<button class="primary-warm" type="button" data-first-use-builtin="${BUILTIN_DFY_VOICE_ID}">${icon("spark")}直接使用</button>`
                  : ""}
                ${canDetectMount
                  ? `<button class="primary-warm default-voice-download" type="button" data-detect-external-voice ${builtinDetecting ? "disabled" : ""}>${icon("search")}${builtinDetecting ? "正在检测声线" : "检测声线"}</button>`
                  : ""}
                ${!externalBuiltinVoice && !builtinReady ? `<button class="primary-warm default-voice-download" type="button" data-install-builtin-voice ${state.remote || builtinInstalling ? "disabled" : ""}>${icon("download")}${state.remote ? "仅主机可安装" : builtinInstalling ? "正在下载并安装" : "一键下载并安装"}</button>` : ""}
                <a class="outline-aqua default-voice-source" href="${esc(builtinSourceUrl)}" target="_blank" rel="noopener noreferrer">${icon("link")}查看作者来源</a>
              </div>
            </div>
            ${builtinInstalling ? renderBuiltinVoiceOperation() : ""}
            ${renderBuiltinVoiceOutcome()}
            <div class="first-default-note">${icon("info")} 大肥鱼始终保留为第一副声音；训练或导入的音色会单独保存，不会覆盖它。</div>
          </div>` : `<div class="training-panel">
            <div class="sample-row">
              <span class="sample-icon">${icon(currentTrainingSource === "folder" ? "folder" : "upload")}</span>
              <div class="sample-copy">
                <strong>${ui.trainingUploadNames.length ? `${esc(ui.trainingUploadNames[0])}${ui.trainingUploadNames.length > 1 ? ` 等 ${ui.trainingUploadNames.length} 个样本` : ""}` : currentTrainingSource === "folder" ? (mobilePicker ? "多个样本：一次选择多个音频文件" : "样本文件夹：从多个音频中选择样本") : "长音频：选择一个连续的干声文件"}</strong>
                <span>${ui.trainingUploadNames.length ? "样本已交给主机；训练开始前会自动去静音并切成 10–20 秒片段。" : currentTrainingSource === "folder" ? (mobilePicker ? "手机浏览器不能选择整个文件夹，因此改为多选音频样本；系统文件里的音频都会显示。" : "只接受文件夹；会筛出其中的音频文件。") : "只接受单个音频文件，不会弹出文件夹选择。"}</span>
              </div>
              <div class="training-source-actions">
                <button class="outline-aqua" type="button" data-pick-training-audio>${icon("upload")}${ui.trainingUploadIds.length && ui.trainingSource === "audio" ? "重选长音频" : "选择长音频"}</button>
                <button class="outline-aqua" type="button" data-pick-training-folder>${icon(mobilePicker ? "file" : "folder")}${ui.trainingUploadIds.length && ui.trainingSource === "folder" ? (mobilePicker ? "重选多个样本" : "重选文件夹") : (mobilePicker ? "选择多个样本" : "选择样本文件夹")}</button>
              </div>
            </div>
            <div class="auto-slice">
              <span class="slice-strip" aria-hidden="true">${Array.from({ length: 12 }, () => "<i></i>").join("")}</span>
              <div class="auto-slice-copy"><strong>${uploadReady ? `${ui.trainingUploadIds.length || ui.trainingUploadNames.length} 个样本已接收` : "自动去静音，并沿自然停顿切成训练片段"}</strong><span>${uploadReady ? "主机训练前会检查时长、静音、底噪、削波、音乐残留与多人声。" : "切口保留少量上下文；不合格片段不会进入训练集。"}</span></div>
              <span class="slice-count">${uploadReady ? "待体检" : "自动"}<br>切片</span>
            </div>
            ${renderUploadQueue()}
            ${ui.trainingUploading ? `<div class="summary-note training-progress" data-upload-progress><b>正在上传样本 ${Math.round(ui.trainingUploadProgress * 100)}%</b><progress class="progress-track" max="100" value="${clamp(ui.trainingUploadProgress * 100, 0, 100)}" aria-label="样本上传进度"></progress></div>` : ""}
            <div class="voice-name-field">
              <label for="trainingName">给这个音色起名</label>
              <input id="trainingName" data-focus-key="training-name" type="text" maxlength="20" autocomplete="off" value="${esc(ui.trainingName)}" placeholder="例如：海盐">
              <span>仅用于显示，可稍后重命名</span>
            </div>
            <div class="steps-box">
              <div class="steps-head"><strong>训练步数</strong><span><b data-step-value>${esc(ui.trainingSteps)}</b> 步 · 越高越细致，耗时也更长</span></div>
              <input id="trainingSteps" data-focus-key="training-steps" type="range" min="${TRAINING_STEP_MIN}" max="${TRAINING_STEP_MAX}" step="100" value="${esc(ui.trainingSteps)}" aria-label="训练步数">
              <div class="step-presets">
                ${TRAINING_STEP_PRESETS.map(([value, label]) => `<button class="${Number(ui.trainingSteps) === value ? "active" : ""}" type="button" data-step-preset="${value}">${label} · ${value}</button>`).join("")}
              </div>
            </div>
            ${trainingEstimateMarkup(ui.trainingSteps)}
            ${externalActive ? `<div class="info-box external-engine-training-note">${icon("info")}${esc(externalTrainingNotice)}</div>` : ""}
            <div class="training-actions">
              <button class="primary-warm" type="button" data-start-training ${canStartTraining ? "" : "disabled"}>${icon("spark")}${activeTrainingJobs.length ? "已有训练任务" : trainingBackend.external ? "开始外部自动训练" : "开始自动训练"}</button>
              <small>${trainingDisabledReason}</small>
            </div>
          </div>`}
        </article>
      </div>

      <div class="first-next">
        <div class="first-next-copy"><strong>${esc(nextCopy)}</strong><span>所有自训练音色都有独立位置；可以给多个声音命名，并在创作室里自由选择。</span></div>
        <button class="primary-warm" type="button" data-stage-nav="voices" ${nextReady ? "" : "disabled"}>进入音色库 ${icon("send")}</button>
      </div>
      ${renderLanPanel()}
    </div></div>`;
  }

  function directoryForm(key, title, description, current, placeholder, locked = false) {
    const meta = DIRECTORY_META[key] ?? { defaultHint: placeholder, icon: "folder" };
    const shown = current || meta.defaultHint || "主机默认目录";
    return `<form class="directory-card directory-row" data-directory-form="${esc(key)}">
      <span class="directory-icon">${icon(meta.icon)}</span>
      <div class="directory-copy"><span>${esc(title)}</span><b title="${esc(shown)}">${esc(shown)}</b><small>${esc(description)}</small></div>
      <details class="directory-editor">
        <summary class="directory-btn">${current ? "更改目录" : "选择目录"}</summary>
        <div class="directory-popover directory-form">
          <label class="visually-hidden" for="dir-${esc(key)}">${esc(title)}路径</label>
        <input id="dir-${esc(key)}" name="path" type="text" autocomplete="off" spellcheck="false" value="${esc(current)}" placeholder="${esc(placeholder)}" aria-label="${esc(title)}路径" ${locked ? "disabled" : ""}>
        <button class="outline-button" type="submit" ${locked ? "disabled" : ""}>保存目录</button>
        </div>
      </details>
    </form>`;
  }

  function inlineDirectoryForm(key, title, current, placeholder, label = "更改目录") {
    return `<details class="inline-dir-editor">
      <summary class="inline-dir-trigger">${icon("folder")}${esc(label)}</summary>
      <form class="inline-dir-popover" data-directory-form="${esc(key)}">
        <label for="inline-dir-${esc(key)}">${esc(title)}</label>
        <input id="inline-dir-${esc(key)}" name="path" type="text" autocomplete="off" spellcheck="false" value="${esc(current || "")}" placeholder="${esc(placeholder)}" required>
        <button class="primary-warm" type="submit">${icon("check")}保存目录</button>
      </form>
    </details>`;
  }

  function renderUploadQueue() {
    if (!ui.trainingUploadNames.length) return "";
    return `<div class="upload-list">${ui.trainingUploadNames.map((name, index) => `<div class="upload-item">${icon("check")}<b>${esc(name)}</b><span>${index === 0 ? `${ui.trainingUploadIds.length} 个已上传` : ""}</span></div>`).join("")}</div>`;
  }

  function trainingEstimateMinutes(steps) {
    const stateEstimate = viewState.trainingEstimate ?? viewState.config?.trainingEstimate;
    const normalizedSteps = clamp(asNumber(steps, TRAINING_STEP_DEFAULT), TRAINING_STEP_MIN, TRAINING_STEP_MAX);
    const measured = Boolean(stateEstimate?.measured);
    const baseMinutes = asNumber(stateEstimate?.minutesFor100Steps, 0);
    const middle = measured && baseMinutes > 0
      ? Math.max(1, Math.round(baseMinutes * normalizedSteps / 100))
      : Math.max(12, Math.round(7 + normalizedSteps * 0.019));
    const low = Math.max(1, Math.round(middle * (measured ? 0.8 : 0.82)));
    const high = Math.max(low + 1, Math.round(middle * (measured ? 1.2 : 1.22)));
    const basis = measured ? "按当前显卡的本机基准校准" : "尚无本机基准，按原型默认基准估算";
    return { low, middle, high, basis };
  }

  function trainingEstimateMarkup(steps) {
    const estimate = trainingEstimateMinutes(steps);
    return `<div class="estimate" data-training-estimate><span class="clock">${icon("clock")}</span><div><strong>预计约 <span data-estimate-minutes>${estimate.middle}</span> 分钟</strong><span data-estimate-note>${esc(estimate.basis)}；范围约 ${estimate.low}–${estimate.high} 分钟，会随训练步数、样本量和显卡变化。</span></div></div>`;
  }

  function renderLanPanel() {
    const lan = viewState.lan;
    const remote = viewState.remote;
    return `<details class="first-drawer lan-drawer">
      <summary>
        <span><b>用手机浏览器访问</b><small>局域网监听与访问密码由 WhaleLife 主机统一管理；当前为${remote ? "局域网会话" : "主机本地会话"}。</small></span>
        <span class="panel-tag">${remote ? "局域网会话" : "主机本地"}</span>
      </summary>
      <div class="existing-runtime-body">
        ${lan.address ? `<div class="source-current">${icon("link")}<div><b>${esc(lan.address)}</b><span>${remote ? "当前请求已经过 WhaleLife 主机的访问密码与登录会话校验。" : "这是当前页面的主机访问地址。"}</span></div></div>` : ""}
        <div class="info-box">${remote ? "当前设备经 WhaleLife 主机认证进入。主机路径、模型位置和本地工具只有主机页面可见；上传仍在主机侧校验。" : "请在 WhaleLife 的 Web/局域网设置中启用仅私有局域网监听和访问密码。不会使用 UPnP、公网隧道或端口转发；传输保护由主机部署方式决定。"}</div>
        <p class="field-help">手机布局、触控区域、底部导航与安全区已经适配；写操作仍要求同源请求和鲸鱼歌声 CSRF 令牌。</p>
      </div>
    </details>`;
  }

  const VOICE_TONES = ["tide", "coral", "mint", "night"];

  function waveBarsMarkup(count, seed = 0) {
    return Array.from({ length: count }, (_, index) => {
      const height = 18 + ((index * 29 + seed * 17) % 76);
      const level = clamp(Math.ceil(height / 10), 1, 10);
      return `<i class="wave-${level}"></i>`;
    }).join("");
  }

  function voiceTone(voice, index) {
    if (voiceIsSource(voice)) return "tide";
    if (voiceIsBuiltin(voice)) return "coral";
    return VOICE_TONES[(index + 1) % VOICE_TONES.length] ?? "coral";
  }

  function renderVoices() {
    const sorted = [...viewState.voices].sort((a, b) => {
      const rank = (voice) => voiceIsBuiltin(voice) ? 0 : voiceIsSource(voice) ? 1 : voiceIsImported(voice) ? 2 : 3;
      return rank(a) - rank(b);
    });
    const ready = sorted.filter((voice) => voice.status === "ready").length;
    const trainedCount = sorted.filter((voice) => voice.origin === "trained").length;
    const importedCount = sorted.filter((voice) => voice.origin === "imported").length;
    const countParts = [`${ready} 副可用`];
    if (trainedCount) countParts.push(`${trainedCount} 副自训练`);
    if (importedCount) countParts.push(`${importedCount} 副本机导入`);
    return `<div class="stage-shell voices-page" data-view="voices"><div class="voices-inner">
      <header class="voices-hero">
        <div>
          <div class="eyebrow">VOICE LIBRARY · 每个声音都有自己的位置</div>
          <h1>你的声音，<em>不止一种。</em></h1>
          <p>插件内置音色始终保留；你可以训练新声音，也可以导入已经训练好的 RVC 模型。每个音色都有独立卡片，可设默认并在创作室里随时切换。</p>
        </div>
        <div class="voices-hero-actions">
          <span class="voices-count">${esc(countParts.join(" · "))}</span>
          <span class="voices-action-group">
            <button class="voices-import" type="button" data-open-voice-import>${icon("upload")}导入已有音色</button>
            <button class="voices-new" type="button" data-stage-nav="first">${icon("plus")}训练新音色</button>
          </span>
        </div>
      </header>
      <div class="voice-grid">${sorted.map(renderVoiceCard).join("")}</div>
      <div class="voice-privacy">
        <span class="voice-privacy-icon">${icon("check")}</span>
        <div class="voice-privacy-copy">
          <b>模型只保存在这台电脑</b>
          <span>大肥鱼由你点击后从作者固定来源下载并校验到本机音色目录；导入的 RVC 模型也会复制到受管目录，原文件保持不动。手机页面只能看到安全元数据，不会得到模型路径或音频文件。</span>
        </div>
        <button class="primary-warm voices-continue" type="button" data-stage-nav="create">进入创作室 ${icon("send")}</button>
      </div>
    </div></div>`;
  }

  function voiceCardBadge(voice, index) {
    if (voiceIsSource(voice)) return "原声 · 无需训练";
    if (voiceIsBuiltin(voice)) return voice.status === "ready" ? "插件内置 · 已校验" : "插件内置 · 一键安装";
    if (voiceIsImported(voice)) return `我的音色 · 本机导入 ${String(index).padStart(2, "0")}`;
    return `我的声音 · ${String(index).padStart(2, "0")}`;
  }

  function voiceKindLabel(voice) {
    if (voiceIsSource(voice)) return "原声流程";
    if (voiceIsBuiltin(voice)) return "内置 RVC";
    if (voiceIsImported(voice)) return "本机导入";
    return "自训练";
  }

  function voiceCardDescription(voice) {
    if (voice.description) return voice.description;
    if (voiceIsSource(voice)) return "保留歌曲原唱主声并完成混音，不加载私人模型。";
    if (voiceIsBuiltin(voice)) return voice.status === "ready"
      ? "由作者固定来源下载并完成 SHA-256 校验的 RVC 音色，可以直接使用。"
      : "来自作者的公开 RVC 音色；首次使用点击按钮即可自动下载、校验、安装并设为默认。";
    if (voiceIsImported(voice)) return "从本机导入的已有 RVC 音色模型，已复制到受管目录并完成结构校验。";
    return "从本机干声自动切片训练出的专属声线。";
  }

  function voiceStatsMarkup(voice) {
    if (voiceIsSource(voice)) {
      return `<div class="voice-stat"><b>无需样本</b><span>声音样本</span></div>
        <div class="voice-stat"><b>即时可用</b><span>启动流程</span></div>
        <div class="voice-stat"><b>原声流程</b><span>转换方式</span></div>`;
    }
    if (voiceIsBuiltin(voice)) {
      const rate = voice.sampleRateHz ? `${Math.round(voice.sampleRateHz / 100) / 10} kHz` : "RVC";
      const version = voice.modelVersion || "RVC";
      const trainingInfo = voice.epochCount
        ? `${voice.epochCount} epoch`
        : voice.stepCount
          ? `${voice.stepCount} 步`
          : "已训练";
      return `<div class="voice-stat"><b>${esc(rate)}</b><span>采样率</span></div>
        <div class="voice-stat"><b>${esc(version)}</b><span>模型版本</span></div>
        <div class="voice-stat"><b>${esc(trainingInfo)}</b><span>训练轮次</span></div>`;
    }
    if (voiceIsImported(voice)) {
      const rate = voice.sampleRateHz ? `${Math.round(voice.sampleRateHz / 100) / 10} kHz` : "—";
      const version = voice.modelVersion || "RVC";
      const size = voice.sizeBytes ? formatBytes(voice.sizeBytes) : "本机";
      return `<div class="voice-stat"><b>${esc(rate)}</b><span>采样率</span></div>
        <div class="voice-stat"><b>${esc(version)}</b><span>模型版本</span></div>
        <div class="voice-stat"><b>${esc(size)}</b><span>模型体积</span></div>`;
    }
    return `<div class="voice-stat"><b>${voice.sampleDurationSec ? formatTime(voice.sampleDurationSec) : "—"}</b><span>声音样本</span></div>
      <div class="voice-stat"><b>${voice.clipCount ? `${voice.clipCount} 段` : "—"}</b><span>有效切片</span></div>
      <div class="voice-stat"><b>${voice.stepCount ? `${voice.stepCount} 步` : "—"}</b><span>训练设置</span></div>`;
  }

  function voiceAttributionMarkup(voice) {
    const sourceUrl = safeExternalUrl(voice.sourceUrl);
    const licenseUrl = safeExternalUrl(voice.licenseUrl);
    const items = [];
    if (voice.author) items.push(`<span>${icon("mic")}模型作者：${esc(voice.author)}</span>`);
    if (sourceUrl) items.push(`<span>${icon("link")}<a href="${esc(sourceUrl)}" target="_blank" rel="noopener noreferrer">查看模型来源</a></span>`);
    if (voice.license) {
      items.push(`<span>${icon("check")}${licenseUrl
        ? `<a href="${esc(licenseUrl)}" target="_blank" rel="noopener noreferrer">${esc(voice.license)}</a>`
        : esc(voice.license)}</span>`);
    }
    return items.length ? `<div class="voice-attribution" data-voice-attribution>${items.join("")}</div>` : "";
  }

  function renderVoiceCard(voice, index) {
    const isDefault = String(viewState.config.defaultVoiceId ?? viewState.config.defaultVoice ?? "") === voice.id;
    const builtin = voiceIsSource(voice) || voiceIsBuiltin(voice);
    const manageable = voiceIsCustom(voice);
    const status = voice.status === "ready" ? "可用" : voice.status === "training" ? "训练中" : voice.status === "missing" ? "待安装" : "不可用";
    const builtinInstalling = voice.id === BUILTIN_DFY_VOICE_ID && Boolean(ui.builtinVoiceInstall);
    const builtinDetecting = voice.id === BUILTIN_DFY_VOICE_ID && Boolean(ui.builtinVoiceDetect);
    const externalBuiltinVoice = coverBackendMeta(viewState).external;
    const canDetectMount = voice.id === BUILTIN_DFY_VOICE_ID && externalBuiltinVoice && !voice.externalMountId;
    const tone = voiceTone(voice, index);
    const createdLabel = voice.createdAt ? formatDate(voice.createdAt) : "";
    const dateLine = createdLabel ? `<span class="voice-date">${voiceIsImported(voice) ? "导入于" : voiceIsBuiltin(voice) ? "内置版本" : "创建于"} ${esc(createdLabel)}</span>` : "";
    return `<article class="voice-card ${builtin ? "public" : "custom"} ${voiceIsBuiltin(voice) ? "featured" : ""} ${voiceIsImported(voice) ? "imported" : ""} ${voice.status === "ready" ? "" : "unavailable"} ${isDefault ? "current is-default" : ""}" data-voice-origin="${esc(voice.origin)}">
      <div class="voice-art ${voiceIsBuiltin(voice) ? "builtin-art" : tone}">
        <span class="voice-badge">${esc(voiceCardBadge(voice, index))}</span>
        <span class="voice-glow" aria-hidden="true"></span>
        ${voiceIsBuiltin(voice)
          ? `<img class="voice-character" src="/plugins/whale-song/assets/dfy-sing.png" alt="大肥鱼举着麦克风唱歌">`
          : `<div class="voice-wave" aria-hidden="true">${waveBarsMarkup(34, index + 3)}</div>`}
      </div>
      <div class="voice-card-body">
        <div class="voice-title-row">
          <h2>${esc(voice.name)}${isDefault ? `<span class="voice-current-mark">${icon("check")}默认</span>` : ""}</h2>
          <span class="voice-kind">${esc(voiceKindLabel(voice))} · ${esc(status)}</span>
        </div>
        <p class="voice-desc">${esc(voiceCardDescription(voice))}${dateLine ? `<br>${dateLine}` : ""}</p>
        ${voiceAttributionMarkup(voice)}
        <div class="voice-stats">${voiceStatsMarkup(voice)}</div>
        ${builtinInstalling ? renderBuiltinVoiceOperation() : ""}
        ${voice.id === BUILTIN_DFY_VOICE_ID ? renderBuiltinVoiceOutcome() : ""}
        <div class="voice-actions">
          ${canDetectMount ? `<button class="voice-action primary" type="button" data-detect-external-voice ${builtinDetecting ? "disabled" : ""}>${icon("search")}${builtinDetecting ? "正在检测声线" : "检测声线"}</button>` : ""}
          ${voiceIsBuiltin(voice) && voice.status !== "ready"
            ? externalBuiltinVoice ? "" : `<button class="voice-action primary" type="button" data-install-builtin-voice ${viewState.remote || builtinInstalling ? "disabled" : ""}>${icon("download")}${viewState.remote ? "仅主机可安装" : builtinInstalling ? "正在下载并安装" : "一键下载并安装"}</button>`
            : `<button class="voice-action primary" type="button" data-use-voice="${idAttr(voice.id)}" ${voice.status === "ready" ? "" : "disabled"}>${icon("spark")}用于创作</button>`}
          ${voice.previewTrackId ? `<button class="voice-action" type="button" data-preview-voice="${idAttr(voice.id)}">${icon("play")}试听</button>` : ""}
          ${!isDefault && voice.status === "ready" ? `<button class="voice-action" type="button" data-default-voice="${idAttr(voice.id)}">${icon("check")}设为默认</button>` : ""}
          ${manageable ? `<button class="voice-action" type="button" data-rename-voice="${idAttr(voice.id)}">${icon("edit")}重命名</button>` : ""}
          ${manageable && voice.deletable ? `<button class="voice-action danger" type="button" data-delete-voice="${idAttr(voice.id)}">${icon("trash")}删除</button>` : ""}
        </div>
      </div>
    </article>`;
  }

  // One set of control definitions drives display units, input steps and serialization.
  const effectFields = [
    ["leadGain", "主唱音量", 0, 200, 1, "%", 100],
    ["soloGain", "主唱音量 · 不分和声", 0, 200, 1, "%", 100],
    ["harmonyGain", "原唱和声", 0, 200, 1, "%", 100],
    ["instrumentalGain", "伴奏音量", 0, 200, 1, "%", 100],
    ["rmsMixRate", "动态跟随 · RMS", 0, 1, .01, "", 1, "越低越跟随原唱强弱，越高越保留转换后的动态。"],
    ["indexRate", "音色索引", 0, 100, 1, "%", 100, "0% 关闭索引。音色需要配套的 .index 文件。"],
    ["protect", "辅音保护", 0, .5, .01, "", 1, "数值越小保护越强，0.5 关闭保护。"],
    ["highPassHz", "低频截止", 40, 180, 1, "Hz"],
    ["lowPassHz", "高频截止", 8000, 19000, 100, "Hz"],
    ["presenceDb", "清晰度 · 3.2 kHz", -6, 3, .1, "dB"],
    ["gateThreshold", "降噪门限", 0, .04, .001, "", 1, "设为 0 关闭。偏低能保留更轻的气息与尾音。"],
    ["deEssDb", "动态去齿音", 0, 8, .1, "dB", 1, "只处理突出的齿音，设为 0 关闭。"],
    ["softenDb", "金属音柔化", 0, 6, .5, "dB", 1, "只衰减突出的中高频尖峰。数值越大越柔和，过高可能损失明亮感。设为 0 关闭。"],
    ["roomDb", "房间混响", -60, -16, 1, "dB", 1, "最左侧关闭，向右增加空间感。"],
    ["limiterLimit", "限幅阈值", 70, 99, 1, "%", 100],
  ].map(([key,title,min,max,step,unit,scale=1,help]) => ({ key,title,min,max,step,unit,scale,help }));
  function fxAvailable(backend) {
    return !backend.external || backend.engine.capabilities.singingEffects;
  }
  function canSeparate(backend) {
    return backend.external ? (backend.engine.capabilities.harmony && backend.engine.capabilities.harmonyRouting === "lead-only-v1")
      : Boolean(viewState.runtimeConfigured.karaokeModelPath && viewState.runtimeConfigured.karaokeScriptPath);
  }
  function renderEffects(backend) {
    if (!fxAvailable(backend)) return `<p class="fx-info">此外部引擎只支持基础设置。切换到本机引擎后可调整自然演唱参数。</p>`;
    const controls = (start,end) => effectFields.slice(start,end).filter(f=>!backend.external || f.key!=="softenDb").map(({key,title,min,max,step,unit,help}) => `
      <div class="fx-control" data-effect-row="${key}">
        <label for="fx-${key}">${title}</label>
        <div class="fx-value"><input type="number" required min="${min}" max="${max}" step="${step}" name="${key}" id="fx-${key}" aria-label="${title}${unit}"><small>${unit}</small></div>
        <input type="range" min="${min}" max="${max}" step="${step}" data-slider="${key}" aria-label="调节${title}">
        ${help ? `<small>${help}</small>` : ""}
      </div>`).join("");
    return `<div class="fx-groups">
      <details name="studio-effects" data-fx-group="gain"><summary>分轨音量 <span data-fx-summary="gain"></span></summary>
        <div class="fx-body">${controls(0,4)}
          <label class="switch-row compact"><span class="switch-copy"><strong>立体声</strong><span>主唱居中，保留左右声场。QQ 语音条可能转为单声道。</span></span><input class="switch" type="checkbox" name="stereo"></label>
        </div>
      </details>
      <details name="studio-effects" data-fx-group="voice"><summary>换声与动态 <span data-fx-summary="voice"></span></summary>
        <div class="fx-body"><label class="fx-method">音高提取<select name="f0Method"><option value="rmvpe">RMVPE</option><option value="pm">PM</option></select></label>
          ${controls(4,7)}<small data-no-index hidden>当前音色没有索引文件，本次将关闭索引。</small></div>
      </details>
      <details name="studio-effects" data-fx-group="tone"><summary>音质与空间 <span data-fx-summary="tone"></span></summary>
        <div class="fx-body">${controls(7)}</div>
      </details>
    </div>`;
  }

  function rememberCover(form) {
    const values = {};
    for (const el of form.elements) {
      if (!el.name || ["songId","voiceId"].includes(el.name)) continue;
      values[el.name] = el.type === "checkbox" ? el.checked : el.value;
    }
    ui.coverDraft = { values, open: [...form.querySelectorAll("details[open]")].map(d => d.dataset.fxGroup),
      backend: form.dataset.backend };
  }

  function readProcessing(form) {
    const field = name => form.elements.namedItem(name);
    const processing = {
      pitch: Number(field("pitch").value), keepHarmony: field("keepHarmony").checked,
      eqDeblur: field("eqDeblur").checked, loudnessMatch: field("loudnessMatch").checked,
      instrumental: field("instrumental").checked,
    };
    if (field("f0Method")) {
      const effects = { f0Method: field("f0Method").value, stereo: field("stereo").checked };
      if (field("smartHarmony")) effects.smartHarmony = field("smartHarmony").checked;
      for (const {key,scale} of effectFields) if (field(key)) effects[key] = Number(field(key).value) / scale;
      processing.effects = effects;
    }
    return processing;
  }

  function syncEffects(form) {
    const p = readProcessing(form);
    const name = form.querySelector("[data-fx-name]");
    if (!p.effects) { name.textContent = "外部引擎"; return; }
    const fx = p.effects;
    const smart = form.elements.namedItem("smartHarmony");
    if (smart) smart.closest("label").hidden = !p.keepHarmony;
    const voice = viewState.voices.find(v => v.id === ui.selectedVoiceId);
    const noIndex = Boolean(voice && !voice.indexSha256 && !voiceIsBuiltin(voice));
    form.querySelector("[data-no-index]").hidden = !noIndex;
    for (const {key} of effectFields) {
      const row = form.querySelector(`[data-effect-row="${key}"]`);
      if (!row) continue;
      const isTone = ["highPassHz","lowPassHz","presenceDb","deEssDb","softenDb","gateThreshold"].includes(key);
      const hidden = (isTone && !p.eqDeblur) || (["leadGain","harmonyGain"].includes(key) && !p.keepHarmony)
        || (key === "soloGain" && p.keepHarmony) || (key === "instrumentalGain" && !p.instrumental);
      row.hidden = hidden;
      const input = row.querySelector("input[type=number]");
      const range = row.querySelector("input[type=range]");
      if (hidden && !input.validity.valid) input.value = range.value;
      range.value = input.value;
      input.disabled = range.disabled = key === "indexRate" && noIndex;
    }
    name.textContent = Object.entries(viewState.config.naturalEffects ?? naturalEffectsFallback).every(([key,v]) => !form.elements.namedItem(key) || fx[key] === v)
      && p.eqDeblur && p.loudnessMatch && p.instrumental && (p.keepHarmony || form.elements.keepHarmony.disabled)
      ? "自然演唱 · 默认" : "自定义";
    form.querySelector('[data-fx-summary="gain"]').textContent = fx.stereo ? "立体声" : "单声道";
    form.querySelector('[data-fx-summary="voice"]').textContent = fx.f0Method.toUpperCase() + " · " + fx.rmsMixRate.toFixed(2);
    form.querySelector('[data-fx-summary="tone"]').textContent = fx.roomDb <= -60 ? "混响关闭" : "混响 " + fx.roomDb + " dB";
  }

  const naturalEffectsFallback = { leadGain:1, soloGain:1, harmonyGain:1, instrumentalGain:1,
    indexRate:0, rmsMixRate:.75, protect:.33, f0Method:"rmvpe", stereo:true, highPassHz:65,
    lowPassHz:16000, presenceDb:-.8, gateThreshold:.009, deEssDb:3.2, roomDb:-32, limiterLimit:.95, smartHarmony:true, softenDb:2.5 };

  function initEffects(form) {
    const backend = coverBackendMeta(viewState);
    const config = viewState.config;
    const field = name => form.elements.namedItem(name);
    const natural = { ...naturalEffectsFallback, ...config.naturalEffects };
    function fill(reset) {
      const fx = reset ? natural : { ...natural, ...config.effects };
      if (field("stereo")) {
        field("stereo").checked = fx.stereo;
        field("f0Method").value = fx.f0Method;
        if (field("smartHarmony")) field("smartHarmony").checked = fx.smartHarmony;
        for (const {key,scale} of effectFields) if (field(key)) field(key).value = String(Number((fx[key]*scale).toFixed(4)));
      }
      field("keepHarmony").checked = canSeparate(backend) && (reset || config.keepHarmony !== false);
      field("keepHarmony").disabled = !canSeparate(backend);
      field("eqDeblur").checked = reset || config.eqAndDeartifact !== false;
      field("loudnessMatch").checked = reset || config.loudnessTarget !== false;
      field("instrumental").checked = reset || config.instrumental !== false;
      syncPitchUi(reset ? 0 : config.defaultKeySemitones ?? 0);
    }
    fill(false);
    if (ui.coverDraft?.backend === form.dataset.backend) {
      for (const [key,value] of Object.entries(ui.coverDraft.values)) {
        const el = field(key);
        if (!el || el.disabled) continue;
        if (el.type === "checkbox") el.checked = value;
        else el.value = value;
      }
      form.querySelectorAll("details").forEach(el => el.open = ui.coverDraft.open.includes(el.dataset.fxGroup));
    }
    form.addEventListener("input", event => {
      const key = event.target.dataset.slider;
      if (key) field(key).value = event.target.value;
      syncEffects(form);
    });
    form.addEventListener("change", () => syncEffects(form));
    form.addEventListener("invalid", e => { const group = e.target.closest("details"); if (group) group.open=true; },true);
    form.querySelector("[data-fx-reset]")?.addEventListener("click", () => {
      fill(true);
      syncEffects(form);
      toast("本次已恢复自然演唱和原调。点「设为默认」可长期使用。");
    });
    form.querySelector("[data-fx-save]").addEventListener("click", () => {
      if (!form.reportValidity()) return;
      const p = readProcessing(form);
      const patch = { defaultKeySemitones:p.pitch, eqAndDeartifact:p.eqDeblur,
        loudnessTarget:p.loudnessMatch, instrumental:p.instrumental, effects:p.effects };
      if (!field("keepHarmony").disabled) patch.keepHarmony = p.keepHarmony;
      void withBusy("save-effects", async () => {
        await runAction("save-config", { patch });
        await getState();
        toast("已保存演唱设置，之后创作和 QQ 点歌都会使用。");
      }, false);
    });
    syncEffects(form);
  }

  function renderCreate() {
    const songs = viewState.songs;
    const readyVoices = viewState.voices.filter((voice) => voice.status === "ready");
    const backend = coverBackendMeta(viewState);
    const environmentLabel = backend.externalUnavailable
      ? "外部翻唱引擎不可用"
      : backend.external
        ? "外部翻唱引擎"
        : backend.readyForCover
          ? "本机引擎"
          : "本机引擎 · 尚未就绪";
    const processingLabel = backend.external
      ? backend.engine.mode === "remote-https"
        ? "HTTPS 外部引擎上传"
        : backend.engine.mode === "local-docker"
          ? "HTTP 外部引擎处理"
          : "外部引擎模式待确认"
      : "本机引擎处理";
    if (!ui.selectedVoiceId || !readyVoices.some((voice) => voice.id === ui.selectedVoiceId)) {
      const preferredVoiceId = String(viewState.config.defaultVoiceId ?? viewState.config.defaultVoice ?? "");
      const preferredVoice = readyVoices.find((voice) => voice.id === preferredVoiceId);
      const fallbackVoice = readyVoices.find((voice) => voiceIsBuiltin(voice)) ?? readyVoices[0];
      ui.selectedVoiceId = preferredVoice?.id ?? fallbackVoice?.id ?? "";
    }
    const selectedSongId = ui.selectedSongId && songs.some((song) => String(song.id) === String(ui.selectedSongId))
      ? ui.selectedSongId
      : String(songs[0]?.id ?? "");
    ui.selectedSongId = selectedSongId;
    const selectedVoice = readyVoices.find((voice) => voice.id === ui.selectedVoiceId) ?? readyVoices[0];
    const selectedSong = songs.find((song) => String(song.id) === String(selectedSongId)) ?? songs[0];
    const sourceTabs = [
      ["file", "file", "本地文件"],
      ["folder", "folder", "本地文件夹"],
      ["site", "link", "在线音乐库"],
    ];
    const voiceStatus = viewState.qq.available && viewState.qq.voice ? "QQ 语音条已就绪" : "QQ 语音条尚未就绪";
    const canStart = Boolean(selectedSongId && ui.selectedVoiceId && viewState.onboarding.installed && backend.readyForCover);
    const pipelineStatus = canStart
      ? "准备就绪"
      : backend.externalUnavailable
        ? "外部引擎不可用"
        : !backend.readyForCover
          ? "引擎尚未就绪"
          : "等待选择";
    const startButtonLabel = canStart
      ? `用${selectedVoice?.name || "所选音色"}开始演唱`
      : backend.externalUnavailable
        ? "外部翻唱引擎不可用"
        : !backend.readyForCover
          ? "翻唱引擎尚未就绪"
          : "请先选择原曲、音色并完成环境准备";
    const voiceLabel = selectedVoice?.name || "所选音色";
    return `<div class="stage-shell create-page" data-view="create" data-effective-backend="${esc(backend.effectiveBackend)}" data-cover-ready="${backend.readyForCover}" data-external-mode="${esc(backend.engine.mode ?? "")}"><div class="create-inner">
      <header class="create-hero">
        <div>
          <div class="eyebrow">创作室</div>
          <h1>选一首歌，开始翻唱。</h1>
          <p>选择原曲和音色，再调节这次演唱的效果。</p>
          <div class="create-health">
            <span class="dark-pill" data-create-effective-backend="${esc(backend.effectiveBackend)}"><span class="env-dot"></span>${esc(environmentLabel)}</span>
            ${viewState.qq.version ? `<span class="dark-pill">官方 QQ 插件 v${esc(viewState.qq.version)}</span>` : ""}
            <span class="dark-pill" data-create-processing-mode>${esc(processingLabel)}</span>
            <span class="dark-pill">${esc(voiceStatus)}</span>
          </div>
        </div>
      </header>

      ${renderCoverBackendBanner(backend, "create")}

      <div class="create-grid">
        <div class="create-main studio-stack-a">
          <article class="import-card source-panel-a">
            <div class="import-head">
              <div><h2>选择原曲</h2><p>从本机选择，或在创作室搜索和导入你有权访问的在线音乐库。</p></div>
              <div class="import-tabs" role="tablist" aria-label="歌曲来源">
                ${sourceTabs.map(([value, iconName, label]) => `<button class="import-tab ${ui.sourceTab === value ? "active" : ""}" type="button" data-source-tab="${value}" role="tab" aria-selected="${ui.sourceTab === value}">${icon(iconName)}${label}</button>`).join("")}
              </div>
            </div>
            ${ui.sourceTab === "site" ? renderMusicSite() : renderLocalSource(songs, ui.sourceTab === "folder" ? "folder" : "file")}
            ${renderCurrentSource(songs, selectedSong)}
          </article>

          <article class="voice-create-card voice-picker-a">
            <div class="panel-title-row">
              <div><h2>用谁的声音唱</h2><p>默认是当前音色，也可以选择已经导入或训练好的声音。</p></div>
              <span class="panel-count-a">${readyVoices.length} 个可用声音</span>
            </div>
            <div class="voice-create-grid">
              ${readyVoices.map((voice, index) => {
                const active = voice.id === ui.selectedVoiceId;
                return `<button class="voice-choice tone-${(index % 3) + 1} ${active ? "active" : ""}" type="button" data-select-cover-voice="${idAttr(voice.id)}" aria-pressed="${active}">
                  <span class="voice-choice-avatar ${voiceIsBuiltin(voice) ? "is-builtin" : ""}">${voiceAvatarMarkup(voice)}</span>
                  <span class="voice-choice-copy"><strong>${esc(voice.name)}</strong><span>${esc(voiceModeCopy(voice))}</span></span>
                  <span class="voice-choice-state">${icon(active ? "check" : "info")}${active ? "已选" : "可用"}</span>
                </button>`;
              }).join("")}
            </div>
            <div class="voice-manage-row">
              <span>${icon("info")}重命名后会同步更新；历史作品会保留当时的音色名称。</span>
              <button class="voice-manage-link" type="button" data-stage-nav="voices">${icon("mic")}管理音色 / 训练或导入</button>
            </div>
          </article>
        </div>

        <aside class="create-aside">
          <form id="coverForm" class="output-form" data-cover-form data-backend="${esc(backend.effectiveBackend)}">
            <article class="output-create-card mix-panel-a">
              <div class="panel-title-row">
                <div><h2>演唱设置</h2><p>单次调整不会覆盖已保存的默认值。</p></div>
                <span class="panel-count-a" data-active-voice>${esc(voiceLabel)}</span>
              </div>

              <label class="visually-hidden" for="coverSong">原曲</label>
              <select id="coverSong" name="songId" class="form-value-proxy" hidden tabindex="-1" aria-hidden="true">
                <option value="">暂未选择</option>
                ${songs.map((song) => `<option value="${esc(song.id)}" ${String(song.id) === String(selectedSongId) ? "selected" : ""}>${esc(song.title ?? song.name)}${song.artist ? ` · ${esc(song.artist)}` : ""}</option>`).join("")}
              </select>
              <label class="visually-hidden" for="coverVoice">使用音色</label>
              <select id="coverVoice" name="voiceId" class="form-value-proxy" hidden tabindex="-1" aria-hidden="true">
                ${readyVoices.map((voice) => `<option value="${esc(voice.id)}" ${voice.id === ui.selectedVoiceId ? "selected" : ""}>${esc(voice.name)} · ${esc(voiceIsBuiltin(voice) ? "内置换声" : voiceIsImported(voice) ? "本机导入换声" : "专属换声")}</option>`).join("")}
              </select>

              <div class="mix-preview-a">
                <div class="cover-art art-${songCoverTone(selectedSong, songs.indexOf(selectedSong))}"><span class="art-word">SEA<br>SONG</span></div>
                <div class="mix-preview-copy">
                  <strong>${esc(selectedSong?.title ?? selectedSong?.name ?? "等待选择原曲")}</strong>
                  <span>${selectedSong ? `${esc(selectedSong.artist || songSourceLabel(selectedSong))} · ${songDuration(selectedSong)}` : "先选择一首原曲"}</span>
                  <div class="mix-wave-a" aria-hidden="true">${Array.from({ length: 30 }, (_, index) => `<i class="bar-${(index % 6) + 1}"></i>`).join("")}</div>
                </div>
              </div>

              <div class="pitch-card-a">
                <div class="pitch-head"><label for="pitch">升降调（半音）</label><span>范围 -12 至 +12</span></div>
                <div class="pitch-control-a">
                  <button class="pitch-step-btn" type="button" data-pitch-step="-1" aria-label="降低一个半音">−</button>
                  <div class="pitch-display-a"><input id="pitch" name="pitch" type="number" min="-12" max="12" step="1" value="0" aria-describedby="pitchHint"><small>半音</small></div>
                  <button class="pitch-step-btn" type="button" data-pitch-step="1" aria-label="升高一个半音">＋</button>
                </div>
                <div class="pitch-quick-a">${[-4, -2, 0, 2, 4].map((value) => `<button class="${value === 0 ? "active" : ""}" type="button" data-pitch-quick="${value}">${value > 0 ? `+${value}` : value}</button>`).join("")}</div>
                <p class="pitch-hint-a" id="pitchHint" data-pitch-hint>${icon("info")}<span>女声唱男声歌曲时，可先尝试升 2 个半音（+2）；建议根据试听微调。</span></p>
              </div>

              <div class="mix-section-a">
                <div class="option-heading"><h3>想生成什么</h3><span>可多选</span></div>
                <div class="output-grid-a">
                  <label class="output-card-a selected"><input type="checkbox" name="outputFull" checked><span class="output-card-icon">${icon("audio-lines")}</span><strong>整首歌曲</strong><small>MP3</small></label>
                  <label class="output-card-a"><input type="checkbox" name="outputClip"><span class="output-card-icon">${icon("spark")}</span><strong>精选片段</strong><small>按时段</small></label>
                  <label class="output-card-a"><input type="checkbox" name="outputVoice"><span class="output-card-icon">${icon("send")}</span><strong>QQ 语音条</strong><small>WAV</small></label>
                </div>
                <div class="output-detail-a" data-clip-detail hidden>
                  <div class="field"><label for="clipStart">片段起点（秒）</label><input id="clipStart" name="clipStartSec" type="number" min="0" step="1" value="0"></div>
                  <div class="field"><label for="clipSeconds">片段长度（秒）</label><input id="clipSeconds" name="clipSeconds" type="number" min="5" max="300" step="5" value="30"></div>
                </div>
                <div class="output-detail-a" data-voice-detail hidden>
                  <div class="field"><label for="voiceDeliveryMode">语音发送范围</label><select id="voiceDeliveryMode" name="voiceDeliveryMode"><option value="clip">片段语音</option><option value="full">整首语音</option></select></div>
                  <div class="field"><label for="voiceSeconds">片段语音秒数</label><input id="voiceSeconds" name="voiceSeconds" type="number" min="5" max="600" step="1" value="30"></div>
                </div>
              </div>

              <div class="mix-section-a fx-panel">
                <div class="option-heading"><h3>演唱效果</h3><span data-fx-name></span></div>
                <div class="switch-list-a">
                  <label class="switch-row compact"><span class="switch-copy"><strong>保留原曲和声</strong><span>${canSeparate(backend) ? "主唱换声，和声单独混回。关闭后转换整条人声。" : backend.external ? "外部引擎未明确支持只换分轨主唱，需确认是否转换整条人声。" : "未设置主唱和声分离模型，需确认是否转换整条人声。"}</span></span><input class="switch" type="checkbox" name="keepHarmony"></label>
                  ${!backend.external && canSeparate(backend) ? `<label class="switch-row compact" data-smart-harmony><span class="switch-copy"><strong>智能和声检测</strong><span>逐段检查，把疑似混入和声的主唱一起换声。关闭后沿用原始分轨。</span></span><input class="switch" type="checkbox" name="smartHarmony"></label>` : ""}
                  <label class="switch-row compact"><span class="switch-copy"><strong>人声优化</strong><span>${backend.external ? "使用外部引擎提供的人声处理" : "均衡、轻度降噪、动态去齿音和金属音柔化"}</span></span><input class="switch" type="checkbox" name="eqDeblur"></label>
                  <label class="switch-row compact"><span class="switch-copy"><strong>自动响度匹配</strong><span>让新主唱接近原唱的整体响度</span></span><input class="switch" type="checkbox" name="loudnessMatch"></label>
                  <label class="switch-row compact"><span class="switch-copy"><strong>混入伴奏</strong><span>关闭后只导出人声</span></span><input class="switch" type="checkbox" name="instrumental"></label>
                </div>
                ${renderEffects(backend)}
                <div class="fx-actions">
                  ${fxAvailable(backend) ? `<button type="button" data-fx-reset>恢复默认</button>` : ""}
                  <button type="button" data-fx-save>设为默认</button>
                </div>
                <p class="fx-info">保存后，创作室和 QQ 点歌将沿用这些效果和升降调。</p>
              </div>

              <div class="output-summary" data-output-summary aria-live="polite"></div>
              <div class="create-notice notice" data-cover-execution-notice>${icon("info")}<span>${esc(coverExecutionNotice(backend))}</span></div>
              <div class="render-actions-a">
                <button class="start-sing" type="submit" data-cover-ready="${backend.readyForCover}" data-effective-backend="${esc(backend.effectiveBackend)}" ${canStart ? "" : "disabled"}>${icon("spark")}${esc(startButtonLabel)}</button>
                <button class="outline-aqua icon-only" type="button" data-action="refresh-state" aria-label="刷新原曲与音色" title="刷新原曲与音色">${icon("refresh")}</button>
              </div>
              <div class="pipeline-note"><span>${icon("clock")}${esc(pipelineStatus)}</span><span>${icon("chat")}手机与 QQ 任务共享同一持久队列</span></div>
            </article>
          </form>
        </aside>
      </div>
    </div></div>`;
  }

  function songCoverTone(song, index = 0) {
    const tones = ["sunset", "mint", "night"];
    return tones[(Math.max(0, index) + (Number(song?.durationSec ?? 0) % 3)) % tones.length] ?? "mint";
  }

  function songDuration(song) {
    return Number(song.durationSec) > 0 ? formatTime(song.durationSec) : "时长待检测";
  }

  function songSourceLabel(song) {
    if (["folder", "local-folder"].includes(song.source)) return "本地文件夹";
    if (song.source === "json-api") return "授权网站 API · 已保存本机";
    if (song.source === "opensubsonic") return "授权音乐库 · 已保存本机";
    if (song.source === "website") return "网站原曲 · 已保存本机";
    if (song.source === "jbsou") return "旧版网站原曲 · 已保存本机";
    if (song.source === "site") return "历史导入";
    return "本地音频";
  }

  function musicManualUrl(site) {
    if (!site?.enabled || site.mode !== "website") return "";
    try {
      const url = new URL(site.url);
      if (url.protocol === "https:" && !url.username && !url.password && !url.hash) return url.href;
    } catch {}
    return "";
  }

  function safeHttpsPageHref(value) {
    if (!value || typeof value !== "string") return "";
    try {
      const url = new URL(value);
      if (url.protocol === "https:" && !url.username && !url.password && !url.hash) return url.href;
    } catch {}
    return "";
  }

  function manualOnlyWebsiteUrl(value) {
    if (!value || typeof value !== "string" || !value.trim()) return false;
    const raw = value.trim();
    try {
      const url = new URL(/^[a-z]+:\/\//i.test(raw) ? raw : "https://" + raw);
      const host = url.hostname.toLowerCase().replace(/\.$/, "");
      return host === "gequhai.com" || host.endsWith(".gequhai.com");
    } catch {
      return false;
    }
  }

  function musicSourceMode(site, draftMode) {
    return draftMode ?? (site?.enabled && ["website","json-api","library"].includes(site.mode) ? site.mode : "library");
  }

  function automatedMusicSource(site) {
    return site?.enabled === true && (
      ["library","json-api"].includes(site.mode) ||
      (site.mode === "website" && site.automatic === true)
    );
  }

  const musicSearchProviders = [
    ["netease", "网易云"],
    ["qq", "QQ 音乐"],
    ["kugou", "酷狗"],
    ["kuwo", "酷我"],
  ];

  function musicProviderLabel(provider) {
    return musicSearchProviders.find(([value]) => value === provider)?.[1] ?? "网易云";
  }

  function renderMusicProvider(backup, value, disabled) {
    const id = backup ? "musicSiteBackupProvider" : "musicSiteProvider";
    return `<label for="${id}">搜索音源</label><select id="${id}" name="provider" ${disabled}>` +
      musicSearchProviders.map(([key, label]) =>
        `<option value="${key}" ${key === (value || "netease") ? "selected" : ""}>${label}</option>`
      ).join("") + "</select>";
  }

  // The example demonstrates shape only. No base URL, key, or third-party
  // endpoint is provided, and it is only inserted after a user click.
  const musicApiExample = {
    version:1, name:"示例（请修改）", documentationUrl:"", auth:"none",
    search:{method:"GET",path:"/api/search",queryParam:"q",artistParam:"artist",itemsPointer:"/songs",
      fields:{id:"/id",title:"/title",artist:"/artist",durationSec:"/duration",downloadAllowed:"/downloadAllowed",lyricsAvailable:"/lyricsAvailable"}},
    download:{method:"GET",path:"/api/track/{id}/download"},
    lyrics:{method:"GET",path:"/api/track/{id}/lyrics",format:"lrc"},
  };
  function profileText(site, draft) {
    return draft ?? (site?.mode==="json-api" && site.apiProfile ? JSON.stringify(site.apiProfile,null,2) : "");
  }
  function renderMusicApiProfile(site, draft, backup, disabled) {
    const id=backup?"musicSiteBackupProfile":"musicSiteProfile";
    return '<label for="'+id+'">授权 API 配置（JSON）</label>'+
      '<textarea id="'+id+'" class="music-api-profile" name="apiProfile" rows="9" maxlength="20000" spellcheck="false" autocomplete="off" '+disabled+
      ' placeholder="粘贴依据该网站官方文档编写的 JSON 配置">'+esc(profileText(site,draft))+'</textarea>'+
      '<div class="station-actions"><button type="button" class="station-secondary" data-music-api-example '+disabled+'>插入配置示例（无地址及密钥）</button></div>'+
      '<label class="station-choice"><input name="apiAuthorized" type="checkbox" '+((backup?ui.musicBackupApiAuthorized:ui.musicApiAuthorized)?"checked":"")+' '+disabled+'><span><b>确认该网站允许自动 API 访问</b><small>我已核对真实官方文档及自动访问、下载和可选歌词接口的许可。这不是单纯的公开网页地址。</small></span></label>'+
      '<small>仅支持网站正式授权、具备公开文档的 HTTPS JSON API，非普通网页。按实际文档配置搜索字段、下载授权标记、指定曲目的音频及可选歌词接口；不得填写脚本、Cookie 或下载外链。必须为自营 API 或运营方明确允许自动访问的 API，并补充真实官方文档地址。auth 为 none（无需密钥）或 bearer（专用密钥），密钥单独填写。保存不会调用站点；保存后输入测试关键词并主动点击搜索，才会验证连接。</small>';
  }
  function validateMusicApiDraft(form) {
    if (form.elements.apiAuthorized?.checked !== true) throw Error("请先确认网站正式授权自动 API 访问。");
    const raw=form.elements.apiProfile?.value.trim() ?? "";
    if (!raw) throw Error("请填写有授权依据的 JSON API 配置。");
    let profile;
    try { profile=JSON.parse(raw); } catch { throw Error("API 配置不是有效 JSON，请检查括号、逗号或引号。"); }
    if (!profile || typeof profile!=="object" || Array.isArray(profile) || profile.version!==1 ||
        !["none","bearer"].includes(profile.auth) || !profile.name?.trim?.() ||
        !profile.documentationUrl?.startsWith?.("https://") || !profile.search || !profile.download)
      throw Error("请填写版本、名称、真实官方 HTTPS 文档地址、认证方式及搜索与下载配置。");
    if (profile.auth==="none" && form.elements.apiKey?.value.trim())
      throw Error("此配置为无需密钥，请清空 API Key。");
    return raw;
  }

  function renderMusicBackup(primarySaved, working) {
    const site = viewState.config.musicSiteBackup ?? {};
    const mode = musicSourceMode(site, ui.musicBackupMode);
    const web = mode === "website";
    const manualLegacy = site.enabled === true && mode === "website" &&
      site.mode === "website" && site.automatic !== true;
    const manualOnlySaved = manualLegacy && site.schema === "manual-website-v1" && manualOnlyWebsiteUrl(site.url);
    const manualDraftOnly = web && manualOnlyWebsiteUrl(ui.musicBackupDraft ?? (manualOnlySaved ? site.url : ""));
    const provider = ui.musicBackupProvider ?? site.provider ?? "netease";
    const qqFallback = ui.musicBackupQQ ?? site.qqFallback ?? false;
    const studioLyrics = ui.musicBackupLyrics ?? site.studioAutoLyrics === true;
    const qqLyrics = ui.musicBackupQQLyrics ?? site.qqAutoLyrics === true;
    const disabled = working || !primarySaved || viewState.remote ? "disabled" : "";
    const option = (name,title,note,on,off=false) => '<label class="station-choice"><input type="checkbox" name="'+name+'" '+(on?"checked":"")+' '+(disabled||(off?"disabled":""))+'><span><b>'+title+'</b><small>'+note+'</small></span></label>';
    return '<details class="station-settings station-backup" '+((ui.musicBackupEditing || (manualLegacy && primarySaved && !manualOnlySaved))?"open":"")+'>' +
      '<summary class="station-summary"><span class="station-mark">'+icon("link")+'</span><span class="station-head"><b>备选网址（选填）</b><small>'+
      (!primarySaved ? "先保存主来源；备选网址默认留空" : site.enabled ? esc(new URL(site.url).hostname)+(manualOnlySaved?" · 手动原站":manualLegacy?" · 旧版手动入口":site.credentialReady?" · 已启用":" · 请重新输入备选 API Key") : "未启用 · 主来源优先")+
      '</small></span><span class="station-edit">设置 '+icon("chevron")+'</span></summary>' +
      '<form class="station-form" data-music-backup-config><small>主来源优先；主来源明确无结果或 HTTP 502/503/504 时才尝试已授权的自动备选。遇到 401、403 或 429 拒绝/限流绝不换站。手动原站不会后台访问、搜索或下载。</small>' +
      '<div class="music-mode" role="group" aria-label="备选音乐来源">'+
      '<button type="button" data-backup-mode="website" aria-pressed="'+web+'" '+disabled+'><span>普通网站</span><span class="mode-qualifier"><span class="mode-sep" aria-hidden="true"> · </span>自动搜索</span></button>'+
      '<button type="button" data-backup-mode="library" aria-pressed="'+(mode==="library")+'" '+disabled+'><span>授权音乐库</span><span class="mode-qualifier"><span class="mode-sep" aria-hidden="true"> · </span>站内使用</span></button>'+
      '<button type="button" data-backup-mode="json-api" aria-pressed="'+(mode==="json-api")+'" '+disabled+'>其他网站 API</button></div>'+
      '<label for="musicSiteBackupUrl">'+(web?(manualLegacy?"备选普通网站 HTTPS 地址":"备选音乐网站 HTTPS 地址"):mode==="json-api"?"备选授权 API HTTPS 基址":"备选音乐库 HTTPS 地址")+'</label>'+
      '<input id="musicSiteBackupUrl" name="url" type="'+(web?"text":"url")+'" inputmode="url" spellcheck="false" maxlength="240" autocomplete="off" placeholder="'+(web?"输入有权使用的音乐网站 HTTPS 地址":"留空则不启用")+'" value="'+esc(ui.musicBackupDraft ?? site.url ?? "")+'" '+disabled+'>'+
      (web?(manualDraftOnly?'<small>该网站仅提供手动原站模式：不在后台自动搜索、下载或获取歌词。保存后可点「打开备选原站」在浏览器中自行下载，再点「导入音频和歌词」。</small>':renderMusicProvider(true,provider,disabled)):'<label for="musicSiteBackupKey">'+(mode==="json-api" ? "备用 Bearer API Key（auth 为 bearer 时填写）" : "备选音乐库 API Key")+'</label><input id="musicSiteBackupKey" name="apiKey" type="password" maxlength="'+(mode==="json-api"?512:160)+'" autocomplete="off" placeholder="'+(site.credentialReady&&site.mode===mode?"留空可沿用当前备选密钥":"填写此音乐库单独生成的密钥")+'" '+disabled+'><small>备选密钥不与主来源共享，只在本次宿主会话使用。</small>')+
      (mode==="json-api"?renderMusicApiProfile(site,ui.musicBackupProfile,true,disabled):"")+
      '<div class="station-choices">'+(manualDraftOnly
        ? option("confirmed","单独确认备选站点地址", "我确认只保存该地址用于手动打开原站；插件不会在后台访问它。只导入我有权使用的音频和歌词。", ui.musicBackupConfirm)
        : option("confirmed","单独确认备选站点使用权限",web?"只使用有权通过该网站搜索、下载的音频及可用歌词。":"达到切换条件或手动选择授权备选音乐库时才发送搜索词。只下载有权使用的音频和歌词。",ui.musicBackupConfirm)+
      option("qqFallback",web?"允许 QQ 点歌搜索该网站":"允许 QQ 点歌使用备选","主来源也开启 QQ 点歌时生效，仍要求唯一精确匹配。",qqFallback)+
      option("studioLyricsConsent","下载音频时一并保存同步歌词","用于创作室主动下载；QQ 点歌不自动取词。",studioLyrics)+
      (web?option("qqLyricsConsent","允许 QQ 点歌时也保存同步歌词","需先允许 QQ 点歌搜索该网站，并确认你有权使用可选歌词。",qqLyrics,!qqFallback):""))+'</div>'+
      '<div class="station-actions"><button class="outline-aqua" type="submit" '+disabled+'>保存备选来源</button>'+
      (site.enabled?'<button class="station-secondary" type="button" data-music-backup-clear '+disabled+'>清除备选</button>':'')+'</div></form></details>';
  }

  function renderMusicSite() {
    const site = viewState.config.musicSite ?? {};
    const saved = site.enabled === true;
    const mode = musicSourceMode(site, ui.musicMode);
    const web = mode === "website";
    const working = busy("music-site");
    const clean = ui.musicDraft === null && ui.musicBackupDraft === null;
    const backup = viewState.config.musicSiteBackup ?? {};
    const manualLegacy = saved && web && site.mode === "website" && site.automatic !== true;
    const manualOnlySaved = manualLegacy && site.schema === "manual-website-v1" && manualOnlyWebsiteUrl(site.url);
    const manualDraftOnly = web && manualOnlyWebsiteUrl(ui.musicDraft ?? (manualOnlySaved ? site.url : ""));
    const unlocked = site.credentialReady === true;
    const backupAutomatic = backup.enabled === true && (
      ["library","json-api"].includes(backup.mode) ||
      (backup.mode === "website" && backup.automatic === true)
    );
    const backupSearch = manualLegacy && backupAutomatic;
    const canSearch = saved && clean && !working && !viewState.remote &&
      (backupSearch
        ? backup.credentialReady === true
        : !manualLegacy && automatedMusicSource(site) && unlocked);
    const mainHref = !viewState.remote && clean && !working ? musicManualUrl(site) : "";
    const backupHref = !viewState.remote && clean && !working && saved ? musicManualUrl(backup) : "";
    const backupManualOnly = musicManualUrl(backup) !== "" && backup.automatic !== true;
    const studioLyrics = site.studioAutoLyrics === true;
    const qqFallback = ui.musicQQ ?? site.qqFallback ?? false;
    const qqLyrics = ui.musicQQLyrics ?? site.qqAutoLyrics === true;
    const provider = ui.musicProvider ?? site.provider ?? "netease";
    const connected = saved && (manualLegacy ? backupSearch && backup.credentialReady === true : unlocked);
    const manualOnly = saved && manualLegacy && !backupSearch;
    const workflow = viewState.remote ? "" : `<div class="music-workflow" aria-label="在线音乐库说明">
      <div><b>${manualOnlySaved ? "通过原站下载并导入音频、歌词" : "在创作室搜歌、下载并设为原曲"}</b><small>${manualOnlySaved
        ? "该网站使用手动原站模式：点「打开主原站」在浏览器中自行搜索下载，再点下方「导入音频和歌词」。插件不会在后台访问该站。"
        : manualLegacy
        ? (connected
          ? "当前主站是手动入口；可在本页搜索已授权的自动备选来源，或点「打开主原站」自行下载后导入。"
          : "当前主站是手动入口，不会在后台自动访问；可点「打开主原站」下载后导入，也可配置自动来源。")
        : connected
          ? "支持普通音乐网站、授权音乐库和其他网站 API；只有你主动点「搜索歌曲」才会搜索，点下载确认后才下载音频及可用歌词。也可随时点「打开主原站」用浏览器下载后导入。"
          : "可配置普通音乐网站、授权音乐库或已授权的其他网站 API，确认后搜索并下载音频及可用歌词。"}</small></div>
    </div>`;
    const heading = saved
      ? manualOnlySaved ? "已保存手动原站" : manualLegacy ? "已保存手动网站入口" : web ? "已保存音乐网站" : site.mode === "json-api" ? "已保存其他网站 API" : "已保存授权音乐库"
      : "设置音乐来源";
    const header = `<span class="station-mark">${icon("link")}</span><span class="station-head">
      <b>${heading}</b>
      <small>${!clean ? "设置已更改，保存后生效" : !saved ? "可选，留空时只使用本地曲库" : viewState.remote ? "网站设置由主机管理" : esc(new URL(site.url).hostname) + " · " + (manualOnlySaved ? "手动打开原站 · 后台不访问" : manualLegacy ? "手动入口 · 可重新保存开启自动搜索" : web ? musicProviderLabel(site.provider) + "搜索 · " + (studioLyrics ? "随音频保存歌词" : (site.qqAutoLyrics ? "网页仅下载音频" : "仅下载音频")) : !unlocked ? "请重新输入 API Key" : studioLyrics ? "随音频保存歌词" : "仅下载音频")}</small></span>`;
    const option = (name, title, text, checked, off=false) => `<label class="station-choice">
      <input name="${name}" type="checkbox" ${checked ? "checked" : ""} ${working || off ? "disabled" : ""}>
      <span><b>${title}</b><small>${text}</small></span></label>`;
    return `<div class="import-panel site-import-panel opt-in-music-site">
      ${workflow}
      ${viewState.remote ? `<div class="station-summary">${header}</div>` : `
      <details class="station-settings" ${(!saved || (manualLegacy && !manualOnlySaved) || (!web && !unlocked) || !clean || ui.musicEditing) ? "open" : ""}>
        <summary class="station-summary" data-site-summary>${header}<span class="station-edit">来源设置 ${icon("chevron")}</span></summary>
        <form class="station-form" data-music-config>
          <div class="music-mode" role="group" aria-label="音乐来源">
            <button type="button" data-music-mode="library" aria-pressed="${mode==="library"}" ${working ? "disabled" : ""}><span>授权音乐库</span><span class="mode-qualifier"><span class="mode-sep" aria-hidden="true"> · </span>站内使用</span></button>
            <button type="button" data-music-mode="json-api" aria-pressed="${mode==="json-api"}" ${working ? "disabled" : ""}>其他网站 API</button>
            <button type="button" data-music-mode="website" aria-pressed="${web}" ${working ? "disabled" : ""}><span>普通网站</span><span class="mode-qualifier"><span class="mode-sep" aria-hidden="true"> · </span>自动搜索</span></button>
          </div>
          <label for="musicSiteUrl">${web ? "普通音乐网站 HTTPS 地址" : mode==="json-api" ? "其他网站授权 API HTTPS 基址" : "授权音乐库 HTTPS 地址（Navidrome / OpenSubsonic）"}</label>
          <input id="musicSiteUrl" name="url" type="${web ? "text" : "url"}" inputmode="url" spellcheck="false" maxlength="240" autocomplete="off"
            placeholder="${web ? "输入有权使用的音乐网站 HTTPS 地址" : "输入你的音乐库 HTTPS 地址"}" value="${esc(ui.musicDraft ?? site.url ?? "")}" ${working ? "disabled" : ""}>
          ${web ? (manualDraftOnly
            ? `<small>该网站仅提供手动原站模式：保存后只提供「打开主原站」，不会在后台搜索、下载或读取歌词。你在浏览器下载后，可点「导入音频和歌词」导入。</small>`
            : `${renderMusicProvider(false,provider,working ? "disabled" : "")}<small>按所选音源查询已保存的适配网站或公开 GET 搜索表单；只有你主动点「搜索歌曲」才会发送搜索词，点下载确认后才下载音频及可用同步歌词。</small>`) : `
          <label for="musicSiteKey">${mode==="json-api" ? "Bearer API Key（auth 为 bearer 时填写）" : "音乐库 API Key"}</label>
          <input id="musicSiteKey" name="apiKey" type="password" autocomplete="off" maxlength="${mode==="json-api"?512:160}"
            placeholder="${unlocked && site.mode===mode ? "留空则沿用当前会话的密钥" : "填写音乐库为你创建的 API Key"}" ${working ? "disabled" : ""}>
          <small>密钥只保留在宿主内存，切换地址或重启要重新填写。不要填写音乐库账号密码。</small>`}
          ${mode==="json-api" ? renderMusicApiProfile(site,ui.musicApiProfile,false,working?"disabled":"") : ""}
          <div class="station-choices">
            ${option("confirmed","确认使用权限",manualDraftOnly ? "我确认只保存该地址用于手动打开原站；只导入我有权使用的音频和歌词，插件不在后台访问该站。" : web ? "确认素材使用权；我也知悉网页提供下载不等于站方许可第三方自动调用。只下载和使用我有权获取的音频及可用同步歌词。" : "搜索词会发送到所填音乐库。我只下载和使用已获授权的音频与歌词。",ui.musicConfirmed)}
            ${manualDraftOnly ? "" : `
            ${option("qqFallback",web ? "允许 QQ 点歌搜索该网站" : "允许 QQ 点歌搜索音乐库",web ? "仅在本机找不到点名歌曲时搜索已保存的音乐网站。" : "仅在本机找不到点名歌曲时搜索授权音乐库。",qqFallback)}
            ${option("studioLyricsConsent","下载音频时一并保存同步歌词","用于创作室主动下载；仅尝试获取同一首歌的授权同步歌词，缺词不影响音频，QQ 点歌不自动取词。",ui.musicStudioLyrics ?? studioLyrics)}
            ${web ? option("qqLyricsConsent","允许 QQ 点歌时也保存同步歌词","需先允许 QQ 点歌搜索该网站，并确认你有权使用可选歌词。",qqLyrics,!qqFallback) : ""}`}
          </div>
          <div class="station-actions"><button class="outline-aqua" type="submit" ${working ? "disabled" : ""}>${manualOnlySaved && manualDraftOnly ? "保存手动原站地址" : web ? (manualLegacy ? "保存网站地址" : "保存音乐网站") : mode==="json-api" ? "保存 API 配置" : "保存授权音乐库"}</button>
            ${saved || !clean ? `<button class="station-secondary" type="button" data-music-clear ${working ? "disabled" : ""}>清除地址</button>` : ""}</div>
          ${web && !manualDraftOnly ? `<small>网络与重试规则：遵循你的系统/环境代理设置，代理或证书失败不改走直连；遇到 401、403、429 拒绝或限流不重试、不换备选站。手动原站模式不会发出任何后台请求。若网页搜索下载失败，可随时点「打开主原站」在浏览器自行下载后导入。</small>` : ""}
        </form>
      </details>${renderMusicBackup(saved,working)}`}
      ${mainHref || backupHref ? `<div class="station-actions station-links manual-site-links">
        ${mainHref ? `<a class="station-secondary" data-music-open-primary href="${esc(mainHref)}" target="_blank" rel="noopener noreferrer">${icon("link")}打开主原站</a>` : ""}
        ${backupHref && backupManualOnly ? `<a class="station-secondary" data-music-open-backup href="${esc(backupHref)}" target="_blank" rel="noopener noreferrer">${icon("link")}打开备选原站</a>` : ""}
        <small>${manualOnlySaved ? "手动原站只在你点击链接时由浏览器打开，插件不会在后台请求该网站。下载后可点下方「导入音频和歌词」。" : "链接由你自己的浏览器打开（遵循浏览器代理设置）；也可在插件内主动搜索，或从原站下载后手动导入。"}</small>
      </div>` : ""}
      ${saved && ((manualLegacy && backupSearch) || (!manualLegacy && automatedMusicSource(site))) && !viewState.remote ? `<form class="station-search" data-music-search ${backupSearch ? 'data-search-slot="backup"' : ""}>
        <input id="musicSiteQuery" aria-label="歌曲名称" name="query" type="search" maxlength="120" required placeholder="${backupSearch ? "输入歌名或歌手搜索备选来源" : "输入歌名或歌手搜索已配置来源"}" value="${esc(ui.musicQuery)}" ${canSearch ? "" : "disabled"}>
        <input id="musicSiteArtist" aria-label="歌手（选填）" name="artist" type="search" maxlength="120" placeholder="歌手（选填，精确匹配）" value="${esc(ui.musicArtist)}" ${canSearch ? "" : "disabled"}>
        <button class="outline-aqua" type="submit" ${canSearch ? "" : "disabled"}>${icon("search")} ${working ? "处理中" : backupSearch ? (backup.mode==="website" ? "搜索备选网站" : "搜授权备选音乐库") : "搜索歌曲"}</button>
      </form>` : ""}
      ${ui.musicError ? `<div class="station-help" role="status"><b>${esc(ui.musicError)}</b>
        <small>可选择本地音频和同名 LRC 一起导入。</small></div>` : ""}
      ${saved || viewState.remote ? `<div class="station-actions station-links" ${working ? "hidden" : ""}>
        <button type="button" class="station-secondary" data-pick-song>${icon("upload")}导入音频和歌词</button>
        ${!viewState.remote && ui.musicResults.some(song=>!song.durationSec) ? `<button type="button" class="station-secondary" data-music-measure title="只查询已经选中的曲目资料，不下载音频">检测时长</button>` : ""}
      </div>` : ""}
      ${saved && clean && ui.musicActiveSlot==="backup" ? '<p class="station-help" role="status">当前结果来自备选来源；下载和歌词只使用该来源。</p>' : ""}
      ${saved && clean && ui.musicResults.length ? '<ul class="opt-in-results">'+ui.musicResults.map(song => {
        const fromBackup=song.sourceSlot==="backup";
        const sourceModeLabel=song.sourceMode==="website" ? "公开音乐网站" : song.sourceMode==="json-api" ? "授权网站 API" : "授权音乐库";
        const Auto=song.autoLyrics&&song.mayHaveCompanion;
        const attrs=' data-music-download="'+idAttr(song.id)+'" '+(working?'disabled':'');
        const imported = song.imported && viewState.songs.some(item => String(item.id) === String(song.imported.id));
        const current = imported && String(song.imported.id) === String(ui.selectedSongId);
        const importResult = !imported ? "" : song.imported.lyricStatus === "saved" || song.imported.lyricStatus === "kept"
          ? "音频和同步歌词已保存" : song.imported.lyricStatus === "unavailable" ? "音频已保存，未取得同步歌词" : "音频已保存";
        const mainLabel=Auto ? "音频＋同步歌词 · 下载并选用" : song.sourceMode==="website" ? "下载并设为原曲" : "音频 · 下载并选用";
        const companionLabel=song.sourceMode==="website" ? "音频＋同步歌词 · 下载并选用" : "再加同步歌词 · 下载并选用";
        const pageHref = song.sourceMode==="website" ? safeHttpsPageHref(song.pageUrl) : "";

        return '<li><span><strong>'+esc(song.title)+'</strong> '+esc(song.artist||"")+'<small>'+
          (fromBackup?"备选来源":"主来源")+' · '+sourceModeLabel+' · '+esc(song.sourceLabel || "")+' · '+(song.durationSec?esc(songDuration(song)):song.measured?"下载后检测时长":"时长未知")+
          ' · '+(importResult || (song.mayHaveCompanion?"可尝试同曲同步歌词":"未声明同步歌词"))+'</small></span><div class="music-download-options">'+
          (imported ? (current ? '<span data-music-selected role="status">已设为当前原曲</span>' : '<button class="outline-aqua" type="button" data-music-use-imported="'+idAttr(song.imported.id)+'">设为当前原曲</button>') :
            song.failed ? '<span data-music-retry>下载未完成，请重新搜索后再试。</span>' :
              '<button class="outline-aqua" type="button"'+attrs+(Auto?' data-music-auto-lyrics':'')+'>'+mainLabel+'</button>'+
              (song.mayHaveCompanion&&!song.autoLyrics?'<button class="outline-aqua" type="button"'+attrs+' data-music-with-lyrics>'+companionLabel+'</button>':''))+
          (pageHref ? '<a class="station-secondary" href="'+esc(pageHref)+'" target="_blank" rel="noopener noreferrer">'+icon("link")+'原站页面</a>' : '')+
          '</div></li>';
      }).join("")+'</ul>' : ""}

    </div>`;
  }

  function bindMusicSite() {
    const config = app.querySelector("[data-music-config]");
    app.querySelector("[data-switch-to-library]")?.addEventListener("click", () => config?.querySelector('[data-music-mode="library"]')?.click());
    app.querySelectorAll("[data-music-use-imported]").forEach(button => button.addEventListener("click", () => {
      const id = button.dataset.musicUseImported;
      if (!viewState.songs.some(song => String(song.id) === id)) return;
      ui.selectedSongId = id;
      renderStage({ restoreFocus: true });
    }));
    config?.querySelectorAll("[data-music-mode]").forEach(button=>button.addEventListener("click",()=>{
      if(button.getAttribute("aria-pressed")==="true") return;
      ui.musicMode=button.dataset.musicMode;
      ui.musicDraft=ui.musicMode===viewState.config.musicSite?.mode ? viewState.config.musicSite.url : "";
      ui.musicApiProfile=null; ui.musicApiAuthorized=false;
      ui.musicProvider="netease";
      ui.musicQQ=false; ui.musicQQLyrics=false;
      ui.musicStudioLyrics=false;
      ui.musicConfirmed=false;
      ui.musicEditing=true;
      ui.musicResults=[];
      ui.musicError="";
      renderStage();
      document.getElementById("musicSiteUrl")?.focus();
    }));
    const backup=app.querySelector("[data-music-backup-config]");
    for (const form of [config,backup]) {
      form?.querySelector("[data-music-api-example]")?.addEventListener("click",()=>{
        form.elements.apiProfile.value=JSON.stringify(musicApiExample,null,2);
        form.elements.apiProfile.dispatchEvent(new Event("input",{bubbles:true}));
        form.elements.apiProfile.focus();
      });
    }
    const dirtyBackup=()=>{
      ui.musicResults=[];
      ui.musicActiveSlot="";
      ui.musicError="";
      app.querySelectorAll(".station-links,.station-help,.opt-in-results").forEach(node=>node.hidden=true);
      app.querySelectorAll("[data-music-search] :is(input,select,button),[data-music-download]").forEach(node=>node.disabled=true);
    };
    backup?.closest("details")?.addEventListener("toggle",event=>{
      if (event.currentTarget.isConnected) ui.musicBackupEditing=event.currentTarget.open;
    });
    backup?.querySelectorAll("[data-backup-mode]").forEach(button=>button.addEventListener("click",()=>{
      if(button.getAttribute("aria-pressed")==="true") return;
      const prev=viewState.config.musicSiteBackup;
      ui.musicBackupMode=button.dataset.backupMode;
      ui.musicBackupDraft=ui.musicBackupMode===prev?.mode ? prev.url : "";
      ui.musicBackupProfile=null; ui.musicBackupApiAuthorized=false; ui.musicBackupLyrics=false; ui.musicBackupQQ=false; ui.musicBackupConfirm=false; ui.musicBackupEditing=true;
      ui.musicBackupProvider="netease"; ui.musicBackupQQLyrics=false;
      dirtyBackup(); renderStage();
      document.getElementById("musicSiteBackupUrl")?.focus();
    }));
    backup?.addEventListener("input", event=>{
      ui.musicBackupConfirm=backup.elements.confirmed.checked;
      ui.musicBackupProfile=backup.elements.apiProfile?.value ?? null;
      if (backup.elements.apiAuthorized && ["url","apiProfile"].includes(event.target.name)) backup.elements.apiAuthorized.checked=false;
      ui.musicBackupApiAuthorized=backup.elements.apiAuthorized?.checked === true;
      ui.musicBackupQQ=backup.elements.qqFallback?.checked ?? false;
      ui.musicBackupLyrics=backup.elements.studioLyricsConsent?.checked ?? false;
      ui.musicBackupQQLyrics=backup.elements.qqLyricsConsent?.checked === true;
      ui.musicBackupProvider=backup.elements.provider?.value ?? ui.musicBackupProvider ?? "netease";
      if (!ui.musicBackupQQ && backup.elements.qqLyricsConsent) {
        backup.elements.qqLyricsConsent.checked=false;
        ui.musicBackupQQLyrics=false;
      }
      if (backup.elements.qqLyricsConsent) backup.elements.qqLyricsConsent.disabled=!ui.musicBackupQQ;
      if(event.target.name!=="confirmed"){ui.musicBackupDraft=backup.elements.url.value; dirtyBackup();}
    });
    backup?.addEventListener("submit",event=>{
      event.preventDefault();
      const url=backup.elements.url.value.trim();
      const confirmed=backup.elements.confirmed.checked;
      if(url&&!confirmed){toast("请先单独确认备选站点的使用权限。","error");backup.elements.confirmed.focus();return;}
      let apiProfile;
      if (url && backup.elements.apiProfile) {
        try { apiProfile=validateMusicApiDraft(backup); }
        catch(error) { toast(error.message,"error"); backup.elements.apiProfile.focus(); return; }
      }
      const key=backup.elements.apiKey?.value.trim()??"";
      if(backup.elements.apiKey) backup.elements.apiKey.value="";
      const qqFallback=backup.elements.qqFallback?.checked ?? false;
      const qqLyricsConsent=backup.elements.qqLyricsConsent?.checked === true;
      if(url && qqLyricsConsent && !qqFallback){
        toast("允许 QQ 点歌保存歌词前，请先允许 QQ 点歌搜索该网站。","error");
        backup.elements.qqFallback?.focus();
        return;
      }
      void saveBackupMusicSite(url,confirmed,qqFallback,backup.elements.studioLyricsConsent?.checked ?? false,key,apiProfile,backup.elements.provider?.value ?? "netease",qqLyricsConsent);
    });
    app.querySelector("[data-music-backup-clear]")?.addEventListener("click",()=>void saveBackupMusicSite(null,false,false));
    const settings = config?.closest("details");
    settings?.addEventListener("toggle", () => {
      if (settings.isConnected) ui.musicEditing = settings.open;
    });
    config?.addEventListener("input", event => {
      ui.musicConfirmed = config.elements.confirmed.checked;
      ui.musicApiProfile=config.elements.apiProfile?.value ?? null;
      if (config.elements.apiAuthorized && ["url","apiProfile"].includes(event.target.name)) config.elements.apiAuthorized.checked=false;
      ui.musicApiAuthorized=config.elements.apiAuthorized?.checked === true;
      ui.musicQQ = config.elements.qqFallback?.checked ?? false;
      ui.musicStudioLyrics = config.elements.studioLyricsConsent?.checked ?? false;
      ui.musicQQLyrics = config.elements.qqLyricsConsent?.checked === true;
      ui.musicProvider = config.elements.provider?.value ?? ui.musicProvider ?? "netease";
      if (!ui.musicQQ && config.elements.qqLyricsConsent) {
        config.elements.qqLyricsConsent.checked=false;
        ui.musicQQLyrics=false;
      }
      if (config.elements.qqLyricsConsent) config.elements.qqLyricsConsent.disabled=!ui.musicQQ;
      if (event.target.name !== "confirmed") {
        ui.musicDraft = config.elements.url.value;
        ui.musicResults = [];
        ui.musicError = "";
        app.querySelectorAll(".station-links,.station-help,.opt-in-results").forEach(node => node.hidden = true);
        const note = app.querySelector(".station-head small");
        if (note) note.textContent = "设置已更改，保存后可搜索";
        app.querySelectorAll("[data-music-search] :is(input,select,button),[data-music-download]").forEach(node => node.disabled = true);
      }
    });
    config?.addEventListener("submit", event => {
      event.preventDefault();
      const url = config.elements.url.value.trim();
      const confirmed = config.elements.confirmed.checked;
      if (url && !confirmed) {
        toast("请先勾选「确认使用权限」，再保存网站。", "error");
        config.elements.confirmed.focus();
        return;
      }
      const qqFallback = config.elements.qqFallback?.checked ?? false;
      const qqLyricsConsent = config.elements.qqLyricsConsent?.checked === true;
      if (url && qqLyricsConsent && !qqFallback) {
        toast("允许 QQ 点歌保存歌词前，请先允许 QQ 点歌搜索该网站。", "error");
        config.elements.qqFallback?.focus();
        return;
      }
      let apiProfile;
      if (url && config.elements.apiProfile) {
        try { apiProfile=validateMusicApiDraft(config); }
        catch(error) { toast(error.message,"error"); config.elements.apiProfile.focus(); return; }
      }
      const apiKey = config.elements.apiKey?.value.trim() ?? "";
      if(config.elements.apiKey) config.elements.apiKey.value = "";
      void saveMusicSite(url, confirmed, qqFallback, config.elements.studioLyricsConsent?.checked ?? false, apiKey, apiProfile, config.elements.provider?.value ?? "netease", qqLyricsConsent);
    });
    app.querySelector("[data-music-clear]")?.addEventListener("click", async () => {
      if (viewState.config.musicSiteBackup?.enabled && !await chooseConfirm("清除音乐网站","主来源与备选网址会一起清除，已保存的歌曲不受影响。","清除两处地址")) return;
      await saveMusicSite(null,false,false);
    });
    const search = app.querySelector("[data-music-search]");
    search?.addEventListener("input", () => {
      ui.musicQuery = search.elements.query.value;
      ui.musicArtist = search.elements.artist?.value ?? "";
      ui.musicError = "";
      ui.musicResults = [];
      app.querySelectorAll(".station-help,.opt-in-results").forEach(node => node.hidden = true);
    });
    search?.addEventListener("submit", event => {
      event.preventDefault();
      if (!viewState.config.musicSite?.enabled || ui.musicDraft !== null || ui.musicBackupDraft !== null) return;
      const query = search.elements.query.value.trim();
      const artist = search.elements.artist?.value.trim() ?? "";
      if (!query) return;
      ui.musicError = "";
      ui.musicResults = [];
      void withBusy("music-site", async () => {
        ui.musicQuery = query; ui.musicArtist=artist; ui.musicResults = []; ui.musicActiveSlot="";
        const slot = search.dataset.searchSlot;
        try {
          const answer=(await runAction("search-music-site", { query, ...(artist ? {artist} : {}), ...(slot==="backup" ? {slot:"backup"} : {}) })).result;
          ui.musicResults=answer.results;
          ui.musicActiveSlot=answer.sourceSlot;
          if (!ui.musicResults.length) ui.musicError = "没有找到匹配的歌曲，可换个关键词。";
        } catch (error) {
          const message = String(error.message);
          const activeMode = slot === "backup" ? viewState.config.musicSiteBackup?.mode : viewState.config.musicSite?.mode;
          ui.musicError = /HTTP 403|网站拒绝/.test(message) ? "网站拒绝了插件的搜索请求（403）。"
            : /HTTP 404/.test(message) && activeMode==="library" ? "没有找到音乐库接口（404），请检查 OpenSubsonic 服务地址。"
            : message;
        }
      });
    });
    app.querySelector("[data-music-measure]")?.addEventListener("click",async event=>{
      const button=event.currentTarget;
      const results=ui.musicResults;
      const ids=results.filter(song=>!song.durationSec).map(song=>song.id);
      button.disabled=true;
      button.textContent="检测中…";
      try {
        const { measured }=(await runAction("measure-music-site",{ids,confirmed:true})).result;
        if (ui.musicResults!==results) return;
        for (const song of results) {
          song.durationSec ??= measured[song.id];
          song.measured=true;
        }
        if (button.isConnected) renderStage({restoreFocus:true});
      } catch(error) { toast(error.message,"error"); }
      finally { button.disabled=false; button.textContent="检测时长"; }
    });
    app.querySelectorAll("[data-music-download]").forEach(button => {
      button.addEventListener("click", async () => {
        const resultId = button.dataset.musicDownload;
        if (!viewState.config.musicSite?.enabled || ui.musicDraft !== null || ui.musicBackupDraft !== null) return;
        const oneOffLyrics = button.hasAttribute("data-music-with-lyrics");
        const withLyrics = oneOffLyrics || button.hasAttribute("data-music-auto-lyrics");
        const selectedResult = ui.musicResults.find(item=>item.id===resultId);
        if (!selectedResult) return;
        const label = selectedResult.artist ? selectedResult.title + " / " + selectedResult.artist : selectedResult.title;
        if (!await chooseConfirm(
          withLyrics ? "下载音频和同步歌词" : "下载并设为原曲",
          "「" + label + "」将保存到本机并设为当前原曲。只下载你有权使用的内容。" +
            (withLyrics ? "来源提供同曲可用同步歌词时会一起保存，缺词不影响音频。" : ""),
          "下载并选用",
        )) return;
        await withBusy("music-site", async () => {
          let selected;
          try {
            selected = (await runAction("import-music-site", { resultId, confirmed: true, ...(oneOffLyrics ? {lyricsConfirmed:true} : {}) })).result;
          } catch (error) {
            if (selectedResult) selectedResult.failed = true;
            throw error;
          }
          selectedResult.imported = selected;
          ui.selectedSongId = selected.id;
          await getState();
          toast(selected.lyricStatus === "saved" ? "已设为原曲，音频和同步歌词已保存。"
            : selected.lyricStatus === "kept" ? "已设为原曲，并保留已有歌词。"
            : (withLyrics || selected.lyricStatus === "unavailable") ? "已设为原曲；未取得可用同步歌词，可另行绑定 .lrc。"
            : "歌曲已保存到本机并设为原曲。");
        });
      });
    });
  }

  async function saveBackupMusicSite(url,confirmed,qqFallback,studioLyricsConsent=false,apiKey="",apiProfile,provider="netease",qqLyricsConsent=false) {
    await withBusy("music-site", async()=>{
      const mode=musicSourceMode(viewState.config.musicSiteBackup, ui.musicBackupMode);
      await runAction("save-music-site",{slot:"backup",url,mode,confirmed,qqFallback,studioLyricsConsent,...(mode==="website"?{provider,qqLyricsConsent}:{}),...(mode!=="website"&&apiKey?{apiKey}:{}),...(mode==="json-api"&&apiProfile?{apiProfile,apiAuthorityConfirmed:true}:{})});
      ui.musicBackupDraft=null; ui.musicBackupMode=null; ui.musicBackupEditing=false; ui.musicBackupProfile=null; ui.musicBackupApiAuthorized=false;
      ui.musicBackupConfirm=false; ui.musicBackupQQ=null; ui.musicBackupLyrics=null; ui.musicBackupQQLyrics=null; ui.musicBackupProvider=null;
      ui.musicResults=[]; ui.musicActiveSlot=""; ui.musicError="";
      await getState();
      toast(url?(mode==="website"?"备选音乐网站已保存，可用于本页搜索。":"已保存备选来源。"):"已清除备选网址。");
    });
  }

  async function saveMusicSite(url, confirmed, qqFallback, studioLyricsConsent = false, apiKey = "", apiProfile, provider = "netease", qqLyricsConsent = false) {
    await withBusy("music-site", async () => {
      const mode=musicSourceMode(viewState.config.musicSite, ui.musicMode);
      await runAction("save-music-site", { url, mode, confirmed, qqFallback, studioLyricsConsent, ...(mode==="website" ? { provider,qqLyricsConsent } : {}), ...(mode!=="website" && apiKey ? { apiKey } : {}), ...(mode==="json-api" && apiProfile ? { apiProfile,apiAuthorityConfirmed:true } : {}) });
      ui.musicMode = null;
      ui.musicDraft = null;
      ui.musicApiProfile = null; ui.musicApiAuthorized=false;
      ui.musicActiveSlot="";
      if (!url) {
        ui.musicBackupDraft=null; ui.musicBackupMode=null; ui.musicBackupEditing=false; ui.musicBackupProfile=null; ui.musicBackupApiAuthorized=false;
        ui.musicBackupConfirm=false; ui.musicBackupQQ=null; ui.musicBackupLyrics=null; ui.musicBackupQQLyrics=null; ui.musicBackupProvider=null;
      }
      ui.musicEditing = false;
      ui.musicError = "";
      ui.musicQQ = null; ui.musicQQLyrics=null; ui.musicProvider=null;
      ui.musicStudioLyrics = null;
      ui.musicConfirmed = false;
      ui.musicResults = [];
      await getState();
      toast(url ? (mode === "json-api" ? "API 配置已保存，输入测试关键词并搜索验证连接。" : mode === "library" ? "授权音乐库已保存，可以在此页搜歌。" : manualOnlyWebsiteUrl(url) ? "手动原站地址已保存，请点击「打开主原站」下载后导入音频。" : "音乐网站已保存，可以在此页搜歌。") : "已清除来源地址，只使用本机曲库。");
    });
  }

  function renderLocalSource(songs, mode = "file") {
    const imported = songs; // Existing library entries already refer to local files, including legacy imports.
    const mobile = matchMedia("(max-width:760px)").matches;
    const fromFolder = mode === "folder";
    const processingCopy = coverImportProcessingCopy(coverBackendMeta(viewState));
    return `<div class="import-panel local-import-panel">
      <div class="import-empty">
        <span class="drop-icon">${icon(fromFolder ? "folder" : "upload")}</span>
        <h3>${fromFolder ? "从整个文件夹里寻找原始音频" : "把想唱的歌交给鲸鱼"}</h3>
        <p>${fromFolder
          ? `${mobile ? "手机浏览器不能可靠选择整个文件夹，因此使用多文件选择器。" : "只打开目录选择器，并只导入其中受支持的音频。"} 鲸鱼会筛出 MP3、WAV、FLAC、M4A、OGG 等文件。${processingCopy}`
          : `可在同一个文件选择窗口选中音频及同名 .lrc（最多 32 KiB），也可继续使用下方已有原曲。${processingCopy}`}</p>
        ${fromFolder
          ? `<button class="outline-aqua" type="button" data-pick-song-folder>${icon("folder")}${mobile ? "一次选择多个音频" : "选择原曲文件夹"}</button>`
          : `<button class="outline-aqua" type="button" data-pick-song>${icon("upload")}选择音频／同名 LRC</button>`}
      </div>
      ${ui.songImporting ? `<div class="summary-note import-progress" data-song-import-progress><b>正在上传原曲 ${Math.round(ui.songImportProgress * 100)}%</b><progress class="progress-track" max="100" value="${clamp(ui.songImportProgress * 100, 0, 100)}" aria-label="原曲上传进度"></progress></div>` : ""}
      ${songs.length ? `<div class="site-results-head"><span>${songs.length} 首本地原曲</span><span>点击选用</span></div><div class="site-results local-songs">${songs.map((song) => `<button class="search-result site-result ${String(song.id) === String(ui.selectedSongId) ? "selected active" : ""}" type="button" data-select-song="${idAttr(song.id)}">
        <span class="result-icon site-result-icon">${icon("file")}</span>
        <span class="result-copy site-result-copy"><b>${esc(song.title ?? song.name)}</b><span>${esc([song.artist, songSourceLabel(song)].filter(Boolean).join(" · "))}</span></span>
        <span class="site-result-meta"><b>${songDuration(song)}</b></span>
      </button>`).join("")}</div>` : ""}
    </div>`;
  }

  function renderCurrentSource(songs, selected = songs.find((song) => String(song.id) === String(ui.selectedSongId)) ?? null) {
    return selected ? `<div class="source-current-wrap"><div class="selected-track source-current">
      <div class="cover-art art-${songCoverTone(selected, songs.indexOf(selected))}"><span class="art-word">SONG</span></div>
      <div class="selected-copy"><strong>${esc(selected.title ?? selected.name)}</strong><span>${esc(selected.artist || songSourceLabel(selected))} · ${songDuration(selected)} · 当前创作原曲</span></div>
      <span class="selected-source">${songSourceLabel(selected)}</span>
    </div><div class="source-lyrics-actions">
      <span>${selected.hasAttachedLyrics ? "已绑定原曲歌词 · 成品自动继承" : "有 .lrc 可以只绑定原曲一次，成品自动继承。"}</span>
      <button class="outline-aqua" type="button" data-original-lrc="${idAttr(selected.id)}">${selected.hasAttachedLyrics ? "更换原曲歌词" : "绑定原曲歌词"}</button>
      ${selected.hasAttachedLyrics ? `<button class="outline-aqua" type="button" data-remove-original-lrc="${idAttr(selected.id)}">解除绑定</button>` : ""}
    </div></div>` : `<div class="site-status"><strong>还没有选择原曲</strong>请选择有权使用的本地音频或文件夹。</div>`;
  }

  function renderPlayer() {
    const state = viewState;
    const tracks = state.tracks;
    let queue = queueTracks();
    if (!queue.length && ui.activePlaylistId !== "all") {
      ui.activePlaylistId = "all";
      savePlaybackState();
      queue = tracks;
    }
    let current = queue.find((track) => track.id === ui.currentTrackId) ?? null;
    if (!current && queue.length) {
      current = queue[0];
      ui.currentTrackId = current.id;
      savePlaybackState();
    }
    const currentDeliveries = current ? deliveriesForTrack(current.id) : {};
    const activePlaylist = ui.activePlaylistId === "all"
      ? null
      : state.playlists.find((playlist) => playlist.id === ui.activePlaylistId) ?? null;
    const shuffleLabel = ui.shuffle ? "随机播放" : "顺序播放";
    const searchQuery = ui.queueSearch.trim();
    const visibleQueue = queue.filter((track) => queueTrackMatches(track, searchQuery));
    const collapsed = ui.queueCollapsed;
    const currentSummary = current
      ? `<span class="queue-summary-cover">${icon("audio-lines")}</span><span class="queue-summary-copy"><strong>${esc(current.title)}</strong><span>${esc(current.voiceName || current.artist || "鲸鱼歌声")} · ${formatTime(current.durationSec)}</span></span>`
      : `<span class="queue-summary-cover">${icon("list")}</span><span class="queue-summary-copy"><strong>歌单为空</strong><span>展开列表后可选择歌曲或切换歌单</span></span>`;
    return `<div class="stage-shell player-page" data-view="player">
      <div class="player-layout">
        <aside class="player-panel library ${collapsed ? "is-collapsed" : ""}" data-queue-total="${queue.length}" data-queue-collapsed="${collapsed}">
          <div class="library-head">
            <div>
              <h2>${esc(queueLabel())}</h2>
              <span class="library-mode">${queue.length} 首 · ${shuffleLabel}</span>
            </div>
            <div class="library-actions">
              ${activePlaylist ? `<button class="library-edit" type="button" data-edit-playlist="${idAttr(activePlaylist.id)}">${icon("edit")}管理</button>` : ""}
              <button class="library-toggle" type="button" data-toggle-queue aria-expanded="${!collapsed}" aria-controls="queueList">${icon("chevron")}<span>${collapsed ? "展开列表" : "收起列表"}</span></button>
            </div>
          </div>
          ${collapsed ? `<div class="queue-collapsed-summary" data-queue-collapsed-summary><span class="queue-summary-current">${currentSummary}</span><span class="queue-summary-count">${searchQuery ? `${visibleQueue.length} / ${queue.length} 首匹配` : `${queue.length} 首作品`}</span></div>` : ""}
          <div class="queue-view" ${collapsed ? "hidden" : ""}>
            ${queue.length ? `<div class="queue-search">
              <span class="queue-search-icon">${icon("search")}</span>
              <label class="visually-hidden" for="queueSearchInput">搜索成品歌曲</label>
              <input id="queueSearchInput" data-queue-search type="search" maxlength="80" autocomplete="off" placeholder="搜索歌名、歌手或音色" value="${esc(ui.queueSearch)}">
              <button class="queue-search-clear" type="button" data-clear-queue-search aria-label="清空成品搜索" title="清空成品搜索" ${searchQuery ? "" : "hidden"}>${icon("x")}<span>清空</span></button>
              <span class="queue-search-match" data-queue-match aria-live="polite">${searchQuery ? `显示 ${visibleQueue.length} / ${queue.length} 首` : `共 ${queue.length} 首`}</span>
            </div>` : ""}
            <div class="queue-list" id="queueList">${queue.length ? queue.map((track, index) => renderQueueRow(track, index, ui.activePlaylistId, searchQuery)).join("") : `<div class="queue-empty" data-queue-empty><strong>这个歌单里还没有歌曲</strong>从“全部作品”里选择，或编辑歌单，把已经翻唱好的歌曲放进来。</div>`}</div>
            ${queue.length ? `<div class="queue-empty queue-search-empty" data-queue-search-empty ${visibleQueue.length ? "hidden" : ""}><strong>没有找到匹配的成品</strong><span>试试歌名、歌手或音色名称，也可以清空搜索查看全部作品。</span><button class="outline-aqua" type="button" data-clear-queue-search aria-label="清空成品搜索">${icon("x")}清空搜索</button></div>` : ""}
          </div>
          <div class="playlist-box">
            <div class="playlist-box-head">
              <h3>全部作品与我的歌单</h3>
              <button class="playlist-add" type="button" data-new-playlist>${icon("plus")}新建</button>
            </div>
            <div class="playlist-list">
              <div class="playlist-row ${ui.activePlaylistId === "all" ? "active" : ""}">
                <button class="playlist-select playlist-item" type="button" data-select-playlist="all">
                  <span class="playlist-glyph">${icon("audio-lines")}</span><b>全部作品</b><span>${tracks.length} 首</span>
                </button>
              </div>
              ${state.playlists.map((playlist) => {
                const count = playlist.trackIds.filter((id) => tracks.some((track) => track.id === id)).length;
                return `<div class="playlist-row ${ui.activePlaylistId === playlist.id ? "active" : ""}">
                  <button class="playlist-select playlist-item" type="button" data-select-playlist="${idAttr(playlist.id)}">
                    <span class="playlist-glyph">${icon("list-plus")}</span><b>${esc(playlist.name)}</b><span>${count} 首</span>
                  </button>
                  <button class="queue-manage playlist-edit" type="button" data-edit-playlist="${idAttr(playlist.id)}" aria-label="编辑歌单 ${esc(playlist.name)}">${icon("edit")}</button>
                </div>`;
              }).join("")}
            </div>
          </div>
          <div class="library-foot">
            <div class="storage-label"><span>本机成品</span><span>${tracks.length} 首</span></div>
            <p>每首歌都可管理歌单或删除成品。删除前会再次确认；歌单不会影响你的音色模型。</p>
          </div>
        </aside>
        ${current
          ? renderPlayerCard(current, Math.max(0, queue.findIndex((track) => track.id === current.id)), queue.length)
          : `<section class="player-panel now-playing" aria-label="当前成品播放器">
              <div class="player-empty">
                <span class="drop-icon">${icon("audio-lines")}</span>
                <strong>这个歌单里还没有歌曲</strong>
                <span>从“全部作品”里选择，或先在创作室完成第一首歌。</span>
                <div class="empty-actions">
                  <button class="outline-aqua" type="button" data-select-playlist="all">查看全部作品</button>
                  <button class="outline-aqua" type="button" data-stage-nav="create">去创作室</button>
                </div>
              </div>
              <div class="spectrum-wrap empty-spectrum"><canvas id="spectrumCanvas" aria-label="音频频谱"></canvas></div>
            </section>`}
        ${renderDeliveryPanel(current, currentDeliveries.voice ?? null, currentDeliveries.file ?? null)}
      </div>
    </div>`;
  }

  function queueTracks() {
    const tracks = viewState?.tracks ?? [];
    if (ui.activePlaylistId === "all") return tracks;
    const playlist = viewState?.playlists?.find((item) => item.id === ui.activePlaylistId);
    if (!playlist) return [];
    return playlist.trackIds.map((trackId) => tracks.find((track) => track.id === trackId)).filter(Boolean);
  }

  function queueTrackSearchText(track) {
    return [track?.title, track?.artist, track?.voiceName]
      .filter((value) => typeof value === "string" && value.trim())
      .join(" ")
      .toLocaleLowerCase("zh-CN");
  }

  function queueTrackMatches(track, query = "") {
    const needle = String(query ?? "").trim().toLocaleLowerCase("zh-CN");
    return !needle || queueTrackSearchText(track).includes(needle);
  }

  function applyQueueFilter() {
    const input = app.querySelector("[data-queue-search]");
    if (input) ui.queueSearch = input.value.slice(0, 80);
    const query = ui.queueSearch.trim();
    const needle = query.toLocaleLowerCase("zh-CN");
    const rows = [...app.querySelectorAll("[data-queue-row]")];
    let shown = 0;
    for (const row of rows) {
      const matches = !needle || String(row.dataset.queueSearchText ?? "").includes(needle);
      row.hidden = !matches;
      if (matches) shown += 1;
    }
    const total = rows.length;
    const matchLabel = app.querySelector("[data-queue-match]");
    if (matchLabel) matchLabel.textContent = query ? `显示 ${shown} / ${total} 首` : `共 ${total} 首`;
    app.querySelectorAll("[data-clear-queue-search]").forEach((button) => {
      if (button.closest("[data-queue-search-empty]")) button.hidden = !(total > 0 && shown === 0);
      else button.hidden = !query;
    });
    const searchEmpty = app.querySelector("[data-queue-search-empty]");
    if (searchEmpty) searchEmpty.hidden = !(total > 0 && shown === 0);
    const listEmpty = app.querySelector("[data-queue-empty]");
    if (listEmpty) listEmpty.hidden = total > 0;
  }

  function renderQueueRow(track, index, scope, query = "") {
    const active = track.id === ui.currentTrackId;
    const deleteBlockReason = trackDeleteBlockReason(track);
    const deleteLabel = deleteBlockReason || `删除成品 ${track.title}`;
    const searchText = queueTrackSearchText(track);
    return `<div class="queue-row ${active ? "current active" : ""}" data-queue-row data-queue-search-text="${esc(searchText)}" ${queueTrackMatches(track, query) ? "" : "hidden"}>
      <button class="queue-play queue-item" type="button" data-play-track="${idAttr(track.id)}" aria-label="播放 ${esc(track.title)}">
        <span class="cover-art mini-cover sea-cover">${seaPrint(trackCoverTone(track, index))}</span>
        <span class="queue-copy">
          <b title="${esc(track.title)}">${esc(track.title)}</b>
          <span class="queue-meta">
            <span class="queue-voice">${esc(track.voiceName || track.artist || "鲸鱼歌声")}</span>
            <span class="queue-duration">${formatTime(track.durationSec)}</span>
          </span>
        </span>
      </button>
      <div class="queue-actions">
        <button class="queue-manage queue-playlists" type="button" data-track-playlists="${idAttr(track.id)}" title="管理所属歌单" aria-label="把 ${esc(track.title)} 加入或移出歌单">${icon("list-plus")}</button>
        <button class="queue-manage queue-delete" type="button" data-delete-track="${idAttr(track.id)}" title="${esc(deleteLabel)}" aria-label="${esc(deleteLabel)}" ${deleteBlockReason ? "disabled" : ""}>${icon("trash")}</button>
      </div>
    </div>`;
  }

  function trackDeleteBlockReason(track) {
    if (!track) return "找不到这首歌的成品记录";
    const trackDeliveries = Object.values(normalizeDeliveries(track));
    if (trackDeliveries.some((delivery) => ["pending", "submitting", "uncertain"].includes(delivery.status))) {
      return "这首歌正在发送，或 QQ 发送结果尚未确认，暂不能删除";
    }
    const relatedJobs = (viewState?.jobs ?? []).filter((job) =>
      String(job.trackId ?? job.result?.trackId ?? "") === String(track.id)
    );
    if (relatedJobs.some((job) => {
      const status = normalizeJobStatus(job.status);
      const deliveries = Object.values(normalizeDeliveries(job));
      return ACTIVE_JOB_STATES.has(status)
        || status === "uncertain"
        || externalSubmissionUncertain(job)
        || deliveries.some((delivery) => ["pending", "submitting", "uncertain"].includes(delivery.status));
    })) {
      return "这首歌仍在生成、发送或等待结果，暂不能删除";
    }
    return "";
  }

  function trackCoverTone(track, index = 0) {
    const tones = ["sunset", "mint", "night"];
    const seed = String(track?.id ?? track?.title ?? index).split("").reduce((sum, character) => sum + character.charCodeAt(0), 0);
    return tones[seed % tones.length] ?? "sunset";
  }

  function seaPrint(tone) {
    return `<svg viewBox="0 0 300 300" aria-hidden="true"><rect width="300" height="300" fill="url(#sea-${tone})"/><use href="#sea-print"/></svg>`;
  }

  function emptyState(title, description) {
    return `<div class="empty-state"><span class="empty-icon">${icon("list")}</span><h3>${esc(title)}</h3><p>${esc(description)}</p></div>`;
  }

  function renderPlayerCard(track, queueIndex = 0, queueLength = 1) {
    const deliveries = deliveriesForTrack(track.id);
    const sent = deliveries.file?.status === "sent";
    const sending = busy("send-file") || ["pending", "submitting"].includes(deliveries.file?.status);
    const uncertain = Object.values(deliveries).some(d => d?.status === "uncertain");
    const issue = sent ? "这首歌的 MP3 已经发到 QQ" : sending ? "正在发送" :
      uncertain ? "发送结果未知，请先在 QQ 核对" :
      !viewState.qq.available || !viewState.qq.file ? "QQ 文件发送服务不可用" :
      !track.fileEligible ? "没有符合发送条件的 MP3 文件" :
      viewState.remote && !track.qqDeliveryAvailable ? "请在主机播放器确认收件人" : "";
    const tone = trackCoverTone(track, queueIndex);
    const voiceName = track.voiceName || track.artist || "鲸鱼歌声";
    return `<section class="player-panel now-playing" aria-label="当前成品播放器">
      <div class="now-head">
        <span class="eyebrow" title="${esc(queueLabel())}">${icon("audio-lines")} ${String(queueIndex + 1).padStart(2, "0")} / ${String(Math.max(1, queueLength)).padStart(2, "0")}</span>
        <div class="now-actions">
          <span class="now-source" id="nowSourceState">已暂停</span>
          <button class="player-qq" type="button" data-send-track="file" data-track-ref="${idAttr(track.id)}" title="${esc(issue || '发送当前成品的 MP3 文件')}" ${issue ? 'disabled' : ''}>
            ${icon(sent ? "check" : "send")}${sent ? "QQ 已送达" : sending ? "发送中" : "发到 QQ"}
          </button>
        </div>
      </div>
      <div class="now-hero">
        <div class="album-stage" aria-hidden="true">
          <div class="album-disc"></div>
          <div class="sea-cover album-sleeve">${seaPrint(tone)}</div>
        </div>
        <div class="now-copy">
          <h1 class="now-title">${esc(track.title)}</h1>
          <div class="now-sub"><strong>${esc(voiceName)} · 翻唱</strong>${track.artist && track.artist !== voiceName ? `<span>${esc(track.artist)}</span>` : ""}${track.createdAt ? `<time>${esc(formatDate(track.createdAt))}</time>` : ""}</div>
          <div class="now-wave"><canvas id="spectrumCanvas" aria-label="${esc(track.title)} 的实时频谱"></canvas></div>
        </div>
      </div>
      ${lyricsMarkup}
      <div class="transport">
        <div class="progress-row">
          <span class="time" id="elapsedTime">0:00</span>
          <div class="seek-wrap"><progress id="timelineProgress" class="seek-progress" max="${Math.max(1, Math.floor(track.durationSec))}" value="0" aria-label="已播放进度"></progress><input id="timeline" class="seek" type="range" min="0" max="${Math.max(1, Math.floor(track.durationSec))}" value="0" step="0.1" aria-label="播放进度"></div>
          <span class="time right" id="durationTime">${formatTime(track.durationSec)}</span>
        </div>
        <div class="transport-main">
          <div class="volume-zone">${icon("volume")}<input id="volume" class="volume" type="range" min="0" max="1" step="0.01" value="${clamp(audio.volume, 0, 1)}" aria-label="音量"></div>
          <div class="control-cluster">
            <button class="transport-button transport-btn ${ui.shuffle ? "active" : ""}" type="button" data-player-control="shuffle" aria-pressed="${ui.shuffle}" aria-label="随机播放" title="${ui.shuffle ? "关闭随机播放，切回顺序播放" : "开启随机播放"}">${icon("shuffle")}</button>
            <button class="transport-button transport-btn" type="button" data-player-control="prev" aria-label="上一首">${icon("prev")}</button>
            <button class="transport-button transport-btn play-main" type="button" data-player-control="play" aria-label="播放"><span id="playIcon">${icon("play")}</span></button>
            <button class="transport-button transport-btn" type="button" data-player-control="next" aria-label="下一首">${icon("next")}</button>
            <button class="transport-button transport-btn ${ui.repeatMode !== "off" ? "active" : ""}" type="button" data-player-control="repeat" aria-label="循环模式：${repeatLabel()}" title="${repeatLabel()}，点击切换">${icon(ui.repeatMode === "one" ? "repeat-one" : "repeat")}</button>
          </div>
          <div class="mode-zone"><span class="mode-label" aria-live="polite"><span class="shuffle-label">随机 <b>${ui.shuffle ? "开" : "关"}</b></span> · ${repeatLabel()}</span></div>
        </div>
      </div>
    </section>`;
  }

  function formatDate(value) {
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) return "";
    return new Intl.DateTimeFormat("zh-CN", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }).format(date);
  }

  function queueLabel() {
    if (ui.activePlaylistId === "all") return "全部作品";
    return viewState.playlists.find((playlist) => playlist.id === ui.activePlaylistId)?.name ?? "自定义歌单";
  }

  function repeatLabel() {
    return ui.repeatMode === "one" ? "单曲循环" : ui.repeatMode === "list" ? "列表循环" : "关闭循环";
  }

  function generationLocationForTrack(track) {
    if (!track) return "—";
    const job = viewState.jobs.find((item) =>
      String(item.trackId ?? item.result?.trackId ?? "") === String(track.id)
    );
    const execution = job?.execution ?? job?.request?.execution ?? track.execution ?? track.request?.execution;
    if (execution?.backend === "external") return "外部翻唱引擎";
    if (execution?.backend === "local") return "本机引擎";
    return "按提交时的翻唱引擎";
  }

  function renderDeliveryPanel(track, voiceDelivery, fileDelivery) {
    const qq = viewState.qq;
    const trustedTarget = Boolean(track?.qqDeliveryAvailable);
    const voiceAvailable = qq.available && qq.voice && track?.voiceEligible && trustedTarget;
    const fileAvailable = qq.available && qq.file && track?.fileEligible && (trustedTarget || !viewState.remote);
    const anyDeliveryUncertain = [voiceDelivery, fileDelivery].some((delivery) => delivery?.status === "uncertain");
    const deliveryReady = (delivery) => !anyDeliveryUncertain && !["pending", "submitting", "sent", "uncertain"].includes(delivery?.status ?? "");
    const voiceReason = voiceAvailable
      ? "WAV 语音，大小不超过 25 MiB；成功后核对平台消息 ID。"
      : !trustedTarget
        ? "语音条仅支持自动回传的 QQ 点歌。其他作品可在主机播放器发送 MP3。"
        : !qq.available
          ? "官方 QQ 插件当前不可用。请先确认 WhaleLife 已启用官方 QQ 插件。"
          : !qq.voice
            ? "当前 QQ 插件缺少语音发送接口。"
            : "这首歌的 WAV 语音超出当前接口限制，或还在生成。";
    const fileReason = fileAvailable
      ? "将当前成品的 MP3 文件发到 QQ。"
      : !trustedTarget && viewState.remote
        ? "请在主机播放器确认收件人。"
        : qq.file
          ? "这首歌尚未生成可发送文件格式，或大小超出接口限制。"
          : "当前官方 QQ 插件没有公开音频文件接口；接口出现后会自动开放。";
    const exportPath = viewState.remote ? "主机私有路径已隐藏" : viewState.paths.exports || "主机默认目录";
    const voiceDisabled = !(track && voiceAvailable && deliveryReady(voiceDelivery));
    const fileDisabled = busy("send-file") || !(track && fileAvailable && deliveryReady(fileDelivery));
    const voiceActionLabel = voiceDelivery?.status === "not_sent" ? "重新发送 QQ 语音条" : "发送 QQ 语音条";
    const fileActionLabel = fileDelivery?.status === "sent" ? "QQ 文件已送达" : fileDelivery?.status === "not_sent" ? "重新发送音频文件" : "发送音频文件";
    const capabilityVersion = qq.version ? `v${String(qq.version)}` : "当前版本";
    const interfaceCopy = !qq.available
      ? "官方 QQ 插件当前不可用；恢复后将按实际公开能力开放语音条或文件发送。"
      : qq.voice && qq.file
        ? `官方 QQ 插件 ${capabilityVersion} 已同时公开 WAV 语音条与文件发送接口。发送文件会保留 MP3 原文件名与内容，默认上限 20 MiB，并继续核对平台回执。`
        : qq.voice
          ? `官方 QQ 插件 ${capabilityVersion} 当前可用 WAV 语音条；公开文件发送接口尚未开放，升级插件后再启用 MP3 发送。`
          : `官方 QQ 插件 ${capabilityVersion} 当前没有公开的 WAV 语音条或文件发送接口。`;
    const exportHref = track?.audioUrl || "";
    const exportName = safeAudioFilename(track);
    const disabledReasons = [
      !voiceAvailable && track && !voiceDelivery ? `<div class="delivery-reason-a">${icon("info")}<span>${trustedTarget ? "<b>语音条</b>" : ""}${esc(voiceReason)}</span></div>` : "",
      !fileAvailable && track && !fileDelivery && (trustedTarget || voiceDelivery) ? `<div class="delivery-reason-a">${icon("info")}<span><b>附件</b>${esc(fileReason)}</span></div>` : "",
    ].join("");
    return `<aside class="player-panel side-panel delivery-panel send-card-a" aria-labelledby="deliveryTitle">
      <div class="delivery-inner send-card-inner">
        <div class="delivery-title-row"><h2 id="deliveryTitle">发给 QQ 或导出</h2><span class="delivery-source-tag">${track ? esc(generationLocationForTrack(track)) : "等待成品"}</span></div>

        <div class="delivery-actions-a">
          <button class="send-action delivery-button-a delivery-button-primary" type="button" data-send-track="voice" title="${esc(voiceReason)}" ${voiceDisabled ? "disabled" : ""}>${icon("send")}<span>${voiceActionLabel}</span></button>
          <button class="send-action delivery-button-a delivery-button-soft" type="button" data-send-track="file" title="${esc(fileReason)}" ${fileDisabled ? "disabled" : ""}>${icon("file")}<span>${fileActionLabel}</span></button>
          ${track
            ? `<a class="delivery-button-a delivery-button-soft" data-export-track href="${esc(exportHref)}" download="${esc(exportName)}">${icon("download")}<span>导出音频文件</span></a>`
            : `<span class="delivery-button-a delivery-button-soft is-disabled" aria-disabled="true">${icon("download")}<span>导出音频文件</span></span>`}
          ${viewState.remote
            ? `<button class="delivery-button-a delivery-button-soft" type="button" disabled title="主机私有路径已隐藏，仅可在 WhaleLife 主机本地页面更改">${icon("folder")}<span>更改导出目录</span></button>`
            : `<details class="delivery-dir-editor">
                <summary class="delivery-button-a delivery-button-soft">${icon("folder")}<span>更改导出目录</span></summary>
                <form class="delivery-dir-form" data-directory-form="exports">
                  <label for="deliveryExportPath">成品导出目录</label>
                  <input id="deliveryExportPath" name="path" type="text" autocomplete="off" spellcheck="false" value="${esc(viewState.paths.exports || "")}" placeholder="主机绝对路径" required>
                  <button class="primary-warm" type="submit">${icon("check")}保存目录</button>
                </form>
              </details>`}
        </div>

        <details class="delivery-notes">
        <summary>格式与发送说明</summary>
        <p class="delivery-copy">${esc(interfaceCopy)}</p>
        <div class="delivery-capabilities-a">
          <div class="capability-line-a ${voiceAvailable ? "ready" : "is-off"}">${icon(voiceAvailable ? "check" : "info")}<span>WAV 语音条：${voiceAvailable ? "可用" : "当前不可发送"}</span></div>
          <div class="capability-line-a ${qq.file && track?.fileEligible ? "ready" : "is-off"}">${icon(qq.file && track?.fileEligible ? "check" : "info")}<span>${qq.file ? "官方 QQ 文件接口已经可用" : "当前官方 QQ 插件尚未公开文件发送能力"} · ${track?.fileEligible ? "默认 20 MiB，最高可配置 25 MiB" : "生成后自动检查大小"}</span></div>
          <div class="capability-line-a ready">${icon("download")}<span>本地导出：${track ? esc(safeAudioFilename(track).split(".").pop().toUpperCase()) : "WAV"} 原文件</span></div>
        </div>

        </details>
        ${disabledReasons ? `<div class="delivery-reasons-a" aria-live="polite">${disabledReasons}</div>` : ""}
        <div class="delivery-outcomes-a">
          ${renderDeliveryOutcome("QQ 语音条", voiceDelivery)}
          ${renderDeliveryOutcome("音频文件", fileDelivery)}
        </div>

        <div class="dir-line delivery-directory-line">${icon("export")}<div><small>成品导出目录</small><code title="${esc(exportPath)}">${esc(exportPath)}</code></div></div>
      </div>
    </aside>`;
  }

  function renderDeliveryOutcome(label, delivery) {
    if (!delivery) return "";
    const deliveryClass = delivery.status === "uncertain" ? "error-box" : delivery.confirmed ? "success-box" : delivery.error ? "error-box" : "summary-note";
    return `<div class="${deliveryClass} delivery-outcome" role="status"><b>${esc(label)} · ${esc(deliveryLabel(delivery))}</b>${delivery.error ? `<div>${esc(delivery.error)}</div>` : ""}${delivery.status === "uncertain" ? `<div>平台结果未知，系统不会自动重发。请先在 QQ 核对，再由你决定是否重新发送。</div>` : ""}</div>`;
  }

  function deliveriesForTrack(trackId) {
    const track = viewState.tracks.find((item) => String(item.id) === String(trackId));
    const jobs = viewState.jobs.filter((job) => String(job.trackId ?? job.result?.trackId ?? "") === String(trackId) && (job.delivery || Object.keys(job.deliveries ?? {}).length));
    const job = jobs.length ? jobs[jobs.length - 1] : null;
    const deliveries = { ...(track?.deliveries ?? {}), ...(job?.deliveries ?? {}) };
    if (job?.delivery) {
      const format = deliveryFormat(job.delivery) || "voice";
      if (!deliveries[format]) deliveries[format] = job.delivery;
    }
    if (track?.delivery) {
      const format = deliveryFormat(track.delivery) || "voice";
      if (!deliveries[format]) deliveries[format] = track.delivery;
    }
    return deliveries;
  }

  function deliveryLabel(delivery) {
    if (delivery.status === "not_requested") return "未开启自动发送";
    if (delivery.confirmed || delivery.status === "sent" || delivery.status === "delivered") return "QQ 已确认送达";
    if (delivery.status === "uncertain") return "发送结果未知";
    if (delivery.status === "cancelled") return "发送已取消";
    if (delivery.status === "not_submitted" || delivery.status === "not_sent" || delivery.status === "blocked") return "消息尚未发送";
    if (delivery.status === "pending") return "等待向 QQ 提交";
    if (delivery.status === "submitting") return "正在向 QQ 提交并等待回执…";
    return "等待发送";
  }

  function savePlaybackState() {
    safeStorage("whale-song:current-track", ui.currentTrackId);
    safeStorage("whale-song:playlist", ui.activePlaylistId);
    safeStorage("whale-song:repeat", ui.repeatMode);
    safeStorage("whale-song:shuffle", ui.shuffle ? "1" : "0");
  }

  function normalizeJobStatus(value) {
    const status = String(value ?? "").toLowerCase();
    if (["success", "succeeded", "complete", "completed"].includes(status)) return "ready";
    if (["error"].includes(status)) return "failed";
    return status || "queued";
  }

  function externalSubmissionUncertain(job) {
    return normalizeJobStatus(job?.status) === "failed" &&
      (job?.submissionUncertain === true ||
        String(job?.errorCode ?? "").toLowerCase() === "external_submission_uncertain");
  }

  function externalResumePending(job) {
    if (
      String(job?.type ?? "").toLowerCase() === "training" &&
      job?.backend === "external"
    ) {
      return normalizeJobStatus(job?.status) === "failed" &&
        job?.retryAvailable === true &&
        !externalSubmissionUncertain(job);
    }
    const execution = job?.execution;
    return normalizeJobStatus(job?.status) === "failed"
      && Boolean(execution?.externalJobId)
      && ["poll", "download", "publish"].includes(String(execution?.resumeState ?? ""))
      && !externalSubmissionUncertain(job);
  }

  function externalCancelWaiting(job) {
    return Boolean(job?.cancelRequested) &&
      (Boolean(job?.execution?.externalJobId) ||
        (String(job?.type ?? "").toLowerCase() === "training" &&
          job?.backend === "external")) &&
      !TERMINAL_JOB_STATES.has(normalizeJobStatus(job?.status));
  }

  function renderJobs() {
    const jobs = [...viewState.jobs].sort((a, b) => String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? "")));
    if (!jobs.length) {
      document.getElementById("jobsContent").innerHTML = emptyState("还没有任务", "从 QQ 或创作室发起的下载、演唱、训练与发送会出现在这里。");
      return;
    }
    document.getElementById("jobsContent").innerHTML = jobs.map(renderJobCard).join("");
  }

  function renderJobCard(job) {
    const status = normalizeJobStatus(job.status);
    const progress = clamp(asNumber(job.progress, status === "ready" || status === "delivered" ? 100 : 0), 0, 100);
    const title = job.title || job.songTitle || ({ cover: "翻唱任务", training: job.backend === "external" ? "外部声音训练" : "本机自动训练", delivery: "QQ 发送", import: "歌曲下载" }[String(job.type ?? "").toLowerCase()] || "后台任务");
    const stageName = job.stage || job.message || statusLabel(status);
    const submissionUncertain = externalSubmissionUncertain(job);
    const resumePending = externalResumePending(job);
    const cancelWaiting = externalCancelWaiting(job);
    const resumeReady = resumePending && !job.cancelRequested;
    const cancelRetry = (resumePending && Boolean(job.cancelRequested)) ||
      (cancelWaiting && Boolean(job.cancelRequested));
    const statusText = cancelWaiting ? "取消中" : cancelRetry ? "取消待确认" : resumeReady ? "待恢复" : statusLabel(status);
    const jobDeliveries = Object.entries(job.deliveries ?? {});
    const uncertain = submissionUncertain || resumePending || status === "uncertain" || job.delivery?.status === "uncertain" || jobDeliveries.some(([, delivery]) => delivery?.status === "uncertain");
    const activeCancellable = !job.cancelRequested && ["queued", "resolving", "searching", "downloading", "running", "training"].includes(status);
    const cancellable = submissionUncertain || resumeReady || cancelRetry || activeCancellable;
    const knownRemote = Boolean(job.execution?.externalJobId) ||
      (String(job.type ?? "").toLowerCase() === "training" && job.backend === "external");
    const retryableDeliveries = uncertain
      ? []
      : jobDeliveries.filter(([, delivery]) => ["not_sent", "not_submitted", "blocked"].includes(delivery?.status));
    return `<article class="job-card ${uncertain ? "uncertain" : ""} ${resumePending ? "resumable" : ""} ${status === "failed" ? "failed" : ""}">
      <div class="job-top"><span class="job-icon">${icon(status === "training" ? "mic" : status === "delivered" ? "chat" : "sliders")}</span><div class="job-copy"><b>${esc(title)}</b><span>${esc(stageName)}</span></div><span class="job-status">${esc(statusText)}</span></div>
      ${progress > 0 && progress < 100 ? `<progress class="progress-track" max="100" value="${clamp(progress, 0, 100)}" aria-label="任务进度"></progress>` : ""}
      ${job.error ? `<div class="error-box">${esc(job.error)}</div>` : ""}
      ${resumePending ? `<div class="summary-note">${job.backend === "external" ? "外部引擎已经接收过这项训练，插件会沿用原编号继续查询、下载和校验，不会再次上传或提交样本。" : "外部引擎已经接收过这项任务，插件会沿用原编号继续查询、下载和校验，不会再次提交。"}</div>` : ""}
      ${cancelWaiting ? `<div class="summary-note">正在等待外部引擎确认取消；确认前不会放行相同任务或修改引擎地址。</div>` : ""}
      ${jobDeliveries.map(([format, delivery]) => `<div class="${delivery.status === "uncertain" ? "error-box" : delivery.confirmed ? "success-box" : "summary-note"} delivery-box">${format === "file" ? "音频文件" : "QQ 语音条"} · ${esc(deliveryLabel(delivery))}${delivery.error ? `<div>${esc(delivery.error)}</div>` : ""}${delivery.status === "uncertain" ? `<div>结果未知，不会自动补发。</div>` : ""}</div>`).join("")}
      <div class="job-actions">
        ${resumeReady ? `<button class="button primary" type="button" data-resume-job="${idAttr(job.id)}">继续恢复</button>` : ""}
        ${cancellable ? `<button class="outline-button" type="button" data-cancel-job="${idAttr(job.id)}" data-cancel-uncertain="${submissionUncertain ? "external-submission" : knownRemote ? "external-known" : ""}">${submissionUncertain ? "放弃并解除占用" : cancelRetry ? "重试取消" : resumeReady ? "取消远端任务" : "取消任务"}</button>` : ""}
        ${retryableDeliveries.map(([format]) => `<button class="outline-button" type="button" data-retry-delivery="${idAttr(job.id)}" data-retry-delivery-format="${idAttr(format)}">重新提交${format === "file" ? "音频文件" : "语音条"}</button>`).join("")}
      </div>
    </article>`;
  }

  function statusLabel(status) {
    return {
      queued: "等待中",
      resolving: "查找原曲",
      searching: "查找本地原曲",
      downloading: "下载校验中",
      running: "制作中",
      training: "训练中",
      delivering: "发送中",
      sending: "发送中",
      ready: "已完成",
      completed: "已完成",
      delivered: "已送达",
      failed: "失败",
      cancelled: "已取消",
      uncertain: "结果未知",
    }[status] ?? String(status || "准备中");
  }

  function openDialog(dialog) {
    if (typeof dialog.showModal === "function") dialog.showModal();
    else dialog.setAttribute("open", "");
  }

  function closeDialog(dialog) {
    if (typeof dialog.close === "function") dialog.close();
    else dialog.removeAttribute("open");
  }

  function toast(message, kind = "") {
    const region = document.getElementById("toastRegion");
    const item = document.createElement("div");
    item.className = `toast ${kind === "error" ? "error" : ""}`;
    item.textContent = String(message);
    region.replaceChildren(item);
    clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => item.remove(), 4200);
  }

  function busy(actionKey) {
    return ui.busy.has(actionKey);
  }

  async function withBusy(actionKey, task, rerender = true) {
    if (busy(actionKey)) return;
    ui.busy.add(actionKey);
    if (rerender) renderStage({ restoreFocus: true });
    try {
      const result = await task();
      ui.notice = "";
      return result;
    } catch (error) {
      ui.notice = error?.message ? String(error.message) : "操作失败，请稍后重试。";
      toast(ui.notice, "error");
      return undefined;
    } finally {
      ui.busy.delete(actionKey);
      if (rerender) renderStage({ restoreFocus: true });
      updateChrome();
    }
  }

  function chooseConfirm(title, message, acceptText = "确认") {
    return new Promise((resolve) => {
      document.getElementById("confirmTitle").textContent = title;
      document.getElementById("confirmMessage").textContent = message;
      document.getElementById("confirmAccept").textContent = acceptText;
      confirmResolver = resolve;
      openDialog(confirmDialog);
    });
  }

  function resolveConfirm(value) {
    if (!confirmResolver) return;
    const resolver = confirmResolver;
    confirmResolver = null;
    closeDialog(confirmDialog);
    resolver(value === "accept");
  }

  async function refreshState(silent = false) {
    try {
      await getState();
      ui.notice = "";
      updateChrome();
      return true;
    } catch (error) {
      if (!silent) {
        ui.notice = error.message;
        updateChrome();
        toast(error.message, "error");
      }
      return false;
    }
  }

  function stateFingerprint(state) {
    const engine = state.externalEngine;
    return JSON.stringify({
      jobs: state.jobs.map((job) => [
        job.id,
        job.status,
        job.backend,
        job.stage,
        job.progress,
        job.errorCode,
        job.retryAvailable,
        job.cancelRequested,
        job.submissionUncertain,
        job.delivery?.status,
        Object.entries(job.deliveries ?? {}).map(([format, delivery]) => [format, delivery?.status, delivery?.messageId, delivery?.error]),
      ]),
      tracks: state.tracks.map((track) => [track.id, track.hasEmbeddedLyrics, track.hasAttachedLyrics, track.voiceEligible, track.fileEligible, Object.entries(track.deliveries ?? {}).map(([format, delivery]) => [format, delivery?.status, delivery?.messageId, delivery?.error])]),
      voices: state.voices.map((voice) => [voice.id, voice.name, voice.status, voice.origin, voice.kind, voice.externalMountId]),
      songs: state.songs.map((song) => [song.id, song.title, song.hasAttachedLyrics]),
      musicSite: state.config.musicSite,
      musicSiteBackup: state.config.musicSiteBackup,
      playlists: state.playlists,
      components: state.components.map((component) => [
        component.id,
        component.status,
        component.version,
        component.detail,
      ]),
      onboarding: [Boolean(state.onboarding?.installed)],
      externalEngine: [
        engine.configured,
        engine.effectiveBackend,
        engine.readyForCover,
        engine.readyForTraining,
        engine.trainingBackend,
        engine.status,
        engine.mode,
        engine.displayUrl,
        engine.version,
        engine.detail,
        engine.reasonCode,
        engine.checkedAt,
        engine.busy,
        engine.capabilities.cover,
        engine.capabilities.training,
        engine.capabilities.harmony,
        engine.capabilities.harmonyRouting,
      ],
    });
  }

  function hasUnsettledJobs(state) {
    return state.jobs.some((job) => externalSubmissionUncertain(job) || externalResumePending(job) || ACTIVE_JOB_STATES.has(normalizeJobStatus(job.status)) || ["pending", "submitting", "delivering"].includes(String(job.delivery?.status ?? "").toLowerCase()) || Object.values(job.deliveries ?? {}).some((delivery) => ["pending", "submitting", "delivering"].includes(delivery?.status)));
  }

  async function pollNow() {
    if (pollBusy || document.visibilityState === "hidden") return;
    pollBusy = true;
    try {
      const before = pollFingerprint;
      await getState();
      pollFingerprint = stateFingerprint(viewState);
      updateChrome();
      if (jobsDialog.open) renderJobs();
      if (before && before !== pollFingerprint) {
        const activeElement = document.activeElement;
        const editing = activeElement && ["INPUT", "SELECT", "TEXTAREA"].includes(activeElement.tagName) && stage !== "player";
        const dialogOpen = [...document.querySelectorAll("dialog")].some((dialog) => dialog.open);
        if (!editing && !dialogOpen && stage !== "create") renderStage({ restoreFocus: false });
      }
    } catch (error) {
      if (!pollBusy && error.status === 401) ui.notice = "配对会话已失效，请重新连接主机。";
    } finally {
      pollBusy = false;
    }
  }

  function schedulePoll() {
    window.clearInterval(pollTimer);
    pollTimer = window.setInterval(() => {
      if (!viewState) return;
      const enginePolling = viewState.externalEngine.status === "checking" || viewState.externalEngine.busy;
      if (hasUnsettledJobs(viewState) || ui.trainingUploading || ui.runtimeInstall || enginePolling) void pollNow();
    }, 3000);
  }

  function configureTrainingInputs() {
    trainingAudioInput.removeAttribute("accept");
    if (matchMedia("(max-width:760px)").matches) {
      localSongFolderInput.removeAttribute("webkitdirectory");
      localSongFolderInput.multiple = true;
      trainingFolderInput.removeAttribute("webkitdirectory");
      trainingFolderInput.multiple = true;
    } else {
      localSongFolderInput.setAttribute("webkitdirectory", "");
      localSongFolderInput.multiple = true;
      trainingFolderInput.setAttribute("webkitdirectory", "");
      trainingFolderInput.multiple = true;
    }
  }

  async function uploadTrainingFiles(fileList, fromFolder = false) {
    const files = Array.from(fileList ?? []).filter(isAudioFile).slice(0, MAX_TRAINING_FILES);
    if (!files.length) {
      toast("没有找到受支持的音频文件。", "error");
      return;
    }
    if (ui.trainingUploading) return;
    ui.trainingSource = fromFolder ? "folder" : "audio";
    ui.trainingUploading = true;
    ui.trainingUploadProgress = 0;
    ui.trainingUploadNames = files.slice(0, 8).map((file) => file.name);
    ui.trainingUploadIds = [];
    ui.trainingCollectionId = "";
    renderStage({ restoreFocus: false });
    const batch = newClientId();
    try {
      let total = 0;
      let aggregate = { collectionId: "", uploadIds: [] };
      let completedBytes = 0;
      const sizes = files.map((file) => file.size);
      const totalBytes = sizes.reduce((sum, size) => sum + size, 0);
      for (const [index, file] of files.entries()) {
        const relative = fromFolder ? (file.webkitRelativePath || file.name) : file.name;
        const result = await uploadFile(file, "training", batch, relative, (fraction) => {
          ui.trainingUploadProgress = totalBytes ? (completedBytes + file.size * fraction) / totalBytes : (index + fraction) / files.length;
          updateTrainingProgress();
        });
        completedBytes += file.size;
        ui.trainingUploadIds.push(String(result.uploadId ?? result.id ?? ""));
        aggregate.uploadIds.push(String(result.uploadId ?? result.id ?? ""));
        if (result.collectionId) aggregate.collectionId = String(result.collectionId);
        if (result.batchId) aggregate.collectionId ||= String(result.batchId);
        total += asNumber(result.size, file.size);
        ui.trainingUploadProgress = totalBytes ? completedBytes / totalBytes : (index + 1) / files.length;
        updateTrainingProgress();
      }
      ui.trainingCollectionId = aggregate.collectionId;
      if (!aggregate.collectionId && files.length > 1) ui.trainingCollectionId = batch;
      ui.trainingUploadProgress = 1;
      toast(`已把 ${files.length} 个样本交给主机。`);
    } catch (error) {
      ui.trainingUploadIds = [];
      ui.trainingCollectionId = "";
      ui.notice = error.message;
      toast(error.message, "error");
    } finally {
      ui.trainingUploading = false;
      renderStage({ restoreFocus: false });
      updateChrome();
    }
  }

  function updateTrainingProgress() {
    const bar = app.querySelector("progress.training-progress, .training-progress progress.progress-track");
    if (bar) bar.value = clamp(ui.trainingUploadProgress * 100, 0, 100);
    const note = app.querySelector("[data-upload-progress] b");
    if (note) note.textContent = `正在上传样本 ${Math.round(ui.trainingUploadProgress * 100)}%`;
  }

  async function readOriginalLrcFile(file) {
    if (!file || !/\.lrc$/i.test(file.name) || file.size > 32*1024) throw Error("请选择不超过 32 KiB 的 .lrc 文件。");
    try { return new TextDecoder("utf-8",{fatal:true}).decode(await file.arrayBuffer()); }
    catch { throw Error("请把歌词保存为 UTF-8 编码后重新选择。"); }
  }

  async function saveOriginalLrc(songId, file) {
    await withBusy("original-lyrics",async()=>{
      const lyrics = file === null ? null : await readOriginalLrcFile(file);
      await runAction("save-original-lyrics",{songId,lyrics});
      await getState();
      toast(file ? "已绑定到这首原曲；成品会自动读取。" : "已解除原曲歌词绑定，音频未改动。");
    });
  }

  async function importLocalSongFiles(fileList, fromFolder = false) {
    const selectedFiles = Array.from(fileList ?? []);
    const files = selectedFiles.filter(isAudioFile).slice(0, MAX_TRAINING_FILES);
    const lyricFiles = selectedFiles.filter(file=>/\.lrc$/i.test(file.name));
    const stem = (file) => ((fromFolder && file.webkitRelativePath) || file.name)
      .replace(/\.[^.]+$/,"").normalize("NFC").toLowerCase();
    const lyricPairs = [];
    const lyricsByStem = new Map();
    const audioCounts = new Map();
    for (const file of lyricFiles) {
      const key=stem(file);
      lyricsByStem.set(key,lyricsByStem.has(key) ? null : file);
    }
    for (const file of files) audioCounts.set(stem(file),(audioCounts.get(stem(file))??0)+1);

    if (!files.length) {
      toast("请选择 MP3、WAV、FLAC、M4A、OGG、AAC 或 OPUS 音频。", "error");
      return;
    }
    if (ui.songImporting) return;
    if (ui.sourceTab === "site") ui.sourceTab = "file";
    ui.songImporting = true;
    ui.songImportProgress = 0;
    renderStage({ restoreFocus: false });
    try {
      const batch = newClientId();
      const uploadIds = [];
      const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
      let completedBytes = 0;
      for (const [index, file] of files.entries()) {
        const relative = fromFolder ? (file.webkitRelativePath || file.name) : file.name;
        const uploaded = await uploadFile(file, "song", batch, relative, (fraction) => {
          ui.songImportProgress = totalBytes ? (completedBytes + file.size * fraction) / totalBytes : (index + fraction) / files.length;
          updateSongImportProgress();
        });
        const uploadId = String(uploaded.uploadId ?? uploaded.id ?? "");
        uploadIds.push(uploadId);
        const key = stem(file);
        const companion = audioCounts.get(key)===1 ? lyricsByStem.get(key) : null;
        if (companion && lyricPairs.length < 20) {
          try { lyricPairs.push({uploadId,name:companion.name,lyrics:await readOriginalLrcFile(companion)}); }
          catch { /* Preserve the audio even with a malformed, oversized or non-UTF-8 sidecar. */ }
        }
        completedBytes += file.size;
        ui.songImportProgress = totalBytes ? completedBytes / totalBytes : (index + 1) / files.length;
        updateSongImportProgress();
      }
      const result = await runAction("import-local-song", {
        uploadIds,
        ...(lyricPairs.length ? {lyricPairs} : {}),
        batch,
        collectionId: files.length > 1 ? batch : "",
        fileName: files.length === 1 ? files[0].name : `${files.length} 个本地音频`,
      });
      await getState();
      const imported = result.result?.imported ?? [];
      const newest = imported.at(-1) ?? viewState.songs[0];
      if (newest) ui.selectedSongId = String(newest.id);
      ui.draftDirty = false;
      ui.notice = "";
      ui.songImportProgress = 1;
      const added = imported.filter(row=>row.lyricLinked).length;
      toast(lyricFiles.length ? `音频已导入，绑定 ${added} 份同名歌词。${added < lyricFiles.length ? " 其余歌词未绑定，可为对应原曲手动选择。" : ""}`
        : files.length === 1 ? "原曲已由主机校验并加入创作室。" : `已导入 ${files.length} 首原曲。`);
    } catch (error) {
      ui.notice = error.message;
      toast(error.message, "error");
    } finally {
      ui.songImporting = false;
      renderStage({ restoreFocus: false });
      updateChrome();
    }
  }

  function updateSongImportProgress() {
    const note = app.querySelector("[data-song-import-progress] b");
    const bar = app.querySelector("[data-song-import-progress] progress.progress-track");
    if (note) note.textContent = `正在上传原曲 ${Math.round(ui.songImportProgress * 100)}%`;
    if (bar) bar.value = clamp(ui.songImportProgress * 100, 0, 100);
  }

  function openPlaylistEditor(mode, playlistId = "", trackId = "") {
    ui.playlistMode = mode;
    ui.playlistEditingId = playlistId;
    ui.playlistQuickTrackId = trackId;
    const playlist = viewState.playlists.find((item) => item.id === playlistId);
    const title = mode === "quick" ? "加入歌单" : playlist ? "编辑歌单" : "新建歌单";
    document.getElementById("playlistDialogTitle").textContent = title;
    const nameInput = document.getElementById("playlistName");
    nameInput.required = mode !== "quick";
    nameInput.value = playlist?.name ?? "";
    nameInput.placeholder = mode === "quick" ? "新建歌单名称（可选）" : "例如：夜航循环";
    const memberList = document.getElementById("playlistMembers");
    if (mode === "quick") {
      memberList.innerHTML = `<legend>选择已有歌单，或填写新歌单名称</legend>${viewState.playlists.length ? viewState.playlists.map((item) => `<label class="member-check"><input type="checkbox" name="playlistIds" value="${esc(item.id)}" ${item.trackIds.includes(trackId) ? "checked" : ""}><span><b>${esc(item.name)}</b><span>${item.trackIds.length} 首作品</span></span></label>`).join("") : `<div class="summary-note">还没有自定义歌单。保存时填写名称会创建一个。</div>`}`;
    } else {
      const members = new Set(playlist?.trackIds ?? []);
      memberList.innerHTML = `<legend>包含的作品</legend>${viewState.tracks.length ? viewState.tracks.map((track) => `<label class="member-check"><input type="checkbox" name="trackIds" value="${esc(track.id)}" ${members.has(track.id) ? "checked" : ""}><span><b>${esc(track.title)}</b><span>${esc(track.voiceName || track.artist || "鲸鱼歌声")} · ${formatTime(track.durationSec)}</span></span></label>`).join("") : `<div class="summary-note">还没有成品；仍可先保存一个空歌单。</div>`}`;
    }
    const deleteButton = document.getElementById("playlistDelete");
    deleteButton.hidden = mode !== "edit" || !playlist;
    openDialog(playlistDialog);
    window.setTimeout(() => (mode === "quick" ? memberList.querySelector("input") : nameInput)?.focus(), 0);
  }

  async function submitPlaylistForm(event) {
    event.preventDefault();
    const name = document.getElementById("playlistName").value.trim();
    if (ui.playlistMode === "quick") {
      const selectedIds = Array.from(document.querySelectorAll("#playlistMembers input[name=playlistIds]:checked")).map((input) => input.value);
      const quickTrackId = ui.playlistQuickTrackId;
      const existing = new Set(viewState.playlists.map((playlist) => playlist.id));
      await withBusy("playlist-save", async () => {
        for (const playlist of viewState.playlists) {
          const shouldInclude = selectedIds.includes(playlist.id);
          const currentlyIncludes = playlist.trackIds.includes(quickTrackId);
          if (shouldInclude === currentlyIncludes) continue;
          const trackIds = shouldInclude
            ? [...playlist.trackIds, quickTrackId]
            : playlist.trackIds.filter((id) => id !== quickTrackId);
          await runAction("edit-playlist", { playlistId: playlist.id, trackIds });
        }
        if (!selectedIds.length && !name) {
          throw new Error("请选择已有歌单，或填写一个新歌单名称。");
        }
        if (name) await runAction("create-playlist", { name, trackIds: [quickTrackId] });
        await getState();
        closeDialog(playlistDialog);
        ui.notice = "";
        toast("歌单归属已保存。");
      });
      return;
    }
    if (!name) {
      toast("请给歌单填写名称。", "error");
      return;
    }
    const trackIds = Array.from(document.querySelectorAll("#playlistMembers input[name=trackIds]:checked")).map((input) => input.value);
    await withBusy("playlist-save", async () => {
      if (ui.playlistMode === "edit" && ui.playlistEditingId) await runAction("edit-playlist", { playlistId: ui.playlistEditingId, name, trackIds });
      else await runAction("create-playlist", { name, trackIds });
      await getState();
      closeDialog(playlistDialog);
      ui.notice = "";
      toast("歌单已保存。");
    });
  }

  async function deleteCurrentPlaylist() {
    const playlist = viewState.playlists.find((item) => item.id === ui.playlistEditingId);
    if (!playlist) return;
    const accepted = await chooseConfirm("删除歌单", `确定删除“${playlist.name}”吗？作品本身不会被删除。`, "删除歌单");
    if (!accepted) return;
    await withBusy("playlist-delete", async () => {
      await runAction("delete-playlist", { playlistId: playlist.id });
      await getState();
      if (ui.activePlaylistId === playlist.id) ui.activePlaylistId = "all";
      savePlaybackState();
      closeDialog(playlistDialog);
      ui.notice = "";
      toast("歌单已删除，作品仍然保留。");
    });
  }

  async function deleteTrack(trackId) {
    const track = viewState.tracks.find((item) => item.id === trackId);
    if (!track) return;
    const blocked = trackDeleteBlockReason(track);
    if (blocked) {
      toast(blocked, "error");
      return;
    }
    const accepted = await chooseConfirm(
      "删除成品",
      `确定删除“${track.title}”吗？将永久删除本机成品文件、作品记录和歌单归属，无法恢复。其他作品还在使用的文件会保留。不会撤回已发送到 QQ 的消息，也不会影响音色模型。`,
      "删除成品",
    );
    if (!accepted) return;
    const wasCurrent = ui.currentTrackId === trackId;
    await withBusy(`track-delete:${trackId}`, async () => {
      await runAction("delete-track", { trackId });
      lyricPlayer.forget(trackId);
      await getState();
      if (wasCurrent || !viewState.tracks.some((item) => item.id === ui.currentTrackId)) {
        audio.pause();
        audio.removeAttribute("src");
        delete audio.dataset.trackId;
        audio.load();
        let nextQueue = queueTracks();
        if (!nextQueue.length && ui.activePlaylistId !== "all") {
          ui.activePlaylistId = "all";
          nextQueue = queueTracks();
        }
        const nextTrack = nextQueue[0] ?? null;
        ui.currentTrackId = nextTrack?.id ?? "";
        if (nextTrack) loadTrack(nextTrack, false);
        drawSpectrum();
      }
      savePlaybackState();
      toast("成品已删除，歌单归属也已同步清理。");
    });
  }

  function openVoiceRename(voiceId) {
    const voice = viewState.voices.find((item) => item.id === voiceId);
    if (!voice) return;
    ui.voiceEditingId = voiceId;
    document.getElementById("voiceRenameInput").value = voice.name;
    openDialog(voiceDialog);
    window.setTimeout(() => document.getElementById("voiceRenameInput").focus(), 0);
  }

  async function submitVoiceRename(event) {
    event.preventDefault();
    const name = document.getElementById("voiceRenameInput").value.trim();
    if (!name || !ui.voiceEditingId) return;
    await withBusy("voice-rename", async () => {
      await runAction("rename-voice", { voiceId: ui.voiceEditingId, name });
      await getState();
      closeDialog(voiceDialog);
      ui.notice = "";
      toast("音色名称已更新。");
    });
  }

  async function deleteVoice(voiceId) {
    const voice = viewState.voices.find((item) => item.id === voiceId);
    if (!voice) return;
    const accepted = await chooseConfirm("删除音色", `确定删除“${voice.name}”吗？历史作品会保留当时的音色名称，但不能再用该音色创作。`, "删除音色");
    if (!accepted) return;
    await withBusy("voice-delete", async () => {
      const response = await runAction("delete-voice", { voiceId });
      const result = response.result ?? response;
      await getState();
      if (result?.filesRemoved === false) {
        const message = "音色记录已删除，但部分受管文件未能清理；请检查音色模型目录。";
        ui.notice = message;
        toast(message, "error");
        return;
      }
      ui.notice = "";
      toast("音色已删除；如果它是当前默认，系统已回退到安全的内置流程。");
    });
  }

  function setVoiceImportError(message = "") {
    const box = voiceImportDialog?.querySelector("[data-voice-import-error]");
    if (!box) return;
    box.textContent = String(message ?? "");
    box.hidden = !message;
  }

  function updateVoiceImportProgress(fraction, label, detail = "请保持页面打开") {
    const indeterminate = fraction === null;
    ui.voiceImportProgress = indeterminate ? 1 : clamp(asNumber(fraction), 0, 1);
    const wrap = voiceImportDialog?.querySelector("[data-voice-import-progress]");
    const bar = wrap?.querySelector("progress");
    const title = wrap?.querySelector("[data-voice-import-progress-label]");
    const note = wrap?.querySelector("[data-voice-import-progress-detail]");
    if (wrap) wrap.hidden = false;
    if (bar) {
      if (indeterminate) bar.removeAttribute("value");
      else bar.value = clamp(ui.voiceImportProgress * 100, 0, 100);
    }
    if (title) title.textContent = indeterminate ? label : `${label} ${Math.round(ui.voiceImportProgress * 100)}%`;
    if (note) note.textContent = detail;
  }

  function setVoiceImportBusy(importing) {
    ui.voiceImporting = importing;
    const submit = document.getElementById("voiceImportSubmit");
    const name = document.getElementById("voiceImportName");
    const inputs = voiceImportDialog?.querySelectorAll("[data-voice-import-input]") ?? [];
    const closers = voiceImportDialog?.querySelectorAll("[data-voice-import-close]") ?? [];
    if (submit) submit.disabled = importing;
    if (name) name.disabled = importing;
    inputs.forEach((input) => { input.disabled = importing; });
    closers.forEach((button) => { button.disabled = importing; });
  }

  function updateVoiceImportFileUi(kind) {
    const field = voiceImportDialog?.querySelector(`[data-voice-import-file="${kind}"]`);
    if (!field) return;
    const file = kind === "model" ? ui.voiceImportModelFile : ui.voiceImportIndexFile;
    const label = field.querySelector(`[data-voice-import-file-label="${kind}"]`);
    const meta = field.querySelector(`[data-voice-import-file-meta="${kind}"]`);
    const action = field.querySelector(".file-picker-action");
    field.classList.toggle("has-file", Boolean(file));
    if (file) {
      if (label) label.textContent = file.name;
      if (meta) meta.textContent = `${formatBytes(file.size)} · 已选中；提交后才会传到主机临时目录`;
      if (action) action.textContent = "更换文件";
      return;
    }
    if (kind === "model") {
      if (label) label.textContent = "选择 .pth 模型文件";
      if (meta) meta.textContent = "文件会先上传到主机临时目录，校验成功后才会保存。";
      if (action) action.textContent = "浏览文件";
    } else {
      if (label) label.textContent = "选择配套 .index 文件";
      if (meta) meta.textContent = "不确定时可以留空；主机仍会校验模型本身。";
      if (action) action.textContent = "选择文件";
    }
  }

  function resetVoiceImportForm() {
    document.getElementById("voiceImportForm")?.reset();
    ui.voiceImportModelFile = null;
    ui.voiceImportIndexFile = null;
    ui.voiceImportProgress = 0;
    ui.voiceImportStage = "";
    updateVoiceImportFileUi("model");
    updateVoiceImportFileUi("index");
    const progress = voiceImportDialog?.querySelector("[data-voice-import-progress]");
    if (progress) progress.hidden = true;
    setVoiceImportError("");
  }

  function openVoiceImport() {
    if (!voiceImportDialog || ui.voiceImporting) return;
    resetVoiceImportForm();
    const rvc = viewState?.components.find((component) => component.id === "rvc");
    const note = voiceImportDialog.querySelector("[data-voice-import-validation-note]");
    if (note) {
      note.classList.toggle("warn", rvc?.status !== "ready");
      note.querySelector("span").textContent = rvc?.status === "ready"
        ? "保存时，主机会使用已配置的本机 RVC Python 对模型与索引做只读结构校验。"
        : "本机 RVC Python 当前尚未就绪；你仍可先选择文件，但保存时主机可能拒绝校验。请先到首次准备页补齐环境。";
    }
    openDialog(voiceImportDialog);
    window.setTimeout(() => document.getElementById("voiceImportName")?.focus(), 0);
  }

  function validateVoiceImportFile(file, kind) {
    if (!(file instanceof File)) throw new Error(kind === "model" ? "请选择 RVC 模型文件。" : "索引文件无效，请重新选择。");
    if (!file.size) throw new Error(kind === "model" ? "所选模型文件为空。" : "所选索引文件为空。");
    const expected = kind === "model" ? /\.pth$/i : /\.index$/i;
    if (!expected.test(file.name)) {
      throw new Error(kind === "model" ? "请选择扩展名为 .pth 的 RVC 模型文件。" : "索引文件需要使用 .index 扩展名，或保持留空。");
    }
    return file;
  }

  function chooseVoiceImportFile(input) {
    if (!input || ui.voiceImporting) return;
    const kind = input.dataset.voiceImportInput;
    const file = input.files?.[0] ?? null;
    try {
      if (file) validateVoiceImportFile(file, kind);
      if (kind === "model") ui.voiceImportModelFile = file;
      else ui.voiceImportIndexFile = file;
      setVoiceImportError("");
      updateVoiceImportFileUi(kind);
    } catch (error) {
      input.value = "";
      if (kind === "model") ui.voiceImportModelFile = null;
      else ui.voiceImportIndexFile = null;
      updateVoiceImportFileUi(kind);
      setVoiceImportError(error.message);
    }
  }

  async function submitVoiceImport(event) {
    event.preventDefault();
    if (ui.voiceImporting) return;
    const name = String(document.getElementById("voiceImportName")?.value ?? "").trim();
    if (!name) {
      setVoiceImportError("请先给导入的音色填写显示名称。");
      document.getElementById("voiceImportName")?.focus();
      return;
    }
    if (name.length > 20) {
      setVoiceImportError("显示名称最多 20 个字符。");
      document.getElementById("voiceImportName")?.focus();
      return;
    }
    let modelFile;
    let indexFile = null;
    try {
      modelFile = validateVoiceImportFile(ui.voiceImportModelFile, "model");
      if (ui.voiceImportIndexFile) indexFile = validateVoiceImportFile(ui.voiceImportIndexFile, "index");
    } catch (error) {
      setVoiceImportError(error.message);
      return;
    }
    setVoiceImportError("");
    setVoiceImportBusy(true);
    ui.voiceImportStage = "uploading";
    const totalBytes = modelFile.size + (indexFile?.size ?? 0);
    let completedBytes = 0;
    const batch = newClientId();
    try {
      updateVoiceImportProgress(0, "正在上传音色模型", `${modelFile.name} · 保持页面打开`);
      const modelUpload = await uploadFile(modelFile, "voice-model", batch, modelFile.name, (fraction) => {
        const overall = totalBytes ? (completedBytes + modelFile.size * fraction) / totalBytes : fraction;
        updateVoiceImportProgress(overall, "正在上传音色模型", `${modelFile.name} · 上传完成后由主机安全校验`);
      });
      const modelUploadId = String(modelUpload.uploadId ?? modelUpload.id ?? "");
      if (!modelUploadId) throw new Error("主机没有返回模型上传编号，请重试。");
      completedBytes += modelFile.size;

      let indexUploadId = "";
      if (indexFile) {
        updateVoiceImportProgress(totalBytes ? completedBytes / totalBytes : 0.5, "正在上传音色索引", `${indexFile.name} · 这是可选的配套文件`);
        const indexUpload = await uploadFile(indexFile, "voice-index", batch, indexFile.name, (fraction) => {
          const overall = totalBytes ? (completedBytes + indexFile.size * fraction) / totalBytes : 0.5 + fraction * 0.5;
          updateVoiceImportProgress(overall, "正在上传音色索引", `${indexFile.name} · 上传完成后由主机安全校验`);
        });
        indexUploadId = String(indexUpload.uploadId ?? indexUpload.id ?? "");
        if (!indexUploadId) throw new Error("主机没有返回索引上传编号，请重试。");
        completedBytes += indexFile.size;
      }

      ui.voiceImportStage = "validating";
      updateVoiceImportProgress(null, "主机正在安全校验音色…", "只读检查模型结构与索引维度；大型模型可能需要几十秒，请勿关闭页面");
      const response = await runAction("import-voice", {
        name,
        modelUploadId,
        ...(indexUploadId ? { indexUploadId } : {}),
      });
      const imported = response.result ?? response.voice ?? response;
      await getState();
      const importedVoice = viewState.voices.find((voice) => imported?.id && voice.id === imported.id)
        ?? viewState.voices.find((voice) => voice.origin === "imported" && voice.name === name);
      if (importedVoice) ui.selectedVoiceId = importedVoice.id;
      ui.notice = "";
      setVoiceImportBusy(false);
      closeDialog(voiceImportDialog);
      resetVoiceImportForm();
      setStage("voices");
      toast(`“${importedVoice?.name || name}”已导入本机音色库。`);
    } catch (error) {
      const message = error?.message ? String(error.message) : "导入失败，请检查文件后重试。";
      ui.notice = message;
      setVoiceImportError(message);
      toast(message, "error");
    } finally {
      if (ui.voiceImporting) {
        setVoiceImportBusy(false);
        const progress = voiceImportDialog?.querySelector("[data-voice-import-progress]");
        if (progress) progress.hidden = true;
      }
    }
  }

  async function startTrainingFromUi() {
    if (ui.trainingUploading) return;
    const trainingBackend = trainingBackendMeta(viewState);
    const rvc = viewState.components.find((component) => component.id === "rvc");
    const localTrainingReady = rvc?.status === "ready"
      && rvc.trainingReady !== false
      && directoryConfigured(viewState, "voices");
    const externalTrainingReady = trainingBackend.external && trainingBackend.serviceReady
      && directoryConfigured(viewState, "voices");
    if (!externalTrainingReady && (!localTrainingReady || trainingBackend.external)) {
      toast(
        trainingBackend.external
          ? `外部训练引擎尚未就绪：${viewState.externalEngine.detail || "请到首次准备页重新检测或修复配置。"}`
          : "本机 RVC 训练环境或音色目录尚未就绪，请先补齐后再开始训练。",
        "error",
      );
      return;
    }
    const name = String(document.getElementById("trainingName")?.value ?? ui.trainingName).trim();
    const steps = clamp(asNumber(document.getElementById("trainingSteps")?.value ?? ui.trainingSteps, TRAINING_STEP_DEFAULT), TRAINING_STEP_MIN, TRAINING_STEP_MAX);
    if (!name) {
      toast("请先给新音色起一个名称。", "error");
      return;
    }
    if (!ui.trainingUploadIds.length && !ui.trainingCollectionId) {
      toast("请选择长音频或一组样本。", "error");
      return;
    }
    if (trainingBackend.external) {
      const location = viewState.externalEngine.mode === "remote-https"
        ? "HTTPS 外部引擎"
        : viewState.externalEngine.mode === "local-docker"
          ? "HTTP 外部引擎"
          : "已配置的外部引擎";
      const accepted = await chooseConfirm(
        "确认向外部训练引擎上传样本",
        `这次训练会把 ${ui.trainingUploadIds.length || ui.trainingUploadNames.length || "所选"} 个音频样本发送到${location}，用于“${name}”的训练。完成后只会把校验通过的模型、索引、试听和清单保存回本机音色目录；训练期间不要关闭或修改外部引擎配置。`,
        "确认上传并训练",
      );
      if (!accepted) return;
    }
    await withBusy("training-start", async () => {
      await runAction("start-training", {
        name,
        steps,
        uploadIds: ui.trainingUploadIds,
        collectionId: ui.trainingCollectionId,
        outputDirectory: viewState.paths.voices,
        ...(trainingBackend.external ? { externalUploadConfirmed: true } : {}),
      });
      ui.trainingUploadIds = [];
      ui.trainingCollectionId = "";
      ui.trainingUploadNames = [];
      ui.trainingName = "我的新声音";
      ui.trainingSteps = TRAINING_STEP_DEFAULT;
      ui.draftDirty = false;
      await getState();
      ui.notice = "";
      toast(trainingBackend.external
        ? "外部训练任务已加入队列；上传和远端阶段进度会显示在任务中心。"
        : "训练任务已加入后台队列；可以继续操作其他页面。");
    });
  }

  async function startCoverFromUi(event) {
    event.preventDefault();
    const backend = coverBackendMeta(viewState);
    if (backend.externalUnavailable) {
      toast("外部翻唱引擎不可用；请到首次准备页修复外部引擎，或停用外部引擎后恢复本机引擎。", "error");
      return;
    }
    if (!backend.readyForCover) {
      toast("当前本机翻唱引擎尚未就绪；请先完成本机环境与目录检查。", "error");
      return;
    }
    if (!viewState.onboarding.installed) {
      toast("翻唱环境尚未准备完成，请先到首次准备页检查。", "error");
      return;
    }
    const form = event.currentTarget;
    const data = new FormData(form);
    const songId = String(data.get("songId") ?? "");
    const processing = readProcessing(form);
    const voiceId = String(data.get("voiceId") ?? ui.selectedVoiceId);
    const outputs = {
      full: data.has("outputFull"),
      clip: data.has("outputClip"),
      voice: data.has("outputVoice"),
    };
    if (!songId || !voiceId || !Object.values(outputs).some(Boolean)) {
      toast("请选择原曲、音色，并至少勾选一种成品。", "error");
      return;
    }
    if (!canSeparate(backend)) {
      const combined = await chooseConfirm("不能只换主唱",
        "当前引擎没有可用的主唱／和声分离。继续会把主唱和和声一起用所选音色转换。想保留原和声，请先配置适用的分离模型。",
        "转换整条人声");
      if (!combined) return;
      processing.keepHarmony = false;
    }
    await withBusy("cover-start", async () => {
      await runAction("start-cover", {
        songId,
        voiceId,
        outputs,
        clip: { startSec: asNumber(data.get("clipStartSec") ?? 0), seconds: asNumber(data.get("clipSeconds") ?? 30, 30) },
        voice: { mode: String(data.get("voiceDeliveryMode") ?? "clip"), seconds: asNumber(data.get("voiceSeconds") ?? 30, 30) },
        processing,
      });
      ui.coverDraft = null;
      const live = app.querySelector("[data-cover-form]");
      if (live) live.dataset.discard = "true";
      ui.draftDirty = false;
      await getState();
      ui.notice = "";
      toast("翻唱任务已进入持久队列。完成或失败都会反馈原会话。");
    });
  }

  async function confirmPlayerFile(track) {
    const { result: choices } = await runAction("player-qq-targets", { trackId: track.id });
    if (!choices?.length) throw new Error("请先在 QQ 私聊中点一次歌。");
    if (new Set(choices.map(c => c.label)).size !== choices.length) {
      throw new Error("有多位收件人尾号相同，无法安全区分。请从目标 QQ 私聊点歌。");
    }
    if (ui.currentTrackId !== track.id || confirmDialog.open) return;
    const only = choices.length === 1 ? choices[0] : null;
    const accepted = chooseConfirm("发到 QQ", `将《${track.title}》的 MP3 文件发送给${only ? only.label : "选中的点歌好友"}？`, "发送文件");
    const accept = document.getElementById("confirmAccept");
    const select = document.createElement("select");
    accept.classList.add("qq-confirm");
    if (!only) {
      select.setAttribute("aria-label", "QQ 收件人");
      select.add(new Option("请选择收件人", ""));
      for (const c of choices) select.add(new Option(c.label, c.jobId));
      accept.disabled = true;
      select.addEventListener("change", () => { accept.disabled = !select.value; });
      document.getElementById("confirmMessage").after(select);
    }
    try {
      if (!await accepted) return;
      if (ui.currentTrackId !== track.id) throw new Error("当前歌曲已切换，未发送。请重新选择。");
      const recipientJobId = only?.jobId || select.value;
      if (!recipientJobId) return;
      return runAction("send-player-track", { trackId: track.id, recipientJobId, confirmed: true });
    } finally {
      accept.disabled = false;
      accept.classList.remove("qq-confirm");
      select.remove();
    }
  }

  async function sendCurrentTrack(format, trackId = ui.currentTrackId) {
    if (trackId !== ui.currentTrackId) return;
    const track = viewState.tracks.find((item) => item.id === trackId);
    if (!track) return;
    const manualFile = format === "file" && !viewState.remote;
    if (!track.qqDeliveryAvailable && !manualFile) {
      toast("该作品没有可信的 QQ 来源会话。请从 QQ 私聊里点歌发送。", "error");
      return;
    }
    if (format === "voice" && !(viewState.qq.available && viewState.qq.voice && track.voiceEligible)) {
      toast("当前官方 QQ 插件不能确认发送这首歌的 WAV 语音。", "error");
      return;
    }
    if (format === "file" && !(viewState.qq.available && viewState.qq.file && track.fileEligible)) {
      toast("当前官方 QQ 插件没有可用的音频文件接口。", "error");
      return;
    }
    const deliveries = deliveriesForTrack(track.id);
    if (Object.values(deliveries).some((delivery) => delivery?.status === "uncertain")) {
      toast("已经有 QQ 投递结果未知，请先在 QQ 核对；系统不会自动重发或改用其他格式。", "error");
      return;
    }
    const currentDelivery = deliveries[format];
    if (["pending", "submitting", "sent"].includes(currentDelivery?.status)) {
      toast(currentDelivery?.status === "sent" ? "这项内容已经确认送达，不会重复发送。" : "这项内容正在发送，请等待官方回执。", "error");
      return;
    }
    await withBusy(`send-${format}`, async () => {
      const response = manualFile ? await confirmPlayerFile(track) : await runAction("send-track", { trackId: track.id, format });
      if (!response) return;
      await getState();
      ui.notice = "";
      const receipt = deliveriesForTrack(track.id)[format];
      if (receipt?.status === "sent") toast(`《${track.title}》已发到 QQ。`);
      else if (receipt?.status === "uncertain") toast("发送结果未知，请先在 QQ 核对。", "error");
      else toast(receipt?.error || "尚未确认送达，请检查 QQ 连接和回执。", "error");
    });
  }

  function toolsDirectoryConfigured() {
    return directoryConfigured(viewState, "tools");
  }

  function downloadsDirectoryConfigured() {
    return directoryConfigured(viewState, "downloads");
  }

  function isAbortError(error) {
    return Boolean(
      error &&
      (error.name === "AbortError" ||
        error.code === "ABORT_ERR" ||
        error === "user-cancelled" ||
        error.message === "请求已取消。")
    );
  }

  function focusDirectory(key) {
    const input = document.getElementById(`dir-${key}`);
    if (!input) return;
    const editor = input.closest("details");
    if (editor) editor.open = true;
    input.scrollIntoView({
      behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
      block: "center",
    });
    input.focus({ preventScroll: true });
  }

  function focusToolsDirectory() {
    focusDirectory("tools");
  }

  function focusDownloadsDirectory() {
    focusDirectory("downloads");
  }

  function focusManualComponent(componentId) {
    const drawer = app.querySelector("[data-existing-runtime-paths]");
    if (drawer) drawer.open = true;
    const group = app.querySelector(`[data-runtime-path-form="${CSS.escape(componentId)}"]`);
    const input = group?.querySelector("input");
    if (!input) {
      toast("这个组件没有主机目录字段，请按官方说明准备后重新检查环境。", "error");
      return;
    }
    group.scrollIntoView({
      behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
      block: "center",
    });
    input.focus({ preventScroll: true });
    toast("已展开“使用已经安装好的工具”，请按说明填写主机绝对路径并保存。");
  }

  function cancelRuntimePreparation() {
    const operation = ui.runtimeInstall;
    if (!operation || operation.cancelling) return;
    operation.cancelling = true;
    operation.controller.abort("user-cancelled");
    renderStage({ restoreFocus: true });
  }

  function cancelBuiltinVoiceInstall() {
    const operation = ui.builtinVoiceInstall;
    if (!operation || operation.cancelling) return;
    operation.cancelling = true;
    operation.controller.abort("user-cancelled");
    renderStage({ restoreFocus: true });
  }

  async function installBuiltinVoice() {
    if (!viewState || viewState.remote) {
      toast("内置大肥鱼音色只能在主机本地页面下载并安装。", "error");
      return;
    }
    if (!directoryConfigured(viewState, "voices")) {
      setStage("first");
      focusDirectory("voices");
      toast("请先选择并保存音色模型目录。", "error");
      return;
    }
    if (ui.builtinVoiceInstall) {
      toast("大肥鱼音色正在下载安装，请等待完成或先取消。");
      return;
    }
    const controller = new AbortController();
    const operation = {
      controller,
      startedAt: Date.now(),
      cancelling: false,
    };
    ui.builtinVoiceInstall = operation;
    ui.builtinVoiceOutcome = null;
    ui.notice = "";
    startRuntimeClock();
    renderStage({ restoreFocus: false });
    updateChrome();
    try {
      await runAction("install-builtin-voice", {}, controller.signal);
      if (controller.signal.aborted) {
        ui.builtinVoiceOutcome = {
          kind: "warning",
          message: "已取消页面等待；已完成部分会保留供下次续传，请重新检查音色状态。",
        };
        toast("已取消下载大肥鱼音色。");
        return;
      }
      try {
        await getState();
      } catch (error) {
        ui.builtinVoiceOutcome = {
          kind: "warning",
          message: `安装请求已返回，但刷新音色状态失败（${error?.message || "连接中断"}）。请重新检查环境后再试。`,
        };
        toast("大肥鱼安装请求已返回，但状态刷新失败。", "error");
        return;
      }
      const installed = viewState.voices.find((voice) =>
        voice.id === BUILTIN_DFY_VOICE_ID && voice.status === "ready"
      );
      if (!installed) {
        throw new Error("安装请求已返回，但主机状态尚未显示大肥鱼可用；请重新检查后再试。");
      }
      ui.trainingVoiceMode = "default";
      ui.selectedVoiceId = installed.id;
      ui.builtinVoiceOutcome = {
        kind: "success",
        message: "大肥鱼已下载、通过固定 SHA-256 校验并设为默认，现在可以直接使用。",
      };
      toast("大肥鱼已安装并设为默认。");
    } catch (error) {
      if (controller.signal.aborted || isAbortError(error)) {
        ui.builtinVoiceOutcome = {
          kind: "warning",
          message: "已取消页面等待；已完成部分会保留供下次续传。",
        };
        toast("已取消下载大肥鱼音色。");
      } else {
        ui.builtinVoiceOutcome = {
          kind: "error",
          message: `大肥鱼未安装成功：${error?.message ? String(error.message) : "主机返回了未知错误。现有音色和作品未被改动，可以重试。"}`,
        };
        toast(ui.builtinVoiceOutcome.message, "error");
      }
    } finally {
      if (ui.builtinVoiceInstall?.controller === controller) ui.builtinVoiceInstall = null;
      stopRuntimeClock();
      ui.notice = "";
      renderStage({ restoreFocus: true });
      updateChrome();
    }
  }

  async function detectExternalVoice() {
    if (!viewState || ui.builtinVoiceDetect) return;
    ui.builtinVoiceDetect = true;
    ui.builtinVoiceOutcome = null;
    ui.notice = "";
    renderStage({ restoreFocus: false });
    updateChrome();
    try {
      await runAction("detect-external-voice", {});
      await getState();
      const installed = viewState.voices.find((voice) =>
        voice.id === BUILTIN_DFY_VOICE_ID && voice.status === "ready" && voice.externalMountId
      );
      if (!installed) {
        throw new Error("检测请求已返回，但当前引擎尚未确认挂载声线，请重新检测。");
      }
      ui.trainingVoiceMode = "default";
      const isDefault = viewState.config.defaultVoiceId === installed.id;
      if (isDefault) ui.selectedVoiceId = installed.id;
      ui.builtinVoiceOutcome = {
        kind: "success",
        message: "已从外部引擎检测到大肥鱼声线，模型与索引校验通过。" +
          (isDefault ? "大肥鱼已设为默认声线。" : "已保留原有默认声线。"),
      };
      toast("已检测到外部引擎挂载的大肥鱼声线。");
    } catch (error) {
      ui.builtinVoiceOutcome = {
        kind: "error",
        message: `检测声线失败：${error?.message ? String(error.message) : "主机返回了未知错误。"}`,
      };
      toast(ui.builtinVoiceOutcome.message, "error");
    } finally {
      ui.builtinVoiceDetect = false;
      renderStage({ restoreFocus: true });
      updateChrome();
    }
  }

  async function prepareRuntimeInstall(componentId) {
    if (!viewState || viewState.remote) {
      toast("只能在主机本地页面选择和安装工具。", "error");
      return;
    }
    const component = viewState.components.find((item) => item.id === componentId);
    if (!isManagedRuntimeComponent(component)) {
      toast("这个组件没有受控一键安装包，请按手动说明选择已有目录。", "error");
      return;
    }
    if (!toolsDirectoryConfigured()) {
      focusToolsDirectory();
      toast("请先选择并保存工具安装目录。", "error");
      return;
    }
    if (!downloadsDirectoryConfigured()) {
      focusDownloadsDirectory();
      toast("请先选择并保存原曲保存目录，安装包会先下载到那里。", "error");
      return;
    }
    if (ui.runtimeInstall) {
      toast("已有工具安装操作正在进行，请等待完成或先取消。");
      return;
    }
    const repair = component.status === "ready" || component.status === "error";
    if (repair) {
      const accepted = await chooseConfirm(
        `修复 ${component.name}`,
        `将重新下载清单中的 ${component.install.version ? `固定版本 ${component.install.version}` : "固定版本"}，核对 SHA-256 后替换所选工具目录中的受管副本。请先停止正在使用该工具的任务。`,
        "开始修复",
      );
      if (!accepted) return;
    }
    if (!viewState || viewState.remote || ui.runtimeInstall) return;
    const controller = new AbortController();
    const operation = {
      componentId,
      mode: repair ? "repair" : "install",
      controller,
      startedAt: Date.now(),
      cancelling: false,
    };
    ui.runtimeInstall = operation;
    ui.runtimeOutcome = null;
    ui.notice = "";
    startRuntimeClock();
    renderStage({ restoreFocus: false });
    updateChrome();
    try {
      await runAction("prepare-runtime", {
        components: [componentId],
        directory: viewState.paths.tools,
        downloadDirectory: viewState.paths.downloads,
        mode: repair ? "repair" : "install",
      }, controller.signal);
      if (controller.signal.aborted) {
        ui.runtimeOutcome = {
          kind: "cancelled",
          message: "已取消页面等待；请稍后重新检查环境，确认主机侧是否已经完成当前阶段。",
        };
        toast("已取消页面等待，请稍后确认环境状态。");
        return;
      }
      try {
        await getState();
        pollFingerprint = stateFingerprint(viewState);
      } catch (refreshError) {
        ui.runtimeOutcome = {
          kind: "warning",
          message: `工具安装请求已返回，但环境刷新失败（${refreshError?.message || "连接中断"}）。请保留当前页面并重新检查环境。`,
        };
        toast("安装请求已返回，但环境刷新失败。", "error");
        return;
      }
      const latest = viewState.components.find((item) => item.id === componentId);
      if (latest?.status === "ready") {
        ui.runtimeOutcome = {
          kind: "success",
          message: repair
            ? `${latest.name}已通过修复和启动校验，可以继续使用。`
            : `${latest.name}${latest.version ? ` ${latest.version}` : ""} 已安装并通过启动校验。`,
        };
        toast(`${latest.name}已就绪。`);
      } else {
        ui.runtimeOutcome = {
          kind: "warning",
          message: `${component.name}的安装请求已返回，但最新检查尚未显示就绪。请查看该项说明或再次重新检查环境。`,
        };
        toast("安装请求已完成，但环境仍提示需要处理。");
      }
    } catch (error) {
      if (controller.signal.aborted || isAbortError(error)) {
        ui.runtimeOutcome = {
          kind: "cancelled",
          message: "已取消页面等待；请稍后重新检查环境，确认主机侧是否已经完成当前阶段。",
        };
        toast("已取消等待工具安装。");
      } else {
        ui.runtimeOutcome = {
          kind: "error",
          message: `安装未完成：${error?.message ? String(error.message) : "主机返回了未知错误。保留的可续传文件会在下次重试时继续校验。"}`,
        };
        toast(ui.runtimeOutcome.message, "error");
      }
    } finally {
      stopRuntimeClock();
      if (ui.runtimeInstall?.controller === controller) ui.runtimeInstall = null;
      ui.notice = "";
      renderStage({ restoreFocus: true });
      updateChrome();
    }
  }

  async function prepareMissingRuntimeBatch() {
    if (!viewState || viewState.remote) {
      toast("只能在主机本地页面选择和安装工具。", "error");
      return;
    }
    if (!toolsDirectoryConfigured()) {
      focusToolsDirectory();
      toast("请先选择并保存工具安装目录。", "error");
      return;
    }
    if (!downloadsDirectoryConfigured()) {
      focusDownloadsDirectory();
      toast("请先选择并保存原曲保存目录，安装包会先下载到那里。", "error");
      return;
    }
    const missing = viewState.components.filter((component) => isManagedRuntimeComponent(component) && component.status !== "ready");
    for (const component of missing) {
      await prepareRuntimeInstall(component.id);
      const latest = viewState?.components.find((item) => item.id === component.id);
      if (latest?.status !== "ready") break;
    }
  }

  async function saveRuntimePaths(event) {
    event.preventDefault();
    if (!viewState || viewState.remote) {
      toast("只能在主机本地页面修改工具路径。", "error");
      return;
    }
    if (ui.runtimeInstall) {
      toast("工具安装进行中；完成或取消后再修改已有环境路径。", "error");
      return;
    }
    const form = event.currentTarget;
    const groupId = String(form.dataset.runtimePathForm ?? "");
    const values = {};
    for (const [key, raw] of new FormData(form)) {
      if (!RUNTIME_PATH_KEYS.has(key) || typeof raw !== "string") continue;
      const value = raw.trim();
      if (value) values[key] = value;
    }
    if (!Object.keys(values).length) {
      toast("至少填写一个需要保存的主机绝对路径；留空不会覆盖原值。", "error");
      return;
    }
    await withBusy(`runtime-paths-${groupId}`, async () => {
      await runAction("save-config", { patch: { runtime: values } });
      await getState();
      pollFingerprint = stateFingerprint(viewState);
      ui.notice = "";
      ui.runtimeOutcome = {
        kind: "success",
        message: "已有环境路径已保存，并已重新执行组件检查。",
      };
      toast("已有环境路径已保存并重新检查。");
    });
  }

  async function saveDirectory(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const key = form.dataset.directoryForm;
    const value = String(new FormData(form).get("path") ?? "").trim();
    if (!value) {
      toast("目录不能为空；取消选择不会覆盖原目录。", "error");
      return;
    }
    await withBusy(`dir-${key}`, async () => {
      await runAction("save-config", { patch: { paths: { [key]: value } }, pathKey: key, path: value });
      await getState();
      ui.notice = "";
      toast("目录已由主机校验并保存。");
    });
  }

  function externalEngineFormDraftFromInputs() {
    const protocol = document.getElementById("externalEngineProtocol");
    const host = document.getElementById("externalEngineHost");
    const port = document.getElementById("externalEnginePort");
    return {
      protocol: protocol?.value ?? "",
      host: host?.value ?? "",
      port: port?.value ?? "",
    };
  }

  async function upgradeExternalEngine(event) {
    event.preventDefault();
    if (!viewState || viewState.remote || busy("external-engine")) return;
    const form = event.currentTarget;
    const sourceUrl = form.dataset.sourceUrl;
    const source = splitExternalEngineUrl(sourceUrl);
    if (source?.protocol !== "http" || sourceUrl !== viewState.externalEngine.displayUrl) {
      toast("引擎配置已变化，请刷新后重试。", "error");
      return;
    }
    const data = new FormData(form);
    const target = parseExternalEngineDraft({ protocol: "https", host: source.host, port: String(data.get("port")) });
    if (target.error) {
      toast(target.error, "error");
      return;
    }
    const token = String(data.get("token") ?? "");
    await withBusy("external-engine", async () => {
      await runAction("upgrade-external-engine-https", { sourceUrl, url: target.url, ...(token ? { token } : {}) });
      ui.externalEngineDraft = null;
      ui.builtinVoiceOutcome = null;
      await getState();
      pollFingerprint = stateFingerprint(viewState);
      toast("已迁移到 HTTPS，请在任务中心继续恢复或取消原任务。");
    });
  }

  async function submitExternalEngine(event) {
    event.preventDefault();
    if (!viewState || viewState.remote) return;
    if (viewState.externalEngine.busy || busy("external-engine")) {
      toast("外部任务正在执行，请等待完成或在任务中心取消后再修改外部引擎。", "error");
      return;
    }
    const form = event.currentTarget;
    const data = new FormData(form);
    const draft = externalEngineFormDraftFromInputs();
    const parsed = parseExternalEngineDraft(draft);
    if (parsed.error) {
      toast(parsed.error, "error");
      return;
    }
    ui.externalEngineDraft = draft;
    const token = String(data.get("token") ?? "");
    const payload = {
      url: parsed.url,
      clearToken: Boolean(data.get("clearToken")),
    };
    if (token) payload.token = token;
    if (viewState.externalEngine.busy || busy("external-engine")) {
      toast("外部任务正在执行，请等待完成或在任务中心取消后再修改外部引擎。", "error");
      return;
    }
    await withBusy("external-engine", async () => {
      await runAction("save-external-engine", payload);
      ui.builtinVoiceOutcome = null;
      await getState();
      pollFingerprint = stateFingerprint(viewState);
      // 健康检查失败（例如拒绝访问令牌）时保留已填写的协议、地址与端口，方便直接修正后重试。
      ui.externalEngineDraft = viewState.externalEngine.status === "ready" ? null : draft;
      ui.externalEngineOpen = true;
      ui.localEngineOpen = false;
      ui.notice = "";
      const detail = viewState.externalEngine.detail;
      toast(detail || "外部引擎已保存并启用，检测结果已刷新。");
    });
  }

  async function testExternalEngine() {
    if (!viewState || viewState.remote) return;
    if (viewState.externalEngine.busy || busy("external-engine")) {
      toast("外部任务正在执行，请等待完成或在任务中心取消后再重新检测。", "error");
      return;
    }
    if (!viewState.externalEngine.configured) {
      toast("请先保存外部引擎地址与端口。", "error");
      return;
    }
    await withBusy("external-engine", async () => {
      await runAction("test-external-engine", {});
      await getState();
      pollFingerprint = stateFingerprint(viewState);
      ui.notice = "";
      toast(viewState.externalEngine.detail || "外部引擎检测结果已刷新。");
    });
  }

  async function clearExternalEngine() {
    if (!viewState || viewState.remote) return;
    if (viewState.externalEngine.busy || busy("external-engine")) {
      toast("外部任务正在执行，请等待完成或在任务中心取消后再切换引擎。", "error");
      return;
    }
    if (!viewState.externalEngine.configured && viewState.externalEngine.status === "unconfigured") return;
    await withBusy("external-engine", async () => {
      await runAction("clear-external-engine", {});
      ui.builtinVoiceOutcome = null;
      await getState();
      pollFingerprint = stateFingerprint(viewState);
      ui.externalEngineDraft = null;
      ui.externalEngineOpen = false;
      ui.localEngineOpen = true;
      ui.notice = "";
      toast("已改用本机引擎。");
    });
  }

  async function beginPairLan(event) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const deviceName = String(data.get("deviceName") ?? "").trim();
    const code = String(data.get("code") ?? "").trim();
    if (!deviceName) {
      toast("请填写设备名称。", "error");
      return;
    }
    await withBusy("pair-lan", async () => {
      await runAction("pair-lan", { mode: code ? "pair" : "begin", deviceName, code });
      await getState();
      ui.notice = "";
      toast(code ? "设备配对请求已提交。" : "局域网访问和配对码已准备。");
    });
  }

  function connectAnalyzer() {
    if (!window.AudioContext && !window.webkitAudioContext) return false;
    try {
      if (!audioContext) {
        const Context = window.AudioContext || window.webkitAudioContext;
        audioContext = new Context();
        analyser = audioContext.createAnalyser();
        analyser.fftSize = 128;
        analyser.smoothingTimeConstant = 0.78;
        audioSource = audioContext.createMediaElementSource(audio);
        audioSource.connect(analyser);
        analyser.connect(audioContext.destination);
      }
      if (audioContext.state === "suspended") void audioContext.resume();
      return Boolean(analyser);
    } catch {
      return false;
    }
  }

  function drawSpectrum() {
    cancelAnimationFrame(spectrumFrame);
    const canvas = document.getElementById("spectrumCanvas");
    if (!canvas) return;
    const context = canvas.getContext("2d");
    const ratio = Math.min(2, window.devicePixelRatio || 1);
    const bounds = canvas.getBoundingClientRect();
    if (!bounds.width || !bounds.height) return;
    const width = Math.round(bounds.width * ratio);
    const height = Math.round(bounds.height * ratio);
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    const bars = Math.max(20, Math.min(64, Math.floor(bounds.width / 6)));
    const gap = 2.5;
    const barWidth = Math.max(2, (bounds.width - gap * (bars - 1)) / bars);
    const data = analyser ? new Uint8Array(analyser.frequencyBinCount) : null;
    const gradient = context.createLinearGradient(0, 0, bounds.width, 0);
    gradient.addColorStop(0, "#5b94eb");
    gradient.addColorStop(0.47, "#65f1d8");
    gradient.addColorStop(1, "#87b9ff");
    context.fillStyle = gradient;
    context.clearRect(0, 0, bounds.width, bounds.height);
    if (!audio.paused && !audio.ended && analyser && data) {
      analyser.getByteFrequencyData(data);
      for (let index = 0; index < bars; index += 1) {
        const bin = Math.min(data.length - 1, Math.floor(index * data.length / bars));
        const magnitude = Math.max(0.06, data[bin] / 255);
        const barHeight = Math.max(5, magnitude * (bounds.height - 8));
        fillRoundedRect(context, index * (barWidth + gap), (bounds.height - barHeight) / 2, barWidth, barHeight, 3);
      }
      spectrumFrame = requestAnimationFrame(drawSpectrum);
    } else {
      context.globalAlpha = 0.68;
      for (let index = 0; index < bars; index += 1) {
        const wave = (Math.sin(index * 1.7) + Math.sin(index * 0.57 + 1.2) + 2) / 4;
        const envelope = Math.sin(Math.PI * index / (bars - 1));
        const barHeight = 4 + wave * envelope * bounds.height * 0.78;
        fillRoundedRect(context, index * (barWidth + gap), (bounds.height - barHeight) / 2, barWidth, barHeight, 2);
      }
      context.globalAlpha = 1;
    }
  }

  function fillRoundedRect(context, x, y, width, height, radius) {
    if (typeof context.roundRect === "function") {
      context.beginPath();
      context.roundRect(x, y, width, height, radius);
      context.fill();
      return;
    }
    context.fillRect(x, y, width, height);
  }

  function currentTrack() {
    return viewState?.tracks?.find((track) => track.id === ui.currentTrackId) ?? null;
  }

  function loadTrack(track, autoplay = false) {
    if (!track) return;
    const targetUrl = new URL(track.audioUrl || `${API}/audio?id=${encodeURIComponent(track.id)}`, location.href);
    if (audio.dataset.trackId !== track.id || new URL(audio.src || "about:blank", location.href).pathname !== targetUrl.pathname) {
      pendingLyricSeek = null;
      audio.pause();
      audio.src = targetUrl.href;
      audio.dataset.trackId = track.id;
      audio.load();
    }
    syncPlayerUi();
    if (autoplay) {
      const ready = connectAnalyzer();
      if (!ready) toast("浏览器无法启用实时频谱，音频仍可正常播放。");
      void audio.play().catch(() => {
        syncPlayerUi();
        toast("浏览器阻止了自动播放，请再次点击播放。", "error");
      });
    }
  }

  function syncPlayerUi() {
    const track = currentTrack();
    const playing = Boolean(track && !audio.paused && !audio.ended);
    document.body.dataset.playing = playing ? "true" : "false";
    const playIcon = document.getElementById("playIcon");
    if (playIcon) playIcon.innerHTML = audio.paused ? icon("play") : icon("pause");
    const button = document.querySelector('[data-player-control="play"]');
    if (button) button.setAttribute("aria-label", audio.paused ? "播放" : "暂停");
    const sourceState = document.getElementById("nowSourceState");
    if (sourceState) sourceState.textContent = playing ? "正在播放" : "已暂停";
    const elapsed = document.getElementById("elapsedTime");
    const duration = document.getElementById("durationTime");
    const timeline = document.getElementById("timeline");
    const timelineProgress = document.getElementById("timelineProgress");
    const currentDuration = Number.isFinite(audio.duration) ? audio.duration : track?.durationSec ?? 0;
    if (elapsed) elapsed.textContent = formatTime(audio.currentTime);
    if (duration) duration.textContent = formatTime(currentDuration);
    if (timeline && !timeline.matches(":active")) {
      timeline.max = String(Math.max(1, currentDuration || 1));
      timeline.value = String(clamp(audio.currentTime || 0, 0, Math.max(1, currentDuration || 1)));
    }
    if (timelineProgress) {
      const maximum = Math.max(1, currentDuration || 1);
      timelineProgress.max = maximum;
      timelineProgress.value = clamp(audio.currentTime || 0, 0, maximum);
    }
    const volume = document.getElementById("volume");
    if (volume && document.activeElement !== volume) volume.value = String(audio.volume);
    drawSpectrum();
    lyricPlayer.sync();
  }

  function orderedQueue(queue) {
    if (!ui.shuffle || queue.length < 2) return queue;
    const queueKey = `${ui.activePlaylistId}\u0000${queue.map((track) => track.id).join("\u0000")}`;
    if (
      ui.shuffleOrderKey !== queueKey
      || ui.shuffleOrder.length !== queue.length
      || queue.some((track) => !ui.shuffleOrder.includes(track.id))
    ) {
      const ids = queue.map((track) => track.id);
      for (let index = ids.length - 1; index > 0; index -= 1) {
        const swap = Math.floor(Math.random() * (index + 1));
        [ids[index], ids[swap]] = [ids[swap], ids[index]];
      }
      const currentIndex = ids.indexOf(ui.currentTrackId);
      if (currentIndex > 0) {
        ids.splice(currentIndex, 1);
        ids.unshift(ui.currentTrackId);
      }
      ui.shuffleOrder = ids;
      ui.shuffleOrderKey = queueKey;
    }
    const byId = new Map(queue.map((track) => [track.id, track]));
    return ui.shuffleOrder.map((id) => byId.get(id)).filter(Boolean);
  }

  function resetShuffleOrder() {
    ui.shuffleOrder = [];
    ui.shuffleOrderKey = "";
  }

  function playRelative(direction) {
    const queue = orderedQueue(queueTracks());
    if (!queue.length) return;
    let index = queue.findIndex((track) => track.id === ui.currentTrackId);
    if (index < 0) index = 0;
    const target = index + direction;
    let next;
    if (target < 0 || target >= queue.length) {
      if (ui.repeatMode === "off") return;
      next = queue[(target + queue.length) % queue.length];
    } else {
      next = queue[target];
    }
    if (!next) return;
    ui.currentTrackId = next.id;
    savePlaybackState();
    renderStage({ restoreFocus: false });
    loadTrack(next, true);
  }

  function onAudioEnded() {
    if (ui.repeatMode === "one") {
      audio.currentTime = 0;
      void audio.play();
      return;
    }
    playRelative(1);
  }

  function openJobDialog() {
    renderJobs();
    openDialog(jobsDialog);
  }

  function bindStaticEvents() {
    document.addEventListener("click", async (event) => {
      const target = event.target.closest("button, a");
      if (!target) return;

      if (target.matches("[data-stage-nav]")) {
        event.preventDefault();
        setStage(target.dataset.stageNav);
        return;
      }
      const close = target.closest("[data-close-dialog]");
      if (close) {
        const dialog = document.getElementById(close.dataset.closeDialog);
        if (dialog === voiceImportDialog && ui.voiceImporting) return;
        closeDialog(dialog);
        return;
      }
      if (target.closest("[data-open-jobs]")) {
        openJobDialog();
        return;
      }
      if (target.matches("[data-confirm-value]")) {
        resolveConfirm(target.dataset.confirmValue);
        return;
      }
      const confirmButton = target.closest("[data-confirm-value]");
      if (confirmButton) resolveConfirm(confirmButton.dataset.confirmValue);
    });
    document.addEventListener("cancel", (event) => {
      if (event.target === confirmDialog && confirmResolver) {
        event.preventDefault();
        resolveConfirm("cancel");
        return;
      }
      if (event.target === voiceImportDialog && ui.voiceImporting) event.preventDefault();
    }, true); // Native dialog cancel events do not bubble.
    document.querySelectorAll("dialog").forEach((dialog) => {
      dialog.addEventListener("click", (event) => {
        if (event.target !== dialog || dialog === confirmDialog) return;
        if (dialog === voiceImportDialog && ui.voiceImporting) return;
        closeDialog(dialog);
      });
    });
    document.getElementById("playlistForm").addEventListener("submit", submitPlaylistForm);
    document.getElementById("voiceForm").addEventListener("submit", submitVoiceRename);
    document.getElementById("voiceImportForm").addEventListener("submit", submitVoiceImport);
    voiceImportDialog.querySelectorAll("[data-voice-import-input]").forEach((input) => {
      input.addEventListener("change", () => chooseVoiceImportFile(input));
    });
    document.getElementById("playlistDelete").addEventListener("click", deleteCurrentPlaylist);
    audio.addEventListener("play", syncPlayerUi);
    audio.addEventListener("pause", syncPlayerUi);
    audio.addEventListener("timeupdate", syncPlayerUi);
    audio.addEventListener("seeking", syncPlayerUi);
    audio.addEventListener("seeked", syncPlayerUi);
    audio.addEventListener("loadedmetadata", () => {
      const target = pendingLyricSeek;
      pendingLyricSeek = null;
      if (target && target.id === audio.dataset.trackId && target.id === ui.currentTrackId) {
        audio.currentTime = clamp(target.seconds, 0, Number.isFinite(audio.duration) ? audio.duration : target.seconds);
      }
      syncPlayerUi();
    });
    audio.addEventListener("durationchange", syncPlayerUi);
    audio.addEventListener("ended", onAudioEnded);
    audio.addEventListener("error", () => {
      if (!audio.currentSrc) return;
      toast("当前音频无法播放；文件可能已移动或尚未生成。", "error");
      syncPlayerUi();
    });
    window.addEventListener("resize", () => {
      configureTrainingInputs();
      drawSpectrum();
      lyricPlayer.sync(true);
    });
    window.addEventListener("pagehide", () => {
      stopRuntimeClock();
      ui.runtimeInstall?.controller.abort("page-hidden");
    });
    document.addEventListener("keydown", (event) => {
      if (event.key === " " && stage === "player" && !event.target.closest("input, button, textarea, select, dialog") && !event.repeat) {
        event.preventDefault();
        togglePlay();
      }
    });
  }

  function togglePlay() {
    const track = currentTrack();
    if (!track) return;
    if (audio.dataset.trackId !== track.id) loadTrack(track, false);
    const ready = connectAnalyzer();
    if (!ready) toast("浏览器无法启用实时频谱，音频仍可正常播放。");
    if (audio.paused) void audio.play().catch(() => toast("无法开始播放当前音频。", "error"));
    else audio.pause();
  }

  function syncTrainingStepUi(nextValue = ui.trainingSteps) {
    const steps = clamp(Math.round(asNumber(nextValue, TRAINING_STEP_DEFAULT) / 100) * 100, TRAINING_STEP_MIN, TRAINING_STEP_MAX);
    ui.trainingSteps = steps;
    const input = document.getElementById("trainingSteps");
    if (input) input.value = String(steps);
    const value = app.querySelector("[data-step-value]");
    if (value) value.textContent = String(steps);
    app.querySelectorAll("[data-step-preset]").forEach((button) => {
      button.classList.toggle("active", Number(button.dataset.stepPreset) === steps);
    });
    const estimate = trainingEstimateMinutes(steps);
    const minutes = app.querySelector("[data-estimate-minutes]");
    const note = app.querySelector("[data-estimate-note]");
    if (minutes) minutes.textContent = String(estimate.middle);
    if (note) note.textContent = `${estimate.basis}；范围约 ${estimate.low}–${estimate.high} 分钟，会随训练步数、样本量和显卡变化。`;
  }

  function syncCoverFormUi(form = app.querySelector("[data-cover-form]")) {
    if (!form) return;
    const outputState = {
      Full: Boolean(form.querySelector('input[name="outputFull"]')?.checked),
      Clip: Boolean(form.querySelector('input[name="outputClip"]')?.checked),
      Voice: Boolean(form.querySelector('input[name="outputVoice"]')?.checked),
    };
    for (const [name, checked] of Object.entries(outputState)) {
      const input = form.querySelector(`input[name="output${name}"]`);
      input?.closest(".output-card-a")?.classList.toggle("selected", checked);
    }
    const clipDetail = form.querySelector("[data-clip-detail]");
    const voiceDetail = form.querySelector("[data-voice-detail]");
    if (clipDetail) clipDetail.hidden = !outputState.Clip;
    if (voiceDetail) voiceDetail.hidden = !outputState.Voice;
    const fullVoice = form.elements.voiceDeliveryMode.value === "full";
    form.elements.voiceSeconds.closest(".field").hidden = fullVoice;
    form.elements.voiceSeconds.disabled = fullVoice || !outputState.Voice;
    form.elements.clipStartSec.disabled = form.elements.clipSeconds.disabled = !outputState.Clip;
    const selected = [
      ["outputFull", "整首歌曲 MP3"],
      ["outputClip", "精选片段"],
      ["outputVoice", "QQ 语音条"],
    ].filter(([name]) => form.querySelector(`input[name="${name}"]`)?.checked).map(([, label]) => label);
    const summary = form.querySelector("[data-output-summary]");
    if (summary) {
      summary.innerHTML = selected.length
        ? selected.map((label) => `<span class="output-pill">${icon("check")}${esc(label)}</span>`).join("")
        : `<span class="output-pill empty">尚未选择任何成品</span>`;
    }
  }

  function syncPitchUi(value) {
    const input = document.getElementById("pitch");
    if (!input) return;
    const pitch = clamp(Math.round(asNumber(value, 0)), -12, 12);
    if (Number(input.value) !== pitch) input.value = String(pitch);
    app.querySelectorAll("[data-pitch-quick]").forEach((button) => {
      button.classList.toggle("active", Number(button.dataset.pitchQuick) === pitch);
    });
  }

  function bindStageEvents() {
    bindMusicSite();
    app.querySelector("[data-open-voice-import]")?.addEventListener("click", openVoiceImport);
    app.querySelectorAll("[data-source-tab]").forEach((button) => {
      button.addEventListener("click", () => {
        ui.sourceTab = button.dataset.sourceTab;
        renderStage({ restoreFocus: false });
      });
    });
    app.querySelectorAll("[data-directory-form]").forEach((form) => form.addEventListener("submit", saveDirectory));
    app.querySelectorAll("[data-runtime-path-form]").forEach((form) => form.addEventListener("submit", saveRuntimePaths));
    const existingRuntimePanel = app.querySelector("[data-existing-runtime-paths]");
    existingRuntimePanel?.addEventListener("toggle", () => {
      ui.existingRuntimeOpen = existingRuntimePanel.open;
    });
    app.querySelector("[data-upgrade-https]")?.addEventListener("submit", upgradeExternalEngine);
    app.querySelector("[data-external-engine-form]")?.addEventListener("submit", submitExternalEngine);
    app.querySelectorAll("[data-external-engine-test]").forEach((button) => {
      button.addEventListener("click", () => void testExternalEngine());
    });
    app.querySelectorAll("[data-external-engine-clear]").forEach((button) => {
      button.addEventListener("click", () => void clearExternalEngine());
    });
    const localEnginePanel = app.querySelector("[data-local-engine-panel]");
    const externalEnginePanel = app.querySelector("[data-external-engine-panel]");
    localEnginePanel?.addEventListener("toggle", () => {
      ui.localEngineOpen = localEnginePanel.open;
      if (localEnginePanel.open && externalEnginePanel) {
        ui.externalEngineOpen = false;
        if (externalEnginePanel.open) externalEnginePanel.open = false;
      }
    });
    externalEnginePanel?.addEventListener("toggle", () => {
      ui.externalEngineOpen = externalEnginePanel.open;
      if (externalEnginePanel.open && localEnginePanel) {
        ui.localEngineOpen = false;
        if (localEnginePanel.open) localEnginePanel.open = false;
      }
    });
    const syncExternalEngineDraft = () => {
      ui.externalEngineDraft = externalEngineFormDraftFromInputs();
      syncExternalEngineTransferNote(externalEnginePanel, viewState.externalEngine, ui.externalEngineDraft);
    };
    for (const id of ["externalEngineProtocol", "externalEngineHost", "externalEnginePort"]) {
      const control = document.getElementById(id);
      control?.addEventListener("input", syncExternalEngineDraft);
      control?.addEventListener("change", syncExternalEngineDraft);
    }
    app.querySelectorAll("[data-prepare-runtime]").forEach((button) => {
      button.addEventListener("click", () => {
        if (button.dataset.runtimeMode === "manual") focusManualComponent(button.dataset.prepareRuntime);
        else void prepareRuntimeInstall(button.dataset.prepareRuntime);
      });
    });
    app.querySelector("[data-prepare-runtime-batch]")?.addEventListener("click", () => void prepareMissingRuntimeBatch());
    app.querySelectorAll("[data-cancel-runtime]").forEach((button) => {
      button.addEventListener("click", cancelRuntimePreparation);
    });
    app.querySelectorAll("[data-install-builtin-voice]").forEach((button) => {
      button.addEventListener("click", () => void installBuiltinVoice());
    });
    app.querySelectorAll("[data-detect-external-voice]").forEach((button) => {
      button.addEventListener("click", () => void detectExternalVoice());
    });
    app.querySelectorAll("[data-cancel-builtin-voice]").forEach((button) => {
      button.addEventListener("click", cancelBuiltinVoiceInstall);
    });
    app.querySelectorAll("[data-training-mode]").forEach((button) => {
      button.addEventListener("click", () => {
        ui.trainingVoiceMode = button.dataset.trainingMode === "train" ? "train" : "default";
        if (ui.trainingVoiceMode === "default") {
          const builtin = viewState.voices.find((voice) =>
            voice.id === BUILTIN_DFY_VOICE_ID && voice.status === "ready"
          ) ?? viewState.voices.find((voice) => voiceIsBuiltin(voice) && voice.status === "ready");
          if (builtin) ui.selectedVoiceId = builtin.id;
        }
        renderStage({ restoreFocus: true });
      });
    });
    app.querySelectorAll("[data-first-use-builtin]").forEach((button) => {
      button.addEventListener("click", () => {
        ui.trainingVoiceMode = "default";
        ui.selectedVoiceId = button.dataset.firstUseBuiltin || BUILTIN_DFY_VOICE_ID;
        setStage("create");
      });
    });
    app.querySelectorAll("[data-focus-tools]").forEach((button) => {
      button.addEventListener("click", () => {
        focusToolsDirectory();
        toast("先填写工具安装目录并保存，再返回上方安装或修复。");
      });
    });
    app.querySelectorAll("[data-focus-downloads]").forEach((button) => {
      button.addEventListener("click", () => {
        focusDownloadsDirectory();
        toast("先填写原曲保存目录并保存，再返回上方安装或修复。");
      });
    });
    app.querySelector("[data-pick-training-audio]")?.addEventListener("click", () => {
      ui.trainingSource = "audio";
      configureTrainingInputs();
      trainingAudioInput.click();
    });
    app.querySelector("[data-pick-training-folder]")?.addEventListener("click", () => {
      ui.trainingSource = "folder";
      configureTrainingInputs();
      trainingFolderInput.click();
    });
    app.querySelector("[data-pick-song]")?.addEventListener("click", () => localSongInput.click());
    app.querySelector("[data-original-lrc]")?.addEventListener("click",event=>{
      originalLrcTarget=event.currentTarget.dataset.originalLrc;
      originalLrcInput.click();
    });
    app.querySelector("[data-remove-original-lrc]")?.addEventListener("click",async event=>{
      const id=event.currentTarget.dataset.removeOriginalLrc;
      if (await chooseConfirm("解除原曲歌词绑定","这首原曲及相关成品将不再继承这份歌词；音频、自选和内嵌歌词不受影响。","解除绑定")) await saveOriginalLrc(id,null);
    });
    app.querySelector("[data-pick-song-folder]")?.addEventListener("click", () => {
      configureTrainingInputs();
      localSongFolderInput.click();
    });
    app.querySelectorAll("[data-select-song]").forEach((button) => {
      button.addEventListener("click", () => {
        ui.selectedSongId = button.dataset.selectSong;
        ui.draftDirty = false;
        renderStage({ restoreFocus: false });
      });
    });
    app.querySelector("[data-start-training]")?.addEventListener("click", startTrainingFromUi);
    const trainingName = document.getElementById("trainingName");
    trainingName?.addEventListener("input", () => {
      ui.trainingName = trainingName.value.slice(0, 20);
      ui.draftDirty = true;
    });
    const trainingSteps = document.getElementById("trainingSteps");
    trainingSteps?.addEventListener("input", () => {
      syncTrainingStepUi(trainingSteps.value);
      ui.draftDirty = true;
    });
    if (trainingSteps) syncTrainingStepUi(ui.trainingSteps);
    app.querySelectorAll("[data-step-preset]").forEach((button) => {
      button.addEventListener("click", () => {
        syncTrainingStepUi(button.dataset.stepPreset);
        ui.draftDirty = true;
      });
    });
    app.querySelectorAll("[data-use-voice]").forEach((button) => {
      button.addEventListener("click", () => {
        ui.selectedVoiceId = button.dataset.useVoice;
        setStage("create");
      });
    });
    app.querySelectorAll("[data-default-voice]").forEach((button) => {
      button.addEventListener("click", () => {
        const voiceId = button.dataset.defaultVoice;
        void withBusy("default-voice", async () => {
          await runAction("set-default-voice", { voiceId });
          await getState();
          toast("默认音色已更新。");
        });
      });
    });
    app.querySelectorAll("[data-rename-voice]").forEach((button) => button.addEventListener("click", () => openVoiceRename(button.dataset.renameVoice)));
    app.querySelectorAll("[data-delete-voice]").forEach((button) => button.addEventListener("click", () => void deleteVoice(button.dataset.deleteVoice)));
    app.querySelectorAll("[data-preview-voice]").forEach((button) => {
      button.addEventListener("click", () => {
        const voice = viewState.voices.find((item) => item.id === button.dataset.previewVoice);
        const track = viewState.tracks.find((item) => item.id === voice?.previewTrackId);
        if (!track) return;
        if (audio.dataset.trackId === track.id && !audio.paused) {
          audio.pause();
          return;
        }
        loadTrack(track, true);
      });
    });
    app.querySelectorAll("[data-select-cover-voice]").forEach((button) => {
      button.addEventListener("click", () => {
        ui.selectedVoiceId = button.dataset.selectCoverVoice;
        const select = document.getElementById("coverVoice");
        if (select) select.value = ui.selectedVoiceId;
        const selected = viewState.voices.find(v => v.id === ui.selectedVoiceId);
        const badge = app.querySelector("[data-active-voice]");
        if (badge && selected) badge.textContent = selected.name;
        const submit = app.querySelector(".start-sing[data-cover-ready=true]:enabled");
        if (submit && selected) submit.innerHTML = icon("spark") + esc("用" + selected.name + "开始演唱");
        if (select?.form) syncEffects(select.form);
        app.querySelectorAll("[data-select-cover-voice]").forEach((item) => {
          const active = item.dataset.selectCoverVoice === ui.selectedVoiceId;
          item.classList.toggle("active", active);
          item.setAttribute("aria-pressed", String(active));
          item.querySelector(".voice-choice-state").innerHTML = icon(active ? "check" : "info") + (active ? "已选" : "可用");
        });
        ui.draftDirty = true;
      });
    });
    const pitchInput = document.getElementById("pitch");
    app.querySelectorAll("[data-pitch-step]").forEach((button) => {
      button.addEventListener("click", () => {
        syncPitchUi(asNumber(pitchInput?.value, 0) + asNumber(button.dataset.pitchStep, 0));
        ui.draftDirty = true;
      });
    });
    app.querySelectorAll("[data-pitch-quick]").forEach((button) => {
      button.addEventListener("click", () => {
        syncPitchUi(button.dataset.pitchQuick);
        ui.draftDirty = true;
      });
    });
    pitchInput?.addEventListener("input", () => syncPitchUi(pitchInput.value));
    pitchInput?.addEventListener("change", () => syncPitchUi(pitchInput.value));
    const coverForm = app.querySelector("[data-cover-form]");
    if (coverForm) {
      initEffects(coverForm);
      if (pitchInput) syncPitchUi(pitchInput.value);
      coverForm.addEventListener("submit", startCoverFromUi);
      coverForm.addEventListener("input", () => { ui.draftDirty = true; });
      coverForm.addEventListener("change", () => {
        ui.draftDirty = true;
        const voiceSelect = document.getElementById("coverVoice");
        if (voiceSelect?.value) ui.selectedVoiceId = voiceSelect.value;
        syncCoverFormUi(coverForm);
      });
      syncCoverFormUi(coverForm);
    }

    app.querySelectorAll("[data-play-track]").forEach((button) => {
      button.addEventListener("click", () => {
        const track = viewState.tracks.find((item) => item.id === button.dataset.playTrack);
        if (!track) return;
        ui.currentTrackId = track.id;
        savePlaybackState();
        renderStage({ restoreFocus: false });
        loadTrack(track, true);
      });
    });
    app.querySelectorAll("[data-select-playlist]").forEach((button) => {
      button.addEventListener("click", () => {
        ui.activePlaylistId = button.dataset.selectPlaylist;
        const queue = queueTracks();
        if (!queue.some((track) => track.id === ui.currentTrackId)) {
          audio.pause();
          ui.currentTrackId = queue[0]?.id ?? "";
        }
        savePlaybackState();
        renderStage({ restoreFocus: false });
        const track = currentTrack();
        if (track) loadTrack(track, false);
        drawSpectrum();
      });
    });
    app.querySelectorAll("[data-new-playlist]").forEach((button) => button.addEventListener("click", () => openPlaylistEditor("create")));
    app.querySelectorAll("[data-edit-playlist]").forEach((button) => button.addEventListener("click", () => openPlaylistEditor("edit", button.dataset.editPlaylist)));
    app.querySelectorAll("[data-track-playlists]").forEach((button) => button.addEventListener("click", () => openPlaylistEditor("quick", "", button.dataset.trackPlaylists)));
    app.querySelectorAll("[data-delete-track]").forEach((button) => button.addEventListener("click", () => void deleteTrack(button.dataset.deleteTrack)));
    app.querySelector("[data-toggle-queue]")?.addEventListener("click", () => {
      ui.queueCollapsed = !ui.queueCollapsed;
      safeStorage("whale-song:queue-collapsed", ui.queueCollapsed ? "1" : "0");
      renderStage({ restoreFocus: false });
      app.querySelector("[data-toggle-queue]")?.focus({ preventScroll: true });
    });
    const queueSearchInput = app.querySelector("[data-queue-search]");
    queueSearchInput?.addEventListener("input", () => {
      ui.queueSearch = queueSearchInput.value.slice(0, 80);
      applyQueueFilter();
    });
    app.querySelectorAll("[data-clear-queue-search]").forEach((button) => {
      button.addEventListener("click", () => {
        ui.queueSearch = "";
        const input = app.querySelector("[data-queue-search]");
        if (input) {
          input.value = "";
          input.focus({ preventScroll: true });
        }
        applyQueueFilter();
      });
    });
    if (stage === "player") applyQueueFilter();
    app.querySelectorAll("[data-player-control]").forEach((button) => {
      button.addEventListener("click", () => {
        const control = button.dataset.playerControl;
        if (control === "play") togglePlay();
        else if (control === "prev") playRelative(-1);
        else if (control === "next") playRelative(1);
        else if (control === "shuffle") {
          ui.shuffle = !ui.shuffle;
          resetShuffleOrder();
          savePlaybackState();
          button.classList.toggle("active", ui.shuffle);
          button.setAttribute("aria-pressed", String(ui.shuffle));
          button.title = ui.shuffle ? "关闭随机播放，切回顺序播放" : "开启随机播放";
          app.querySelector(".shuffle-label b").textContent = ui.shuffle ? "开" : "关";
          const mode = app.querySelector(".library-mode");
          if (mode) mode.textContent = `${queueTracks().length} 首 · ${ui.shuffle ? "随机播放" : "顺序播放"}`;
        } else if (control === "repeat") {
          ui.repeatMode = ui.repeatMode === "list" ? "one" : ui.repeatMode === "one" ? "off" : "list";
          savePlaybackState();
          renderStage({ restoreFocus: false });
          syncPlayerUi();
        }
      });
    });
    const timeline = document.getElementById("timeline");
    timeline?.addEventListener("input", () => {
      audio.currentTime = clamp(asNumber(timeline.value), 0, Number.isFinite(audio.duration) ? audio.duration : asNumber(timeline.max, 1));
      const timelineProgress = document.getElementById("timelineProgress");
      if (timelineProgress) timelineProgress.value = clamp(audio.currentTime, 0, asNumber(audio.duration, asNumber(timeline.max, 1)));
      syncPlayerUi();
    });
    const volume = document.getElementById("volume");
    volume?.addEventListener("input", () => {
      audio.volume = clamp(asNumber(volume.value, 0.8), 0, 1);
    });
    app.querySelectorAll("[data-send-track]").forEach((button) => button.addEventListener("click", () => void sendCurrentTrack(button.dataset.sendTrack, button.dataset.trackRef)));
    app.querySelectorAll("[data-action='refresh-state']").forEach((button) => {
      button.addEventListener("click", () => void withBusy("refresh", async () => {
        if (!(await refreshState())) return;
        toast("状态已刷新。");
      }));
    });
  }

  function bindGlobalActionEvents() {
    document.getElementById("jobsContent").addEventListener("click", async (event) => {
      const cancel = event.target.closest("[data-cancel-job]");
      if (cancel) {
        const cancelMode = cancel.dataset.cancelUncertain;
        const uncertainSubmission = cancelMode === "external-submission";
        const knownRemote = cancelMode === "external-known";
        const accepted = uncertainSubmission
          ? await chooseConfirm(
              "放弃无法确认的外部提交",
              "插件没有取得远端任务 ID，无法代为查询或取消。远端服务可能仍在处理；放弃后仍不会自动重发，但你可以重新配置或再次提交。",
              "明确放弃",
            )
          : knownRemote
            ? await chooseConfirm(
                "取消外部引擎任务",
                "插件会沿用已保存的远端任务编号请求取消。取消确认前仍保持任务占用，不会重复提交；如果暂时断网，可回到这里重试取消。",
                cancel.textContent.trim() || "取消远端任务",
              )
            : await chooseConfirm(
                "取消任务",
                "确定取消后台任务吗？已经完成的作品会保留，未发布文件会被清理。",
                "取消任务",
              );
        if (!accepted) return;
        const task = viewState.jobs.find((item) => item.id === cancel.dataset.cancelJob);
        const cancelAction = ["training", "automatic_training"].includes(String(task?.type ?? "").toLowerCase())
          ? "cancel-training"
          : "cancel-job";
        await withBusy("cancel-job", async () => {
          await runAction(cancelAction, { jobId: cancel.dataset.cancelJob });
          await getState();
          renderJobs();
          toast(
            uncertainSubmission
              ? "已放弃无法确认的外部提交，并解除外部引擎配置占用。"
              : knownRemote
                ? "已提交远端取消请求，正在等待外部引擎确认。"
                : "取消请求已提交。",
          );
        });
        return;
      }
      const resume = event.target.closest("[data-resume-job]");
      if (resume) {
        const task = viewState.jobs.find((item) => item.id === resume.dataset.resumeJob);
        const trainingResume = String(task?.type ?? "").toLowerCase() === "training"
          && task?.backend === "external";
        const accepted = await chooseConfirm(
          trainingResume ? "继续恢复外部训练" : "继续恢复外部任务",
          trainingResume
            ? "插件会沿用已经保存的远端训练编号继续查询、下载并校验模型、索引和试听，不会再次上传样本或创建新的训练提交。"
            : "插件会沿用已经保存的远端任务编号继续查询、下载并校验成品，不会创建新的提交任务。",
          "继续恢复",
        );
        if (!accepted) return;
        await withBusy("resume-job", async () => {
          if (trainingResume) {
            await runAction("resume-training", { jobId: resume.dataset.resumeJob });
          } else {
            await runAction("resume-job", { jobId: resume.dataset.resumeJob });
          }
          await getState();
          renderJobs();
          toast(trainingResume
            ? "已继续查询原外部训练任务，不会再次上传样本或重复提交。"
            : "已继续查询原外部任务，不会重复提交。");
        });
        return;
      }
      const retry = event.target.closest("[data-retry-delivery]");
      if (retry) {
        const accepted = await chooseConfirm("重新提交发送", "只有明确“尚未发送”的回执才允许重新提交。系统会沿用原本的动作并重新核对，结果未知时不会重发。", "继续");
        if (!accepted) return;
        await withBusy("retry-delivery", async () => {
          await runAction("retry-delivery", {
            jobId: retry.dataset.retryDelivery,
            ...(retry.dataset.retryDeliveryFormat ? { format: retry.dataset.retryDeliveryFormat } : {}),
          });
          await getState();
          renderJobs();
          toast("重新核对任务已提交。");
        }, false);
      }
    });
  }

  async function init() {
    configureTrainingInputs();
    bindStaticEvents();
    bindGlobalActionEvents();
    trainingAudioInput.addEventListener("change", async () => {
      const file = trainingAudioInput.files?.[0];
      if (file) await uploadTrainingFiles([file], false);
      trainingAudioInput.value = "";
    });
    trainingFolderInput.addEventListener("change", async () => {
      const files = trainingFolderInput.files;
      if (files?.length) await uploadTrainingFiles(files, !matchMedia("(max-width:760px)").matches);
      trainingFolderInput.value = "";
    });
    localSongInput.addEventListener("change", async () => {
      const files = Array.from(localSongInput.files ?? []);
      if (files.length) await importLocalSongFiles(files, false);
      localSongInput.value = "";
    });
    originalLrcInput.addEventListener("change",async()=>{
      const file=originalLrcInput.files?.[0], id=originalLrcTarget;
      originalLrcInput.value="";
      originalLrcTarget=null;
      if (file && id) await saveOriginalLrc(id,file);
    });
    localSongFolderInput.addEventListener("change", async () => {
      const files = localSongFolderInput.files;
      if (files?.length) await importLocalSongFiles(files, !matchMedia("(max-width:760px)").matches);
      localSongFolderInput.value = "";
    });
    try {
      await getState();
      pollFingerprint = stateFingerprint(viewState);
      configureTrainingInputs();
      renderStage({ restoreFocus: false });
      schedulePoll();
      if (viewState.onboarding?.needsRepair && viewState.onboarding?.message) ui.notice = String(viewState.onboarding.message);
      updateChrome();
    } catch (error) {
      const status = error?.status ? `（HTTP ${error.status}）` : "";
      app.innerHTML = `<section class="loading-shell"><span class="loading-mark">${icon("alert")}</span><h1>暂时打不开工作区</h1><p>${esc(error.message)}${esc(status)}</p><div class="button-row"><button class="button primary" type="button" data-retry-init>重新连接</button></div></section>`;
      app.querySelector("[data-retry-init]")?.addEventListener("click", init);
      ui.notice = error.message;
      updateChrome();
    }
  }

  void init();
})();
