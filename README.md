# 鲸鱼歌声（Whale Song）

鲸鱼歌声是一个面向 [WhaleLife](https://github.com/iinukami/whalelife) 的社区插件：
它可以让主人在 QQ 私聊里点歌，自动准备原曲、完成人声分离、音色转换、混音，
再把唱好的声音发回原私聊；翻唱与音色训练默认在本机运行，也可以按需交给本机
Docker 或用户自己的远程 HTTPS 歌声引擎。主人也可以在插件页面导入有权使用的本地歌曲、导入已有 RVC 音色、训练多个专属音色、创建歌单，并用播放器管理全部成品。

> 版本状态：本仓库 Release 与商店已审核版本可能不同，商店安装以公开目录为准。鲸鱼歌声不是
> WhaleLife 官方插件。插件不包含开发者或任何用户的私人音色、歌曲、训练样本、
> 历史权重、账号、Cookie 或密钥，也不把公开“大肥鱼”模型的权重打进发行包。
> 用户首次点击安装后，插件才会从作者固定链接下载并校验该模型。

## 能做什么

- **首次准备**：先检查本机已有的 NVIDIA GPU、Python、FFmpeg/FFprobe、MSST、RVC
  和官方 QQ 服务，只安装缺失组件；工具安装、原曲保存、成品导出与音色模型会自动
  获得四个独立的默认目录，用户也可以在主机页面改选。
- **多音色库**：新安装提供“大肥鱼”RVC v2 音色的一键下载安装入口，
  用户无需先训练自己的声音；安装完成后即可设为默认并在创作室使用。旧“原声伴唱”
  仅保留为历史任务和内部兼容记录，不再出现在正式界面或作为新任务默认。用户也可以
  导入已训练好的 `.pth` 模型与可选
  `.index` 索引，或上传一段长音频、多个文件或样本文件夹，自动切成约 10–20 秒
  片段、体检并训练多个可命名音色。内置音色只读，用户自训与导入音色可重命名、
  设为默认或删除。
- **创作室**：默认从本地文件、文件夹或已保存的本机曲库选用原曲；可自填有权访问的 Navidrome / OpenSubsonic 音乐库。可分别选择整首、精选片段和 QQ 语音条输出，并可通过
  QQ 文件接口投递 MP3，设置片段、
  语音长度、升降调、主唱/和声、EQ 与去伪影、响度对齐等选项。升降调字段会提示：
  女声唱男声歌曲时可先尝试升 2 个半音（`+2`），再按试听结果微调。
- **成品播放器**：全部成品自动归档；可以建立多个歌单，将同一成品加入或移出多个
  歌单，按当前歌单顺序播放、随机播放、单曲循环或列表循环。频谱来自浏览器的真实
  Web Audio 分析，暂停时停止运动。
- **QQ 自动点歌**：宿主的当前 QQ 私聊会话调用插件工具后，任务立即入队；后台自动
  匹配本地歌曲（未找到时提醒先导入），完成分离、转换、混音，再把成品
  以语音条或 MP3 发回原私聊并核对平台回执。
- **可选外部歌声引擎**：首次准备页可以填写本机 Docker 的环回 HTTP 地址，或用户
  自己的公网 HTTPS 歌声引擎。主机会先检查协议与能力：翻唱仍按既有流程上传选定
  歌曲与所需模型；当服务声明 `training` 能力时，新音色训练也可以交给外部服务，
  下载并校验模型、索引和试听后再进入本地音色库。训练样本只在上传前得到用户明确
  确认后才发送；只声明翻唱能力的服务仍保留本机训练。远程模式会在配置与提交处
  明确提示上传内容。
- **手机访问**：页面带桌面与约 390px 手机布局、底部主导航、44px 触控区、安全区和
  原始音频流上传；手机通过 WhaleLife 主机统一的局域网登录与页面转发访问，本插件
  不另开监听，也不保存一套独立的设备密码或令牌。

## 演唱效果

创作室默认采用「自然演唱 · 默认」。本机引擎使用 RMVPE，索引默认关闭，动态混合比例
为 0.75，辅音保护为 0.33。主唱、无独立和声时的主唱、和声与伴奏默认均为 100%。
配置和声分离模型后只替换主唱，保留原曲的和声和立体声伴奏。缺少该模型时一起转换人声。
单声道语音条在混音后按投递要求转换。

「分轨音量」「换声与动态」「音质与空间」可调音量、声道、音高算法、音色索引、动态、
均衡、降噪、去齿音、房间混响和限幅。动态去齿音和混响使用本机 RVC 环境中的 NumPy。
「设为默认」保存当前效果和升降调，之后网页和 QQ 点歌都会使用。单次改动不影响历史
作品或已排队任务。「恢复默认」先恢复当前表单，再点「设为默认」可长期使用。
外部引擎需要声明对应能力才会收到高级参数，兼容旧服务时仅显示基础开关。

## 安装到 WhaleLife

本仓库的清单入口是 `plugin.yaml`，插件 ID 为 `whale-song`，`index.ts` 导出
`apply(ctx)`。它使用 WhaleLife 的公开插件 API 1.0.0，声明必需依赖 `web`、可选
依赖 `qq`。

请通过所用 WhaleLife 版本提供的社区插件本地安装入口加载本目录；宿主官方说明见
[architecture/PLUGINS.md](https://github.com/iinukami/whalelife/blob/main/architecture/PLUGINS.md)。
不要用本仓库覆盖 WhaleLife 主程序，也不要手工改宿主安装目录中的其他插件。安装
入口的位置随宿主版本可能变化；最终上架包如声明了不同的安装格式，应以商店安装器
为准。

### 运行前提

- WhaleLife 插件 API 1.0.0 及公开 `web` 能力。
- 支持 Windows 10/11 x64 与 Linux；自动训练和 RVC 推理需要受支持且驱动完整的
  NVIDIA GPU。本地管理、歌曲导入和旧历史任务兼容不要求私人音色模型；内置大肥鱼、
  用户导入或自训 RVC 音色需要可用的 RVC 推理环境，实际分离仍需安装
  FFmpeg/MSST 并验证可用。Linux 会探测 `PATH`、常见 `bin/python3`、venv 与
  RVC 相邻环境中的现有工具，缺失的 FFmpeg/Python 通过官方来源手动安装并填写路径，
  不会误用 Windows 专属受控安装包。
- 外部歌声引擎是可选能力，默认不启用。使用本机 Docker 时需要用户自行准备容器
  运行时和兼容 `whale-song-engine/v1` 的服务；使用远程模式时只接受有效的 HTTPS
  地址，并提供可选的 Bearer 访问令牌。服务可以分别声明翻唱与训练能力；训练能力
  还需提供样本与产物上限。协议与部署要求见
  [docs/external-engine.md](docs/external-engine.md)。
- 发行包不包含内置大肥鱼的 `.pth` 与 `.index` 权重。用户第一次在首次准备页点击
  “一键下载并安装”时，插件从 ModelScope 作者仓库的固定提交下载合计 166,400,091
  字节（约 158.7 MiB）的模型与索引，分别核对固定大小和 SHA-256 后安装到用户选择的
  音色模型目录；下载中断时保留可续传 `.part`。安装完成后，本机推理不依赖该网络
  地址，除非用户另行选择启用外部翻唱或训练引擎。
- Node.js 24 或更新版本用于宿主和本仓库的开发检查。插件被宿主加载时不另起
  Electron 应用或独立公网服务。
- QQ 自动点歌需要宿主安装并启用官方 `qq` 插件；它缺失时，网页、歌曲、训练和
  本地成品功能仍可用，只是不会注册 QQ 相关工具或显示发送按钮。
- 首次启动会创建并保存四个默认目录；已有选择不会被覆盖，手机或局域网会话仍看不到
  主机绝对路径。插件还会在宿主安装根及用户配置的工具根内做有界、无链接扫描，自动
  识别 FFmpeg、MSST/和声模型和 RVC 的现有布局，不读取其他插件的数据或配置。
  环境检查会实际运行 FFmpeg/FFprobe、验证 MSST 配置和必需的 Python 模块依赖；只有
  通过验证的新路径才会写入设置，失效的旧路径会在确认原值未变化后安全迁移。
- 自动受控安装清单当前包含 Windows x64 的 FFmpeg 9.0.2 essentials build 与
  Python 3.11.9 embeddable runtime；两者均是固定来源、固定哈希的上游发布包，不会
  随本仓库分发。安装器在下载前展示版本、来源、空间与许可证，下载文件写入原曲保存
  目录，校验并解压后的工具写入工具安装目录。
- 受控 Python 只是基础运行时，不包含 `torch`、`faiss` 或 RVC/MSST 依赖。MSST、RVC
  仓库及其依赖、分离/RVC 模型和 GPU 驱动需要用户预先安装或显式配置；缺失时页面
  提供官方下载入口和“已有目录”配置入口，插件不把这些组件伪装成可自动安装的一键包。
- RVC 的“推理就绪”和“训练就绪”分开检测。推理可用但 `trainingReady: false` 时，
  创作室仍可选择已安装的内置大肥鱼或已配置的其他 RVC 音色；“自动训练”会保持禁用，并提示补齐 RVC
  训练脚本与所需预训练资源。内置大肥鱼与用户导入音色也需要可用的 RVC 推理环境；
  导入已有音色前还要求配置 RVC Python，供主机在隔离的 `weights_only=True` 进程中
  验证模型结构、维度与索引兼容性。

## 使用 Docker 外部引擎（推荐）

鲸鱼歌声提供可选的外部歌声引擎镜像 **`youning86/whale-song-engine:cuda12`**：翻唱（MSST 人声分离、RVC 换声、混音、MP3 导出）与音色训练在 GPU 容器内完成，WhaleLife/插件只负责页面、任务队列与上传下载。

> **声明：镜像不包含任何模型权重和声色（声线）文件，需要单独下载后放到宿主机挂载的 `/models` 目录。**
>
> - **内置大肥鱼声线**（CC BY-NC-SA 4.0，非商业使用）：[ModelScope `seed200/MYSIR_DFY_YU1`](https://modelscope.cn/models/seed200/MYSIR_DFY_YU1)
>   - 模型：[yu01.pth](https://modelscope.cn/models/seed200/MYSIR_DFY_YU1/resolve/d2315a3b91719c0b6086b974ca440c25db258bc0/yu01.pth)（55,193,472 字节）
>   - 索引：[yu01_added_IVF902_Flat_nprobe_4_yu01_v2.index](https://modelscope.cn/models/seed200/MYSIR_DFY_YU1/resolve/d2315a3b91719c0b6086b974ca440c25db258bc0/yu01_added_IVF902_Flat_nprobe_4_yu01_v2.index)（111,206,619 字节）
> - **MSST 人声分离权重**：[KimberleyJSN/melbandroformer · MelBandRoformer.ckpt](https://huggingface.co/KimberleyJSN/melbandroformer/resolve/main/MelBandRoformer.ckpt)（放到 `msst/MelBandRoformer_kim.ckpt`）
> - **RVC 基础权重（预训练 / HuBERT / RMVPE）**：[lj1995/VoiceConversionWebUI](https://huggingface.co/lj1995/VoiceConversionWebUI/tree/main)（取 `pretrained_v2/f0G40k.pth`、`f0D40k.pth`、`hubert_base/`、`rmvpe.pt`）
> - 自定义声线：外部引擎模式下插件任务会自行上传所选 RVC 模型/索引；也可手动放到 `models/voices/<id>/`（一个 `.pth` + 可选 `.index`）；目前插件固定自动识别的是内置大肥鱼声线。

部署时直接从 Docker Hub 拉取镜像即可：

```bash
docker pull youning86/whale-song-engine:cuda12

docker run -d --name whale-song-engine \
  --restart unless-stopped \
  --gpus all --shm-size 2g \
  -p 9880:9880 \
  -p 127.0.0.1:9881:9881 \
  -v /宿主机/models:/models:ro \
  -v /宿主机/engine-data:/data \
  youning86/whale-song-engine:cuda12
```

### 下载并挂载模型权重与声线

镜像只含运行环境，**模型权重与声线需要单独下载**。先在宿主机准备目录（Linux/macOS 示例，Windows 把路径换成盘符目录即可）：

```bash
mkdir -p whale-song-models/{msst,rvc/pretrained_v2,rvc/hubert_base,rvc/rmvpe,voices/dfy}
mkdir -p whale-song-data
```

目录结构必须为：

```text
whale-song-models/                     # 挂载到容器 /models（只读）
├── msst/
│   └── MelBandRoformer_kim.ckpt       # 913,106,900 字节
├── rvc/
│   ├── pretrained_v2/
│   │   ├── f0G40k.pth                 # 73,106,273 字节
│   │   └── f0D40k.pth                 # 142,875,703 字节
│   ├── hubert_base/
│   │   ├── config.json
│   │   ├── preprocessor_config.json
│   │   └── pytorch_model.bin          # 189,206,711 字节
│   └── rmvpe/
│       └── rmvpe.pt                   # 181,184,272 字节
└── voices/
    └── dfy/                           # 内置大肥鱼（插件自动识别）
        ├── yu01.pth                   # 55,193,472 字节
        └── yu01_added_IVF902_Flat_nprobe_4_yu01_v2.index  # 111,206,619 字节
whale-song-data/                       # 挂载到容器 /data（可写）
```

下载命令（`curl -L` 会跟随重定向；也可用浏览器打开链接另存并改成上述文件名）：

```bash
# 大肥鱼声线（ModelScope）
curl -L -o whale-song-models/voices/dfy/yu01.pth \
  "https://modelscope.cn/models/seed200/MYSIR_DFY_YU1/resolve/d2315a3b91719c0b6086b974ca440c25db258bc0/yu01.pth"
curl -L -o whale-song-models/voices/dfy/yu01_added_IVF902_Flat_nprobe_4_yu01_v2.index \
  "https://modelscope.cn/models/seed200/MYSIR_DFY_YU1/resolve/d2315a3b91719c0b6086b974ca440c25db258bc0/yu01_added_IVF902_Flat_nprobe_4_yu01_v2.index"
# MSST 人声分离（Hugging Face）
curl -L -o whale-song-models/msst/MelBandRoformer_kim.ckpt \
  "https://huggingface.co/KimberleyJSN/melbandroformer/resolve/main/MelBandRoformer.ckpt"
# RVC 基础权重（Hugging Face）
curl -L -o whale-song-models/rvc/pretrained_v2/f0G40k.pth \
  "https://huggingface.co/lj1995/VoiceConversionWebUI/resolve/main/pretrained_v2/f0G40k.pth"
curl -L -o whale-song-models/rvc/pretrained_v2/f0D40k.pth \
  "https://huggingface.co/lj1995/VoiceConversionWebUI/resolve/main/pretrained_v2/f0D40k.pth"
for f in config.json preprocessor_config.json pytorch_model.bin; do
  curl -L -o "whale-song-models/rvc/hubert_base/$f" \
    "https://huggingface.co/lj1995/VoiceConversionWebUI/resolve/main/hubert_base/$f"
done
curl -L -o whale-song-models/rvc/rmvpe/rmvpe.pt \
  "https://huggingface.co/lj1995/VoiceConversionWebUI/resolve/main/rmvpe.pt"
```

固定 SHA-256（可用 `sha256sum` 核对）：

- `yu01.pth`：`736cf9b393e3bd98e1829d443debc678a23c527e18c87104964917e7d790b391`
- index：`be36478d2e4e6f821f5e72aa4baa4d09faae2378b7dfcebf52b90f87407bf9e6`
- `MelBandRoformer_kim.ckpt`：`87201f4d31afb5bc79993230fc49446918425574db48c01c405e44f365c7559e`

挂载到容器（`-v` 左边是刚才的宿主机目录）：

```bash
docker run -d --name whale-song-engine --restart unless-stopped \
  --gpus all --shm-size 2g \
  -p 9880:9880 -p 127.0.0.1:9881:9881 \
  -v "$(pwd)/whale-song-models:/models:ro" \
  -v "$(pwd)/whale-song-data:/data" \
  youning86/whale-song-engine:cuda12
```

注意 `-v` 挂载源必须是包含 `msst/`、`rvc/`、`voices/` 的那一层目录，不能只挂 `/models/msst`。Windows Docker Desktop 可写成 `-v <盘符>:/whale-song/models:/models:ro -v <盘符>:/whale-song/data:/data`。启动后可在插件里点「保存并启用」，再到首次准备页大肥鱼卡片点「检测声线」。

- **模型目录 `/models`（只读）**：
  - `msst/`：人声分离权重（如 `MelBandRoformer_kim.ckpt`）
  - `rvc/`：RVC 预训练、`hubert_base/`、`rmvpe/`
  - `voices/dfy/`：内置大肥鱼声线的 `yu01.pth` 与 `yu01_added_IVF902_Flat_nprobe_4_yu01_v2.index`；也可按 `voices/<id>/` 放其他声线（一个 `.pth` + 可选 `.index`）
- **运行数据 `/data`**：任务、上传与产物，需可写并持久化。
- **端口**：
  - `9880`：主口，可信私网内跨机器访问（例如 WhaleLife 在 NAS、引擎有 GPU 的 Windows/另一台 Linux），地址填 `http://<宿主机IP>:9880`；如设置环境变量 `WHALE_SONG_TOKEN=<令牌>` 则需在插件里填相同访问令牌，不设置则无需令牌。
  - `127.0.0.1:9881`：同机免令牌口（只绑定宿主机回环；同一 Docker 网络 `whale-net` 内也可通过 `http://whale-song-engine:9881` 访问），适合 WhaleLife 与引擎在同一台机器。
- **传输限制**：HTTP 会明文传输令牌和文件，仅适用于回环地址或可信私网（RFC 1918、IPv6 ULA，包括 Docker 网络）。公网请使用 HTTPS，HTTPS 域名的全部解析结果必须是公网地址。
- **插件配置**：在主机的首次准备页 →「外部引擎」→ 协议/地址/端口填上面地址，点「保存并启用」。连接成功后标题显示「外部翻唱可用 / 外部声音训练可用」。
- **升级后恢复旧公网任务**：原 HTTP 地址被阻止时，先为原主机配置有效的 HTTPS，再在 WhaleLife 主机页面点「验证并迁移到 HTTPS」。需要认证时重新输入令牌。核对任务编号成功后，可从任务中心恢复或取消原任务。[迁移条件和步骤](docs/external-engine.md#迁移旧公网-http-任务)
- **使用挂载声线**：外部引擎模式下，大肥鱼卡片不显示「仅主机可安装」而显示「检测声线」；点击后插件调用引擎 `GET /v1/voices` 核对宿主机挂载的 `yu01.pth` 与 index 的固定 SHA-256，通过后即标记可用，翻唱任务直接引用引擎挂载声线（不再上传模型/索引）。在引擎宿主机把大肥鱼文件放进 `models/voices/dfy/` 即可。
- **切换回本机**：外部引擎面板点「改用本机引擎」会清空外部配置并恢复本机环境检查；本机与外部引擎二选一，健康检查失败时不会静默切回本机。
- 镜像与协议说明、宿主机权重布局和排错见引擎仓库 README（若使用本机源码构建，镜像名同样可打成 `youning86/whale-song-engine:cuda12`）。

### 本地开发检查

仓库使用 Node 24、原生 TypeScript 执行与 `node:test`。开发检查前需先按 `package.json`
安装开发依赖；这些依赖不会进入运行包：

```powershell
npm run check
npm test
node --test tests/web/ui-contract.test.mjs
npm run build
npm run verify-dist
npm run test:browser
```

浏览器烟测需要本机安装了 Edge、Chrome 或 Chromium，或在 `WHALE_SONG_BROWSER`
中指定可执行文件；没有浏览器时本地默认跳过，CI 的 Linux x64 与 Windows x64
任务会强制运行。GitHub Actions 还会检查 Linux x64、Linux arm64、Windows x64 的
类型与自动测试，并独立校验发行目录和使用固定版本 WhaleLife 打包器生成的预览包，
但不会自动发布。真实验收还必须使用宿主、真实工具链和受信任的外部测试引擎执行；
单元测试中的可控进程不代表已经验证用户显卡、真实远程训练或真实账号发送。

内置模型与索引在用户设备安装后合计约 158.7 MiB，其中 `voice.index` 为
106.1 MiB。开发工作区可以保留本地验证副本，但 `npm run build` 会明确跳过二者，
`npm run verify-dist` 和 `npm run verify-package` 会拒绝它们进入 `dist` 或
`.wlpkg.gz`；发行包只包含 `assets/voices/dfy/` 下的许可、来源说明和作者 README。
因此无需为了这两个权重文件配置 Git LFS；正式提交时也不应把 `.pth` 或 `.index`
加入版本库。

若需要从同局域网手机访问，应先在 WhaleLife 主机的网络/控制台设置中启用其局域网
访问并设置登录密码，再通过主机提供的地址打开本插件页面。主机配置应只面向私有
局域网，不开放 UPnP 或公网端口转发；插件自身不会修改这些设置，也不能代替宿主
登录认证。建议同时遵循宿主关于强密码、HTTPS/反向代理和撤销访问的说明。

## 第一次使用

1. 打开鲸鱼歌声设置页，等待环境探测结束。四个默认目录会自动创建；需要时可以分别
   改选“工具安装目录”“原曲保存目录”“成品导出目录”和“音色模型目录”，保存后
   主机验证目录可写性，取消选择不会改动已保存目录。
2. Windows 可按提示一键安装或修复清单内的 FFmpeg/Python；Linux 通过官方页面用
   系统包管理器安装，或填写已有可执行文件。已经存在于支持布局、`PATH`、venv 或
   RVC 相邻环境中的 MSST、RVC 会自动识别。缺失的 RVC、MSST 与显卡驱动可从页面
   打开官方下载入口，安装后重新检查，或直接使用“已有目录”配置入口。受控安装器的
   中断下载包写入原曲保存目录，解压后的工具本体只写入工具安装目录。
3. 如果已经有兼容的外部服务，可以在同一首次准备页展开“外部引擎 URL”，保存
   地址与可选令牌并检测连接。没有填写时始终使用本机流程；填写后新任务按页面显示
   的真实能力执行，健康检查失败时不会静默切回本机。只有服务声明训练能力且主机
   验证通过后，训练才会交给外部引擎；上传样本前界面会再次说明并取得明确确认。
   手机和局域网会话可以查看状态和检测挂载声线，不能查看地址或令牌，也不能修改该配置。
4. 音色库展示“大肥鱼”。首次使用点击“一键下载并安装”，主机将从固定
   ModelScope 提交下载模型和索引、核对大小与 SHA-256、原子安装到音色模型目录并在
   成功后设为默认；界面保留来源链接和错误重试入口，取消或断网不会留下半安装。
   旧版本保存的“原声伴唱”默认值会迁移到大肥鱼，已有且就绪的自定义或导入音色默认
   选择会保留。如果已有自己训练好的 RVC 音色，点击“导入已有音色”，填写显示名称
   并选择必需的 `.pth`
   和可选的 `.index`；文件校验通过后只保存在本机受管音色目录。若要训练新声音，
   选择长音频、多个文件或样本目录，查看自动切片与体检结果，选择训练步数并参考
   本机耗时区间；本机训练要求 `trainingReady`，外部训练则要求外部服务就绪。
   训练结束后先试听。
5. 进入创作室，导入本地文件或选择已有的本地原曲，选音色与输出，然后开始翻唱。
   升降调旁会提示女声唱男声歌曲可先尝试升 2 个半音（`+2`），该值只是起点，应按
   实际原调与试听效果微调。
6. 在后台任务中查看真实阶段、进度、错误与取消。外部翻唱或训练遇到暂时断网时，
   可从任务中心继续恢复原远端编号或重试取消；无法确认的训练提交只能由用户明确
   放弃追踪，插件不会自动重发。成品进入播放器后可建立歌单、播放或导出，能否发
   QQ 由当前官方能力与真实文件大小决定。

工具安装、原曲保存、成品导出和音色模型目录都是主机路径，不会因网页选择器限制而把
服务器目录当成浏览器目录。桌面长音频入口选择单个文件，样本文件夹入口选择目录；
手机没有可靠的目录选择能力，会改为单文件或多个文件选择，由主机执行相同的类型和
大小验证。

## QQ 私聊自动点歌

在宿主模型根据当前 QQ 私聊选择调用插件工具时，可以使用以下表达：

- “让鱼唱一下《某首歌》”
- “随便唱个片段”
- “唱整首发成语音条”
- “把整首 MP3 发给我”
- “用某某音色唱这首歌”
- “唱整首《雨爱》，不用发到 QQ，我去插件播放器听。”
- 制作中也可以补充“刚才那首继续唱，但不用发了。”

只存播放器的要求仅对这次点歌有效。点名默认制作整首，随机默认制作片段，也可以指定片段时长。
制作中改为只保存会保留原来的长度。成品生成后无法拦截或撤回已提交的发送。
可以在「鲸鱼歌声 → 成品播放器」听歌，或在原私聊中询问进度。

主机播放器的「发到 QQ」可以在试听后手动发送当前成品的 MP3。QQ 点歌固定发回原私聊。
创作室作品需要确认收件人，只能选择仍有已验证点歌记录的好友。发送前会显示 QQ 尾号。
这次手动发送不会改变后续点歌的设置。已确认送达或回执未知的文件不能重复发送。

对外的工具为：

| 工具 | 作用 |
| --- | --- |
| `whale_song_sing` | 创建后台点歌任务，默认按请求选择整首、片段、语音条或 MP3 音频文件；返回时只会说任务已入队，不虚报已经唱完 |
| `whale_song_status` | 查询当前 QQ 私聊最近任务或指定任务，包括语音条与音频文件各自的投递状态 |
| `whale_song_player_only` | 将当前私聊最近一次或指定的制作中任务改为只存播放器，不中断制作 |
| `whale_song_cancel` | 取消当前 QQ 私聊中尚未完成的任务 |

工具只接受当前工具会话提供的可信 QQ 私聊目标，并校验完整权限和非临时上下文；
调用者不能通过参数指定另一个 QQ 号。插件本身不拦截任意聊天消息；语音指令由
宿主的当前会话模型理解后调用工具。

入队后依次找歌、探测、分离、转换、混音和导出。设为 `delivery_format=player` 时跳过 QQ 投递和结果通知。歌曲查找会先
按请求使用指定本机歌曲；需要自动匹配时扫描已配置的原曲目录。本机无匹配时默认停止并提示导入。只有在主机另行勾选网站点歌时，新的 QQ 点名请求本地未命中后才会查询保存的音乐库，并只接受唯一同名歌曲。随机点歌只选本机歌曲。QQ 工具参数不能覆盖网站或读取主机路径。
语音条会核对 WAV 路径内文件、大小和 SHA-256，并通过官方 QQ 插件的公开
`sendMedia`/`mediaDelivery` 接口取得可靠平台消息 ID；音频文件则核对 MP3 路径、
大小和 SHA-256，并通过官方 `sendFile` 接口发送。

### QQ 发送边界与回执

本项目按运行时能力分别探测 WAV 语音条与文件发送：

- 语音条按 25 MiB 上限和实际成品字节数判断。估算或实际大小超限时，任务在重工作
  前拒绝 QQ 投递，并提示缩短片段或选择语音条，不会把不可发送的按钮显示为可用。
- 官方 QQ 插件 `0.31.0` 仍可使用 `sendMedia` 发送 WAV 语音条。官方 `0.32.0`
  额外公开 `outboundFileApiVersion === "1.0.0"` 和 `sendFile`；探测到该能力后，
  网页和 QQ 工具才开放 MP3 文件发送，否则显示具体原因，不会回退到 OneBot 私有接口。
- 文件接口只接收可信目标、安全文件名、标准 Base64、稳定 `actionId` 和取消信号。
  单个 MP3 必须核验持久化的大小及 SHA-256；官方默认单项限额为 20 MiB（硬上限
  25 MiB），未公开可查询的具体限额，因此插件按保守的 20 MiB 判断可发送性。
- 语音条与 MP3 分别保存 `deliveries.voice` 和 `deliveries.file`；发送过语音条
  不会阻止随后单独发送 MP3，旧状态里单一的 `delivery` 会按语音记录迁移并继续保留
  为最近一次投递的摘要。
- 插件按服务端生成的稳定 `actionId` 提交一次。只有 `confirmed: true`、
  `status: "sent"` 和有效非零 `messageId` 同时成立才算成功；文件
  `not_submitted` 明确未提交时记录 `not_sent`，之后的显式人工重试使用新的
  `:file:retry-N` 动作编号。语音条人工重试继续沿用原动作并显式传入 `retry: true`。
- 调用异常、超时、宿主中断或回执不完整时记录 `uncertain`。宿主会再查询一次
  `mediaDelivery`，但仍不能确认时不宣称失败成功混用，也绝不自动重发。
- 任一格式处于 `uncertain` 时会阻止该任务继续改发另一种格式。已成功发送后再补发
  一条简短文字说明；补发说明的失败不会改写已确认的投递。任务失败时也会尽量说明
  真实原因。

“发送语音条”与“发送音频文件”是不同的输出形式；整首文件投递会使用常规立体声
44.1 kHz 混音和 MP3 导出，不受 WAV 语音条的时长限制。网页与 QQ 工具都会显式
区分这两个概念。

## 歌曲来源、声音与授权

创作室 → 音乐网站的地址默认留空，不会自动查询或下载；早期预填地址及内部试验版的联网同意不沿用，不会删除已导入的原曲。正式支持有权访问的 Navidrome / OpenSubsonic 音乐库，不是通用网页抓取。0.4.18 内部测试用的煎饼搜自动适配未在公开授权来源核实，0.4.19 不包含该自动适配；普通浏览器合法取得的文件仍可手动导入。本版无需额外安装浏览器。

1. 在自己的 Navidrome 或有权访问的 OpenSubsonic 音乐库开启下载，使用有权使用的音频及歌词。在 Navidrome 的 “Players & API keys” 生成专用 API Key（请勿使用管理账号密码）。服务器需要提供可信证书的 HTTPS 服务地址。
2. 在 WhaleLife **主机**页面填写服务首页（如带部署前缀则保留该前缀，不需要写 `/rest`），填入 API Key，确认素材使用权限后保存。地址和开关可保留，API Key 只在当前进程内存，宿主重启或更换地址后要重新输入。不会在本地设置、日志、播放页面或包内保存密钥。点击清除使其立即失效；如果不再使用，也可在音乐库撤销专用 key。
3. 搜索后选择明确的曲目、确认下载。音频只通过官方 `download` 接口获取，不使用任意外链；拒绝下载、重定向、证书不受信任等错误不会绕过。扩展支持同曲同步歌词时可单次另选，或在主机额外开启「下载音频时一并保存歌词」；歌词不可用时不会回滚音频。
4. QQ 仅在另行勾选且新发的实名点歌本机找不到唯一匹配时，才用同一授权音乐库。随机点歌仍只用本机；不会自动替 QQ 获取歌词。已配对的手机可继续使用本机曲库和成品，不显示音乐库地址、密钥或远程查库入口。

官方接口见 [Navidrome 文档](https://www.navidrome.org/docs/developers/subsonic-api/) 和 [OpenSubsonic 同曲歌词接口](https://opensubsonic.github.io/docs/endpoints/getlyricsbysongid/)。一般部署需要可信的公网 HTTPS 域名与标准 443；不放开任意内网。管理员自行在同一宿主运行音乐库时，可在启动进程里显式设置 `WHALE_SONG_OPENSUBSONIC_LOOPBACK_ORIGIN=https://127.0.0.1:指定高位端口`，只信任设置的那一个字面 TLS 来源，仍要求系统/进程信任的证书；不要关闭证书校验。当前不支持任意家庭局域网地址直连。

请只处理你有权使用的录音、伴奏、歌曲和声音。自训音色前应取得被录音者的明确
授权。插件不会把旧项目或开发者的私人音色打包给用户；“大肥鱼”是唯一提供插件内
一键下载的第三方公开模型，作者为 `@铭言sir`，来源为
[`seed200/MYSIR_DFY_YU1`](https://modelscope.cn/models/seed200/MYSIR_DFY_YU1)，
采用 CC BY-NC-SA 4.0。发行包只保存许可、来源说明与作者原始 README；模型和索引
由用户明确点击后从固定提交
`d2315a3b91719c0b6086b974ca440c25db258bc0` 下载，并核对固定大小和 SHA-256。
相关文件位于
[`assets/voices/dfy/`](assets/voices/dfy/)。该内置不代表作者、角色或任何相关
权利方对鲸鱼歌声的认可；作者 README 说明训练素材来源与授权范围仍待补充，商业
使用前需由权利人确认。用户导入的模型只是复制到本机受管目录，不会被上传到插件
维护者或外部引擎，除非用户在外部翻唱/训练流程中另行明确选择并确认。

### UI 角色素材与许可

界面使用 Q 版大肥鱼视觉素材：`web/assets/dafeiyu-chibi-avatar.png`（320×320
头像）与 `web/assets/dafeiyu-chibi-transparent.png`（550×628 透明完整立绘），
通过 `/plugins/whale-song/assets/...` 同源提供。素材来源于
[`TreapGoGo/deepseek-whale-girl`](https://treapgogo.github.io/deepseek-whale-girl/)
的社区鲸鱼娘 Q 版角色设定图及其头像裁切、透明立绘整理；该形象是非官方社区
创作，与 DeepSeek 官方立场无关。

`web/assets/UPSTREAM-LICENSE.txt` 原样保留上游仓库的 MIT 软件许可文本。上游
README 明确说明角色设定图、社区投稿与外部项目素材不自动包含在 MIT 授权中。
角色图片按社区开源素材单独记录；项目维护者已于 2026-12-20 确认这两张素材可用于
本项目公开版本。该确认不将角色图片改标为 MIT 或 AGPL，也不表示 DeepSeek 官方
或上游作者为鲸鱼歌声背书。文件大小、SHA-256 与来源记录在
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

## 数据、恢复与隐私

插件状态、任务、音色清单和歌单保存在 WhaleLife 分配给本插件的数据目录；原始歌曲、
成品与自训模型分别写入用户选择的原曲保存、成品导出与音色模型目录。上传临时文件、
翻唱工作缓存和训练任务历史另存于插件内部数据根：Windows 默认位于
`%LOCALAPPDATA%\WhaleLife\WhaleSong\profiles\<随机状态标识>`，macOS 位于
`~/Library/Application Support/WhaleLife/WhaleSong/profiles/...`，Linux 位于
`$XDG_DATA_HOME/whalelife/whale-song/profiles/...`（未设置时使用
`~/.local/share/whalelife/whale-song/profiles/...`）。主机管理员可用
`WHALE_SONG_DATA_DIR` 覆盖这一内部数据根，建议填写绝对路径。上传临时文件有生命周期
并在初始化/清理时过期删除；卸载后这些目录仍可能需要手工清理。
状态响应只返回显示所需的脱敏信息。WhaleLife 主机页面为了四个目录配置表单会取得
用户已经选择的目录绝对路径；配置摘要仍只显示目录名。模型、上传或工作目录等内部
路径，以及 QQ 会话目标、宿主登录凭据或内部命令不会返回；手机与
局域网会话连四个配置目录路径也会清空。局域网登录、密码与会话由 WhaleLife 主机
统一管理，本插件不自行建立第二套账号、配对码或设备令牌。

只有用户明确点击“一键下载并安装”大肥鱼时，主机才联系固定 ModelScope 来源及其
重定向 CDN。该请求只用于获取模型与索引，不携带用户账号、Cookie、令牌或作品内容；
来源站点仍会看到主机 IP 地址、请求时间和所下载文件路径。插件核对每跳重定向、
精确大小与 SHA-256，失败或取消时不会把未校验文件标记为已安装。

本机任务在开始高负载工作前先持久化。宿主重启时，未完成的本机计算标为中断而不
自动重跑；已取得远端编号的外部翻唱或训练会从查询、下载、校验或发布阶段恢复，
不会重新提交；没有取得可靠编号、但提交已经可能发出时进入“外部提交结果未知”。
正在提交 QQ 的任务标为结果未知；在提交前仍为待发送的任务明确标为未发送，等待
用户决定是否重试。完整的数据清单、清理方式和隐私说明见 [docs/privacy.md](docs/privacy.md)。

## 开发与文档

- 架构与 QQ 自动链路：[docs/architecture.md](docs/architecture.md)
- 上架前验收清单：[docs/acceptance.md](docs/acceptance.md)
- 隐私说明：[docs/privacy.md](docs/privacy.md)
- 外部歌声引擎协议：[docs/external-engine.md](docs/external-engine.md)
- 安全策略：[SECURITY.md](SECURITY.md)
- 产品与实现复查：[docs/product-review.md](docs/product-review.md)
- 第三方组件与外部服务：[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)

## 许可证

本仓库原创代码按 `AGPL-3.0-only` 授权，并保留 [LICENSE-ADDITIONAL](LICENSE-ADDITIONAL)
所示的 AGPLv3 第 7 条归属与准确来源条款。完整的标准许可证见 [LICENSE](LICENSE)，
作者、上游项目及修改说明见 [NOTICE.md](NOTICE.md)。

AGPL 不改变 FFmpeg、RVC、MSST、按需下载的“大肥鱼”模型、用户导入模型、
WhaleLife 宿主、QQ 服务或用户内容各自的许可。大肥鱼的权属、固定下载地址、SHA-256、
非商业与相同方式共享条件单独载于
[`assets/voices/dfy/NOTICE.md`](assets/voices/dfy/NOTICE.md) 和同目录 `LICENSE`。
若你重新分发本插件，应同时提供对应源码、保留许可证与
NOTICE，并按实际打包内容履行第三方义务；运行本插件不会自动授予对第三方模型或
音乐内容的权利。

### 播放顺序与本地歌词

播放器左侧的随机按钮始终显示「随机 开／关」；关闭时按当前列表顺序播放。展开当前成品的「歌词」，可导入有权使用的 UTF-8 编码 `.lrc`（每行一个或多个时间戳，如 `[00:12.34]`）或 `.txt` 文件，单文件最多 128 KiB。带时间戳的歌词会逐行高亮；点一行可跳转到对应播放位置，手动浏览后可再开启自动跟随。TXT 只显示正文。歌词应与这份成品的时间轴一致，片段成品请使用相应片段的歌词时间。

手动导入的歌词与成品 ID 关联，**只保存到导入时使用的浏览器和站点地址**，不上传、不联网抓取，也不会随导出或 QQ 文件发送。换设备、浏览器或清除站点数据后须重新导入。替换导入失败时保留原歌词；移除歌词不影响音频。


#### 原曲内嵌歌词自动继承

新制作的成品可继承原音频文件里的 MP3 ID3v2.3／v2.4（USLT、毫秒 SYLT 或常见 LYRICS 标签）及 FLAC 注释里的歌词；其中包含可识别时间戳的歌词才会逐行同步。片段按已知裁切起点重算时间戳；无法确认时间轴时，整首只显示纯文本，片段不硬配歌词。旧成品不会自动补写，重新制作可读取原文件里的标签。

网站下载与本地原曲的内嵌歌词读取遵循同一规则：只读取已取得的音频标签。另行开启随下载获取歌词或联网补缺的说明见下；两项默认关闭，也不会自动生成歌词。音频没有歌词时仍可手动导入；手动歌词优先，可用「恢复内嵌歌词」移除本地覆盖。自动继承的歌词保存在 WhaleLife 主机的插件成品数据中，只在登录后的播放器读取，不写入导出的音频，不会单独发给 QQ 或外部引擎。如果你选择外部引擎，原音频原本自带的标签可能随原文件一起上传。删除成品也会去掉这份关联。请只使用有权使用的音频及歌词。

#### 联网歌词补缺（仅本机浏览器，默认关闭）

没有手动、内嵌或绑定歌词时，可在具有可靠原曲信息的**网站来源成品**的「歌词」区开启「联网歌词」。当前只在运行 WhaleLife 的那台电脑，通过已登录的 localhost / 127.0.0.1 / ::1 浏览器使用。该开关保存在当前浏览器，可在本机成品播放器的「歌词」区关闭。局域网和反向代理不提供此入口；本地导入、原创、缺少歌手或原曲时长不查，QQ 点歌任务也不会自动发起查词。播放器加载、选择或打开符合条件的成品时才查，不批量扫描。

本功能只读 [LRCLIB 官方 API](https://lrclib.net/docs)，使用公开匿名限流额度；没有内置密钥，也不抓取原搜歌网站或其他音乐站的歌词。只发送歌名和歌手，原曲时长在本机用来核对版本；标准网络请求会让服务端看到 IP。据其[隐私政策](https://lrclib.net/privacy)，搜索词可能进入热门搜索和推荐。请仅为有权使用的歌曲和歌词开启；[服务条款](https://lrclib.net/terms)并不转授第三方歌词的版权；API 可访问不代表可公开表演、展示或再分发。

只接受唯一的同名、同歌手且原曲时长误差不超过 2 秒的记录。试听版、现场版、重制版或有多个可能匹配的结果可能查不到；无可靠时间轴的片段不会硬同步。浏览器仅临时显示并标注来源，歌单、导出、QQ、持久化存储均不写入联网获取的歌词。关闭、切歌或离开播放器会丢弃结果，关闭后的旧请求不再显示；手动导入或内嵌歌词优先。网络失败、超时、拒绝或限流时不换站绕过。

#### 原曲与同一结果的歌词一起保存（可选）

创作室可选择「下载音频时一并保存歌词」（默认关闭）。遇到音乐库声明支持 OpenSubsonic 同步歌词扩展时，插件使用同一搜索结果的曲目 ID 分别调用官方下载与结构化歌词接口。提示「音乐库支持同曲歌词」并不保证这首歌有歌词。只同步这首曲目正式提供且时间可校验的歌词；手动关联优先，空缺、拒绝、超时、时间不可靠都只保留音频，不自动重试。QQ 不自动取词。音乐库能提供音频或歌词，并不等于可公开表演、再创作或分发；请确认你拥有所需的使用权限。

本机也可以在一个选择窗口同时选音频和同目录的同名 `.lrc`，例如 `港湾.mp3` 与 `港湾.lrc`；重名或不匹配不会自动配对。对已下载的原曲，可在创作室的当前原曲下「绑定原曲歌词」；需要 UTF-8、带时间戳，最多 32 KiB。自动配对不会覆盖已绑定歌词，可手动更换或解除。歌词和原曲 ID 一起保存在宿主的插件数据中，和本机选中音频一起被明确送给宿主；不会作为额外内容上传外部引擎，也不会随音频导出或发 QQ。

播放器仍优先使用该浏览器手动歌词、其后是音频内嵌歌词，其次是原曲绑定歌词；以上都没有才考虑已单独开启的 LRCLIB。原曲绑定对已有或未来的成品均可生效，但必须能核对该成品确切的原曲和时间范围，超出原音频时长的错版或时轴不明的剪辑不会硬配。


### 保留原曲和声与转换整条人声

「保留原曲和声」要用专门的主唱／和声双轨分离模型：先分出原人声，再把它拆成主唱和独立和声。只有主唱轨交给所选音色；和声直接进入混音。伴奏仍是独立轨。缺少分离能力、轨道不唯一、两条轨看起来是同一音频，或轨长与原人声不符时，任务会停止，不会将整个混合当主唱。模型对实际歌曲分离得有多干净取决于歌曲混音和模型，不能保证零串音。本包不附带模型权重，也不会自动下载额外和声权重。

未配置兼容模型时，创作室会解释并单独确认是否转换整条人声，包括原和声。QQ 点歌不能悄悄降级；主机可选择保留原和声，或由请求明确传 `keep_harmony: false` 允许转换整条。旧外部引擎只声明一般和声能力时，仅能在用户明确接受后转换整条；若要启用只换分轨主唱，服务需遵守 [外部引擎协议的分轨契约](docs/external-engine.md)。已生成的音频不会被重做。
