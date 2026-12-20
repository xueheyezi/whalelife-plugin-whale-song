# 内置“大肥鱼”声音模型来源与许可

鲸鱼歌声发行包**不包含**模型权重和索引文件，只保留本说明、协议文本与作者原始
README。用户在插件中明确点击“一键下载并安装”后，主机才会从作者在 ModelScope
仓库中的固定提交地址下载，并在校验大小与 SHA-256 后安装到用户选择的音色模型目录。
该流程不携带用户账号、Cookie 或访问令牌。

## 来源与署名

- 模型名称：`yu1大肥鱼`
- 作者：`@铭言sir`（<https://space.bilibili.com/386992101>）
- 来源仓库：<https://modelscope.cn/models/seed200/MYSIR_DFY_YU1>
- 模型格式：RVC v2，40 kHz，带音高（f0），300 epoch
- 固定提交：`d2315a3b91719c0b6086b974ca440c25db258bc0`
- 模型直链：
  <https://modelscope.cn/models/seed200/MYSIR_DFY_YU1/resolve/d2315a3b91719c0b6086b974ca440c25db258bc0/yu01.pth>
  - 安装后保存为 `model.pth`
  - 原文件 `yu01.pth`，内容不作修改
  - 大小：55,193,472 字节
  - SHA-256：`736cf9b393e3bd98e1829d443debc678a23c527e18c87104964917e7d790b391`
- 索引直链：
  <https://modelscope.cn/models/seed200/MYSIR_DFY_YU1/resolve/d2315a3b91719c0b6086b974ca440c25db258bc0/yu01_added_IVF902_Flat_nprobe_4_yu01_v2.index>
  - 安装后保存为 `voice.index`
  - 原文件 `yu01_added_IVF902_Flat_nprobe_4_yu01_v2.index`，内容不作修改
  - 大小：111,206,619 字节
  - SHA-256：`be36478d2e4e6f821f5e72aa4baa4d09faae2378b7dfcebf52b90f87407bf9e6`
- `README.md`：模型仓库所附中文说明；正文保持原文，仅在开头加入鲸鱼歌声集成说明
- `LICENSE`：Creative Commons 官方 CC BY-NC-SA 4.0 英文法律文本

## 许可

模型作者在来源仓库的 README 中声明采用
**Creative Commons Attribution-NonCommercial-ShareAlike 4.0 International**
（CC BY-NC-SA 4.0，署名—非商业性使用—相同方式共享 4.0 国际）。

`LICENSE` 是 Creative Commons 官方发布的该协议英文法律文本原件，取自
<https://creativecommons.org/licenses/by-nc-sa/4.0/legalcode.txt>。模型仓库在本次
集成时没有单独的 `LICENSE` 文件，因此本目录保留官方法律文本和作者 README，
便于核对署名、非商业与相同方式共享条件。

使用、再分发或基于该模型创作时，应保留作者 `@铭言sir` 与来源链接，说明是否
修改，附协议链接，并遵守非商业和相同方式共享要求。模型作者在原始 README 中说明，
训练素材的具体来源与授权范围仍待作者补充；该事项不因本次内置或技术校验完成而
消失，正式商业使用前仍需由相应权利人确认。

## 与插件代码许可的关系

模型权重及其索引由用户按需下载后仍适用上述 CC BY-NC-SA 4.0。鲸鱼歌声的原创
代码适用仓库根目录 `LICENSE` 中的 `AGPL-3.0-only` 与 `LICENSE-ADDITIONAL`。
两种许可分别适用于不同材料，不能互相替代，也不表示模型已经按 AGPL 重新授权。
