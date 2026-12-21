# 外部歌声引擎协议

鲸鱼歌声默认使用本机 FFmpeg、MSST 与 RVC。首次准备页还可以配置一个
**外部引擎 URL**，把翻唱或音色训练交给本机 Docker 服务或用户自己的远程 GPU
服务。插件仍负责歌曲获取、权限、任务队列、音色库、产物校验、播放器和 QQ
投递。

协议版本为 `whale-song-engine/v1`。健康检查分别声明 `cover` 与 `training`
能力：只声明翻唱的服务继续兼容，专属音色训练使用本机 RVC；声明训练能力的服务
可接收 `training-v1` 扩展请求。新任务在入队时冻结所选后端与配置版本，已开始的
任务不会因为之后更改 URL 或能力而改跑另一个后端。

## 地址与认证

主机按协议检查引擎地址。粘贴完整地址时，协议和端口须与表单选择一致。

- `local-docker` 使用明文 HTTP。仅可指定回环地址（`127.0.0.1`、`::1`、
  `localhost`）或可信私网（RFC 1918、IPv6 ULA）。同一 Docker 网络可以填写
  `http://whale-song-engine:9880`。令牌和文件会以明文传输。
- `remote-https` 使用 HTTPS。公网必须使用该模式，私网也可直接指定 IP。
  证书必须正常校验，不能关闭 TLS 验证或自动降级到 HTTP。

地址不能包含用户名、密码、query 或 fragment。访问令牌通过
`Authorization: Bearer <token>` 发送，不会放入 URL、日志、任务记录或浏览器
状态。仅主机页面可读取地址、修改配置、测试连接或停用引擎。局域网会话可以
查看脱敏状态和检测挂载声线。

插件后端直接调用引擎，服务无需开放 CORS。每次连接前校验全部 DNS 结果并连接
选定的 IP，不跟随重定向。`localhost` 只能解析到回环，其他 HTTP 名称只能
解析到上述私网。HTTPS 域名只允许解析到公网地址。

## 迁移旧公网 HTTP 任务

旧版引擎使用公网 HTTP 且仍有待恢复的任务时，普通保存和停用操作会保持锁定。
请先确认原主机已启用有效的 HTTPS，仍可查询原服务的任务记录。

1. 在 WhaleLife 主机页面打开外部引擎面板，找到“将待恢复任务迁移到 HTTPS”。
2. 填写该主机的 HTTPS 端口，默认使用 443。需要认证时重新输入令牌。留空会以无令牌方式验证，插件不会转发旧令牌。
3. 点击“验证并迁移到 HTTPS”。主机会检查证书、服务能力，并逐个查询占用配置的翻唱和训练任务。每个响应都必须明确返回对应的原任务编号。
4. 验证通过后，在任务中心继续恢复或取消原任务。新翻唱若要使用挂载声线，请重新检测。

迁移不会重发任务、上传文件或恢复公网 HTTP 访问。若有任务尚未取得可靠编号，
请先处理这些任务。验证失败时保留原配置和任务记录，检查证书、端口、令牌及
服务端任务记录后重试。迁移不支持切换到另一个主机。

## `GET /v1/voices`

点击“检测声线”后，主机核对引擎返回的大肥鱼模型和索引的 SHA-256。
检测结果与当前配置 ID 一起保存。使用该引擎翻唱时，插件优先引用已验证的挂载，
省去上传本机模型和索引。切换引擎后需要重新检测，本机已安装的副本仍可使用。
旧版记录若没有配置 ID，新任务也需要重新检测。已经取得远端编号的翻唱恢复时
无需挂载或本机模型，仍会核对原曲身份和成品内容。

## `GET /v1/health`

返回当前服务身份、协议与能力：

```json
{
  "protocol": "whale-song-engine/v1",
  "status": "ready",
  "version": "1.0.0",
  "capabilities": {
    "cover": true,
    "training": true,
    "harmony": true,
    "harmonyRouting": "lead-only-v1"
  },
  "limits": {
    "maxUploadBytes": 524288000,
    "maxDurationSec": 7200,
    "training": {
      "maxUploadBytes": 2147483648,
      "maxSourceFiles": 64,
      "maxSourceDurationSec": 7200,
      "maxSteps": 5000,
      "maxModelBytes": 2147483648,
      "maxIndexBytes": 536870912,
      "maxPreviewBytes": 67108864,
      "maxPreviewDurationSec": 60
    }
  }
}
```

