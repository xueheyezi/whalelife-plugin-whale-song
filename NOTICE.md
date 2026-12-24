# 鲸鱼歌声 — 作者与来源

Copyright (c) 2026 Whale Song contributors.

- 项目：`whalelife-plugin-whale-song`
- 项目源码：https://github.com/xueheyezi/whalelife-plugin-whale-song
- 许可：`AGPL-3.0-only`；文件声明指向 `LICENSE-ADDITIONAL` 的材料另适用其中的 AGPLv3 第 7 条附加条款。

鲸鱼歌声是面向 WhaleLife 插件生态开发的独立社区插件，不是 WhaleLife 官方插件。
本项目的公开接口约定、宿主架构要求和许可基线参考了以下上游项目：

- 原项目：`whalelife`
- 原作者及贡献者：Copyright (c) 2026 iinukami and contributors
- 原始源码：https://github.com/iinukami/whalelife
- 上游许可：`AGPL-3.0-only`；指向其附加条款的材料适用 AGPLv3 第 7 条附加条款

本项目为鲸鱼歌声独立编写的插件功能另加上述版权声明；与原项目私有插件、个人音色、
个人配置、历史训练权重及用户素材无关。修改和再发布时，应保留本文件中的原作者、
原项目名称和源码地址，准确标明修改内容，不得把原项目实质部分声称为全新原创，也
不得暗示原作者或 WhaleLife 官方为衍生项目背书。

新安装和仍把旧“原声伴唱”保存为默认值的状态会提供公开模型音色“大肥鱼”；
已经就绪的自定义或导入音色默认选择继续保留。`source-passthrough` 仅保留为历史任务
和内部兼容记录，不再出现在正式界面，也不会成为新任务默认。插件发行包不包含该
模型的 `.pth` 与 `.index` 权重；用户在主机页面明确点击安装后，插件才从作者
ModelScope 仓库的固定提交下载并核对大小与 SHA-256，再保存到用户选择的音色目录。
其作者 `@铭言sir`、来源和 CC BY-NC-SA 4.0 许可见
`assets/voices/dfy/NOTICE.md`、`LICENSE` 与 `README.md`，不按本项目的 AGPL
重新授权。用户自行训练或导入的其他声音与模型由用户或相应权利人管理，不随本项目
分发。

`LICENSE` 中的 AGPL 正文保持标准文本不变。`LICENSE-ADDITIONAL` 的英文文本为权威
版本；本项目保留原项目的来源、准确陈述来源和合理归属要求。上述条款只适用于文件
声明指向它的原创材料，不改变任何第三方组件、模型、工具、音乐服务或用户素材的
许可。

本文件不构成法律意见，也不表示第三方组件已按 AGPL 重新授权。哪些组件由运行时
下载或由用户导入，以及各自的许可义务，见 `THIRD_PARTY_NOTICES.md` 和安装器在
安装前展示的组件清单。

## 大肥鱼角色插画

界面扩展插画由 [@SSSSmallSlimeSmile](https://github.com/SSSSmallSlimeSmile) 制作并
提供本项目集成。当前界面使用十三张独立 PNG 素材替换原来的图片引用，同时保留
`web/assets/dafeiyu-chibi-avatar.png`、`web/assets/dafeiyu-chibi-transparent.png`
与上游许可文件，不改变原素材的署名和权利边界。

新增插画由 OpenAI 图像生成工具参考原包的角色立绘生成。眼镜、教鞭等造型参考了
卡布奇诺ultra 的[大肥鱼小课堂 DSH](https://www.bilibili.com/video/BV1qbn16kEFh/)，
未使用视频帧或音频作为包内素材。原版两张图片的使用确认不自动延伸到这些衍生图；
对外发布前仍需按 `THIRD_PARTY_NOTICES.md` 核对角色来源、署名及使用许可。
