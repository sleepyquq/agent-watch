# agent-watch

[English](README.md)

**把视频网页链接交给 Agent，就能像给本地视频抽帧一样处理。** Agent 可以先看概览，再根据内容自己决定看哪一段、每秒取几帧。

`agent-watch` 在隔离的无头 Microsoft Edge 中播放受支持的视频网页，通过 Blob Downloader 将播放数据留在内存里。本地 FFmpeg 直接读取这些数据，输出带实际时间戳的 JPEG，省去先把整段视频下载成文件的步骤。服务通过本地 MCP stdio 接入 Agent，当前为 v0.1.0 预览版，采用 MIT 许可。

## 用提示词安装

把下面的提示词复制给能在 Windows 上执行本地命令并配置 MCP 客户端的 Agent。

```text
请从 https://github.com/sleepyquq/agent-watch 安装 agent-watch，并配置到我的 MCP 客户端。
检查 Node.js 22 或更高版本、Microsoft Edge、FFmpeg 和 FFprobe 是否可用。
克隆仓库，或者复用已有的本地副本。在仓库目录运行 npm ci 和 npm run setup。
注册名为 agent-watch 的本地 MCP stdio 服务。用 node 作为命令，依次传入仓库中 src/cli.js 的绝对路径和参数 mcp。
如果 FFmpeg 或 FFprobe 已安装但不在 PATH 中，用 FFMPEG_PATH 或 FFPROBE_PATH 指定对应程序的绝对路径。
验证配置好的服务列出了 open_video 和 sample_frames，并告诉我安装路径和验证结果。
```

## 手动安装

### 环境准备

使用前需要在本地准备 Node.js（>=22）、Microsoft Edge，以及位于系统 `PATH` 中的 FFmpeg 和 FFprobe。如果 FFmpeg 或 FFprobe 未加入 `PATH`，可以按需设置环境变量 `FFMPEG_PATH` 和 `FFPROBE_PATH` 指向对应的可执行程序。

### 安装依赖与初始化 Edge 采集环境

在 Windows 上用 PowerShell 7 从 GitHub 克隆仓库并进入目录，然后安装依赖并初始化扩展缓存。`npm ci` 会基于锁文件复现项目依赖，`npm run setup` 会下载、校验并缓存 Blob Downloader 0.2.0，日常使用的 Microsoft Edge 不需要手工安装扩展。

```powershell
git clone https://github.com/sleepyquq/agent-watch.git
cd agent-watch
npm ci
npm run setup
```

### 配置 MCP 客户端

支持 MCP stdio 的客户端可以通过配置本地启动命令来接入 `agent-watch`。下面是使用 `mcpServers` 的 JSON 配置示例。请将仓库路径替换为本机的绝对路径。

```json
{
  "mcpServers": {
    "agent-watch": {
      "command": "node",
      "args": ["C:/path/to/agent-watch/src/cli.js", "mcp"]
    }
  }
}
```

## 快速上手

Agent 会自行选择工具。要让它先取帧，请在请求里点名 `agent-watch` MCP。把下面提示词中的 `<video-page-url>` 换成实际链接。

```text
请先用 agent-watch MCP 取帧，分析这条视频的画面内容。
先看概览，再选择需要细看的时间段和 FPS。说明结论时带上帧的时间戳。
如果任务需要点赞、评论等页面数据，再用浏览器核对。
<video-page-url>
```

已知区间时可以直接说「请用 agent-watch MCP 对 26 到 29 秒按 15 FPS 取帧」。Agent 可以在同一份已采集的数据上换个 FPS 再取帧。

如果希望先通过命令行直接体验取帧，可以运行下面的 CLI 命令并将 `<video-page-url>` 替换为目标网页链接。

```powershell
node src/cli.js extract "<video-page-url>" --start 26 --end 29 --fps 15
```

输出目录可通过参数 `output_dir` 或 CLI 的 `--out` 指定。省略该设置时，文件会默认写入系统临时目录下的 `agent-watch` 子目录。同一批提取的帧图保存在 `frames-*` 子目录中，同一目录也会生成 `timeline.json`。

## MCP 工具与调用示例

| 工具 | 主要参数 | 作用 |
| --- | --- | --- |
| `open_video` | `url`，可成对指定 `start_seconds` 和 `end_seconds` | 后台采集网页视频并返回 `video_id` |
| `video_status` | `video_id` | 查看采集进度、可取帧区间 `frame_ranges` 和整段保存状态 `save_ready` |
| `video_overview` | `video_id`，可选 `frame_count` | 从已采集的视频里取少量带时间戳的概览帧 |
| `sample_frames` | `video_id`、`start_seconds`、`end_seconds`、`fps` | 按区间和密度取帧，返回 JPEG 路径、实际时间戳和缺帧位置 |
| `save_video` | `video_id`，可选 `output_dir`、`filename` | 用户明确要求时，将已收齐的音视频保存到本地 |
| `close_video` | `video_id` | 关闭会话并释放媒体内存 |

### 按区间抽帧

要先粗看时，只传链接给 `open_video`。拿到 `video_id` 后轮询 `video_status`，状态变为 `ready` 再调用 `video_overview`。

已知目标片段时，直接在 `open_video` 里提供区间。该段缓冲数据通过覆盖校验后，就可以开始取帧。覆盖校验失败时会沿用同一个 `video_id` 自动重试一次。

```json
{"url":"<video-page-url>","start_seconds":26,"end_seconds":29}
```

`video_status` 变为 `ready` 后，把 `open_video` 返回的 ID 填入 `sample_frames` 的参数。

```json
{"video_id":"<video_id>","start_seconds":26,"end_seconds":29,"fps":15}
```

取帧区间包含起点，终点不计入。`time_seconds` 是画面的实际播放时间，`source_pts_seconds` 是解码帧的源呈现时间戳。`missing_slots` 记录没有匹配到真实帧的采样位置。用完后调用 `close_video`。

### 保存完整音视频

抽帧时只输出帧图和时间戳清单。用户明确要求保存整段时，可以复用 `save_ready` 为 `true` 的会话。需要重新采集时，在调用 `open_video` 时将 `for_save` 设为 `true` 以获取完整的音视频数据，待 `video_status` 变为 `ready` 后再调用 `save_video`。

## 测试与已验证范围

项目包含 11 项测试，目前均已通过，可在仓库目录中运行以下命令验证。

```powershell
npm test
```

当前已确认的运行环境为 Windows、Microsoft Edge 158.0.4370.33 与 Node.js 24.22.1。在该环境下已在空缓存中完成依赖安装、扩展下载与 MCP 合成视频取帧，并实测一条抖音网页视频的 26 到 29 秒区间（15 FPS）获取 45/45 帧，缺帧为 0。

媒体处理方面，FFmpeg 可处理 MP4 与 WebM 捕获轨道。本工具仅支持当前可供隔离 Edge 播放并由 Blob Downloader 捕获的页面媒体，其他网站或操作系统的兼容性随浏览器与网页而不同，未做广泛验证。

## 相关链接

项目仓库位于 [agent-watch](https://github.com/sleepyquq/agent-watch)，播放数据捕获依赖上游项目 [Blob Downloader](https://github.com/aeroxy/blob-downloader)。