- `status` 为 `ok` 或 `ready`。
- `protocol` 必须精确匹配；主版本不兼容时插件拒绝提交任务。
- `version` 是 1–80 字符的安全标识，只能含字母、数字、`.`、`_`、`+`、`-`。
- `capabilities.cover` 和 `capabilities.training` 都是布尔值，`training` 省略时
  按 `false` 处理；两者至少有一个为 `true`，否则服务不视为能力有效的引擎。
  保留原和声时，必须同时声明 `capabilities.harmony: true` 和
  `capabilities.harmonyRouting: "lead-only-v1"`。这表示收到 `keepHarmony: true` 后，
  引擎只将分离出来的主唱轨交给音色转换，将没有换声的独立和声轨混回；拿不到可靠
  分轨就应失败而不是转换整条。只声明旧的 `harmony: true` 无法确认该行为。
  旧引擎仍可处理用户明确选择的整条人声换声；不会自动改成这种模式。旧任务恢复
  不会重新提交已上传的原曲。
- 可选布尔能力 `capabilities.singingEffects` 只有在引擎支持全部高级参数时才声明为
  `true`。此时请求增加 `processing.effects`，字段和边界见 `src/audio/effects.ts`。
  四个音量按线性倍数传送（1 表示 100%），`soloGain` 用于未分离和声的主唱，
  `roomDb=-60` 关闭混响，`deEssDb=0` 关闭去齿音，`gateThreshold=0` 关闭噪声门。
  `eqAndDeartifact=false` 绕过均衡、噪声门和去齿音。未声明此能力时使用原有请求结构。
- `limits.maxUploadBytes` 是必填正整数，表示单次 multipart 请求总字节上限。
  `limits.maxDurationSec` 可选，是正整数或正有限小数，用于插件在已知原曲时长
  时提前拒绝超长任务。
- `capabilities.training === true` 时，`limits.training` 必填：
  `maxUploadBytes`、`maxSourceFiles`（最多 500）、`maxModelBytes`、
  `maxIndexBytes` 和 `maxPreviewBytes` 是必填正整数；
  `maxSourceDurationSec`、`maxSteps`（最多 10000）和
  `maxPreviewDurationSec`（最多 60）可选。所有上限同时受插件本机验证约束，
  插件不会把服务声明转换成任意更宽松的本机限制。

## 外部翻唱

### 提交：`POST /v1/cover-jobs`

使用 `multipart/form-data`，请求带稳定的 `Idempotency-Key: <本地任务 ID>`：

- `request`：JSON 字段，格式见下。
- `source`：原曲文件字节。
- `model`：自训 RVC 的 `model.pth`，仅 `voice.kind === "rvc"` 时存在。
- `index`：自训 RVC 的索引文件，仅在所选 RVC 音色带索引时存在。

```json
{
  "protocol": "whale-song-engine/v1",
  "jobId": "本地任务 UUID",
  "outputKind": "full",
  "selection": {
    "kind": "full"
  },
  "source": {
    "filename": "source.mp3",
    "mimeType": "audio/mpeg",
    "sizeBytes": 9437184,
    "sha256": "64 位小写 SHA-256",
    "durationSec": 212.4
  },
  "voice": {
    "kind": "rvc",
    "id": "插件生成的音色 ID",
    "name": "仅用于展示",
    "fingerprint": "插件根据模型或内置音色计算的安全标识"
  },
  "processing": {
    "keySemitones": 0,
    "keepHarmony": false,
    "eqAndDeartifact": true,
    "loudnessTarget": true,
    "instrumental": true
  }
}
```

- `outputKind` 为 `full`、`clip` 或 `voice`。`selection.kind === "clip"` 时还
  包含 `startSec` 与 `durationSec`；`full` 表示处理整首。
