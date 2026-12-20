# yu1大肥鱼 · 声音模型说明

> **鲸鱼歌声集成说明（非原作者原文）**
>
> 鲸鱼歌声发行包不附带下列模型和索引文件。用户在插件内明确点击“一键下载并安装”
> 后，插件会从来源仓库的固定提交
> `d2315a3b91719c0b6086b974ca440c25db258bc0` 下载 `yu01.pth` 与
> `yu01_added_IVF902_Flat_nprobe_4_yu01_v2.index`，严格核对下表的大小及 SHA-256，
> 通过后保存到用户选择的音色模型目录。下载时不会发送用户账号、Cookie 或令牌。
> 模型作者为 **@铭言sir**，依 **CC BY-NC-SA 4.0** 使用；插件没有对模型文件作修改，
> 也不代表作者为鲸鱼歌声背书。以下为模型仓库原 README 正文，仅保留供来源核对。

> 一个基于 RVC v2 训练的中文语音转换模型：输入任意人声，输出 **yu1大肥鱼** 的音色。

| 项目 | 内容 |
| --- | --- |
| 模型名称 | **yu1大肥鱼** |
| 模型文件 | `yu01.pth`（历史命名，模型 id 为 `yu01`） |
| 作者 | **@铭言sir** · [B 站主页](https://space.bilibili.com/386992101) |
| 类型 | RVC v2 · 40k · 带音高（f0） |
| 输出采样率 | 40000 Hz |
| 索引文件 | `yu01_added_IVF902_Flat_nprobe_4_yu01_v2.index` |
| 许可 | **CC BY-NC-SA 4.0**（署名 · 非商业 · 相同方式共享） |
| 发布页 | 待补充（模型发布后在此填写） |

---

## 一、文件与校验

把下面两个文件放进 RVC 对应的目录即可使用（见「三、怎么用」）。

| 文件 | 放置位置 | 大小 | SHA-256 |
| --- | --- | --- | --- |
| `yu01.pth` | `assets/weights/` | 55,193,472 字节 | `736CF9B393E3BD98E1829D443DEBC678A23C527E18C87104964917E7D790B391` |
| `yu01_added_IVF902_Flat_nprobe_4_yu01_v2.index` | `logs/` 或 `assets/indices/` | 111,206,619 字节 | `BE36478D2E4E6F821F5E72AA4BAA4D09FAAE2378B7DFCEBF52B90F87407BF9E6` |

> 校验方式：`certutil -hashfile yu01.pth SHA256`（Windows）或 `sha256sum yu01.pth`（Linux/macOS）。

## 二、模型信息

从权重中读出的元信息：

```
version      : v2
f0 (音高)    : 1（带音高，支持变调）
sample rate  : 40000
spec channels: 1025
训练信息     : 300 epoch
speakers     : 109（emb_g 权重形状，见下方说明）
```

**关于 109 个音色槽位**：模型文件里的说话人嵌入是 109 个槽位。常规单音色模型请保持
`sid = 0`；其它编号的实际含义作者未逐一标注，不建议随意切换。

**推荐参数**（在 YuVoice Studio 里就是默认值）：

| 参数 | 推荐值 | 说明 |
| --- | --- | --- |
| 音高算法 `f0_method` | `rmvpe` | 质量最好；`harvest` 更稳，`pm`/`crepe` 备选 |
| 索引强度 `index_rate` | `0.75` | 越高越贴近本模型音色；0 则完全依赖模型本身 |
| 相似度保护 `protect` | `0.33` | 保护气声、清辅音；`0.5` 表示关闭 |
| 响度包络 `rms_mix_rate` | `0.25` | 保留原音频的响度起伏 |
| 变调 `f0_up_key` | `0` | 男声素材可尝试 `+5 ~ +12`，女声转男声用负数 |
| 输出采样率 | 跟随模型（40000） | 需要 44.1k/48k 时在工具里重采样 |

**能力与限制**

- 适合：说话、旁白、配音、二创翻唱等人声转换；
- 输出为 40 kHz 单声道；
- 语种与口音表现取决于训练素材，本仓库示例为中文；
- 长音频会自动分段处理，段落交界处可能有极轻微的响度差异；
- 模型不改变内容、只改变音色；输入噪声大时结果也会带噪声。

## 三、怎么用

### 方式 A：YuVoice Studio（推荐，图形界面）

1. 把 `yu01.pth` 放进 `rvc/assets/weights/`；
2. 把 `.index` 放进 `rvc/logs/`（或 `rvc/assets/indices/`）；
3. 双击 `YuVoiceStudio.exe` → 启动服务 → 打开工作台；
4. 在模型条里选择 **yu01**，拖入音频，点「开始转换」；
5. 试听 / A/B 对比 / 下载 WAV、MP3、FLAC。

### 方式 B：原版 RVC WebUI

1. 同样把 `.pth` 放到 `assets/weights/`，`.index` 放到 `logs/`；
2. 启动 WebUI → 推理页面 → 刷新模型列表 → 选择 `yu01.pth`；
3. 索引选择 `yu01_added_....index`，参数参考上表。

### 方式 C：HTTP API

```bash
curl -X POST http://127.0.0.1:7801/api/v1/convert \
  -F "file=@input.wav" \
  -F "model=yu01" \
  -F "f0_method=rmvpe" \
  -F "index_rate=0.75" \
  -F "protect=0.33" \
  -o output.wav
```

```python
import requests
with open("input.wav", "rb") as fh:
    r = requests.post(
        "http://127.0.0.1:7801/api/v1/convert",
        files={"file": fh},
        data={"model": "yu01", "f0_method": "rmvpe", "index_rate": 0.75},
        timeout=600,
    )
open("output.wav", "wb").write(r.content)
```

## 四、训练素材与授权声明

> 这一节需要模型作者补充后，再正式公开发布。

- 训练素材来源：待作者补充（例如：本人录音 / 已获授权的素材 / 公开数据集名称与链接）
- 素材采集方式与授权范围：待作者补充
- 是否包含他人声音：待作者说明
- 模型用途限制：仅限非商业用途（见下方许可），商业使用需另行获得作者书面授权

**作者应确保**：对训练素材拥有合法使用权，且已取得声音本人（如涉及真人）的同意；
不包含未成年人隐私、他人未公开录音等敏感内容。

## 五、许可协议

本模型采用 **Creative Commons Attribution-NonCommercial-ShareAlike 4.0
International（CC BY-NC-SA 4.0，署名—非商业性使用—相同方式共享 4.0 国际）**。

协议全文见仓库根目录 [LICENSE](LICENSE)，官方地址：

- 协议摘要（中文）：https://creativecommons.org/licenses/by-nc-sa/4.0/deed.zh-hans
- 协议全文：https://creativecommons.org/licenses/by-nc-sa/4.0/legalcode.zh-hans

### 你可以

- **共享**：复制、分发本模型；
- **演绎**：修改模型、做微调、或基于它创作新作品（如翻唱、配音）。

### 你必须

- **署名（BY）**：注明作者 **@铭言sir**（附 B 站主页链接），说明是否修改过，并附协议链接；
- **非商业（NC）**：不得用于商业目的。包括但不限于：付费配音服务、商业广告、
  付费课程、商业游戏/影视、以本模型为卖点的付费产品或会员服务。
  商业授权请联系作者；
- **相同方式共享（SA）**：基于本模型微调/改造后发布，必须同样使用 CC BY-NC-SA 4.0
  （或兼容协议）授权，不能改成更宽松或闭源的条款。

### 建议署名格式

> 声音模型：**yu1大肥鱼** by **@铭言sir**（https://space.bilibili.com/386992101），
> 依 CC BY-NC-SA 4.0 使用。本作品对模型未作修改。

## 六、禁止用途

无论许可如何，以下用途均不被允许：

1. 冒充他人身份、伪造他人言论，或用于诈骗、骚扰、诽谤；
2. 未经声音本人同意，将其声音用于商业或公开传播；
3. 制作色情、暴力、歧视、仇恨内容；
4. 伪造新闻、政治人物发言等误导性内容；
5. 任何违反所在地法律法规的用途。

使用本模型生成的内容，建议主动标注「AI 合成 / 声音由 AI 转换」。

## 七、引用

```bibtex
@misc{yu1dafeiyu2026,
  title        = {yu1大肥鱼 声音模型（RVC v2 · 40k）},
  author       = {铭言sir},
  year         = {2026},
  howpublished = {\url{https://space.bilibili.com/386992101}},
  note         = {Licensed under CC BY-NC-SA 4.0}
}
```

## 八、免责声明

本模型按「现状」提供，不附带任何明示或暗示的担保。模型输出由使用者自行负责；
因滥用、侵权或违法使用产生的后果由使用者承担，作者不承担相关责任。

模型基于 RVC（Retrieval-based Voice Conversion）训练，RVC 项目本身遵循 MIT 协议：
https://github.com/RVC-Project/Retrieval-based-Voice-Conversion-WebUI

## 九、版本

| 版本 | 日期 | 说明 |
| --- | --- | --- |
| v1.0 | 2026-11-29 | 首个公开版本，RVC v2 / 40k / 带索引 |
