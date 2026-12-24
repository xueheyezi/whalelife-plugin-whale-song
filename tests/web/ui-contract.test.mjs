import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { WhaleSongWeb } from "../../src/web/server.ts";

const root = resolve(import.meta.dirname, "../..");
const ART_ASSETS = [
  { name: "dfy-wave.png", bytes: 65_087, edge: 176, sha256: "2dc2e148961692b649079e7c9086976044ed4b66a02d77fcd2ac4e117b266898" },
  { name: "dfy-hug.png", bytes: 294_504, edge: 418, sha256: "d672874d9d8137f4d4790e433c741972879cf8bfd3b1c3bd88f27b679b186254" },
  { name: "dfy-listen.png", bytes: 65_787, edge: 176, sha256: "4473f39b2e4f336ff7f2fbfa4cd338452ad7f56f9bc28217d8470400e94f6834" },
  { name: "dfy-heart.png", bytes: 67_074, edge: 176, sha256: "44502376f6906dc54214e918e1a0721df1361d1ae0ff4502fb4498392ebc5e9a" },
  { name: "dfy-guide.png", bytes: 299_729, edge: 418, sha256: "36f8193da8ce35ac724e80f1c653cf4fb4c99e0df2c9c54819c770ac9618e755" },
  { name: "dfy-ready.png", bytes: 66_982, edge: 176, sha256: "551c9607336ef9454688dfbb493e1feb1485f6eb331357e426f97b4062b4b049" },
  { name: "dfy-vinyl.png", bytes: 68_685, edge: 176, sha256: "07c2f891a002d30483be44769f873af6acb51beee496b69f309793e83b3c5126" },
  { name: "dfy-sing.png", bytes: 312_771, edge: 418, sha256: "d174a8d5e4ae4ef95e803a172750dbfeba56470b4cd9dfb1e66da1a0a62ebab1" },
  { name: "dfy-humming.png", bytes: 69_912, edge: 176, sha256: "f08812f69b7e986d424a75ed3e700c8485cc8fd4f47b21ba77bca7e0bcbb873e" },
  { name: "dfy-library.png", bytes: 277_976, edge: 418, sha256: "8ad360d20cfe1734f11319dc15bd420df1af084680ad68ef60cc381e5190df31" },
  { name: "dfy-conduct.png", bytes: 302_360, edge: 418, sha256: "835d14d47d24f1a845c55fc3b0a3f8246ede8ac7e8493e08b153957543307c9c" },
  { name: "dfy-icon.png", bytes: 18_252, edge: 96, sha256: "c3fad8b3ab70628619cd8c7bc03ae311a58edd986ce57a66af0ccb09329c619f" },
  { name: "dfy-trumpet.png", bytes: 323_461, edge: 418, sha256: "148026925e0cf4cf4641bf3ba691c40831a6e69f91a6350772a291f9166da399" },
];
const artAssets = new Map(await Promise.all(
  ART_ASSETS.map(async (asset) => [
    asset.name,
    { ...asset, data: await readFile(resolve(root, "web/assets", asset.name)) },
  ]),
));
const [
  html,
  css,
  js,
  avatarPng,
  transparentPng,
  upstreamLicense,
  thirdPartyNotices,
  readme,
] = await Promise.all([
  readFile(resolve(root, "web/index.html"), "utf8"),
  readFile(resolve(root, "web/styles.css"), "utf8"),
  readFile(resolve(root, "web/app.js"), "utf8"),
  readFile(resolve(root, "web/assets/dafeiyu-chibi-avatar.png")),
  readFile(resolve(root, "web/assets/dafeiyu-chibi-transparent.png")),
  readFile(resolve(root, "web/assets/UPSTREAM-LICENSE.txt"), "utf8"),
  readFile(resolve(root, "THIRD_PARTY_NOTICES.md"), "utf8"),
  readFile(resolve(root, "README.md"), "utf8"),
]);

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