- `source.durationSec` 只在插件已经知道时长时出现。新任务只发送 `voice.kind: "rvc"`；
  为恢复历史任务，服务仍应兼容 `source-passthrough`，该模式不上传模型或索引。
- `processing.keySemitones` 是整数升降调值；其余四项是布尔开关。服务端应使用固定
  参数完成该任务，不接收命令、路径或任意 URL。

响应状态为 `200` 或 `202`：

```json
{
  "jobId": "引擎生成且可寻址的任务 ID"
}
```

`jobId` 也接受 `id` 或 `job.id` 形式。ID 最多 128 字符，只能以字母或数字开头，
后续可含字母、数字、`.`、`_`、`+`、`-`，且不能是 `.` 或 `..`。

相同幂等键与相同请求必须返回同一个任务。相同幂等键配合不同请求内容时，
服务应返回 `409`，不能返回旧任务。

### 查询：`GET /v1/cover-jobs/{jobId}`

```json
{
  "id": "引擎任务 ID",
  "status": "completed",
  "progress": 100,
  "stage": "completed",
  "result": {
    "wav": {
      "sizeBytes": 37468256,
      "sha256": "64 位小写 SHA-256",
      "durationSec": 212.4
    },
    "mp3": {
      "sizeBytes": 8496120,
      "sha256": "64 位小写 SHA-256"
    }
  }
}
```

- `status` 为 `queued`、`running`、`completed`、`failed` 或 `cancelled`。
- 每次查询必须返回 `progress`，范围是 `0..100`。如果同时返回任务 ID，必须与提交
  返回的 ID 一致。
- 失败时只返回稳定的 `error.code`、可安全展示的 `error.message` 与
  `error.retryable`。
- `stage` 是稳定机器码，例如 `queued`、`resolving`、`separating`、
  `converting`、`mixing`、`exporting`、`completed`。插件自行映射中文文案。
- 插件也接受 `result.wav`、`result.mp3`、`artifacts.wav`、`artifacts.mp3` 以及
  根对象上的同名描述；为兼容不同实现，还应把同样的 `sizeBytes`、`sha256`
  放在下载响应头中，见下一节。
- 服务响应中的任意 URL 与主机路径都不会被使用。

### 取消：`DELETE /v1/cover-jobs/{jobId}`

取消必须幂等。插件只在用户明确点击取消时调用；宿主关闭导致的本地连接中断
不自动向外部服务发送取消，以免意外停止仍可恢复的任务。

服务应返回 `200`、`202` 或 `204`；已经不存在或位于终态时也可返回 `404` 或
`409`。所有重定向都会被拒绝。若网络错误导致取消没有被确认，插件会保留原远端
任务 ID 和占用状态，任务中心提供“重试取消”；在确认前不会创建新的提交任务。

### 下载成品

状态完成后，插件依次请求两个固定端点：

- `GET /v1/cover-jobs/{jobId}/wav`
- `GET /v1/cover-jobs/{jobId}/mp3`。MP3 可选；服务不支持时返回 `404` 即可，
  只要 WAV 有效，插件会继续发布 WAV 成品。

下载成功时只接受 `200`，响应体必须是文件本身，不能带内容压缩。WAV 和 MP3 的
大小与 SHA-256 可以来自任务完成状态，也可以来自以下响应头；两边都提供时必须
一致：

- `Content-Length` 或 `X-Whale-Size-Bytes`：准确十进制字节数。
- `X-Whale-Sha256`：64 位十六进制摘要；也接受标准 `Digest` /
  `Repr-Digest` 中 `sha-256` 的 base64 或 base64url 形式。
- WAV 的准确时长可以放在 WAV 描述或 `X-Whale-Duration-Sec` 响应头中。

插件把文件写入临时路径，核对大小、摘要、RIFF/WAVE 头与有效时长，再原子移动到
用户选择的成品目录。仅当输出类型为语音条，或 QQ 投递格式为 `voice` 时，WAV
时长还会与当前 QQ 发送能力核对；选择 QQ `file` 投递时使用普通立体声混音，不会
把整首歌曲误判为超长语音条。外部服务未返回可验证 MP3 时仍可发布并播放 WAV，
但该成品保持文件不可发送，直到由可信流程重新生成并核验 MP3 大小及 SHA-256。
错误、超限、篡改或中断只留下可清理的临时文件，不能发布半成品。

