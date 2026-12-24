# 第三方组件与外部服务说明

本仓库的 `AGPL-3.0-only` 与 `LICENSE-ADDITIONAL` 仅适用于项目中有权按这些条款
授权的原创材料，不改变第三方代码、二进制、模型、宿主插件、音乐服务或用户素材
的许可。发行包不包含开发者或用户的私人音色、私人训练权重、音乐文件或大型工具
二进制，也不包含公开“大肥鱼”声音模型的权重与索引。发行包仅随附该模型的许可、
来源说明和作者 README，以及用于界面身份标识的两份原始社区鲸鱼娘 Q 版角色图片
和十三张扩展插画。

安装器、组件清单或用户导入流程实际引入第三方组件时，必须同时记录并保留以下
信息：组件名称、准确版本或提交、原始来源 URL、下载包大小与 SHA-256、许可证、
源码获取方式、安装目录和相关 NOTICE/LICENSE 文件。当前版本的自动下载项包括
Windows x64 的 FFmpeg 9.0.2 essentials build、Python 3.11.9 embeddable runtime，
以及用户在插件内明确点击后才开始的内置“大肥鱼”模型与索引；MSST、RVC 和其他模型
权重仅作为手动配置能力来源，不会被静默下载。

## 宿主与插件接口

| 组件 | 用途 | 许可或授权边界 | 来源 |
| --- | --- | --- | --- |
| WhaleLife 公开插件 API 1.0.0 | 插件清单、设置读写、网页入口、聊天工具、可选 QQ 服务连接 | 上游项目声明 `AGPL-3.0-only`，部分材料适用其 AGPLv3 第 7 条附加条款；本插件只使用公开接口 | https://github.com/iinukami/whalelife |
| WhaleLife 社区插件加载方式 | 以独立目录、独立进程加载本插件 | 本仓库不分发宿主运行时代码；复制或分发宿主时遵循宿主自身许可 | https://github.com/iinukami/whalelife |

鲸鱼歌声的 `plugin.yaml` 声明对公开 `web` 能力有依赖，对 `qq` 是可选依赖。宿主
版本、插件 API 兼容性和可选服务生命周期由宿主负责。本插件不读取 QQ 私有数据库，
也不调用未公开的 OneBot 文件发送接口。

## UI 角色素材

| 文件 | 用途 | 来源与处理 | 文件校验 |
| --- | --- | --- | --- |
| `web/assets/dafeiyu-chibi-avatar.png` | 保留的原始 Q 版头像素材 | 基于 `TreapGoGo/deepseek-whale-girl` 社区鲸鱼娘 Q 版角色设定图制作的 320×320 头像裁切；当前界面已改用 `dfy-*` 扩展插画，原文件继续随包保留 | 164,009 字节；SHA-256 `dbb26e77133e809a153e9701656e4dabb16a1f82a2c5dff00a2321e5f1beaafa` |
| `web/assets/dafeiyu-chibi-transparent.png` | 保留的原始透明角色立绘 | 基于同一角色设定图制作的 550×628 透明立绘；当前界面已改用 `dfy-*` 扩展插画，原文件继续随包保留 | 508,789 字节；SHA-256 `f41b60b7aa4f818b62c9be2fd3185fd5a1c39399c34ad759d97b9c13d72b84b7` |

`web/assets/UPSTREAM-LICENSE.txt` 原样保留上游仓库随附的 MIT 软件许可文本
（Copyright (c) 2026 TreapGoGo）。该资产库为
<https://treapgogo.github.io/deepseek-whale-girl/>，对应上游项目
`TreapGoGo/deepseek-whale-girl`。上述角色图片为社区非官方视觉形象，与 DeepSeek
官方立场无关，也不表示原作者为鲸鱼歌声背书。

上游 README 明确说明：角色设定图、社区投稿与外部项目素材不自动包含在 MIT 授权
中；`UPSTREAM-LICENSE.txt` 仅作为上游代码仓库的许可声明原样保留。上述角色图片按
社区开源素材单独记录，项目维护者已于 2026-12-20 确认该两张素材可用于本项目公开
版本；该确认不将角色图片改标为 MIT 或 AGPL，也不表示 DeepSeek 官方或上游作者
为鲸鱼歌声背书。