test("page is a same-origin, script-safe application shell", () => {
  assert.match(html, /<html lang="zh-CN">/);
  assert.match(html, /name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"/);
  assert.match(html, /href="\/plugins\/whale-song\/styles\.css"/);
  assert.match(html, /src="\/plugins\/whale-song\/app\.js" defer/);
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i);
  assert.doesNotMatch(html + css + js, /\bon(?:click|change|load|error|submit)\s*=/i);
  assert.doesNotMatch(js, /\beval\s*\(|new Function\s*\(|document\.write\s*\(/);
  assert.doesNotMatch(js, /insertAdjacentHTML|outerHTML\s*=/);
});

test("confirmed four-stage journey exists on desktop and mobile", () => {
  for (const label of ["首次准备", "音色库", "创作室", "成品播放器"]) {
    assert.match(html, new RegExp(label));
  }
  assert.match(html, /class="mobile-nav"/);
  assert.match(html, /data-stage-nav="first"[\s\S]*data-stage-nav="voices"[\s\S]*data-stage-nav="create"[\s\S]*data-stage-nav="player"/);
  assert.match(css, /@media \(max-width:\s*760px\)/);
  assert.match(css, /env\(safe-area-inset-bottom\)/);
  assert.match(css, /\.mobile-nav\s*\{[\s\S]*position:\s*fixed/);
  assert.match(css, /min-height:\s*44px/);
});

test("first-run preparation keeps environment first and offers a one-click Dafeiyu install", () => {
  assert.doesNotMatch(css, /\.first-voice-card\s*\{[^}]*order\s*:\s*-1/);
  assert.match(js, /<article class="first-card first-env-card">[\s\S]*<span class="card-index">1<\/span>/);
  assert.match(js, /<article class="first-card first-voice-card"[\s\S]*<span class="card-index">2<\/span>/);
  assert.match(js, /const builtinVoice = state\.voices\.find\(\(voice\) => voice\.id === BUILTIN_DFY_VOICE_ID\)/);
  assert.match(js, /<strong>大肥鱼<\/strong>/);
  assert.doesNotMatch(js, /const defaultVoice = state\.voices\.find/);
  assert.match(js, /data-builtin-voice-state="\$\{builtinReady \? "ready" : "missing"\}"/);
  assert.match(js, /data-install-builtin-voice/);
  assert.match(js, /一键下载并安装/);
  assert.match(js, /在线音乐库/);
  assert.match(js, /已保存手动原站/);
  assert.match(js, /音乐网站已保存，可以在此页搜歌/);
  assert.match(js, /音频和同步歌词已保存/);
  assert.match(js, /data-music-use-imported/);
  assert.doesNotMatch(js, /ui\.selectedSongId = selected\.id;\s*ui\.sourceTab = "file"/);
  assert.match(js, /约 158\.7 MiB 的模型与索引将从作者固定来源下载/);
  assert.match(js, /逐项核对大小与 SHA-256 后才会启用/);
  assert.match(js, /查看作者来源/);
  assert.match(js, /data-first-use-builtin="\$\{BUILTIN_DFY_VOICE_ID\}"[\s\S]*直接使用/);
  assert.match(js, /async function installBuiltinVoice\(\)/);
  assert.match(js, /await runAction\("install-builtin-voice", \{\}, controller\.signal\)/);
  assert.match(js, /controller\.abort\("user-cancelled"\)/);
  assert.match(js, /data-builtin-install-operation/);
  assert.match(js, /data-builtin-install-outcome="\$\{esc\(outcome\.kind\)\}"/);
  assert.match(js, /state\.remote \? "仅主机可安装"/);
  assert.match(js, /data-install-builtin-voice[\s\S]*state\.remote \|\| builtinInstalling \? "disabled" : ""/);
  assert.match(js, /ui\.selectedVoiceId = button\.dataset\.firstUseBuiltin \|\| BUILTIN_DFY_VOICE_ID/);
});

test("finished library supports persistent collapsing and queue-only search", () => {
  assert.match(js, /queueCollapsed:\s*false/);
  assert.match(js, /savedQueueCollapsed === "1"/);
  assert.match(js, /queueSearch:\s*""/);
  assert.match(js, /function queueTrackSearchText/);
  assert.match(js, /function applyQueueFilter/);
  assert.match(js, /data-toggle-queue/);
  assert.match(js, /data-queue-collapsed-summary/);
  assert.match(js, /data-queue-search/);
  assert.match(js, /data-queue-search-text/);
  assert.match(js, /data-queue-search-empty/);
  assert.match(js, /whale-song:queue-collapsed/);
  assert.match(js, /\[track\?\.title, track\?\.artist, track\?\.voiceName\]/);
  assert.match(css, /\.player-panel\.library \.queue-search\s*\{/);
  assert.match(css, /\.player-panel\.library \.queue-collapsed-summary\s*\{/);
  assert.match(css, /\.player-panel\.library \.library-toggle\s*\{/);
});

test("environment symbols match the actual tools and are centered", () => {
  for (const id of ["i-cpu", "i-code", "i-audio-lines", "i-voice-pulse", "i-split", "i-chat"]) {
    assert.match(html, new RegExp(`<symbol id="${id}"`));
  }
  assert.match(js, /\["gpu", "NVIDIA 显卡",[^\n]*"cpu"/);
  assert.match(js, /\["python", "Python 运行环境",[^\n]*"code"/);
  assert.match(js, /\["ffmpeg", "FFmpeg 音频工具",[^\n]*"audio-lines"/);
  assert.match(js, /\["rvc", "RVC 转换引擎",[^\n]*"voice-pulse"/);
  assert.match(js, /\["msst", "MSST 人声分离",[^\n]*"split"/);
  assert.match(js, /\["qq", "官方 QQ 插件",[^\n]*"chat"/);
  assert.match(css, /\.env-icon\s*\{[^}]*display:\s*grid;[^}]*place-items:\s*center;[^}]*line-height:\s*0;/s);
  assert.match(css, /\.env-icon \.icon\s*\{[^}]*margin:\s*auto;/s);
});

test("four directory destinations are separate and never guessed as browser paths", () => {
  for (const key of ["tools", "downloads", "exports", "voices"]) {
    assert.match(css + js, new RegExp(key));
  }
  assert.match(js, /工具安装目录/);
  assert.match(js, /原曲保存目录/);
  assert.match(js, /成品导出目录/);
  assert.match(js, /音色模型目录/);
  assert.match(js, /directoryForm\("voices"/);
  assert.match(js, /function directoryConfigured/);
  assert.match(js, /voices: firstNonEmptyString\(/);
  assert.match(js, /data-directory-form/);
  assert.match(js, /runAction\("save-config".*\[key\]: value/);
  assert.match(js, /手机或局域网会话不能查看、修改主机的绝对目录/);
});

test("training audio and folder semantics cannot regress on desktop or mobile", () => {
  assert.match(html, /<input id="localSongFolderInput"[^>]*multiple>/);
  assert.match(js, /localSongFolderInput\.setAttribute\("webkitdirectory", ""\)/);
  assert.match(js, /localSongFolderInput\.removeAttribute\("webkitdirectory"\)/);
  assert.match(js, /data-pick-song-folder/);
  assert.match(js, /一次选择多个音频/);
  assert.match(html, /<input id="trainingAudioInput" type="file" class="visually-hidden">/);
  assert.doesNotMatch(html, /trainingAudioInput[^>]*accept=/);
  assert.match(html, /<input id="trainingFolderInput" type="file" class="visually-hidden" multiple>/);
  assert.match(js, /trainingAudioInput\.removeAttribute\("accept"\)/);
  assert.match(js, /matchMedia\("\(max-width:760px\)"\)\.matches/);
  assert.match(js, /trainingFolderInput\.removeAttribute\("webkitdirectory"\)/);
  assert.match(js, /trainingFolderInput\.setAttribute\("webkitdirectory", ""\)/);
  assert.match(js, /file\.webkitRelativePath/);
  assert.match(js, /没有找到受支持的音频文件/);
  assert.match(js, /api\/upload|API\}\/upload/);
  assert.match(js, /"x-whale-song-csrf": csrfToken/);
  assert.match(js, /const voicesConfigured = directoryConfigured\(state, "voices"\)/);
  assert.match(js, /const rvcTrainingReady = rvcReady && rvc\.trainingReady !== false/);
  assert.match(js, /const trainingRouteReady = trainingBackend\.external \? externalTrainingReady : rvcTrainingReady/);
  assert.match(js, /const canStartTraining = trainingRouteReady && voicesConfigured && uploadReady && !ui\.trainingUploading && activeTrainingJobs\.length === 0/);
  assert.doesNotMatch(js, /canStartTraining\s*=.*onboarding\.installed/);
  assert.match(js, /const localTrainingReady = rvc\?\.status === "ready"[\s\S]*directoryConfigured\(viewState, "voices"\)/);
  assert.match(js, /RVC 推理入口已就绪；请补齐 RVC 训练脚本与预训练资源/);
  assert.match(js, /外部 URL 只声明了翻唱能力；声音训练继续使用本机 RVC/);
  assert.match(js, /externalUploadConfirmed: true/);
  assert.match(js, /outputDirectory: viewState\.paths\.voices/);
  assert.match(js, /首次训练会使用即将保存的默认音色目录；当前尚未得到主机可写路径/);
});

test("voice library supports multiple named voices and safe fallback behavior", () => {
  assert.doesNotMatch(js, /voices\.unshift\(\{/);
  assert.match(js, /\.filter\(\(voice\) => !voiceIsSource\(voice\)\)/);
  assert.match(js, /kind === "builtin-rvc"[\s\S]*?"大肥鱼"/);
  assert.match(js, /const fallbackVoice = readyVoices\.find\(\(voice\) => voiceIsBuiltin\(voice\)\)/);
  assert.match(js, /data-use-voice/);
  assert.match(js, /data-default-voice/);
  assert.match(js, /data-rename-voice/);
  assert.match(js, /data-delete-voice/);
  assert.match(js, /runAction\("set-default-voice"/);
  assert.match(js, /runAction\("rename-voice"/);
  assert.match(js, /runAction\("delete-voice"/);
  assert.match(js, /const result = response\.result \?\? response/);
  assert.match(js, /result\?\.filesRemoved === false/);
  assert.match(js, /音色记录已删除，但部分受管文件未能清理；请检查音色模型目录/);
  assert.match(js, /历史作品会保留当时的音色名称/);
});

test("voice library can import existing RVC models and renders built-in provenance", () => {
  assert.match(html, /id="voiceImportDialog"/);
  assert.match(html, /id="voiceImportModel"[^>]*type="file"[^>]*accept="\.pth/);
  assert.match(html, /id="voiceImportIndex"[^>]*type="file"[^>]*accept="\.index/);
  assert.match(html, /安全读取模型结构与音色索引，不执行模型代码/);
  assert.match(html, /复制到受管目录，原模型文件保持不动/);
  assert.match(js, /data-open-voice-import/);
  assert.match(js, /function openVoiceImport\(\)/);
  assert.match(js, /uploadFile\(modelFile, "voice-model", batch, modelFile\.name/);
  assert.match(js, /uploadFile\(indexFile, "voice-index", batch, indexFile\.name/);
  assert.match(js, /runAction\("import-voice", \{[\s\S]*name,[\s\S]*modelUploadId,[\s\S]*indexUploadId/);
  assert.match(js, /\.\.\.\(indexUploadId \? \{ indexUploadId \} : \{\}\)/);
  assert.match(js, /response\.result \?\? response\.voice \?\? response/);
  assert.match(js, /已选中；提交后才会传到主机临时目录/);
  assert.doesNotMatch(js, /保存前不会离开当前设备/);
  assert.match(js, /updateVoiceImportProgress\(null, "主机正在安全校验音色…"/);
  assert.match(js, /if \(indeterminate\) bar\.removeAttribute\("value"\)/);
  assert.match(js, /正在上传音色模型/);
  assert.match(js, /正在上传音色索引/);
  assert.match(html, /aria-label="音色导入进度"/);
  assert.match(js, /voice\.origin === "imported"/);
  assert.match(js, /voiceIsBuiltin\(voice\)/);
  assert.match(js, /epochCount: asNumber\(item\.epochCount\)/);
  assert.match(js, /voice\.epochCount[\s\S]*epoch/);
  assert.match(js, /:\s*voice\.stepCount[\s\S]*步/);
  assert.match(js, /data-voice-origin="\$\{esc\(voice\.origin\)\}"/);
  assert.match(js, /data-voice-attribution/);
  assert.match(js, /voice\.author/);
  assert.match(js, /voice\.sourceUrl/);
  assert.match(js, /voice\.licenseUrl/);
  assert.match(js, /const manageable = voiceIsCustom\(voice\)/);
  assert.match(js, /内置 RVC/);
  assert.match(js, /本机导入/);
  assert.match(css, /\.voices-import\s*\{/);
  assert.match(css, /\.voice-import-dialog\s*\{/);
  assert.match(css, /\.voice-import-checks\s*\{[^}]*grid-template-columns:\s*1fr/s);
});

test("training steps expose the confirmed default, range and presets", () => {
  assert.match(js, /const TRAINING_STEP_MIN = 500/);
  assert.match(js, /const TRAINING_STEP_MAX = 5000/);
  assert.match(js, /const TRAINING_STEP_DEFAULT = 1800/);
  assert.match(js, /\[1000, "快速"\]/);
  assert.match(js, /\[1800, "推荐"\]/);
  assert.match(js, /\[3000, "细致"\]/);
  assert.match(js, /\[5000, "高质量"\]/);
  assert.match(js, /id="trainingSteps"[^>]*min="\$\{TRAINING_STEP_MIN\}"[^>]*max="\$\{TRAINING_STEP_MAX\}"[^>]*step="100"[^>]*value="\$\{esc\(ui\.trainingSteps\)\}"/);
  assert.match(js, /data-step-preset="\$\{value\}"[^>]*>\$\{label\} · \$\{value\}/);
  assert.match(js, /data-training-estimate/);
  assert.match(js, /预计约 <span data-estimate-minutes>/);
});

test("cover studio keeps local inputs and adds an explicitly configured source without a baked-in site address", () => {
  assert.doesNotMatch(js, /search-jbsou|data-import-search|data-site-search-form|https?:\/\/(?:www\.)?(?:jbsou\.cn|gequhai\.com)/i);
  assert.match(js, /ui\.musicDraft \?\? site\.url \?\? ""/);
  assert.match(js, /site\.credentialReady === true/);
  assert.match(js, /name="apiKey" type="password"/);
  assert.doesNotMatch(js, /data-site-launch/);
  assert.match(js, /name="provider"/);
  assert.match(js, /data-pick-song-folder/);
  assert.match(js, /runAction\("import-local-song"/);
  assert.match(js, /data-music-config/);
  assert.match(js, /runAction\("search-music-site"/);
  assert.match(js, /runAction\("import-music-site"/);
});

test("generic documented API is separate from ordinary websites and keeps explicit authorization", () => {
  assert.match(js,/data-music-mode="json-api"/);
  assert.match(js,/data-backup-mode="json-api"/);
  assert.match(js,/name="apiProfile"/);
  assert.match(js,/documentationUrl:""/);
  assert.match(js,/apiAuthorityConfirmed:true/);
  assert.match(js,/name="apiAuthorized"/);
  assert.match(js,/name="artist" type="search"/);
  assert.match(js,/\["library","json-api"\]\.includes/);
  assert.match(js,/validateMusicApiDraft/);
});
test("ordinary websites expose search providers, lyric consent and legacy manual migration", async () => {
  assert.match(js, /data-music-mode="website"[^>]*><span>普通网站<\/span><span class="mode-qualifier">.*?自动搜索<\/span>/);
  assert.match(js, /data-backup-mode="website"[^>]*><span>普通网站<\/span><span class="mode-qualifier">.*?自动搜索<\/span>/);
  assert.match(js, /data-music-mode="library"[^>]*><span>授权音乐库<\/span><span class="mode-qualifier">.*?站内使用<\/span>/);
  assert.match(js, /name="provider"/);
  for (const provider of ["netease", "qq", "kugou", "kuwo"]) {
    assert.match(js, new RegExp(`\\["${provider}", "[^"]+"\\]`));
  }
  assert.match(js, /option\("qqLyricsConsent"/);
  assert.match(js, /允许 QQ 点歌时也保存同步歌词/);
  assert.match(js, /需先允许 QQ 点歌搜索该网站/);
  assert.match(js, /QQ 点歌不自动取词/);
  assert.match(js, /provider,qqLyricsConsent/);
  assert.match(js, /song\.sourceMode==="website" \? "公开音乐网站" : song\.sourceMode==="json-api" \? "授权网站 API"/);
  assert.match(js, /下载并设为原曲/);
  assert.match(js, /音频＋同步歌词 · 下载并选用/);
  assert.match(js, /site\.automatic !== true/);
  assert.match(js, /手动原站只在你点击链接时由浏览器打开/);
  assert.match(js,/data-music-open-primary[^>]*target="_blank" rel="noopener noreferrer"/);
  assert.match(js,/data-music-open-backup[^>]*target="_blank" rel="noopener noreferrer"/);
  assert.match(js,/data-search-slot="backup"/);
  assert.match(js,/搜授权备选音乐库/);
  assert.doesNotMatch(js,/data-manual-import|interactive:true|api\/online-lyrics/);
  const lyrics = await readFile(new URL("../../web/player-lyrics.js",import.meta.url),"utf8");
  assert.doesNotMatch(lyrics,/data-lyrics-online|loadOnlineLyrics/);
  assert.match(js,/ui\.musicBackupDraft \?\? site\.url \?\? ""/);
});

test("cover studio exposes independent outputs and audio processing choices", () => {
  assert.doesNotMatch(js, /name="vocalMode"/, "the single harmony switch determines lead handling");
  for (const name of ["outputFull", "outputClip", "outputVoice", "clipStartSec", "clipSeconds", "voiceDeliveryMode", "voiceSeconds", "keepHarmony", "eqDeblur", "loudnessMatch", "instrumental", "stereo", "f0Method"]) {
    assert.match(js, new RegExp(`name="${name}"`));
  }
  assert.match(js, /runAction\("start-cover"/);
  assert.match(js, /整首歌曲/);
  assert.match(js, /精选片段/);
  assert.match(js, /QQ 语音条/);
});

test("pitch control explains the +2 semitone starting point for female singer to male song covers", () => {
  assert.match(js, /data-pitch-hint/);
  assert.match(js, /女声唱男声歌曲时，可先尝试升 2 个半音（\+2）；建议根据试听微调。/);
  assert.match(js, /id="pitch"[^>]*min="-12"[^>]*max="12"[^>]*step="1"[^>]*aria-describedby="pitchHint"/);
  assert.match(css, /\.pitch-hint-a\s*\{/);
});

test("player uses a real HTMLAudioElement and real Web Audio spectrum", () => {
  assert.match(html, /<audio id="audioEngine" preload="metadata" playsinline><\/audio>/);
  assert.match(html, /<symbol id="i-repeat" viewBox="0 0 24 24">/);
  assert.match(html, /<symbol id="i-repeat-one"[^>]*>\s*<use href="#i-repeat"\/>\s*<path/);
  assert.match(js, /ui\.repeatMode === "one" \? "repeat-one" : "repeat"/);
  assert.doesNotMatch(html, /M5 8h12l3 3-3 3M8 16h11l3 3m0-3v4M15 5l3 3-3 3/);
  assert.match(js, /GET|fetch|audio\.src/);
  assert.match(js, /createMediaElementSource\(audio\)/);
  assert.match(js, /createAnalyser\(\)/);
  assert.match(js, /getByteFrequencyData\(data\)/);
  assert.match(js, /!audio\.paused && !audio\.ended && analyser && data/);
  assert.match(js, /audio\.addEventListener\("ended", onAudioEnded\)/);
  assert.match(js, /function orderedQueue\(queue\)/);
  assert.match(js, /const queue = orderedQueue\(queueTracks\(\)\)/);
  assert.match(js, /ui\.shuffleOrderKey/);
  assert.match(js, /function playRelative\(direction\)[\s\S]*if \(ui\.repeatMode === "off"\) return;/);
  assert.match(js, /function onAudioEnded\(\)[\s\S]*if \(ui\.repeatMode === "one"\)[\s\S]*playRelative\(1\)/);
  assert.match(js, /data-player-control="shuffle"/);
  assert.match(js, /data-player-control="repeat"/);
  assert.match(js, /data-player-control="prev"/);
  assert.match(js, /data-player-control="next"/);
  assert.match(js, /id="timeline"/);
  assert.match(js, /id="volume"/);
});

test("playlists use many-to-many memberships and play within the selected queue", () => {
  assert.match(js, /function queueTracks\(\)/);
  assert.match(js, /playlist\.trackIds\.map/);
  assert.match(js, /data-new-playlist/);
  assert.match(js, /data-edit-playlist/);
  assert.match(js, /data-track-playlists/);
  assert.match(js, /runAction\("create-playlist"/);
  assert.match(js, /runAction\("edit-playlist"/);
  assert.match(js, /runAction\("delete-playlist"/);
  assert.match(js, /data-delete-track/);
  assert.match(js, /runAction\("delete-track", \{ trackId \}\)/);
  assert.match(js, /将永久删除本机成品文件、作品记录和歌单归属，无法恢复。其他作品还在使用的文件会保留。不会撤回已发送到 QQ 的消息，也不会影响音色模型。/);
  assert.match(js, /每首歌都可管理歌单或删除成品。删除前会再次确认；歌单不会影响你的音色模型。/);
  assert.match(js, /作品本身不会被删除/);
  assert.match(js, /随机播放/);
  assert.match(js, /单曲循环/);
});

test("QQ delivery only exposes public capabilities and never blind-resends uncertain results", () => {
  assert.match(js, /qqDeliveryAvailable/);
  assert.match(js, /track\?\.qqDeliveryAvailable/);
  assert.match(js, /qq\.available && qq\.voice && track\?\.voiceEligible && trustedTarget/);
  assert.match(js, /qq\.available && qq\.file && track\?\.fileEligible && \(trustedTarget \|\| !viewState\.remote\)/);
  assert.match(js, /runAction\("player-qq-targets"/);
  assert.match(js, /runAction\("send-player-track", \{[^}]*confirmed: true/);
  assert.match(js, /该作品没有可信的 QQ 来源会话/);
  assert.match(js, /请从 QQ 私聊里点歌发送/);
  assert.match(js, /当前官方 QQ 插件没有公开音频文件接口/);
  assert.match(js, /已同时公开 WAV 语音条与文件发送接口/);
  assert.match(js, /公开文件发送接口尚未开放，升级插件后再启用 MP3 发送/);
  assert.doesNotMatch(js, /已同时开放 WAV 语音条与附件接口/);
  assert.match(js, /runAction\("send-track"/);
  assert.match(js, /平台结果未知，系统不会自动重发/);
  assert.match(js, /结果未知时不会重发/);
  assert.doesNotMatch(js, /upload_private_file|upload_group_file|accessToken|allowedUsers|OneBot/);
});

test("background jobs and uncertain delivery receipts stay visible", () => {
  assert.match(js, /function renderJobs\(\)/);
  assert.match(js, /setInterval\(\(\) =>/);
  assert.match(js, /runAction\(cancelAction/);
  assert.match(js, /runAction\("resume-job"/);
  assert.match(js, /"cancel-training"[\s\S]*"cancel-job"/);
  assert.match(js, /runAction\("retry-delivery"/);
  assert.match(js, /submissionUncertain \|\| resumePending \|\| status === "uncertain" \|\| job\.delivery\?\.status === "uncertain"/);
  assert.match(js, /只有明确“尚未发送”的回执才允许重新提交/);
  assert.match(js, /结果未知时不会重发/);
  assert.match(js, /errorCode: String\(item\.error\?\.code/);
  assert.match(js, /externalSubmissionUncertain/);
  assert.match(js, /externalResumePending/);
  assert.match(js, /data-resume-job/);
  assert.match(js, /data-cancel-uncertain="\$\{[^}]*knownRemote \? "external-known"/);
  assert.match(js, /data-cancel-uncertain/);
  assert.match(js, /远端服务可能仍在处理；放弃后仍不会自动重发/);
  assert.match(js, /插件会沿用已保存的远端任务编号请求取消/);
  assert.match(js, /继续查询原外部任务，不会重复提交/);
  assert.match(html, /id="jobsDialog"/);
});

test("remote views redact host paths and marriage of security tokens stays in memory", () => {
  assert.match(js, /state\.remote/);
  assert.match(js, /手机或局域网会话不能查看、修改主机的绝对目录/);
  assert.match(js, /let csrfToken = ""/);
  assert.doesNotMatch(js, /localStorage\.setItem\([^)]*csrf/i);
  assert.doesNotMatch(js + css + html, /D:\\大肥鱼2|C:\\Users\\|rvc-dania|dania_e200|accessToken|authToken/i);
});

test("host runtime preparation uses verified metadata, saved directories, progress and cancellation", () => {
  assert.match(js, /function normalizeRuntimeOffer/);
  assert.match(js, /value\.mode === "managed"/);
  assert.match(js, /license:\s*String\(value\.license/);
  assert.match(js, /maxDownloadBytes/);
  assert.match(js, /function isManagedRuntimeComponent/);
  assert.match(js, /component\.install\?\.mode === "managed"/);
  assert.match(js, /data-prepare-runtime=/);
  assert.match(js, /data-runtime-mode=/);
  assert.match(js, /runAction\("prepare-runtime", \{[\s\S]*components: \[componentId\],[\s\S]*directory: viewState\.paths\.tools,[\s\S]*downloadDirectory: viewState\.paths\.downloads,[\s\S]*mode: repair \? "repair" : "install",[\s\S]*\}, controller\.signal\)/);
  assert.match(js, /new AbortController\(\)/);
  assert.match(js, /controller\.abort\("user-cancelled"\)/);
  assert.match(js, /data-cancel-runtime/);
  assert.match(js, /data-runtime-operation/);
  assert.match(js, /data-runtime-elapsed/);
  assert.match(js, /startRuntimeClock\(\)/);
  assert.match(js, /stopRuntimeClock\(\)/);
  assert.match(js, /data-runtime-outcome/);
  assert.match(js, /if \(!toolsDirectoryConfigured\(\)\)/);
  assert.match(js, /if \(!downloadsDirectoryConfigured\(\)\)/);
  assert.match(js, /data-focus-tools=/);
  assert.match(js, /data-focus-downloads=/);
  assert.match(js, /先选工具目录/);
  assert.match(js, /先选下载目录/);
  assert.match(js, /固定版本/);
  assert.match(js, /许可证/);
  assert.match(js, /data-runtime-offer=/);
  assert.match(js, /data-runtime-manual=/);
  assert.match(js, /此组件不提供通用一键安装包，请按安装说明选择已有目录或导入官方发布文件/);
  assert.match(js, /已有目录/);
  assert.match(js, /if \(viewState\.remote\)/);
  assert.match(js, /data-runtime-remote-disabled=/);
  assert.match(js, /仅主机可安装/);
  assert.match(js, /ui\.runtimeInstall/);
  assert.match(css, /\.runtime-operation\s*\{/);
  assert.match(css, /\.runtime-progress .progress-fill/);
  assert.match(css, /@media \(max-width:\s*760px\)[\s\S]*\.runtime-path-grid,\s*\.directory-grid\s*\{[^}]*grid-template-columns:\s*1fr/);
  assert.match(css, /\.library \.queue-row \.queue-play\s*\{[^}]*min-height:\s*44px/);
  assert.match(css, /@media \(max-width:\s*760px\)[\s\S]*\.runtime-action-button\s*\{[^}]*min-height:\s*44px/);
});

test("existing host runtime paths are explicit, partially updateable and hidden remotely", () => {
  for (const key of [
    "ffmpegPath",
    "ffprobePath",
    "msstPythonPath",
    "msstRoot",
    "msstScriptPath",
    "msstConfigPath",
    "msstModelPath",
    "rvcPythonPath",
    "rvcRoot",
    "rvcCliPath",
  ]) {
    assert.match(js, new RegExp(`key: "${key}"`));
  }
  assert.match(js, /data-existing-runtime-paths/);
  assert.match(js, /data-runtime-path-form/);
  assert.match(js, /patch: \{ runtime: values \}/);
  assert.match(js, /if \(!RUNTIME_PATH_KEYS\.has\(key\)/);
  assert.match(js, /if \(value\) values\[key\] = value;/);
  assert.match(js, /\$\{canPaths \? renderExistingRuntimePaths\(runtimeLocked\) : ""\}/);
  assert.match(js, /路径内容只在主机内部保存，页面不回显/);
  assert.match(js, /留空的字段保持原值，不会被清除/);
  assert.match(css, /\.runtime-path-grid\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*\.9fr\) minmax\(0,\s*1\.3fr\) minmax\(0,\s*1fr\)/s);
});

test("engine choice groups local engine in one card and external engine accepts free address and port", () => {
  assert.match(js, /const EXTERNAL_ENGINE_STATUSES = new Set\(\["unconfigured", "checking", "ready", "error"\]\)/);
  assert.match(js, /const EXTERNAL_ENGINE_MODES = new Set\(\["local-docker", "remote-https"\]\)/);
  assert.match(js, /function normalizeExternalEngine\(raw, redactUrl = false\)/);
  assert.match(js, /const effectiveBackend = item\.effectiveBackend === "external" \|\| item\.effectiveBackend === "local"/);
  assert.match(js, /const readyForCover = typeof item\.readyForCover === "boolean"[\s\S]*: false;/);
  assert.match(js, /const externalEngineRaw = value\.externalEngine \?\? config\.externalEngine/);
  assert.match(js, /const externalEngine = normalizeExternalEngine\(externalEngineRaw, remote\)/);
  assert.match(js, /externalEngine\.readyForCover = externalEngine\.effectiveBackend === "external"[\s\S]*: Boolean\(onboardingInstalled\)/);
  assert.match(js, /training: capabilitiesTraining/);
  assert.match(js, /training: capabilitiesTraining[\s\S]*harmony: Boolean\(capabilities\.harmony\)/);

  // One "本机引擎" card wraps every local component, tool install and tool path form.
  assert.match(js, /function renderLocalEnginePanel\(\)/);
  assert.match(js, /class="first-drawer engine-panel local-engine-panel" data-local-engine-panel/);
  assert.match(js, /<b>本机引擎<\/b>/);
  assert.match(js, /local-engine-body[\s\S]*renderEnvironmentCard\(component, toolsConfigured, downloadsConfigured\)[\s\S]*data-prepare-runtime-batch[\s\S]*renderExistingRuntimePaths\(runtimeLocked\)/);
  assert.match(js, /本机引擎当前未启用/);
  assert.match(js, /data-local-engine-panel[\s\S]*data-external-engine-panel/);
  assert.match(js, /<div class="engine-choice-grid" data-engine-choice/);
  assert.match(js, /引擎二选一/);
  assert.match(js, /renderLocalEnginePanel\(\)[\s\S]*renderExternalEnginePanel\(\)/);

  // External engine card: free protocol + host + port inputs (and token), editable only on the host.
  assert.match(js, /class="first-drawer engine-panel external-engine-panel" data-external-engine-panel/);
  assert.match(js, /<b>外部引擎<\/b>/);
  assert.match(js, /data-external-engine-capability="cover"[\s\S]*外部翻唱可用[\s\S]*外部翻唱未就绪[\s\S]*外部翻唱未启用/);
  assert.match(js, /data-external-engine-capability="training"[\s\S]*外部声音训练可用[\s\S]*声音训练本机执行/);
  assert.match(js, /data-external-engine-detail role="status" aria-live="polite">\$\{esc\(status\.detail\)\}/);
  assert.match(js, /id="externalEngineProtocol"[^>]*name="protocol"/);
  assert.match(js, /id="externalEngineHost"[^>]*name="host"/);
  assert.match(js, /id="externalEnginePort"[^>]*name="port"[^>]*min="1" max="65535"/);
  assert.match(js, /function splitExternalEngineUrl\(value\)/);
  assert.match(js, /function parseExternalEngineDraft\(draft\)/);
  assert.match(js, /function externalEngineFormDraft\(engine\)/);
  assert.match(js, /function externalEngineFormDraftFromInputs\(\)/);
  assert.match(js, /ui\.externalEngineDraft = draft/);

  assert.match(js, /id="externalEngineToken"[^>]*type="password"[^>]*autocomplete="new-password"[^>]*value=""/);
  assert.match(js, /const token = String\(data\.get\("token"\) \?\? ""\)/);
  assert.match(js, /clearToken: Boolean\(data\.get\("clearToken"\)\)/);
  assert.match(js, /if \(token\) payload\.token = token/);
  assert.match(js, /runAction\("save-external-engine", payload\)/);
  assert.match(js, /runAction\("test-external-engine", \{\}\)/);
  assert.match(js, /runAction\("clear-external-engine", \{\}\)/);
  assert.match(js, /data-external-engine-form[\s\S]*data-external-engine-save[\s\S]*data-external-engine-test[\s\S]*data-external-engine-clear/);
  assert.match(js, /data-external-engine-docker-help[\s\S]*docker pull youning86\/whale-song-engine:cuda12/);
  assert.match(js, /\/models\/msst\/MelBandRoformer_kim\.ckpt[\s\S]*\/models\/rvc\/hubert_base\/[\s\S]*\/models\/voices\/dfy\/yu01\.pth/);
  assert.match(js, /modelscope\.cn\/models\/seed200\/MYSIR_DFY_YU1[\s\S]*KimberleyJSN\/melbandroformer[\s\S]*lj1995\/VoiceConversionWebUI/);
  assert.match(js, /data-external-engine-remote-note/);

  // Exactly one engine is active: external configuration selects external; clearing selects local.
  assert.match(js, /localEngineOpen: null/);
  assert.match(js, /externalEngineOpen: null/);
  assert.match(js, /ui\.externalEngineOpen = true;\s*ui\.localEngineOpen = false;/);
  assert.match(js, /ui\.externalEngineOpen = false;\s*ui\.localEngineOpen = true;/);
  assert.match(js, /localEnginePanel\.open && externalEnginePanel[\s\S]*externalEnginePanel\.open = false/);
  assert.match(js, /externalEnginePanel\.open && localEnginePanel[\s\S]*localEnginePanel\.open = false/);
  assert.match(js, /ui\.externalEngineDraft = viewState\.externalEngine\.status === "ready" \? null : draft;/);
  assert.match(js, /function newClientId\(\)/);
  assert.match(js, /typeof globalThis\.crypto\.randomUUID === "function"/);
  assert.match(js, /crypto\.getRandomValues\(bytes\)/);
  assert.doesNotMatch(js, /const batch = crypto\.randomUUID\(\)/);
  assert.match(js, /const batch = newClientId\(\)/);
  assert.match(js, /data-detect-external-voice/);
  assert.match(js, /检测声线/);
  assert.match(js, /runAction\("detect-external-voice", \{\}\)/);
  assert.match(js, /data-detect-external-voice[\s\S]*detectExternalVoice\(\)/);

  assert.match(js, /const locked = engine\.busy \|\| busy\("external-engine"\)/);
  assert.match(js, /viewState\.externalEngine\.busy \|\| busy\("external-engine"\)/);
  assert.match(js, /外部任务正在执行，请等待完成或在任务中心取消/);
  assert.match(js, /const enginePolling = viewState\.externalEngine\.status === "checking" \|\| viewState\.externalEngine\.busy/);
  assert.match(js, /externalEngine: \[[\s\S]*engine\.status,[\s\S]*engine\.busy,[\s\S]*engine\.capabilities\.cover/);
  assert.match(js, /externalEngine: \[[\s\S]*engine\.effectiveBackend,[\s\S]*engine\.readyForCover,[\s\S]*engine\.status/);
  assert.match(js, /onboarding: \[Boolean\(state\.onboarding\?\.installed\)\]/);

  assert.doesNotMatch(js, /localStorage\.(?:setItem|getItem)\([^)]*(?:externalEngine|external-engine|token|url)/i);
  assert.doesNotMatch(js, /console\.(?:log|debug|info|warn|error)\s*\([^)]*(?:token|password|externalEngine)/i);
  assert.doesNotMatch(js, /externalEngineToken[^\n]*(?:localStorage|safeStorage|sessionStorage)/i);
  assert.match(css, /\.first-drawer\.engine-panel\s*\{/);
  assert.match(css, /\.engine-radio\.is-on/);
  assert.match(css, /\.engine-choice-grid\s*\{/);
  assert.match(css, /\.local-engine-body\s*\{/);
  assert.match(css, /\.external-engine-address-grid\s*\{/);
  assert.match(css, /\.external-engine-actions \.primary-warm,\.external-engine-actions \.outline-button\s*\{[^}]*min-height:\s*44px/);
  assert.match(css, /@media \(max-width:\s*760px\)[\s\S]*\.external-engine-actions\s*\{[^}]*grid-template-columns:\s*1fr/);
  assert.match(css, /@media \(max-width:\s*760px\)[\s\S]*\.external-engine-form select,\s*\.external-engine-form input\[type="text"\],\s*\.external-engine-form input\[type="number"\]\s*\{[^}]*min-height:\s*46px;[^}]*font-size:\s*16px/);
});

test("cover routing shows the real backend, blocks external failures and discloses remote uploads", () => {
  assert.match(js, /function coverBackendMeta\(state = viewState\)/);
  assert.match(js, /const effectiveBackend = engine\.effectiveBackend === "external" \? "external" : "local"/);
  assert.match(js, /const serviceReady = engine\.status === "ready" && engine\.capabilities\.cover/);
  assert.match(js, /const readyForCover = Boolean\(engine\.readyForCover\) && \(!external \|\| serviceReady\)/);
  assert.match(js, /externalUnavailable: external && !readyForCover/);
  assert.match(js, /function renderCoverBackendBanner\(meta, surface\)/);
  assert.match(js, /title = "当前翻唱后端：外部翻唱引擎不可用"/);
  assert.match(js, /请到首次准备页修复外部引擎，或停用外部引擎后恢复本机引擎/);
  assert.match(js, /title = "当前翻唱后端：外部翻唱引擎"/);
  assert.match(js, /title = "当前翻唱后端：本机引擎"/);

  assert.match(js, /data-view="first" data-effective-backend="\$\{esc\(backend\.effectiveBackend\)\}" data-cover-ready="\$\{backend\.readyForCover\}"/);
  assert.match(js, /data-create-effective-backend="\$\{esc\(backend\.effectiveBackend\)\}"/);
  assert.match(js, /data-cover-ready="\$\{backend\.readyForCover\}" data-effective-backend=/);
  assert.match(js, /const nextReady = onboardComplete && backend\.readyForCover/);
  assert.match(js, /data-stage-nav="voices" \$\{nextReady \? "" : "disabled"\}/);

  assert.match(js, /if \(backend\.externalUnavailable\) \{[\s\S]*toast\("外部翻唱引擎不可用；请到首次准备页修复外部引擎，或停用外部引擎后恢复本机引擎。", "error"\)/);
  assert.match(js, /if \(!backend\.readyForCover\) \{[\s\S]*toast\("当前本机翻唱引擎尚未就绪/);
  assert.match(js, /function coverImportProcessingCopy\(meta\)/);
  assert.match(js, /歌曲以及所选 RVC 模型\/索引会上传到该 HTTPS 外部引擎/);
  assert.match(js, /歌曲以及所选 RVC 模型\/索引会发送给所配置的 HTTP 外部引擎/);
  assert.match(js, /一次任务会由 WhaleLife 主机调度到 HTTPS 外部引擎：歌曲以及所选 RVC 模型\/索引会发送过去/);
  assert.match(js, /一次任务会由 WhaleLife 主机调度到所配置的 HTTP 外部引擎：歌曲以及所选 RVC 模型\/索引会发送过去/);
  assert.match(js, /HTTPS 外部引擎上传提示/);
  assert.match(js, /HTTP 外部引擎处理提示/);
  assert.match(js, /function syncExternalEngineTransferNote/);
  assert.match(js, /data-external-transfer-title/);
  assert.match(js, /data-external-transfer-copy/);

  assert.doesNotMatch(js, /effectiveBackend\s*=\s*[^;]*components/);
  assert.doesNotMatch(js, /const canStartTraining\s*=[^;]*onboarding\.installed/);
  assert.match(js, /const localTrainingReady = rvc\?\.status === "ready"[\s\S]*rvc\.trainingReady !== false[\s\S]*directoryConfigured\(viewState, "voices"\)/);
  assert.doesNotMatch(js, /生成位置[\s\S]{0,80}只在本机/);
});

test("mobile controls, dialogs and reduced-motion requirements are present", () => {
  assert.match(css, /@media \(prefers-reduced-motion:\s*reduce\)/);
  assert.match(css, /\.transport-button\s*\{[^}]*width:\s*44px;[^}]*height:\s*44px;/s);
  assert.match(css, /\.sheet-dialog\s*\{[^}]*max-height:\s*88dvh;[^}]*border-radius:\s*25px 25px 0 0;/s);
  assert.match(html, /aria-labelledby="jobsTitle"/);
  assert.match(html, /aria-labelledby="playlistDialogTitle"/);
  assert.match(html, /aria-live="polite"/);
  assert.match(js, /event\.key === " "/);
});

test("chibi character assets keep fixed bytes and record their source and project authorization", () => {
  assert.deepEqual(avatarPng.subarray(0, 8), PNG_SIGNATURE);
  assert.equal(avatarPng.byteLength, 164_009);
  assert.equal(
    sha256(avatarPng),
    "dbb26e77133e809a153e9701656e4dabb16a1f82a2c5dff00a2321e5f1beaafa",
  );
  assert.deepEqual(transparentPng.subarray(0, 8), PNG_SIGNATURE);
  assert.equal(transparentPng.byteLength, 508_789);
  assert.equal(
    sha256(transparentPng),
    "f41b60b7aa4f818b62c9be2fd3185fd5a1c39399c34ad759d97b9c13d72b84b7",
  );
  assert.match(upstreamLicense, /^MIT License/);
  assert.match(upstreamLicense, /Copyright \(c\) 2026 TreapGoGo/);
  assert.match(thirdPartyNotices, /TreapGoGo\/deepseek-whale-girl/);
  assert.match(thirdPartyNotices, /不自动包含在 MIT/);
  assert.match(thirdPartyNotices, /web\/assets\/UPSTREAM-LICENSE\.txt/);
  assert.match(thirdPartyNotices, /项目维护者已于 2026-12-20 确认/);
  assert.match(readme, /web\/assets\/dafeiyu-chibi-avatar\.png/);
  assert.match(readme, /web\/assets\/dafeiyu-chibi-transparent\.png/);
  assert.match(readme, /项目维护者已于 2026-12-20 确认/);
});

test("Dafeiyu art set keeps fixed bytes and is wired to the same pages as the artist preview", () => {
  assert.doesNotMatch(html + css + js, /dafeiyu-chibi-/);
  for (const asset of ART_ASSETS) {
    const { data } = artAssets.get(asset.name);
    assert.deepEqual(data.subarray(0, 8), PNG_SIGNATURE, asset.name);
    assert.equal(data.byteLength, asset.bytes, asset.name);
    assert.equal(data.readUInt32BE(16), asset.edge, `${asset.name} width`);
    assert.equal(data.readUInt32BE(20), asset.edge, `${asset.name} height`);
    assert.equal(sha256(data), asset.sha256, asset.name);
    assert.match(thirdPartyNotices, new RegExp(`web/assets/${asset.name.replace(".", "\\.")}`));
  }
  for (const name of ["dfy-icon.png", "dfy-wave.png", "dfy-hug.png", "dfy-listen.png", "dfy-trumpet.png"]) {
    assert.match(html, new RegExp(name.replace(".", "\\.")));
  }
  for (const name of ["dfy-humming.png", "dfy-ready.png", "dfy-vinyl.png", "dfy-guide.png", "dfy-heart.png", "dfy-sing.png"]) {
    assert.match(js, new RegExp(name.replace(".", "\\.")));
  }
  assert.match(css, /assets\/dfy-library\.png/);
  assert.match(css, /assets\/dfy-conduct\.png/);
  assert.match(js, /const playing = stage === "player"/);
  assert.match(js, /playing \? "\/plugins\/whale-song\/assets\/dfy-trumpet\.png"/);
  assert.match(thirdPartyNotices, /SSSSmallSlimeSmile/);
  assert.match(thirdPartyNotices, /卡布奇诺ultra/);
  assert.match(readme, /SSSSmallSlimeSmile/);
  assert.match(readme, /web\/assets\/dfy-\*\.png/);
});

test("static server exposes the character assets with PNG MIME and same-origin CSP", async () => {
  const controller = new AbortController();
  const routes = new Map();
  const web = new WhaleSongWeb({
    repo: {},
    uploads: {},
    actions: {},
    signal: controller.signal,
    maxUploadBytes: () => 1,
    maxTrainingCollectionBytes: () => 1,
  });
  web.register({
    web: {
      page(path, handler) {
        routes.set(path, handler);
        return () => {};
      },
      api() {
        return () => {};
      },
    },
  });

  const request = (pathname, method = "GET") => {
    const handler = routes.get(pathname);
    assert.equal(typeof handler, "function", pathname);
    const headers = new Map();
    let status = 0;
    return new Promise((resolveResponse, rejectResponse) => {
      const response = {
        headersSent: false,
        get statusCode() {
          return status;
        },
        set statusCode(value) {
          status = value;
        },
        setHeader(name, value) {
          headers.set(name.toLowerCase(), String(value));
        },
        end(body) {
          response.headersSent = true;
          resolveResponse({
            status,
            headers,
            body: Buffer.isBuffer(body) ? body : Buffer.from(body ?? ""),
          });
        },
        destroy() {
          rejectResponse(new Error("response destroyed"));
        },
      };
      Promise.resolve(
        handler({ method, headers: {}, url: pathname }, response, {
          signal: controller.signal,
        }),
      ).catch(rejectResponse);
    });
  };

  const page = await request("/plugins/whale-song/");
  assert.equal(page.status, 200);
  const contentSecurityPolicy = page.headers.get("content-security-policy") ?? "";
  assert.match(contentSecurityPolicy, /img-src 'self' data:/);
  assert.doesNotMatch(contentSecurityPolicy, /unsafe-inline|unsafe-eval/);

  const expectedAssets = [
    ["dafeiyu-chibi-avatar.png", avatarPng, "image/png"],
    ["dafeiyu-chibi-transparent.png", transparentPng, "image/png"],
    ...ART_ASSETS.map(({ name }) => [name, artAssets.get(name).data, "image/png"]),
    ["UPSTREAM-LICENSE.txt", Buffer.from(upstreamLicense, "utf8"), "text/plain; charset=utf-8"],
  ];
  for (const [name, expected, contentType] of expectedAssets) {
    const response = await request(`/plugins/whale-song/assets/${name}`);
    assert.equal(response.status, 200, name);
    assert.equal(response.headers.get("content-type"), contentType, name);
    assert.equal(response.headers.get("x-content-type-options"), "nosniff", name);
    assert.equal(response.headers.get("cross-origin-resource-policy"), "same-origin", name);
    assert.equal(response.headers.get("cache-control"), "no-cache", name);
    assert.deepEqual(response.body, expected, name);
  }

  const rejected = await request(
    "/plugins/whale-song/assets/dafeiyu-chibi-avatar.png",
    "POST",
  );
  assert.equal(rejected.status, 405);
  assert.match(rejected.body.toString("utf8"), /只允许 GET/);
});

test("strict WhaleLife host CSP compatibility avoids runtime inline styles", () => {
  assert.equal(/\sstyle\s*=/i.test(html), false);
  assert.equal(/<style(?:\s|>)/i.test(html), false);
  assert.equal(/\sstyle\s*=/i.test(js), false);
  assert.equal(/\.style\.setProperty\s*\(/.test(js), false);
  assert.equal(/\bsetAttribute\s*\(\s*["']style["']/i.test(js), false);
  assert.match(js, /timelineProgress/);
  assert.match(css, /progress\.progress-track/);
  assert.doesNotMatch(js, /tracks\.length \* 12/);
  assert.match(css, /\.seek-progress::-webkit-progress-value/);
});

test("local LRC parses shared stamps, fractional precision, translations, breaks and offset", async () => {
  const { parseLyrics, activeLyric } = await import("../../web/player-lyrics.js");
  const parsed = parseLyrics("\uFEFF[ar:测试]\r\n[00:01.2][00:03.00]晚风\r\n[00:01.200]Night\n[offset:+100]\n[00:02.050] ");
  assert.deepEqual(parsed, { timed: true, rows: [
    {ms:1100,text:"晚风\nNight"}, {ms:1950,text:""}, {ms:2900,text:"晚风"}
  ] });
  assert.deepEqual([0,1099,1100,1949,1950,9000].map(t => activeLyric(parsed.rows,t)),[-1,-1,0,0,1,2]);
  assert.deepEqual(parseLyrics("[00:00.10]潮汐\n[offset:-200]").rows, [{ms:300,text:"潮汐"}]);
  assert.deepEqual(parseLyrics("甲\r乙","txt"), { timed:false, rows:[{ms:null,text:"甲"},{ms:null,text:"乙"}] });
  assert.throws(() => parseLyrics("[ar:artist]\n[00:00.1]"), /时间戳/);
  assert.throws(() => parseLyrics("[00:89.00]不规范"), /时间戳/);
  assert.throws(() => parseLyrics("x".repeat(131073)), /128 KiB/);
  assert.throws(() => parseLyrics("[00:00.5]".repeat(2001)+"合唱"), /2000/);
});
