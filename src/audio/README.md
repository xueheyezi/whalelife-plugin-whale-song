# 本地音频处理模块

本目录只处理本机音频与受控子进程，不接触 QQ、网页、账户或站点 Cookie。对外集成入口从 `index.ts` 导出。

## 正式翻唱流水线

```ts
import { CoverPipeline } from "./src/audio/index.ts";

const result = await new CoverPipeline().run(input, {
  signal,
  onProgress(event) {
    // event.stage / percent / message
  },
});
```

- 输入类型别名是 `PipelineInput`，工具链类型别名是 `PipelineToolchain`，结果是 `PipelineResult`。
- `sourceSha256`、`toolFingerprint` 和所选音色 `fingerprint` 必须是 64 位小写 SHA-256。
- 流水线仍支持 `voice.kind: "source-passthrough"` 以恢复历史任务；网页新任务、
  QQ 点歌和默认音色入口都拒绝它。新建任务使用 `"rvc"`，并提供本插件管理的模型、
  哈希和 RVC 环境。
- RVC 推理会显式传递说话人编号、索引混合比例、清辅音保护比例与响度混合比例，保证内置音色及导入音色的参数可复现并进入缓存配方。
- 顺序为探测、裁片、MSST 分离、可选主唱/和声分离、RVC 转换、EQ/去伪影、原唱 LUFS 对齐、混音、WAV/MP3 导出。
- 所有进程均通过 `execFile` 风格的 argv 注入，`shell` 始终为 `false`。
- 每个阶段都检查退出码、超时、取消和预期输出。成品先写临时目录，复制后逐文件校验 SHA-256，再原子改名发布；已有成品 ID 不会被覆盖。
- 返回结果包含 WAV/MP3 路径、字节数、SHA-256、实际时长、完整 `recipe` 与 `recipeHash`。浏览器层不得直接下发本机路径。
- 默认失败会保留工作目录供排查，但不会在最终成品目录留下半成品。

## 训练

`planTrainingSlices`、`parseSilenceDetect` 和 `planTrainingClipExtraction` 负责长音频的停顿识别、10–20 秒切片规划和受控 FFmpeg 抽片命令。`TrainingExecutor` 按固定顺序运行预处理、特征提取、训练、索引和试听。

训练输出在启动前必须不存在，结束后会检查非空文件并计算模型/索引哈希。`ManagedModelManifest` 标记 `createdBy: "whale-song-training"`，训练发布入口通过 `assertManagedVoiceModel` 校验自训练产物。用户主动导入的第三方 `.pth` 走独立入口，由 `VoiceImportService` 在受管暂存目录中使用 `weights_only=True` 的只读校验器和哈希/维度检查，不执行模型代码。`TrainingExecutor` 返回成功仅表示流程和文件校验通过，标准试听仍需由产品流程保留给用户确认。

## QQ 语音条大小

`planVoiceDelivery` 根据时长选择能放进 25 MiB 的最高质量 16-bit 单声道 PCM WAV，依次为 44.1 kHz、24 kHz、16 kHz。即使最低档仍超限时会返回 `deliverable: false`；控制层还必须用真实成品字节数再次核对，不能仅凭估算声称可发送。

## 验证

```powershell
node --test tests/audio/*.test.ts
```