## 外部音色训练（`training-v1`）

只有健康响应明确声明 `capabilities.training: true` 且提供
`limits.training` 时，新训练任务才会交给外部引擎。界面会在上传前单独确认，并把
确认状态随请求传给主机；未确认时插件不会读取或上传训练样本。一个训练任务固定
入队时的配置 ID，后续 URL、令牌或能力变化不会把该任务改投另一个服务。

### 提交：`POST /v1/training-jobs`

使用 `multipart/form-data`，请求带稳定的
`Idempotency-Key: tr_<18 位十六进制>`。字段包含：

- `request`：UTF-8 JSON 字段；
- `sample-0`、`sample-1`……：训练音频原始字节，字段名与 `samples[].part`
  一一对应。

```json
{
  "protocol": "whale-song-engine/v1",
  "extension": "training-v1",
  "jobId": "tr_0123456789abcdef12",
  "voice": {
    "id": "voice-0123456789abcdef01234567",
    "name": "用户填写的音色名"
  },
  "training": {
    "requestedSteps": 1500,
    "sampleRate": "40k",
    "modelVersion": "v2",
    "batchSize": 4,
    "maxClipCount": 512,
    "maxSourceDurationSec": 7200,
    "maxSourceFiles": 64,
    "silenceNoiseDb": -40,
    "silenceMinDurationSec": 0.35
  },
  "samples": [
    {
      "part": "sample-0",
      "filename": "sample-0.wav",
      "mimeType": "audio/wav",
      "sizeBytes": 1048576,
      "sha256": "64 位小写 SHA-256"
    }
  ]
}
```

- `requestedSteps` 是整数，插件本机允许 `500..5000`，并受健康响应中
  `limits.training.maxSteps` 进一步约束。
- 当前只支持 `sampleRate: "40k"`、`modelVersion: "v2"`。`batchSize` 为
  `1..256`，默认 4；`maxClipCount` 为 `1..10000`，默认 512。
- `maxSourceDurationSec` 默认 7200 秒，并受健康响应声明的
  `limits.training.maxSourceDurationSec` 约束；`maxSourceFiles` 不超过
  `limits.training.maxSourceFiles`。`silenceNoiseDb` 为有限数值，
  默认 -40；`silenceMinDurationSec` 为非负有限数值，默认 0.35。
- 样本文件总数、每份声明、总大小与 SHA-256 在提交前核对；multipart 总大小还
  必须不超过 `limits.training.maxUploadBytes`。服务应按固定字段处理样本，不接受
  主机路径、命令、任意 URL 或模型下载地址。
- 相同幂等键与相同请求必须返回同一个任务；相同键配合不同请求内容应返回 `409`。
  这里的 `409` 是幂等冲突，不是可用任务 ID。

响应状态只接受 `200` 或 `202`：

```json
{
  "jobId": "引擎生成且可寻址的任务 ID"
}
```

`jobId` 也接受 `id` 或 `job.id`；字符规则与翻唱任务相同，最多 128 字符。插件收到
可靠 ID 后先持久化，再释放本地样本上传占用，因此宿主重启后只查询、下载和发布
这个远端 ID，绝不会再次 `POST`。

### 查询：`GET /v1/training-jobs/{jobId}`

运行中的响应示例：

```json
{
  "id": "引擎训练任务 ID",
  "status": "running",
  "progress": 48,
  "stage": "train",
  "metrics": {
    "requestedSteps": 1500,
    "totalEpochs": 8,
    "optimizerStepsEstimate": 1500,
    "sourceDurationSec": 842.6,
    "clipCount": 73,
    "rejectedClipCount": 5,
    "excludedSourceCount": 1,
    "elapsedMs": 1824000
  }
}
```

- `status` 为 `queued`、`running`、`completed`、`failed` 或 `cancelled`；
  `progress` 为 `0..100` 的有限数值。若返回任务 ID，必须与提交 ID 一致。
