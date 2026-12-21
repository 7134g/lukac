# Luka 下载器（Chrome 扩展）

纯 Chrome MV3 扩展，自用本地加载。捕获页面里的 m3u8/mp4，下载到用户选择的目录。
HLS 用 mux.js 重封装成 fMP4，不依赖本地 ffmpeg；不支持的编码会保留分片并给出可复制的 ffmpeg 命令。


## 从release下载的压缩包
解压 lukac-v*.zip

打开 `chrome://extensions`，开启开发者模式，选择“加载已解压的扩展程序”，指向解压好的 `lukac` 目录。

## 构建

```bash
npm install
npm run build
```

然后打开 `chrome://extensions`，开启开发者模式，选择“加载已解压的扩展程序”，指向 `dist`。

## 第一次使用

1. 打开任务页，点“设置”，再点“选择目录”，选一个普通文件夹（不要选盘符根目录、桌面/文档/下载的根目录）。
2. 打开有视频的页面，播放一会儿。
3. 点扩展图标，在 popup 里点“添加”。
4. 打开任务页，点“开始下载”。

## 当前 PoC 能力

- `chrome.webRequest` 捕获 m3u8/mp4 候选，popup 里手动添加，popup 顶部可快速开关捕获。
- 任务页：筛选、开始/暂停/重试/删除/清空、编辑、更新标题、重新下载、导入 task.txt；「设置」里可改保存目录、默认 Headers、HTTP/SOCKS5 代理、并发和捕获开关。
- 任务页：「日志」分栏可按日期、级别、任务筛选日志。
- HLS：主/媒体播放列表解析，最高码率，AES-128-CBC（WebCrypto），分片并发下载，mux.js → fMP4，写入 FSA 目录。
- MP4：fetch + Range 续传，流式写 FSA 目录。
- 浏览器关闭/扩展重载后，Running 任务下次启动自动续传；保存目录授权失效时暂停并提示重新授权。
- 失败时保留分片，生成 `segments.txt`/`local.m3u8`，任务上可查看/复制 ffmpeg 命令。
- 日志写到 `<保存目录>/logs/YYYY-MM-DD.log`（JSON 行，保留 30 天），任务页「日志」分栏可查看。

## 已知限制

- HLS 输出是 fragmented MP4，不是传统 progressive MP4；VLC/PotPlayer/Chrome 能播，部分剪辑软件可能不认。
- 不支持 DRM（Widevine/SAMPLE-AES/skd）、直播录制、分离音轨的 HLS（`EXT-X-MEDIA`）可能没有声音。
- 不支持 HEVC-in-TS、AC-3/E-AC-3 的自动重封装；会走“失败 + 分片 + ffmpeg 命令”。
- FSA 只暴露文件夹名，不暴露绝对路径；Chrome 重启后可能需要重新授权。
- 设置页的代理开关默认关闭，开启后整个 Chrome 的流量都会走填写的 HTTP/SOCKS5 代理（不只是扩展下载），关闭后恢复系统代理设置；不支持代理用户名密码认证。
- 没有从旧 Go 项目迁移任务和配置。

## 测试

```bash
npm test
npm run build && npm run test:e2e
```

`npm test` 覆盖 m3u8 解析、IV 推导、命名/去重。`test:e2e` 会启动本机 Chrome 加载 `dist`，用本地 HTTP 服务验证：捕获 → 建任务 → 下载 → mux → fMP4 落盘、AES-128 解密、master 播放列表选最高码率并按分辨率命名、MP4 Range 续传、失败时保留分片并生成 ffmpeg 命令，以及日志文件落盘。它用 OPFS 当保存目录，绕过原生目录选择框，所以不覆盖 FSA 授权流程。

需要 Chrome 152+（`Extensions.loadUnpacked`），Chrome 路径可用 `CHROME_PATH` 覆盖。

## 目录

```
src/
  background/   # SW：webRequest 捕获、队列、消息、启动恢复
  offscreen/    # 下载、AES 解密、mux、FSA 写入
  core/         # m3u8 parser、crypto、fs、downloader、mux、ts probe、命令
  popup/
  tasks/
  options/
  shared/       # types、db、storage、messaging、logger、naming、headers
```
