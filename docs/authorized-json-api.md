# 其他网站 API 接入说明

这个模式面向自己管理的音乐网站，或运营者明确允许通过正式 API 自动搜索、下载音频和歌词的服务。不必安装 Navidrome。公开 GET 搜索表单、煎饼搜和歌曲海由独立的「普通公开音乐网站」模式处理；本模式用于说明站方正式 JSON 接口，不输入任意首页来猜接口。每个站的认证、响应格式、音频及歌词许可都不同；没有公开适配或正式接口文档的站点不会被自动猜测、抓取或绕过访问限制。

## 使用步骤

1. 在 WhaleLife 主机打开「创作室 → 在线音乐库」，来源设置选「其他网站 API」。主、备选地址均默认留空。
2. 在网址框填自己有权调用的服务 HTTPS origin（通常是域名和标准 443，不含路径、查询参数、账号和密码）。具体 API 路径写进下一项的配置。
3. 根据站方已授权的正式文档在 JSON 框填写下述配置。可以先复制界面模板，替换实际接口与字段。此配置只能说明如何调用 API，不能证明有授权。
4. 如果配置的认证方式为 bearer，另行录入此服务自己的 Bearer Token（16–512 个有效 ASCII 字符）。不要把凭据写进 JSON、URL、日志或截图。none 表示无需认证。
5. 单独确认服务的自动接口使用权限及音频/歌词使用权；如需 QQ 点歌或随下载保存歌词，各自再开启对应选项。保存只验证配置，不会自动访问网站。
6. 输入关键词（可单独写歌手）点击搜索，验证实际服务连接。选择准确版本并确认下载，可选同时保存同曲 LRC，直接设为当前原曲留在创作室。
7. 若该曲没有可用同步歌词，界面会提示，原音频仍保存。可以另外绑定合法的本地 LRC。

## 声明式接口示例（虚构、自制音频的测试契约）

下面仅展示格式，example.net 是示例域名，不是内置或推荐音乐网站。请用你有权使用的真实服务和正式文档替换。主地址仍须手动录入。

```json
{
  "version": 1,
  "name": "我的授权音乐网站",
  "documentationUrl": "https://api.example.net/docs",
  "auth": "none",
  "search": {
    "method": "GET",
    "path": "/api/search",
    "queryParam": "q",
    "artistParam": "artist",
    "itemsPointer": "/songs",
    "fields": {
      "id": "/id",
      "title": "/title",
      "artist": "/artist",
      "durationSec": "/duration",
      "downloadAllowed": "/downloadAllowed",
      "lyricsAvailable": "/lyricsAvailable"
    }
  },
  "download": {
    "method": "GET",
    "path": "/api/track/{id}/audio"
  },
  "lyrics": {
    "method": "GET",
    "path": "/api/track/{id}/lyrics",
    "format": "lrc"
  }
}
```

例如自己的服务根据搜索词返回：

```json
{
  "songs": [{
    "id": "owned-demo",
    "title": "自制示例",
    "artist": "本站作者",
    "duration": 6,
    "downloadAllowed": true,
    "lyricsAvailable": true
  }]
}
```

点击同一结果时，客户端只按该 ID 调用声明的音频和歌词接口。音频接口应返回允许取得的完整音频文件字节，不是试听链接、HTML 页面或嵌入的播放器。歌词接口若提供如下合法 LRC，就可用于原曲同步歌词：

```text
[00:00.50]原创合成示例
[00:02.00]第二句合成歌词
```

可选格式：

- method: GET（查询参数）或 POST。POST 默认发送 `application/x-www-form-urlencoded`，需要 JSON 请求体时为该路由增加 `"bodyEncoding":"json"`。请求仅传入指定的搜索词/歌手/曲目 ID，不允许任意请求头或脚本。
- path: 同一 HTTPS origin 下的固定绝对路径，例如 `/music/api/search`。下载/歌词必须使用一个完整的 `{id}` 路径段，或者不含模板且另填 `"idParam":"id"`，这时按声明的 GET/POST 方式交付 ID。
- itemsPointer、fields: 用标准 JSON Pointer 描述响应位置。id 可是安全字符串或非负整数，title 与 artist 必须为文字；时长单位秒选填。downloadAllowed 必须是服务实际返回的布尔值，且为 true 才能下载。没有可下载记录并不等于该站健康无结果。
- artistParam、durationSec、lyricsAvailable 与整个 lyrics 节可省略；缺少独立歌手请求字段时仍可在搜索结果上按指定歌手精确过滤。没有歌词接口时只下载音频。
- lyrics: raw LRC 使用 format lrc；若正式 API 以 JSON 字段返回 LRC 字符串，则设置 `"format":"json-lrc","textPointer":"/lrc"`。目前不将纯文本伪造成带时间戳的歌词，也不接受一个站返回的任意外部下载链接。

## 权限及网络边界

普通公开音乐网站模式只处理用户确认有权使用的公开页面与已适配流程；JSON API 是另一种明确的授权集成方式，两者都不替代内容许可。仅有流媒体播放权、网页能够下载、付费账号或用户确认框都不自动授予翻唱、歌词储存和分发权限。应先查站方的正式条款及每曲权利。

主备来源各自保存授权、配置和会话凭据。创作室普通搜索仅在有效空结果或 HTTP 502、503、504 临时网关故障时尝试已授权备选；QQ 点歌在主来源只有无关候选或不符合整首要求的试听候选时，也会检查已另行开启 QQ 回退的备选。拒绝、限流、一般连接错误、安全或解析错误、主来源内的候选歧义及下载失败不会换站。QQ 仍先查本机，只有另外授权才自动联网；要求歌名和歌手唯一精确匹配，并排除未点名的现场、翻唱、伴奏、Remix、试听或铃声。QQ 取词另有独立许可，默认关闭；取词失败不会撤销已保存音频。

凭据不写入持久配置，Bearer Token 仅在已验证的同源 TLS 请求头中发送，不出现在搜索/下载地址和网页回包。重启宿主或更换地址/JSON 配置须重新录入有认证的密钥；无认证来源只恢复已明确保存的授权设置。没有自动启动搜索。公开网络通过现有 DNS/IP 固定目标、证书校验、代理规则、限时和字节上限；不跟随 HTTP 重定向，不放开任意私网。自己管理同一宿主的测试服务时，可由宿主管理员显式设置 `WHALE_SONG_JSON_API_LOOPBACK_ORIGIN` 为确切的 TLS loopback origin（如自己的高位端口），仍须可信证书；该例外不通过插件界面配置，不允许关闭 TLS 校验。

本说明不声明任何普通商业音乐网站可自动使用或已被站方授权。插件没有预置来源网址或凭据；公开网站与 JSON API 是否可访问、可下载和可保存歌词，仍由用户核对站方条款及内容权利。