- `stage` 可选，出现时必须属于：`queued`、`analyzing`、`slicing`、
  `preprocess`、`extractF0`、`extractHubert`、`train`、`buildIndex`、
  `preview`、`packaging`、`completed`。
- `metrics` 在运行期间可逐步返回；完成时必须完整包含
  `requestedSteps`、`totalEpochs`、`optimizerStepsEstimate`、
  `sourceDurationSec`、`clipCount`、`rejectedClipCount`、
  `excludedSourceCount`、`elapsedMs`。计数字段必须是非负安全整数，其中
  `requestedSteps` 必须与入队值完全一致。
- 失败时可用 `error.code`、`error.reason` 或 `error.type` 返回稳定机器码；
  插件不会把服务自由文本、主机路径或任意命令显示到浏览器。

完成响应还必须声明三个产物：

```json
{
  "id": "引擎训练任务 ID",
  "status": "completed",
  "progress": 100,
  "stage": "completed",
  "metrics": {
    "requestedSteps": 1500,
    "totalEpochs": 8,
    "optimizerStepsEstimate": 1500,
    "sourceDurationSec": 842.6,
    "clipCount": 73,
    "rejectedClipCount": 5,
    "excludedSourceCount": 1,
    "elapsedMs": 2084000
  },
  "artifacts": {
    "model": {
      "sizeBytes": 112345678,
      "sha256": "64 位小写 SHA-256"
    },
    "index": {
      "sizeBytes": 2097152,
      "sha256": "64 位小写 SHA-256"
    },
    "preview": {
      "sizeBytes": 176444,
      "sha256": "64 位小写 SHA-256",
      "durationSec": 2
    }
  }
}
```

插件也接受 `files`、`result.artifacts`、`result.files`、`result` 以及根对象中的
同名产物位置，但服务应优先使用上面的 `artifacts` 结构。`preview.durationSec`
可选；若提供，插件会与下载后的真实 WAV 头时长比对。

### 下载训练产物

任务完成后，插件依次请求三个固定端点：

- `GET /v1/training-jobs/{jobId}/model`
- `GET /v1/training-jobs/{jobId}/index`
- `GET /v1/training-jobs/{jobId}/preview`

每个端点只接受 `200` 和原始文件字节，不跟随重定向，也不使用状态响应中的 URL。
`model` 与 `index` 只核对字节上限、准确大小和 SHA-256；`preview` 还必须是有效
WAV，真实时长在 0.25 秒到
`limits.training.maxPreviewDurationSec`（默认 60 秒）之间，并同时满足声明时长。
下载响应可用与翻唱相同的 `Content-Length`／`X-Whale-Size-Bytes`、
`X-Whale-Sha256`／`Digest` 与 `X-Whale-Duration-Sec` 响应头；响应头与完成状态
同时提供时必须一致。

插件会把产物写入用户所选音色目录中的独占 staging 目录，核对 `clipCount` 不超过
任务上限，生成引用本任务 ID、步数和摘要的本地 `manifest.json`，检查目录内不存在
符号链接、哈希一致后再原子改名发布。最终登记仍经过主机托管音色写入器验证；
服务自报的路径、文件名、URL 或“训练成功”标志不能绕过这些校验。

### 取消：`DELETE /v1/training-jobs/{jobId}`

已有远端训练 ID 时，只有用户明确点击取消才发送幂等 `DELETE`。`200`、`202`、
`204` 和 `404` 视为删除结果已确认并释放配置占用；`409` 在训练协议中表示取消
尚未确认，插件继续保留任务 ID、阻止修改引擎配置，并提供“重试取消”。这与翻唱
取消兼容旧服务的 `409` 终态约定不同。

## 安全与恢复规则

- 入队时固定执行后端和配置版本。已排队、正在运行或结果未知的任务不会被
  修改后的 URL 或令牌改跑另一个后端。
- 外部服务只声明翻唱能力时，训练仍在本机；声明训练能力后，新训练任务固定使用
  外部后端。对外部任务，能力检测、网络、下载或发布失败都直接给出稳定错误，
  不会静默把同一任务交给本机引擎重跑。