### 大肥鱼扩展插画

十三张扩展插画由 [@SSSSmallSlimeSmile](https://github.com/SSSSmallSlimeSmile) 制作
并提供本项目集成，采用其合并包中的界面展示尺寸。插画由 OpenAI 图像生成工具参考
原包 `web/assets/dafeiyu-chibi-transparent.png` 生成；眼镜、教鞭等造型参考了
卡布奇诺ultra 的[大肥鱼小课堂 DSH](https://www.bilibili.com/video/BV1qbn16kEFh/)，
未使用视频帧或音频作为包内素材。原版两张图片的使用确认不自动延伸到这些衍生图；
对外发布前仍需核对角色来源、署名及使用许可。

| 文件 | 当前用途 | 尺寸与来源 | 文件校验 |
| --- | --- | --- | --- |
| `web/assets/dfy-wave.png` | 侧栏品牌标识 | 176×176；作者合并包展示尺寸 | 65,087 字节；SHA-256 `2dc2e148961692b649079e7c9086976044ed4b66a02d77fcd2ac4e117b266898` |
| `web/assets/dfy-hug.png` | 侧栏大图（非播放器页面） | 418×418；作者合并包展示尺寸 | 294,504 字节；SHA-256 `d672874d9d8137f4d4790e433c741972879cf8bfd3b1c3bd88f27b679b186254` |
| `web/assets/dfy-listen.png` | 侧栏内置音色 | 176×176；作者合并包展示尺寸 | 65,787 字节；SHA-256 `4473f39b2e4f336ff7f2fbfa4cd338452ad7f56f9bc28217d8470400e94f6834` |
| `web/assets/dfy-heart.png` | 首次准备 · 选择第一副声音 | 176×176；作者合并包展示尺寸 | 67,074 字节；SHA-256 `44502376f6906dc54214e918e1a0721df1361d1ae0ff4502fb4498392ebc5e9a` |
| `web/assets/dfy-guide.png` | 首次准备 · 引导主图 | 418×418；作者合并包展示尺寸 | 299,729 字节；SHA-256 `36f8193da8ce35ac724e80f1c653cf4fb4c99e0df2c9c54819c770ac9618e755` |
| `web/assets/dfy-ready.png` | 首次准备 · 内置音色就绪后 | 176×176；作者合并包展示尺寸 | 66,982 字节；SHA-256 `551c9607336ef9454688dfbb493e1feb1485f6eb331357e426f97b4062b4b049` |
| `web/assets/dfy-vinyl.png` | 首次准备 · 内置音色未就绪时 | 176×176；作者合并包展示尺寸 | 68,685 字节；SHA-256 `07c2f891a002d30483be44769f873af6acb51beee496b69f309793e83b3c5126` |
| `web/assets/dfy-sing.png` | 音色库 · 大肥鱼卡片 | 418×418；作者合并包展示尺寸 | 312,771 字节；SHA-256 `d174a8d5e4ae4ef95e803a172750dbfeba56470b4cd9dfb1e66da1a0a62ebab1` |
| `web/assets/dfy-humming.png` | 创作室 · 可选的内置音色 | 176×176；作者合并包展示尺寸 | 69,912 字节；SHA-256 `f08812f69b7e986d424a75ed3e700c8485cc8fd4f47b21ba77bca7e0bcbb873e` |
| `web/assets/dfy-library.png` | 音色库 · 页首 | 418×418；作者合并包展示尺寸 | 277,976 字节；SHA-256 `8ad360d20cfe1734f11319dc15bd420df1af084680ad68ef60cc381e5190df31` |
| `web/assets/dfy-conduct.png` | 创作室 · 桌面页首 | 418×418；作者合并包展示尺寸 | 302,360 字节；SHA-256 `835d14d47d24f1a845c55fc3b0a3f8246ede8ac7e8493e08b153957543307c9c` |
| `web/assets/dfy-icon.png` | 浏览器标签图标 | 96×96；作者合并包展示尺寸 | 18,252 字节；SHA-256 `c3fad8b3ab70628619cd8c7bc03ae311a58edd986ce57a66af0ccb09329c619f` |
| `web/assets/dfy-trumpet.png` | 成品播放器 · 侧栏及页头 | 418×418；作者合并包展示尺寸 | 323,461 字节；SHA-256 `148026925e0cf4cf4641bf3ba691c40831a6e69f91a6350772a291f9166da399` |

## 音频、分离与训练工具

| 组件 | 用途 | 许可或授权边界 | 官方来源 |
| --- | --- | --- | --- |
| FFmpeg / FFprobe 9.0.2 essentials build（win64） | 音频探测、裁片、静音检测、滤波、响度测量、混音和编码 | 固定清单声明该构建为 `GPL-3.0-or-later`；安装包内含上游 `LICENSE` 与 `README.txt`，安装后随工具保留。不得只凭 FFmpeg 项目默认许可推断本构建许可。下载包：`https://github.com/GyanD/codexffmpeg/releases/download/9.0.2/ffmpeg-9.0.2-essentials_build.zip`；大小：114,768,076 字节；SHA-256：`60f467265b1e312373dbcd92200c2618a74850f98d3d078e94296bb3fa2047ba`；对应源码获取：构建仓库 https://github.com/GyanD/codexffmpeg 与 FFmpeg 官方源码页 https://ffmpeg.org/download.html | https://ffmpeg.org/legal.html 、https://www.gyan.dev/ffmpeg/builds/ |
| Python 3.11.9 embeddable runtime（amd64） | 基础 Python 运行时；不包含 `torch`、`faiss`、RVC、MSST 或模型权重 | `PSF-2.0`。下载包：`https://www.python.org/ftp/python/3.11.9/python-3.11.9-embeddable-amd64.zip`；大小：11,249,023 字节；SHA-256：`33b448f95fecb7c6f802157dbd5e6b40a2ad9bfc8b95ca634a06ba4073ad1ac0`；对应源码获取：https://www.python.org/downloads/source/ 、https://www.python.org/downloads/release/python-3119/ | https://docs.python.org/3/license.html |
| RVC（Retrieval-based Voice Conversion）开源仓库及脚本 | 本地推理、音频预处理、特征提取、训练、索引生成、模型收尾与试听 | 上游仓库声明 MIT；其依赖、预训练权重和第三方数据集各有独立许可，必须逐项核对 | https://github.com/RVC-Project/Retrieval-based-Voice-Conversion-WebUI |
| Music Source Separation Training（MSST / ZFTurbo 工具链） | 可选择的人声、主唱/和声、伴奏分离流程 | 上游代码仓库声明 MIT；具体 MelBand RoFormer 或同类模型权重可能使用不同条款，必须按模型卡逐项核对，不能视为代码许可自动覆盖权重 | https://github.com/ZFTurbo/Music-Source-Separation-Training |
| 内置“大肥鱼”RVC v2 音色模型与索引 | 在没有自训或导入音色时提供可一键下载安装的内置翻唱音色 | 作者 `@铭言sir`，模型仓库采用 `CC BY-NC-SA 4.0`，未按插件 AGPL 重新授权。发行包不包含权重；用户明确点击后，从提交 `d2315a3b91719c0b6086b974ca440c25db258bc0` 下载 `yu01.pth`（55,193,472 字节，SHA-256 `736cf9b393e3bd98e1829d443debc678a23c527e18c87104964917e7d790b391`）与 `yu01_added_IVF902_Flat_nprobe_4_yu01_v2.index`（111,206,619 字节，SHA-256 `be36478d2e4e6f821f5e72aa4baa4d09faae2378b7dfcebf52b90f87407bf9e6`），并通过固定大小和 SHA-256 校验；模型与索引文件均未修改。作者 README 正文保持原文，开头仅增加插件集成说明；训练素材来源与授权范围仍待补充，正式商业使用前需权利人确认 | 来源仓库：https://modelscope.cn/models/seed200/MYSIR_DFY_YU1；固定模型直链：https://modelscope.cn/models/seed200/MYSIR_DFY_YU1/resolve/d2315a3b91719c0b6086b974ca440c25db258bc0/yu01.pth；固定索引直链：https://modelscope.cn/models/seed200/MYSIR_DFY_YU1/resolve/d2315a3b91719c0b6086b974ca440c25db258bc0/yu01_added_IVF902_Flat_nprobe_4_yu01_v2.index |
| 用户选择的分离模型、RVC 底模、索引与配置 | 提高分离、训练或转换效果，或使用用户自训/导入音色 | 由模型发布者或用户授权决定。除明确列出的内置大肥鱼外，本仓库不打包其他权重；用户导入文件保存在其本机受管目录 | 以用户选择的模型卡、来源与授权为准 |
| CUDA 及图形驱动 | 用户手动配置的 RVC/MSST 与 GPU 推理/训练依赖 | 受 NVIDIA 软件许可和其他传递依赖许可约束；不随本插件自动下载 | https://docs.nvidia.com/ |

大肥鱼来源仓库在集成时仅提供声明 CC BY-NC-SA 4.0 的 README，没有单独的 `LICENSE`
文件；随包保留的 `assets/voices/dfy/LICENSE` 是 Creative Commons 官方该协议英文
法律文本原件，作者 README 正文与新增署名/集成说明也一并保留。正式发行目录与
商店包会自动拒绝 `.pth` 与 `.index` 权重；它们只能在用户点击后下载到本机受管目录。

当前内置音色“大肥鱼”的 RVC 模型单独使用独立署名与非商业许可，模型卡、许可以及
固定 SHA-256 随包保留；模型和索引在用户明确点击后下载并校验。旧“原声伴唱”的
`source-passthrough` 路径仅用于历史任务和内部兼容，不依赖 RVC 模型，也不再作为
正式可选音色。后续新增其他公共音色也必须先有独立授权证据。用户可以通过
显式“导入已有音色”流程选择自己的 `.pth` 与可选 `.index`，主机先在隔离的
`weights_only=True` 校验流程中核对结构和维度后才复制到受管目录；哈希和结构校验
不能证明第三方权重来源可信，用户仍应只导入有权的已训练模型。

## 浏览器运行依赖

发行包只选择 Node.js 实际需要的锁定 npm 文本文件，随插件加载；不会运行上游
安装脚本，也不包含调试界面、类型声明、source map、浏览器二进制、原生可执行文件
或 npm 命令行工具。`playwright-core` 只负责调用系统已安装的 Microsoft Edge，
不下载或分发浏览器、扩展或用户 profile。

| 组件 | 准确版本与用途 | 许可与随包文件 | 原始来源与源码 | 固定 npm 包校验 |
| --- | --- | --- | --- | --- |
| `playwright-core` | `1.66.1`；Windows 煎饼搜独立 Edge 搜索 | Apache-2.0；随包保留 `LICENSE`、`NOTICE`、`ThirdPartyNotices.txt` 以及打包文件旁的 `.LICENSE` | 包来源：https://registry.npmjs.org/playwright-core/-/playwright-core-1.66.1.tgz；源码：https://github.com/microsoft/playwright/tree/v1.66.1 | 3,275,857 字节；SHA-256 `278b23535e0c0047aba3e773dc6733320afcc029d045664ee56b6e0d272ec743` |
| `parse5` | `7.3.0`；在主机内解析普通音乐网站返回的静态 HTML，不执行第三方脚本 | MIT；随包保留 `LICENSE` | 包来源：https://registry.npmjs.org/parse5/-/parse5-7.3.0.tgz；源码：https://github.com/inikulin/parse5 | 86,603 字节；SHA-256 `9316ca7af41da9e85071b62b9605aa0a6aaeb0463f833c29e7a331e7898f0420` |
| `entities` | `6.0.1`；`parse5` 的锁定传递依赖 | BSD-2-Clause；随包保留 `LICENSE` | 包来源：https://registry.npmjs.org/entities/-/entities-6.0.1.tgz；源码：https://github.com/fb55/entities | 112,438 字节；SHA-256 `a4de957ab0852f6c91eae59a6000ced5a25a04f0b6e1c3062fbad732a6b5479d` |

浏览器搜索只把用户在插件内输入的搜索词发送给用户明确保存的站点。独立 Edge
profile 不继承主机日常浏览器的登录态、Cookie、扩展或个人资料。站点页面、曲目和
歌词仍受各自服务条款与内容权利约束，上述软件许可不授予访问、下载或传播音乐的
权利。

## 音乐来源与用户内容

| 来源 | 集成方式 | 数据与权利边界 | 来源 |
| --- | --- | --- | --- |
| 本地文件、本地文件夹 | 主机读取用户明确选择的受支持音频 | 文件保存在用户选择的原曲目录；用户应确认自己有权处理该录音 | 无外部服务 |
| 用户自行填写的普通音乐网站 | 地址默认留空；仅在用户确认有权下载后查询并导入公开音频。支持公开 GET 搜索表单、煎饼搜隔离 Edge 会话及歌曲海普通 MP3 自动流程；不做登录、付费或 DRM 绕过 | 站点改版、拒绝、验证码和授权变化都可能导致失败；插件只接受 HTTPS、同站下载或已知 CDN 音频，并验证文件格式和时长。歌词只取同一播放页明确提供的有效 LRC；站点和曲目权利独立于插件 | 由用户填写；适配器只处理公开页面与接口，不预置任何网站地址 |
| 用户自行填写的授权音乐库 | 地址和联网开关默认空/关；支持用户授权的 Navidrome / OpenSubsonic 正式接口，不打包第三方音乐服务或曲目 | 开放 API 不代表音乐或歌词许可；服务器拒绝下载就不会下载。只提交用户的音乐库专用 API Key 至其明确选用的 HTTPS 来源；不抓取网页 | [官方接口说明](https://www.navidrome.org/docs/developers/subsonic-api/) |

用户上传或导入的歌曲、长音频、训练样本、自训模型和成品始终归用户或相应权利人
管理。用户发布、分享或通过 QQ 发送成品前，应自行确认录音、音乐、伴奏、音色与
声音授权。本插件不提供绕过 DRM、付费墙或访问控制的能力。

## 开发与测试依赖

`package.json` 的开发工具不随宿主加载为运行时服务；运行依赖见上方「浏览器运行
依赖」。实际安装或再分发打包产物时，应保留包内许可文件并以锁定版本清单为准：

| 开发依赖 | 许可 | 官方来源 |
| --- | --- | --- |
| TypeScript | Apache-2.0 | https://github.com/microsoft/TypeScript |
| `@types/node` | MIT | https://github.com/DefinitelyTyped/DefinitelyTyped |

Node.js 运行时的许可见 https://github.com/nodejs/node/blob/main/LICENSE 。本仓库
不提供遥测、广告 SDK 或第三方分析服务。

## 安装器义务

任何联网安装、修复、更新或卸载流程都必须：

1. 在下载前展示组件、固定版本、来源、预计空间和许可证，并取得用户确认。
2. 只使用 HTTPS 与明确 allowlist 的来源，核对固定大小和 SHA-256；哈希不能验证时
   不得执行下载的脚本或把安装标记为成功。
3. 用临时目录和解压边界检查防止路径穿越、符号链接逃逸及压缩炸弹。
4. 保留组件内许可证、NOTICE 与源信息；提供获取对应源码的地址，不能删除上游要求
   保留的声明。
5. 对更新先备份、验证再原子替换；失败可回滚，安装包可清理，不触碰用户作品。
6. 将模型权重与代码组件分开呈现许可；无可再分发授权时只允许用户从已授权来源
   显式导入，不静默下载。

安装器清单和实际构建产物如与本文件表格不一致，应更新本文件并经过发布审查后再
分发。