- 如果服务已经返回远端任务 ID，宿主重启后会继续查询该 ID 并下载、校验成品，
  不会再次提交 `POST /v1/cover-jobs` 或 `POST /v1/training-jobs`。训练恢复会
  使用已持久化的 `poll`、`download` 或 `publish` 边界继续，不从头训练。
- 新提交会在上传前保存实际片段起点。旧版随机片段任务若没有保存该起点，恢复
  会明确标记起点未知，不会重新随机并把它当作原任务元数据。
- 查询、下载和校验中的短暂网络错误或超时会做有限退避重试。重试耗尽，或者成品
  下载、校验、原子发布失败时，任务进入“待恢复”而不是普通可重提失败：插件继续
  保存远端 ID、阻止相同请求生成新的幂等键，并锁定普通配置修改。旧公网 HTTP 地址可按上文步骤验证迁移。
  用户可在任务中心执行“继续恢复”，插件会从原 ID 继续查询、下载和校验；若
  中断前已经完成下载验证，则只重试本地发布。也可执行“取消远端任务”，插件调用
  一次幂等 `DELETE`。取消请求暂时失败，或训练取消收到 `409` 时，仍保留占用并
  允许重试取消。
- 只有外部服务明确返回 `failed` / `cancelled`、成品已经原子发布，或用户取消且
  远端删除得到确认后，任务才进入可解除配置占用的普通终态。
- 提交响应丢失或连接在提交后中断、因而没有可靠任务 ID 时，任务进入
  “外部提交结果未知”。插件会暂停外部配置变更，也不会自动重发相同任务；因为
  缺少 ID，插件无法代为查询或发送远端取消。用户可在任务中心明确“取消并解除
  占用”，但界面会提示远端服务仍可能继续处理该请求，后续不会自动重发。
- 宿主关闭或本地连接中断不会冒充用户取消，不会向上游发送 `DELETE`。收到可靠
  远端 ID 的任务保留可恢复状态，等待宿主重新启动或用户下次明确操作。
- 外部任务不占用本机 GPU 互斥锁，也不与正在运行的本机任务形成虚假的状态
  共享。
- 只有明确、经校验的已完成翻唱才能进入作品库、歌单和 QQ 投递；只有经过
  大小、SHA-256、预览 WAV 与托管清单校验的训练结果才能登记为可选音色。
- 远程引擎返回的 `.pth` 仍属于可从外部到达的权重文件。大小、哈希和清单只能
  证明文件与约定结果一致、没有在下载后变化，不能证明该引擎可信或权重反序列化
  安全。用户必须只配置自己信任并有权使用的引擎；插件不会因为外部成功状态而
  把它自动视为“安全模型”。
- 服务端错误、协议字段和日志都按不可信输入处理，不能包含令牌、本机目录、
  QQ 目标或任意可执行命令。

## Docker 服务实现要求

后续容器镜像只需实现上述 HTTP 契约。容器应以固定版本或镜像摘要发布，
并满足以下部署边界：

- 本机 Docker 模式只把端口映射到 `127.0.0.1`，不要直接监听全部网卡。
- 模型和缓存放在用户明确选择并挂载的目录；不要自动下载未核验模型的权重。
- 训练实现必须显式处理 `training-v1`；未实现时在健康响应保持
  `capabilities.training: false`，不能接受后静默改用不兼容算法或伪造指标。
- 训练服务应按任务 ID 隔离样本、模型与索引，限制上传、并发、保留时间与返回
  文件大小，并对取消竞态保证同一幂等键不会生成第二份可计费训练。
- 容器以非 root 用户运行，限制 CPU、内存、临时磁盘与并发任务数。
- GPU 容器需要由用户启用 Docker、WSL2/相应的容器运行时与 NVIDIA GPU
  支持。Linux 与 Windows 都可由用户自行准备 Docker；插件只负责检测 URL 与
  能力，不把 Docker 安装描述成已经完成。
- 远程部署必须位于反向代理的 HTTPS 后面，启用强访问令牌，并限制上传体积、
  并发与任务保留时间。处理私人音频和音色训练样本的服务还应在隐私说明中披露
  数据用途、保存期限与删除方式。
- 镜像升级不改变协议语义；破坏性协议变化使用新的主版本号。

