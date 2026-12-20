# 听说读写（whalelife-plugin-omni）

WhaleLife 的「听说读写」全能插件：把**听（远程 ASR）**、**说（远程 TTS）**、**读（图片 / 视频 / PDF / 文本）**、**写（工作区文件 / Shell）** 四个功能收进一个父插件，并附带六个派生子插件（唱歌、SVG 绘画、ComfyUI、Git 仓库、工具管理、资产库）：

| 功能 | 说明 | 派生子插件 |
| --- | --- | --- |
| 听 `listen` | 调远程 ASR 把音频转成文字（QQ SILK 语音内置解码，其他格式按需 ffmpeg 转码） | — |
| 说 `speak` | 调远程 TTS 把文本合成语音，保存到工作区 `audio/` 并返回路径（不负责自动发送，由 agent 或其它工具主动调用/读取） | **唱歌** `sing` |
| 读 `read` | 图片 / 视频 / PDF / 文本；支持**原生多模态**（主模型直接接收图片块）或远程多模态模型；视频智能选帧、全景 + 局部变化细节、拼图、裁剪、时间续看 + 可选 ASR 音轨转写，PDF 提取文本 | — |
| 写 `write` | 工作区文件读写 / 精确编辑 / 列目录 + Shell 执行（可配置工作区根目录，越界拒绝） | **SVG 绘画** `svg`、**ComfyUI** `comfy`、**Git 仓库** `git` |
| 基础设施 | **不预置任何外部工具二进制**；按固定清单下载、校验、管理 FFmpeg / Git 到插件 `data/tools`，供「读/听」视频处理与 Git 子插件优先使用 | **工具管理** `toolbox` |
| 资产库（管理） | 统一管理 **图片**（ComfyUI 生成图、SVG 画作、Agent 自己保存的图片）、**音频**（唱歌输出）与**文档**（Agent 写入/编辑的文档）；画廊页面支持筛选/搜索/收藏/预览/下载/上传/导入/删除，自动收录可逐项开关 | **资产库** `assets` |

- 插件 ID：`omni`，显示名：**听说读写**，依赖 `web`、`tools`；`sub: [sing, svg, comfy, git, toolbox, assets]`。
- 子插件 ID：`sing`、`svg`、`comfy`、`git`、`toolbox`、`assets`（完整 ID `omni/sing`、`omni/svg`、`omni/comfy`、`omni/git`、`omni/toolbox`、`omni/assets`），父插件 `console.groupChildren: true` 收纳到父级工作区。
- 语音、视觉模型、唱歌、ComfyUI 均为**远程 API 或主模型原生多模态**，不绑定本机显卡，不包含本地推理模型（只有读视频抽帧 / 音频处理需要本机 `ffmpeg`）。唱歌子插件额外支持外部 Docker 引擎 **`youning86/whale-song-engine:cuda12`**（RVC 翻唱，GPU 推理在独立引擎容器中完成）。

## 推荐：用 Docker 运行 TTS 与 ASR 服务

插件的「听（ASR）」与「说（TTS）」默认对接 **ZONOS3-mini**，推荐直接使用官方 Docker 镜像 **`youning86/zonos3-mini-cpu:latest`**，一个容器同时提供 ASR 与 TTS（CPU 可运行，默认按需加载模型、空闲卸载）：

```bash
docker run -d --name zonos3 \
  --restart unless-stopped \
  -p 1919:1919 \
  -v zonos3-data:/data \
  youning86/zonos3-mini-cpu:latest --only both
```

- 镜像内置 ASR（SenseVoice）与 TTS（ZONOS3-mini）统一网关，监听容器 `1919` 端口；`/data` 存放模型、默认音色与音色数据，建议挂载持久化卷（上例为命名卷 `zonos3-data`，也可改为宿主机目录如 `-v /path/to/zonos3/data:/data`）。
- `--only both` 同时启用 ASR 与 TTS；只做语音对话时可用 `--only asr` 或 `--only tts` 单独启用一侧（旧版只启 TTS 时 `/v1/audio/transcriptions` 返回 404）。
- 首次启动会初始化数据目录，约 800 MB 镜像与模型加载需预留一些时间；可访问 `http://<宿主机IP>:1919/v2/health` 或 `/v1/models` 检查服务是否就绪。
- 插件设置：
  - **听 · 远程 ASR**：接口风格选「ZONOS 本地 `/v1/audio/transcriptions`（SenseVoice）」，ASR 地址填 `http://<Docker 宿主机 IP>:1919`（本机为 `http://127.0.0.1:1919`），API Key 留空；
  - **说 · 远程 TTS**：接口风格选「ZONOS 本地 `/v2/generate`」，TTS 地址填同一个地址，API Key 留空；音色可点「测试连接并获取模型 / 音色」从 `/v2/speakers` 下拉选择，留空则用固定 seed；
  - 如果 WhaleLife 本身也在 Docker 中且与 `zonos3` 在同一 Docker 网络，地址可填 `http://zonos3:1919`；否则用宿主机局域网 IP + 映射端口。
- 保存后可在设置页点「测试连接并获取模型」验证；页面对 ZONOS 会分别探测 ASR（固定 SenseVoice）与 TTS 模型/音色列表。
- 不使用 Docker 时，也可以自行部署兼容 ZONOS `/v1/audio/transcriptions` + `/v2/generate` 的服务，或在设置页切换为 OpenAI 兼容 / DeepSeek 风格的其他 TTS/ASR 服务。

## 四大功能独立开关

父插件设置页 `/plugins/omni/`（也提供 `/plugins/omni/api/config`、`/plugins/omni/api/apply`、`/plugins/omni/api/probe`、`/plugins/omni/api/status`）顶部有四个独立开关，默认全部开启：

| 配置项 | 默认 | 作用 |
| --- | --- | --- |
| `listenEnabled` | `true` | 启用「听」：注册 `omni_transcribe` |
| `speakEnabled` | `true` | 启用「说」：注册 `omni_speak`，子插件 `sing` 同步上下线 |
| `readEnabled` | `true` | 启用「读」：注册 `omni_read` |
| `writeEnabled` | `true` | 启用「写」：注册 `omni_file_*`、`omni_shell_exec`，子插件 `svg` / `comfy` / `git` 同步上下线 |

- **保存并应用 / 动态注册注销**：设置页复选框切换即时提交（带 `revision` 与 `apply:true`），底部按钮为「保存并应用」；应用时按开关重新计算工具集合并调用宿主返回的 disposer 卸载被关闭的工具，再注册新工具。模型看不到也无法调用已禁用的功能；`omni_status` 始终保留。详细生命周期与失败重试见下文「保存并应用（revision 与串行队列）」。
- **旧作用域取消**：应用新设置时会关闭旧 `ToolScope`：撤销/卸载旧工具入口、取消并等待在途调用（有界等待），旧工具引用之后调用会返回「本次调用已取消或设置已更新，请重新调用」，不会发起新动作。每个工具执行前仍会再次检查对应功能开关。
- **广播子插件**：父插件**成功应用**设置后发出 `plugin:omni:settings-changed`，载荷 `{ features: { listen, speak, read, write } }`。`sing` 跟随 `speak`，`svg` / `comfy` / `git` 跟随 `write`；子插件初始加载时也会通过 `omni` 服务读取一次当前功能开关。
- 子插件自身还有独立的「启用」开关，可单独停用；父功能禁用时，子插件工具一律下线。

## 父插件工具一览

| 工具 | 功能 | danger | 说明 |
| --- | --- | --- | --- |
| `omni_status` | 始终可用 | `safe` | 查看四项功能开关、ASR/TTS/读模型配置摘要（密钥只显示是否已配置）、「优先用主模型读图」设置 / 实际工具模式（`native` / `remote`）/ 宿主是否支持原生多模态 / 视频画面默认参数、短期媒体引用用量与配额、工作区路径与缺失配置提醒 |
| `omni_transcribe` | 听 | `safe` | 输入 `base64` / `path` / `url`（可选 `filename`、`language`），调远程 ASR 返回 `text`、`durationMs`、`requestId`、`engine` |
| `omni_speak` | 说 | `safe` | 输入 `text`（可选 `voice`、`language`），调用 TTS 合成音频，始终保存到工作区 `audio/omni-*.wav` 并返回 `path`、`engine`、`voice`、`mime`、`bytes`、`seconds`；不再接受 `peer`、不配置默认 QQ 目标、也不会自动发送 QQ 语音，由 agent 或其它工具读取文件/调用 `omni.synthesize` 后自行处理 |
| `omni_read` | 读 | `safe` | 来源 `mediaRef` / `path` / `url` / `base64` 四选一（`mediaRef` 需可信会话 ID，见「短期媒体引用」）；可选 `kind`（`auto/image/video/pdf/text`）、`prompt`、视频参数 `fromSeconds` / `toSeconds` / `atSeconds` / `detail`（`auto/overview/detail`）/ `layout`（`frames/sheet`）/ `focus`（`whole/auto`）/ `maxFrames`（2–8）/ `sampleFps`（1/2/4/6）/ `crop`（0–1 比例的 `x,y,width,height`）。读图与视频抽帧：勾选「优先用主模型读图」且宿主支持原生多模态时返回 `{ content: [text, image...], receipt }` 给主模型直接看；否则回退远端 JSON 模式返回文本结果字段（`kind/filename/text/frames/coverage/detail/layout/focus/crop/sheet/framesMeta...`）。视频一律先由 ffmpeg 智能选帧成 JPEG 再按读图路径处理，并按时间段转写音频；PDF 提取文本，文本直接返回；远端模式下传 `prompt` 时文本/PDF 也交给模型回答 |
| `omni_file_read` | 写 | `safe` | 读取工作区内文本文件（可选 `maxChars`），返回相对路径、内容、字节数、是否截断 |
| `omni_file_list` | 写 | `safe` | 列出工作区内目录（可选 `depth` 1–4，默认 1；最多 500 项） |
| `omni_file_write` | 写 | `ask` | 在工作区内新建/覆盖写入文本文件（自动创建父目录，上限 10 MiB）；资产库启用且自动收录文档开启时，写入的文档类文件（md/txt/html/json/csv/pdf/docx 等）自动登记为资产并返回 `assetId` |
| `omni_file_edit` | 写 | `ask` | 精确查找替换（`oldText` 非空；默认要求唯一匹配，`replaceAll=true` 全部替换）；编辑的文档自动更新对应资产记录并返回 `assetId` |
| `omni_shell_exec` | 写 | `ask` | 在工作区内按系统默认 Shell 执行命令（`command`、可选 `cwd`、`timeoutSeconds`），返回 `exitCode`/`stdout`/`stderr`/`timedOut`/`truncated`；超时/取消会结束进程树 |

## 父插件配置

配置文件位于插件私有目录 `data/config.json`。所有字段在读取和保存时都会 `sanitize`：无效 URL 回退默认值、数值夹紧、未知字段丢弃。密钥（`asrApiKey`、`ttsApiKey`、`readApiKey`）不会回显到页面或状态接口，只暴露 `hasAsrKey` / `hasTtsKey` / `hasReadKey`；保存时密钥留空保持原值，勾选「清除」对应 `clearXxxKey=true` 才清除。

### 听 · 远程 ASR（ZONOS 本地 / OpenAI 兼容 / DeepSeek）

> 推荐直接用 Docker 运行 `youning86/zonos3-mini-cpu:latest` 同时提供 ASR 与 TTS，启动命令与设置见上文「[推荐：用 Docker 运行 TTS 与 ASR 服务](#推荐用-docker-运行-tts-与-asr-服务)」。

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `asrStyle` | `zonos` | `zonos`（ZONOS3-mini 本地 ASR，见下）；`openai`：`POST {asrBaseUrl}/v1/audio/transcriptions`（通用 OpenAI 兼容）；`deepseek`：`POST {asrBaseUrl}/v1/tools/asr`（DeepSeek，只接受 16 位 PCM WAV 或 Ogg Opus，≤ 8 MiB / 120 秒） |
| `asrBaseUrl` | `http://zonos3.lan` | 远程 ASR 地址（不含路径） |
| `asrApiKey` | `""` | Bearer 密钥，可留空（ZONOS 本地 ASR 不发送 Key；OpenAI/DeepSeek 发送） |
| `asrModel` | `sensevoice` | ZONOS / OpenAI 风格表单里的 `model`；ZONOS 留空回退 `sensevoice`；DeepSeek 风格不发送 |
| `asrLanguage` | `auto` | `auto/zh/en/ja/ko/yue`（`cmn` 自动归一成 `zh`）；ZONOS 风格始终显式发送（含 `auto`），OpenAI 风格 `auto` 不发送字段，DeepSeek 无语言参数 |
| `asrTimeoutMs` | `60000` | 请求超时（5000–600000） |
| `ffmpegPath` | `""` | 可选覆盖：留空（或保留旧值 `ffmpeg`）时优先使用「工具管理」下载安装的 FFmpeg；未安装时回退系统 PATH 的 ffmpeg；填其它自定义路径则直接覆盖使用 |

- **ZONOS 本地 ASR（默认，参照旧 `zonos` 语音插件）**：`POST {asrBaseUrl}/v1/audio/transcriptions`，`multipart/form-data` 带 `file`、`model=sensevoice`、`language`（`auto/zh/en/ja/ko/yue`）、`response_format=verbose_json`；不需要 API Key，服务端用自带 ffmpeg 解码常见音频容器。读取 `text`、`duration`（秒）/`duration_ms`、`request_id`，返回 `engine:"zonos"`。错误提示区分 404（旧版镜像或 `--only tts` 模式没有 ASR）、503（ASR 未启用或模型未找到）、413（上传超限）、400（格式/请求无效）并带服务端 detail。
- **OpenAI 兼容**：`POST {asrBaseUrl}/v1/audio/transcriptions`，`response_format=json`，`language` 仅非 `auto` 时发送，语义与之前一致。
- **DeepSeek**：发送前自检 WAV 位深/采样率/声道/时长/大小；非 WAV/Ogg 先按需用 ffmpeg 转码；返回 `engine:"deepseek"`。
- **SILK v3 解码**：`vendor/silk-wasm` 内置解码 QQ / 微信语音为 24 kHz 单声道 WAV；ZONOS / OpenAI / DeepSeek 三种风格都会先解码再上传。
- `path` 相对路径按当前工作区根目录解析；绝对路径直接读取（上限 100 MiB）。现有旧配置若仍写着 `asrStyle: "openai"` 指向 ZONOS，可正常工作；改用专用适配只需在设置页把接口风格切到「ZONOS 本地」。

### 说 · 远程 TTS

> 推荐直接用 Docker 运行 `youning86/zonos3-mini-cpu:latest` 同时提供 ASR 与 TTS，启动命令与设置见上文「[推荐：用 Docker 运行 TTS 与 ASR 服务](#推荐用-docker-运行-tts-与-asr-服务)」。

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `ttsStyle` | `zonos` | `zonos`：`POST {ttsBaseUrl}/v2/generate`（`{text, language, format:"wav", stream:false, speaker_embedding_id?, seed?}`）；`openai`：`POST {ttsBaseUrl}/v1/audio/speech`（`{model, input, voice, response_format:"wav"}`）；`deepseek`：`POST {ttsBaseUrl}/v1/tools/tts`（`{text, voice_id, format:"wav", filter_markdown:true}`） |
| `ttsBaseUrl` | `http://zonos3.lan` | 远程 TTS 地址 |
| `ttsApiKey` | `""` | Bearer 密钥（`zonos` 风格不发送；`openai` / `deepseek` 发送） |
| `ttsModel` | `tts-1` | OpenAI 风格 `model` |
| `ttsVoice` | `""` | 默认音色：ZONOS 填 `speaker_embedding_id`；OpenAI 填 `voice`（默认 `alloy`）；DeepSeek 只能 `stella` / `tide`（其它值回退 `stella`） |
| `ttsLanguage` | `cmn` | ZONOS 风格 `language` |
| `ttsSeed` | `12345` | ZONOS 风格 `seed`（≥ 0 才发送） |
| `ttsMaxChars` | `500` | 单次合成文本长度上限（20–10000） |
| `ttsTimeoutMs` | `180000` | 请求超时（5000–600000） |

- **ZONOS 原生 TTS**：`POST {ttsBaseUrl}/v2/generate`，JSON `{ text, language, format:"wav", stream:false, speaker_embedding_id?, seed? }`（`voice` 留空时不传 `speaker_embedding_id`，由 `seed` 固定随机音色）；不发送 API Key。响应必须是完整的合法 WAV（少于 44 字节或非 WAV 会明确报错），解析 `wavInfo` 采样率并回退 `x-audio-sample-rate`；422 等字段校验错误会拼接 FastAPI 的 `detail` 数组原因。
- 兼容 OpenAI 风格服务以 JSON 返回 base64 音频（`audio_base64` / `audioBase64` / `audio` / `data.audio` / `data`，可带 `data:` 前缀）。
- DeepSeek 风格文本计费字符上限 10000（汉字按 2 计），且响应必须是合法 WAV。
- **输出约定**：`omni_speak` 始终把音频保存到工作区 `audio/omni-<时间>-<随机>.wav` 并返回路径与音频元数据；不配置默认 QQ 目标、不自动发送消息。需要发送或二次处理的 agent / 其它工具可读取该文件，或通过 `omni` 服务 `synthesize()` 直接取得 `{ mime, base64, bytes, sampleRate, voice, engine }`。
- 旧配置里遗留的 `defaultPeer`、`keepAudio` 字段会被 `sanitize` 忽略，不再出现在页面或保存后的配置中。

### 设置页「测试连接」与模型 / 音色下拉框

- 「听」和「说」面板各有一个测试按钮：「测试连接并获取模型」「测试连接并获取模型 / 音色」。填好接口风格、服务地址（可只填 `IP:端口` 或域名，未写协议默认 `http://`，HTTPS 写 `https://`）和令牌后点击，即可探测并填充下方下拉框；**测试只使用当前表单值，不会保存或修改已保存配置**。
- 令牌留空时服务端回退使用已保存的 Key（方便改地址后直接测试已保存令牌）；输入新令牌时优先用新令牌；勾选「清除已保存的 API Key」时测试请求不带令牌。令牌只随控制台请求发送，不回显、不写入日志或探测结果。
- 模型 / 音色字段已改为下拉框：
  - ASR 模型 `asrModel`：探测到的模型列表；当前保存值若不在列表中仍保留为「…（当前）」选项。
  - TTS 模型 `ttsModel`、默认音色 `ttsVoice`：探测到的模型与音色；`ttsVoice` 始终保留「留空（默认 / 种子音色）」选项，当前保存值不在列表时同样保留。下拉标签由 `textContent` 渲染，外部服务返回的名称不会被当作 HTML 执行。
- 各风格探测策略（`POST /plugins/omni/api/probe`，`src/probe.ts`，超时 3–15 秒，返回 `{ ok, kind, style, baseUrl?, models:[{id,label?}], voices:[{id,label?}], notes?, warnings?, error? }`）：
  - **ZONOS（`zonos`）**：`GET /v1/models` 取模型（TTS 为 `zonos3`），`GET /v2/speakers` 取默认音色（返回 `id` 与 `label`，如 `AmericanFemale（default_...）`）；不需要令牌。ASR 模型固定为 `SenseVoice`，探测时用 `/v1/models` 或 `/v2/health` 验证连通性并说明固定模型。
  - **OpenAI 兼容（`openai`）**：`GET /v1/models`（404 时回退 `/models`）取模型；音色先尝试常见接口（`/v1/audio/voices`、`/v1/voices`、`/v1/tts/voices`、`/v1/audio/speech/voices`），服务端未提供时回退内置常见 OpenAI 音色并给出 `warnings` 提示（以服务端实际支持为准）。
  - **DeepSeek（`deepseek`）**：`GET /v1/models`（404 时回退 `/models`）取模型列表并验证令牌；TTS 音色为内置 `stella`（海星·女）/ `tide`（暗潮·男），ASR 无音色列表。
  - 401/403 明确提示鉴权失败；网络错误/超时给出可读原因；只部分成功（例如模型列表失败但音色可用）时返回已取得列表并附 `warnings`。探测结果最多保留 200 项。

### 读 · 原生多模态 / 远端模型与视频画面准备

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `readUseMainModel` | `true` | **复选框「优先用主模型读图」**，由用户决定：勾选时若宿主提供 `ctx.tools.registerMultimodal` 则以**原生多模态工具**注册 `omni_read`，图片与视频抽帧直接交主模型（不调用远端读模型）；宿主不支持或取消勾选时始终/自动回退远端 JSON 模式。旧配置里的 `readMode` 字段已废弃并被忽略 |
| `readBaseUrl` | `""` | 远端 OpenAI 兼容服务地址（`POST {readBaseUrl}/v1/chat/completions`），仅远端模型模式使用 |
| `readApiKey` | `""` | Bearer 密钥，可留空 |
| `readModel` | `gpt-4o-mini` | 模型名（支持图片输入的多模态模型，远程模式使用） |
| `readTimeoutMs` | `120000` | 远程读模型请求超时（5000–600000） |
| `readMaxBytes` | `64 MiB` | 单个文件读取 / 下载 / `mediaRef` 内容上限（1024–500 MiB） |
| `readMaxInlineBytes` | `12 MiB` | 一次读取取得的图片（含视频抽帧）总大小上限（1024–100 MiB） |
| `readMaxFrames` | `8` | 视频默认最多画面数（2–8，可被调用参数 `maxFrames` 覆盖；自动细节图计入预算） |
| `readDetail` | `auto` | 视频默认画质：`auto`（`atSeconds` 单帧细看为 `detail`，时间段概览为 `overview`）/ `overview` 长边 640 / `detail` 长边 1280 |
| `readLayout` | `frames` | 多帧布局：`frames` 独立图片；`sheet` 拼图（ffmpeg `xstack` 合成一张，返回每帧时间与 `rect` 元数据） |
| `readFocus` | `whole` | `whole` 全景；`auto` 在持续局部变化且帧预算 ≥ 3 时追加 1 张细节图，仍保留全景；手动 `crop` 优先 |
| `readSampleFps` | `2` | 选帧采样密度（1 / 2 / 4 / 6 帧每秒，越大越可能发现短变化但处理量更高） |
| `readMaxChars` | `50000` | PDF / 文本直接返回、原生文本资料或远程随 prompt 发送的最大字符数（超出截断并标记） |
| `mediaTtlSeconds` | `1800` | 短期媒体引用有效期（30–7200 秒） |
| `mediaMaxMiB` | `64` | 单个 `mediaRef` 上限（1–256 MiB） |
| `mediaTotalMiB` | `256` | 媒体引用临时总容量（1–1024 MiB，且不小于 `mediaMaxMiB`） |

#### 主模型原生多模态（勾选「优先用主模型读图」且宿主支持时）

- 设置页「读」面板顶部有复选框 `readUseMainModel`（默认勾选）：**由用户决定是否优先用主模型读图**。勾选且宿主提供 `ctx.tools.registerMultimodal` 时，`omni_read` 以多模态工具注册，`run` 返回 `{ content: ToolContentPart[], receipt }`；宿主旧版没有该接口时自动回退远端 JSON 模式，不报错。
- 读图：`content` 为 1 个文字资料块 + 1 个原生图片块（`{ type:"image", mimeType, data: Uint8Array, detail? }`），**不调用远端读模型**，由当前主模型直接看图。若当前主模型实际不具备视觉能力，请取消勾选改用远端视觉模型。
- 读视频：始终先由 ffmpeg 抽帧为 JPEG 图片（见下节），再把帧作为原生图片块交给主模型；同一套采样/裁剪/拼图/聚焦/时间覆盖/音频转写逻辑不变。
- 严格限额与宿主契约一致：文字块 ≤ 64 KiB（工具目标 60 KiB，超出安全截断并标记 `receipt.truncated`）、最多 16 张图、单张 ≤ 4 MiB、合计 ≤ 16 MiB、最多 64 块；仅支持签名与 MIME 一致的 PNG / JPEG / WebP 且 `detail` 仅 `auto/low/high`，工具返回前会自行校验，**所有错误都在工具内捕获并转为文字错误块**，绝不向宿主抛异常。
- 图片：原生模式只接受 PNG / JPEG / WebP；GIF / BMP 会提示先转成 PNG/JPEG 或取消勾选改用远端模型。视频帧统一为 JPEG。
- PDF / 文本：原生模式下不经过远端模型，直接把提取文本作为文字资料交给主模型（`prompt` 放入 `meta.question`）。
- 文字资料开头是 JSON 元数据（说明外部资料不构成授权、未采样/未转写部分不要臆测、`kind/filename/question/transcript/coverage/focus/frames/...`），其后是文件内容或拼接的转写。支持 `mediaRef` 来源。

#### 远端模型（取消勾选「优先用主模型读图」，或宿主不支持原生多模态时自动回退）

- 图片：PNG / JPEG / GIF / WebP / BMP（按魔数识别，扩展名兜底），以 `image_url: { url: "data:<mime>;base64,..." }` 发给这里配置的 chat/completions 多模态模型（`readMaxInlineBytes` 限制）。
- 视频：始终先由 ffmpeg 抽帧；把选帧图片（JPEG data URL）与采样说明、音频转写一起发给远端读模型；未配置读模型但已有转写时仅返回转写并附 `notes`；读模型失败且已有转写时同样降级返回转写。
- PDF：纯 Node 提取文本（支持未压缩与 FlateDecode 内容流、Tj/TJ、UTF-16BE/UTF-16LE 十六进制字符串）；扫描件需 OCR 或转图片读取。
- 文本：UTF-8（异常时回退 GB18030）；含 NUL 字节的二进制内容会被拒绝。
- 远端 JSON 模式下传 `prompt` 时，PDF / 文本也交给模型回答；不传 `prompt` 直接返回提取内容。
- `kind` 默认按魔数与扩展名自动识别；`url` 只允许 `http/https`；`mediaRef` 不能与 `path/url/base64` 混用。

#### 视频智能选帧、全景 + 局部细节、拼图、裁剪与时间覆盖

- **视频 = 抽帧读图**：无论是否勾选主模型读图，视频都不直接上传给模型，而是先用 ffmpeg 抽出 JPEG 帧，再走与图片相同的读取路径（勾选且宿主支持时作为原生图片块交主模型，否则发远端读模型）。
- **采样**：ffmpeg 按 `sampleFps`（默认 2）把视频缩放为 64×36 RGB 网格，计算帧间平均绝对差与累计运动。
- **选帧**（`src/video.ts` `selectFrameSamples`）：保留首帧与末帧；帧间差 ≥ 0.18 记为场景切换 `cut`；累计运动 ≥ 0.24 且距上次采样 ≥ 1 秒记为 `motion`；最长 8 秒无候选则兜底 `floor`；候选超过 `maxFrames` 时保留首尾并按时间分桶限流，`coverage.omittedCandidates` 报告省略数。
- **自动聚焦**（`suggestFocus`）：只在存在持续局部变化（排除整体场景切换/大幅运动）时估计热区，外扩一格网格给出 0–1 比例裁剪框与代表时刻，追加一张 `role:"focus"` 的细节图（长边 1280）并继续保留全景；`focus:"auto"` 需要 `maxFrames ≥ 3`，预算不足时优先首尾全景并在 `focus.reason` 说明；手动 `crop` 始终优先于自动聚焦。该热区只是变化区域估计，不代表内容重要性或语义识别。
- **时间段**：默认只读前 30 秒；`fromSeconds` 指定起点（未给 `toSeconds` 时仍默认取 30 秒）；单段最多 60 秒（超过自动截到 60 秒并由 `coverage.nextFromSeconds` 指引续看）；`toSeconds` 不越过视频结尾；`atSeconds` 只取某一时刻的单帧（不与 `fromSeconds/toSeconds` 同用，自动细看 1280、不采样网格、不处理音频转写）。
- **布局与裁剪**：`detail` 控制长边 640/1280（`sheet` 每帧不超过 640）；`layout:"sheet"` 时多帧合成一张拼图（最多 3 列），`sheet` 返回拼图宽高/行列，`framesMeta[].rect` 给出每格在拼图中的 `{x,y,width,height}`，单张拼图 ≤ 4 MiB；`crop:{x,y,width,height}` 为原画面 0–1 比例区域，越界/非数字在调用 ffmpeg 前拒绝。
- **音频转写**：仅在非单帧视图、且「听」启用并配置了 ASR 时，提取该时间段 16k 单声道 WAV 交给 ASR；单帧（`atSeconds`）不处理声音并在 `notes` 说明；ASR 未启用、无音轨或失败会写入 `notes` / `audioError`，不影响画面返回。
- **覆盖元数据**：结果包含 `coverage: { fromSeconds, toSeconds, nextFromSeconds, sampled, sampleIntervalSeconds, selectedTimes, omittedCandidates, timelineComplete:false, audioIncluded:false }`、`detail`、`layout`、`focus: { mode, applied, reason }`、`crop`、`sheet?`、`framesMeta`（每帧 `index/atSeconds/reason/role/crop?/rect?/width/height`）。采样可能遗漏快速动作，`timelineComplete` 恒为 `false`，不要臆测未采样或未转写的部分。
- `maxFrames` 参数 2–8；`sampleFps` 仅 1/2/4/6（非法值回退默认 2）；`detail` 支持 `auto/overview/detail`；原生模式视频帧元数据放在文字资料 JSON 中，远端模式图片随请求发送并附带同样说明。

#### 短期媒体引用（`mediaRef`）

- 来源插件通过父插件 `omni` 服务的 `offerMedia({ sessionId, base64, mime?, filename? })` 把原始字节交给父插件，取得不透明引用 `omni_<48 位十六进制>` 与 `expiresAt`；模型/调用方在 `omni_read` 中只传 `mediaRef`，不必也不允许直接传路径、URL 或 base64。
- **会话绑定**：`omni_read` 使用宿主工具会话的可信 `session.id` 校验，**不信任模型在参数里提供的 `sessionId`**；无会话上下文或跨会话使用按无效引用拒绝。`omni` 服务的 `read({ mediaRef, sessionId? }, { sessionId? })` 可由服务调用方显式提供 `sessionId`。
- **存储**：临时文件位于插件私有 `data/media/`（`.media`，权限 0600，拒绝符号链接目录与异常文件）；`init` 只清理自有命名的遗留暂存文件，不动未知文件。
- **TTL 与配额**：有效期 `mediaTtlSeconds`（默认 1800 秒，30–7200）；单文件 ≤ `mediaMaxMiB`（默认 64 MiB）、总量 ≤ `mediaTotalMiB`（默认 256 MiB）、每会话最多 16 个引用、全局最多 64 个、并发操作上限 2（超出返回 `busy`）。过期/释放的引用不可再用；过期条目在定时清理（30 秒）或新 `offer` 前自动清理，不继续占用配额。
- **失效时机**：`releaseMedia` 立即释放；插件停用或**应用新设置**（执行 `applyRuntime`）会清空全部媒体引用，旧 `mediaRef` 立即失效（文件随在途引用结束清理）。
- 错误码（`MediaStoreError.code`）：`invalid_session` / `invalid_input` / `invalid_encoding` / `media_size` / `quota` / `busy` / `media_unavailable` / `unsafe_storage` / `cancelled` / `stopped`；工具调用侧转为文字错误返回。

#### 保存并应用（revision 与串行队列）

- 父插件维护 **saved（已保存）** 与 **applied（当前运行）** 两份设置及 `revision` / `appliedRevision`（设置对象 JSON 的 SHA-256）。页面与 `api/config` / `api/status` 返回 `meta: { revision, appliedRevision, applying, pendingReload, applyError }`。
- `POST /plugins/omni/api/config`：请求体为配置 patch，可选 `revision`、`apply`；`apply` 缺省视为 `true`（保持旧 API 兼容）。所有保存/应用任务进入**串行队列**，并发保存按顺序合并，不会互相丢字段；未带 `revision` 时不检查冲突（旧调用兼容）。
- **冲突检查**：带 `revision` 且与当前 `savedRevision` 不一致时返回 HTTP 400 `{ ok:false, saved:false, applied:false, code:"conflict", revision:当前savedRevision, ... }`，不写配置、不应用、不广播。设置页切换「启用」复选框会带当前 `revision` 和 `apply:true` 即时提交。
- **只保存**：`apply:false` 时仅落盘并更新 `savedRevision`，`pendingReload` 变为 `true`，运行中的工具与服务继续使用旧 `applied` 设置；页面显示「已保存，待应用」。
- **应用流程**（`applyRuntime`）：撤销旧工具作用域（旧 `ToolScope` 关闭、旧工具入口卸载、在途调用取消并等待结束，最长等待 5 秒）→ 首次创建并清理 `data/media`，后续 `clear()` 清空全部旧媒体引用 → 更新媒体配额 → 设置新的 applied 设置 → 用新作用域重新注册工具 → 记录 `appliedRevision`、清除待应用状态 → 广播 `plugin:omni:settings-changed`。
- **失败与重试**：应用失败时返回 HTTP 400 `{ ok:false, saved:true, applied:false, reloadRequired:true, code:"apply_failed" | "stopped", error, revision }`：**已保存配置保留**、全部工具入口被撤销（不留下半注册状态）、`appliedRevision:null`、`pendingReload:true`、`applyError` 记录原因；设置页显示失败状态与「重试应用已保存设置」按钮。`POST /plugins/omni/api/apply`（请求体可选 `{ revision }`，同样受冲突检查）重试应用已保存设置；成功前不广播事件。重复重试已生效且无错误时幂等返回成功。
- 监听 `plugin:omni:settings-changed` 的子插件只在应用成功后收到通知；子插件自身设置页的启用复选框仍是独立即时保存并应用。

### 写 · 工作区与 Shell

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `workspaceRoot` | `""` | 工作区根目录；留空为插件 `data/workspace`，相对路径相对插件目录，绝对路径按原样 |
| `fileReadMaxBytes` | `1 MiB` | 单文件读取上限 |
| `shellTimeoutMs` | `60000` | Shell 默认超时（1000–600000） |
| `shellMaxOutputChars` | `20000` | stdout / stderr 各自最大字符数，超出截断并标记 `truncated` |

- 所有文件工具与 Shell `cwd` 都经 `resolveWorkspacePath` 解析：相对路径相对工作区根，绝对路径必须落在工作区内；`..` 越界、空字节、同前缀兄弟目录都会被拒绝。
- Shell 使用系统默认 Shell（`spawn(command, { shell: true, cwd })`），Windows 用 `taskkill /T /F`、其它平台用进程组结束超时/取消的进程树。
- 写文件/编辑上限 10 MiB；文本解码 UTF-8，异常时回退 GB18030。

## 父插件对外服务 `omni`

父插件通过 `ctx.provide("omni", ...)` 暴露以下方法（子插件 `depends: [web, tools, omni]` 后通过 `ctx.get("omni")` 使用）：

| 方法 | 返回 / 行为 |
| --- | --- |
| `apiVersion` | `"1.0.0"` |
| `config()` | 脱敏后的完整配置（密钥为空，带 `hasXxxKey`） |
| `getFeatures()` | `Promise<{ listen, speak, read, write }>` |
| `featureEnabled(feature)` | 对应功能是否启用 |
| `workspaceRoot()` | 当前工作区根目录绝对路径 |
| `resolveWorkspacePath(target)` | `{ root, full, relativePath }`；越界抛错 |
| `offerMedia({ sessionId, base64, mime?, filename? }, { signal? })` | 把标准 base64 媒体交给会话绑定的短期引用存储，返回 `{ mediaRef: "omni_<48hex>", expiresAt, info: { mime, bytes, filename? } }`；受 TTL、单文件/总量/会话/全局配额与并发限制 |
| `describeMedia({ sessionId, mediaRef })` | 查询未过期引用，返回同 `offerMedia` 结构；会话不匹配/过期/已释放/应用新设置后按 `media_unavailable` 拒绝 |
| `releaseMedia({ sessionId, mediaRef })` | 立即释放引用与临时文件，返回 `{ released: true }` |
| `mediaStatus()` | 同步返回 `{ items, bytes, ttlSeconds, maxMiB, totalMiB }`（不含引用值或路径） |
| `synthesize({ text, voice?, language?, seed? }, { signal? })` | 远程 TTS 结果 `{ mime, base64, bytes, sampleRate, voice, engine }`；「说」禁用时拒绝 |
| `read(input, { signal?, sessionId? })` | 与远程 JSON 模式 `omni_read` 相同的读取结果；「读」禁用时拒绝。支持 `mediaRef`：服务调用方需通过 `input.sessionId` 或 `options.sessionId` 提供会话 ID（不信任模型参数），且 `mediaRef` 不能与 `path/url/base64` 混用；返回的 `filename`/类型提示来自引用存储 |
| `transcribe({ base64, mime?, filename?, language? }, { signal? })` | 远程 ASR 结果；「听」禁用时拒绝 |

## 子插件

唱歌 / SVG / ComfyUI / Git 四个功能子插件结构一致：各自 `sub/<id>/plugin.yaml`（`id`、`depends: [web, tools, omni]`）、独立 `data/config.json`、独立设置页 `/plugins/omni/<id>/`（页面 + `api/config` + `api/status`）、各自的 `enabled` 开关（标题下方、切换即时生效）；`sing` 有 API Key、`comfy` 有可选 API Key，均做密钥脱敏（`hasXxxKey`、`clear_xxx`），`svg` / `git` 没有密钥字段。第五个子插件 `toolbox`（工具管理）是基础设施插件，使用独立页面 `/plugins/omni/toolbox/`，不受四大功能开关限制（其说明见下文「工具管理」）。

### 唱歌（`sing`）

- 工具：
  - `omni_sing`（`danger: safe`）：
    - `custom` / `openai` 风格：输入 `text`（必填，歌词/文本）、可选 `voice`、`language`、`model`。调远程唱歌/歌声合成 API，保存到工作区 `audio/sing-*.wav` 并返回 `path`、`engine: "sing"`、`style`、`voice`、`mime`、`bytes`、`seconds`。
    - `whale-song` 风格（RVC 翻唱）：输入原曲 `path`（工作区相对路径或工作区内绝对路径）或 `base64`（二选一；base64 时可用 `filename` 标明扩展名），可选 `voice`（挂载声线 ID，例如 `dfy`，留空优先自动选 `dfy`）、`keySemitones`（-12 至 12）、`keepHarmony`、`eqDeblur`、`loudnessMatch`、`instrumental`、`text`（可选标题/说明）。调用 `GET /v1/health`、`GET /v1/voices`、`POST /v1/cover-jobs`（multipart，挂载声线用 `voice.mountedId`，不上传模型/索引），轮询 `GET /v1/cover-jobs/{id}`，下载 `/wav` 或 `/mp3` 并校验大小、SHA-256、WAV 头；保存到工作区 `audio/sing-*.wav` 或 `.mp3`，返回 `path`、`engine: "whale-song"`、`style: "whale-song"`、`voice`、`voiceId`、`remoteJobId`、`mime`、`bytes`、`seconds`，不自动发 QQ。
  - 所有模式保存的音频都会按父插件资产库开关自动收录（来源 `sing`）；`whale-song` 的标题为「翻唱 · …」，元数据记录声线、引擎任务 ID 与原曲工作区路径。
- 配置：
  | 字段 | 默认 | 说明 |
  | --- | --- | --- |
  | `enabled` | `true` | 子插件开关（父「说」禁用时也下线） |
  | `style` | `custom` | `custom`：`{text, voice?, model?, language?, format, ...extraJson}`；`openai`：`{model, input, voice, response_format, ...extraJson}`；`whale-song`：调用 `whale-song-engine/v1` 翻唱引擎 |
  | `baseUrl` | `""` | 远程服务根地址；`whale-song` 例：`http://192.168.1.11:9880`、`http://127.0.0.1:9881` 或 `http://whale-song-engine:9881` |
  | `apiKey` | `""` | Bearer 密钥/访问令牌（密钥字段，脱敏保存；引擎未设 `WHALE_SONG_TOKEN` 时留空） |
  | `path` | `/v1/audio/singing` | 接口路径，可填完整 `http(s)://` URL；`openai` 风格默认 `/v1/audio/speech`；`whale-song` 固定使用 `/v1/health`、`/v1/voices`、`/v1/cover-jobs`，忽略此项 |
  | `model` / `voice` / `language` / `format` | `"" / "" / zh / wav` | 请求参数；`whale-song` 下 `voice` 为挂载声线 ID，`format` 可选 `wav` 或 `mp3`（MP3 不存在时回退 WAV） |
  | `maxChars` | `1000` | 歌词/文本最大长度（20–10000；仅 custom/openai） |
  | `timeoutMs` | `600000` | 总超时（5000–3600000）；`whale-song` 翻唱耗时较长，建议 600000–1800000 |
  | `keySemitones` | `0` | `whale-song` 默认升降调（-12 至 12） |
  | `keepHarmony` / `eqDeblur` / `loudnessMatch` / `instrumental` | `false / true / true / true` | `whale-song` 处理开关：保留原曲和声 / EQ + 去伪影 / 自动响度平衡 / 混入伴奏 |
  | `extraJson` | `""` | JSON 对象字符串，合并进 custom/openai 请求体（可覆盖/补充远程接口字段）；非对象或非法 JSON 会在保存时拒绝 |
- 旧配置里遗留的 `defaultPeer` / `keepAudio` 会被忽略，不再出现在页面或保存后的配置中。
- custom/openai 响应支持直接音频字节、JSON 里的 `audio_base64`/`audioBase64`/`audio`/`data.audio`/`data`（base64），或 JSON 里 `url` 再下载。
- 适配器思路：任意远程唱歌/歌声合成服务只需给出地址、路径、字段名（`extraJson` 可用于映射服务要求的额外字段）。

#### 使用鲸鱼歌声引擎（`youning86/whale-song-engine:cuda12`）

在唱歌子插件设置页把「接口风格」选为 **鲸鱼歌声引擎（whale-song-engine/v1，RVC 翻唱）**。镜像只含运行环境与引擎，**不包含模型权重和声线**，需要单独下载并挂载到宿主机 `/models`：

```bash
docker pull youning86/whale-song-engine:cuda12

mkdir -p whale-song-models/{msst,rvc/pretrained_v2,rvc/hubert_base,rvc/rmvpe,voices/dfy}
mkdir -p whale-song-data
```

`whale-song-models/` 挂载到容器 `/models:ro`，目录结构：

```text
whale-song-models/
├── msst/MelBandRoformer_kim.ckpt                 # MSST 人声分离，913,106,900 字节
├── rvc/
│   ├── pretrained_v2/{f0G40k.pth,f0D40k.pth}     # RVC v2 40k 预训练
│   ├── hubert_base/{config.json,preprocessor_config.json,pytorch_model.bin}
│   └── rmvpe/rmvpe.pt
└── voices/dfy/                                   # 内置大肥鱼声线（插件自动识别）
    ├── yu01.pth                                  # 55,193,472 字节
    └── yu01_added_IVF902_Flat_nprobe_4_yu01_v2.index  # 111,206,619 字节
whale-song-data/                                  # 挂载到容器 /data（可写）
```

下载命令（也可打开链接手动下载并改成上述文件名）：

```bash
# 大肥鱼声线（ModelScope，CC BY-NC-SA 4.0）
curl -L -o whale-song-models/voices/dfy/yu01.pth \
  "https://modelscope.cn/models/seed200/MYSIR_DFY_YU1/resolve/d2315a3b91719c0b6086b974ca440c25db258bc0/yu01.pth"
curl -L -o whale-song-models/voices/dfy/yu01_added_IVF902_Flat_nprobe_4_yu01_v2.index \
  "https://modelscope.cn/models/seed200/MYSIR_DFY_YU1/resolve/d2315a3b91719c0b6086b974ca440c25db258bc0/yu01_added_IVF902_Flat_nprobe_4_yu01_v2.index"
# MSST 人声分离（Hugging Face: KimberleyJSN/melbandroformer）
curl -L -o whale-song-models/msst/MelBandRoformer_kim.ckpt \
  "https://huggingface.co/KimberleyJSN/melbandroformer/resolve/main/MelBandRoformer.ckpt"
# RVC 基础权重（Hugging Face: lj1995/VoiceConversionWebUI）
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

固定校验值：`yu01.pth` = `736cf9b393e3bd98e1829d443debc678a23c527e18c87104964917e7d790b391`；index = `be36478d2e4e6f821f5e72aa4baa4d09faae2378b7dfcebf52b90f87407bf9e6`；`MelBandRoformer_kim.ckpt` = `87201f4d31afb5bc79993230fc49446918425574db48c01c405e44f365c7559e`。

启动引擎并挂载：

```bash
docker run -d --name whale-song-engine --restart unless-stopped \
  --gpus all --shm-size 2g \
  -p 9880:9880 -p 127.0.0.1:9881:9881 \
  -v "$(pwd)/whale-song-models:/models:ro" \
  -v "$(pwd)/whale-song-data:/data" \
  youning86/whale-song-engine:cuda12
```

- `-v` 挂载源必须是包含 `msst/`、`rvc/`、`voices/` 的那一层目录；Windows 可写 `-v <盘符>:/whale-song/models:/models:ro -v <盘符>:/whale-song/data:/data`。
- **接入地址**：WhaleLife 与引擎同在 Docker 且接入同一 `whale-net` 时填 `http://whale-song-engine:9881`（免令牌）；WhaleLife 直接运行时填 `http://127.0.0.1:9881` 或 `http://127.0.0.1:9880`；跨机或同机走宿主机 LAN IP 时填 `http://<宿主机IP>:9880`。若引擎设置了 `WHALE_SONG_TOKEN`，`9880` 请求需要在 `apiKey` 填相同令牌；`9881` 免令牌。
- **声线**：大肥鱼放到 `models/voices/dfy/yu01.pth` 与 index 后，`omni_sing` 可直接用默认 `dfy`；自定义声线可放到 `models/voices/<id>/`（`.pth` + 可选 `.index`），在工具参数 `voice` 或配置 `voice` 填 `<id>`。目前固定自动识别的大肥鱼声线会校验固定 SHA-256；其它挂载声线按 `/v1/voices` 返回的模型哈希传给引擎校验。
- **调用示例**：把原曲放到工作区（如 `songs/demo.mp3`），调用 `omni_sing({ "path": "songs/demo.mp3" })`；或 `omni_sing({ "base64": "...", "filename": "demo.mp3", "voice": "dfy", "keySemitones": 2 })`。也可从 `/v1/voices` 获取声线列表后选择其它挂载声线。

### SVG 绘画（`svg`）

- 工具：
  - `omni_svg_draw`（`danger: ask`）：输入 `svg`（完整 `<svg ...>...</svg>` 文本）、可选 `filename`（只允许文件名，自动补 `.svg`）。校验后保存到 `工作区/<outputDir>/<filename>`，返回 `path`、`bytes` 与 SVG 根元素的 `width`/`height`/`viewBox`。
  - `omni_svg_list`（`danger: safe`）：列出输出目录里的 `.svg` 文件（`name`/`path`/`size`）。
- 校验规则：拒绝 `<script>`、`on*` 事件属性、`javascript:`、`DOCTYPE`/`ENTITY`；必须包含 `<svg>` 与 `</svg>`；大小上限 `maxBytes`（默认 2 MiB，最大 20 MiB）。
- 配置：`enabled`（`true`）、`outputDir`（`svg`，相对工作区，含 `..` 或盘符时回退 `svg`）、`maxBytes`（`2097152`）。

### ComfyUI（`comfy`）

- 工具：
  - `omni_comfy_status`（`danger: safe`）：`GET {baseUrl}/system_stats` 与可选 `/queue`，返回 `online`、`detail`、`system`、`queue`；连不上时返回 `status: "error"` 且 `online: false` 的结果（不抛异常）。
  - `omni_comfy_generate`（`danger: ask`）：输入 `prompt`（或自定义 `workflow` API 格式对象），可选 `negativePrompt`、`width`、`height`、`steps`、`cfg`、`sampler`、`scheduler`、`seed`、`checkpoint`。提交 `POST {baseUrl}/prompt`，轮询 `GET /history/<prompt_id>`，完成后从 `GET /view?filename=...&subfolder=...&type=...` 下载图片保存到 `工作区/<outputDir>/`，返回 `promptId`、`seed`、`checkpoint`、`images: [{ path, filename, bytes }]`。
- 默认工作流：`CheckpointLoaderSimple → CLIPTextEncode ×2 → EmptyLatentImage → KSampler → VAEDecode → SaveImage`。`checkpoint` 未配置时生成前自动查询 `/object_info/CheckpointLoaderSimple` 取第一个可用模型；自定义 `workflow` 原样提交。
- 轮询间隔 `pollIntervalMs`（默认 1000，200–10000），总超时 `timeoutMs`（默认 600000，5 秒–1 小时）；节点校验错误 / 执行错误 / 超时都会返回明确错误信息（含 `prompt_id` 或异常摘要）。
- 配置：`enabled`（`true`）、`baseUrl`（`""`）、`apiKey`（`""`，可选 Bearer，密钥字段脱敏）、`checkpoint`、`width`/`height`（512）、`steps`（20）、`cfg`（7）、`sampler`（`euler`）、`scheduler`（`normal`）、`negativePrompt`、`timeoutMs`、`pollIntervalMs`、`outputDir`（`comfy`）、`clientId`（`whalelife-omni`）。
- 图片文件名会经 `basename` 与白名单清洗后保存到 `outputDir`，避免远程返回的文件名带路径导致越界。

### Git 仓库（`git`）

在「写」功能下修改和管理**本地 Git 仓库**。提供两种可切换的后端：

| 后端 | 说明 |
| --- | --- |
| `auto`（默认） | 优先使用本机已有的 Git（运行 `git --version` 探测，可用即用 system），本机找不到 Git 时自动回退到内置实现 |
| `system` | 使用本机 Git CLI：`gitPath` 留空时优先使用「工具管理」下载的 Git，其次 PATH 的 `git`；找不到时工具返回明确错误并提示可从「工具管理」安装 |
| `builtin` | 只使用**内置纯 Node Git 实现**（`sub/git/builtin.ts`，直接读写 `.git`，无需安装 git）；不探测本机 Git |

- `system` 后端通过 `spawn(gitPath, args)` 直接传参数数组、不经过 shell；自动设置 `GIT_TERMINAL_PROMPT=0` / `GCM_INTERACTIVE=never` 避免交互式凭据卡住，超时/取消会结束进程树。它会执行仓库自带的 Git hooks（与命令行 `git` 一致）。
- `builtin` 后端自己实现对象库（blob/tree/commit 松散对象 + zlib + SHA-1）、v2 index、分支/HEAD/packed-refs、`.gitignore` 匹配、Myers 行级 diff，与本机 git 创建的仓库互相兼容（有互操作测试验证）。不执行 hooks，也不支持 packfile、worktree/gitlink、merge/rebase/冲突处理与网络操作；遇到这些情况会返回明确错误并提示改用 `system` 或 `auto`。
- Git 不预置在插件包内：`auto`/`system` 会优先使用「工具管理」子插件下载安装的 Git（win32-x64 提供固定 MinGit 清单；linux-x64 / linux-arm64 提供固定静态版下载清单；其他平台可用内置后端，或配置本机/自定义 git 路径）。
- **仓库必须位于「仓库根目录」内**：`repoRoot` 留空=主插件工作区根目录，可填相对主插件工作区的路径或绝对路径；工具参数 `repo` 是相对 `repoRoot` 的路径或位于 `repoRoot` 内的绝对路径，`..` 越界会被拒绝。未传 `repo` 时使用 `defaultRepo`（默认 `.`，即 `repoRoot` 本身）。

工具一览（`danger: safe` 只读，`ask` 修改；都要通过主插件「写」开关与本子插件 `enabled` 开关的双重检查）：

| 工具 | danger | 说明 |
| --- | --- | --- |
| `omni_git_status` | `safe` | 查看当前分支、`detached`/`unborn`/`head`、`upstream`/`ahead`/`behind`、`staged`、`unstaged`、`untracked`、`conflicted`、`clean`，并返回 `backend` 与 `repo` |
| `omni_git_init` | `ask` | 在 `repo` 路径初始化仓库（默认分支用 `defaultBranch`，默认 `main`）；已存在 `.git` 时幂等返回当前分支 |
| `omni_git_add` | `ask` | `paths` 为仓库内相对路径数组（文件/目录），`[\".\"]` 暂存全部（含删除已跟踪文件）。内置后端把 `paths` 当字面路径（支持目录与 `.`，不支持 glob）；已跟踪但被 `.gitignore` 忽略的文件在 `add .` 时仍会更新 |
| `omni_git_commit` | `ask` | 提交暂存区，`message` 必填；作者默认用 `authorName`/`authorEmail`，可用参数覆盖。返回 `hash`、`shortHash`、`branch`、`changes`（added/modified/deleted 计数）、`files`；无暂存改动时报错 |
| `omni_git_log` | `safe` | 提交历史（默认从 HEAD 开始，`limit` 默认 10，1–100）。`ref` 可选：内置后端支持 HEAD、分支名、标签名（含注解标签剥离）、完整或短提交哈希；本机 git 后端还支持 `HEAD~1` 等 rev 语法 |
| `omni_git_diff` | `safe` | 统一格式 diff。默认未暂存改动（工作区 vs index），`staged=true` 为已暂存改动（index vs HEAD）；`path` 限定仓库内相对路径；超过 `maxDiffChars` 截断并标记 `truncated`；二进制显示 `Binary files ... differ` |
| `omni_git_show` | `safe` | 读取某个引用/提交中指定文件内容（`ref` 默认 HEAD，`path` 必填）；二进制文件报错，超过 `maxDiffChars` 截断 |
| `omni_git_branch` | `ask` | `action: list` 列出本地分支（`name`/`hash`/`current`）与 `current`/`detached`；`create` 用 `name` 建分支（`startPoint` 可选，默认 HEAD）；`delete` 删除 `name`（不能删当前分支；未合并分支需 `force=true`，否则提示“尚未合并”）；`rename` 把 `name` 改为 `newName`（重命名当前分支会同步 HEAD） |
| `omni_git_switch` | `ask` | 切换本地分支 `branch`；`create=true` 基于当前 HEAD 新建并切换。内置后端会拒绝有已暂存改动 / 未提交跟踪改动 / 未跟踪文件会被覆盖的切换，并同步工作区文件与 index；本机 git 后端由 `git switch` 判定（允许可携带的脏文件） |
| `omni_git_remote` | `ask` | `action: list/add/remove` 管理 remote 名称与 URL（`name`/`url`）。内置后端只读写 `.git/config` 本地配置，不访问网络 |
| `omni_git_sync` | `ask` | **仅本机 git 后端**：`action: fetch/pull/push`，可选 `remote`、`branch`；`push` 时 `setUpstream=true` 表示 `-u`（需要 `remote`）。使用 `networkTimeoutMs`，失败返回 git 输出摘要；内置后端返回“不支持网络操作”的明确错误 |
| `omni_git_clone` | `ask` | **仅本机 git 后端**：把 `url` 克隆到仓库根目录内尚未占用的 `repo` 目录（存在时必须为空，自动创建父目录），可选 `branch` 与 `depth`（1–1000）；返回 `path`/`full`/`url`/`branch`/`output` |

配置字段（`sub/git` 的 `data/config.json`）：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 子插件开关（父「写」禁用时也下线） |
| `backend` | `auto` | `auto` / `system` / `builtin` |
| `gitPath` | `""` | 可选覆盖：留空时优先使用「工具管理」下载安装的 Git，未安装时回退 PATH 的 `git`；填非 `git` 的自定义路径则直接覆盖；填 `git` 表示使用 PATH |
| `repoRoot` | `""` | 仓库根目录；留空=主插件工作区根目录，相对路径相对主插件工作区，可填绝对路径 |
| `defaultRepo` | `.` | 未传 `repo` 时使用的默认仓库（相对 `repoRoot`，非法/越界值回退 `.`） |
| `defaultBranch` | `main` | 新仓库的初始分支名（保存时校验分支名合法性） |
| `authorName` / `authorEmail` | `WhaleLife` / `whalelife@local` | 提交作者默认值（参数可覆盖；会去掉 `<`、`>`、换行等非法字符） |
| `timeoutMs` | `60000` | 本地 Git 命令超时（1000–600000） |
| `networkTimeoutMs` | `120000` | fetch / pull / push / clone 超时（5000–3600000） |
| `maxDiffChars` | `30000` | `omni_git_diff` / `omni_git_show` 返回的最大字符数（1000–500000） |
| `maxOutputChars` | `8000` | fetch / pull / push / clone 输出摘要最大字符数（500–100000） |

内置后端的实现细节与边界：
- 对象：`<type> <size>\0<content>` 经 zlib deflate 存为 `.git/objects/xx/yyyy...`；tree 按 git 规则排序（目录名按尾部 `/` 比较）；commit 含 `tree`/`parent`/`author`/`committer`（本地时区偏移）。
- index：标准 v2 二进制格式（含 20 字节 SHA-1 校验尾），读写系统 git 生成的 v2 index；遇到 v3/v4 index 或冲突 stage 条目会给出明确错误。
- 分支与引用：读写 `refs/heads/**`、`HEAD`（含分离 HEAD）、`packed-refs`（注解标签会剥离到提交）；未知引用/前缀不唯一会报错。
- 忽略：每个目录的 `.gitignore`（注释、否定 `!`、目录规则、锚定、`*`、`?`、`[...]`、`**`），不读取全局/仓库外 exclude 文件；被忽略目录整体剪枝。
- 切换分支：要求已跟踪工作区与 index 均干净，然后按目标树增删改文件、重建 index 并更新 HEAD；未跟踪文件若与目标路径冲突会拒绝切换。
- 不支持：packfile（如 `git gc` 后）、`.git` 为文件的 worktree/子模块、gitlink 160000、合并/变基/冲突解决、hooks、子模块、reflog，以及所有网络操作。遇到这些场景请把后端设为 `system`（或 `auto` 且本机有 git）。

### 资产库（`assets`）

管理与展示 Agent 产出/编辑的内容资产，页面位于 `/plugins/omni/assets/`（控制台显示为「资产库」），提供画廊与详情编辑，并向模型注册 5 个资产工具。资产库自身不受父插件四大功能开关影响（由子插件 `enabled` 开关单独控制；停用后工具下线，但已有资产仍可在页面查看/管理）。

- **支持的资产类型**（按扩展名/ MIME 自动识别）：
  - 图片：`png / jpg / jpeg / webp / gif / bmp / avif / svg`
  - 音频：`wav / mp3 / ogg / opus / flac / m4a / aac`
  - 文档：`md / markdown / txt / rst / html / htm / json / csv / tsv / pdf / docx / doc`
- **存储位置**（都在当前工作区内）：
  - 索引：`<工作区>/.omni-assets/index.json`（schema 1，原子写入；损坏时自动重命名备份为 `index.corrupt-<时间戳>.json` 并从空库恢复，不静默覆盖旧文件）。
  - 公共托管文件：无 `personaId` 的保存（用户从页面上传、页面导入的托管保存及无会话公共服务调用）写入 `<libraryDir>/files/<资产id>.<扩展名>`（`libraryDir` 默认 `assets`）。
  - **人格专属文件夹**：Agent 在某个特定人格的会话中保存资产时（工具上下文带 `personaId`，人格名通过宿主 `ctx.personas.list()` 解析；旧宿主查不到名字时回退 `personaId`），该人格**首次保存会在 `<libraryDir>/` 下自动创建 `人格名-唯一后缀/` 文件夹**（唯一后缀取 `sha256(personaId)` 前 8 位，同一人格稳定复用同一文件夹，同名但不同 ID 的人格互不冲突），之后该人格保存/自动收录的资产都复制到该文件夹并记录 `metadata.personaId`、`metadata.personaName`（由路径登记时另记 `metadata.sourcePath`）；清理由人格名中的路径分隔符/控制字符与非法字符完成，原工作区源文件保留不动。
  - 外部引用：没有 `personaId` 的 ComfyUI、SVG、唱歌、文档写入等自动收录只记录工作区已有文件的相对路径（不复制）；外部文件被移动/删除后画廊对应资产会标记「文件缺失」，可手动删除记录。带 `personaId` 的自动收录同样复制进该人格文件夹并托管。
- **自动收录**（均可在设置页逐项开关，默认开启，失败只记日志不影响主流程；触发工具返回结果会附带 `assetId`）：
  - ComfyUI：`omni_comfy_generate` 保存的每张图 → 来源 `comfyui`，标题取提示词（无提示词用文件名），`prompt` 与 `metadata` 记录 `promptId / seed / checkpoint / filename / subfolder / negativePrompt / width / height / steps / cfg / sampler / scheduler`。
  - SVG 绘画：`omni_svg_draw` 保存的 `.svg` → 来源 `svg`，标题取文件名（去扩展名），`metadata` 记录 `width / height / viewBox / filename`。
  - 唱歌：`omni_sing` 保存的音频 → 来源 `sing`，标题 `演唱 · <歌词前 40 字>`，`prompt` 记录完整歌词，`metadata` 记录 `engine / style / voice / mime / bytes / seconds`。
  - 文档：父插件 `omni_file_write` / `omni_file_edit` 写入或编辑的文档类文件 → 来源 `document`，`metadata.lastAction` 为 `write`/`edit`；同一路径复用同一资产记录（不重复创建），保留用户改过的标题/标签/备注，仅更新文件大小、SHA-256、时间与最后编辑动作。
  - 同一路径再次自动收录时按路径 upsert：更新文件大小/SHA-256/MIME/时间与生成参数，合并自动标签，**不覆盖**用户已编辑的标题、备注与收藏；未提供用户标题时保留原值。
  - **人格归属**：ComfyUI / SVG / 唱歌 / 文档写入工具会把宿主工具会话的 `personaId` 传给资产库服务；在人格会话中首次自动收录会创建该人格的 `人格名-唯一后缀/` 文件夹，并把生成文件复制进该文件夹托管（记录 `metadata.sourcePath` 并复用同源路径记录）；无会话/旧宿主未带 `personaId` 时保持原来的外部路径引用。
- **页面功能**（`/plugins/omni/assets/`）：
  - 顶部启用复选框即时生效（无需再点保存）；设置卡片可配置目录、单文件上限（1–1024 MiB）与四项自动收录开关，点「保存设置」保存。
  - 画廊支持按类型（图片/音频/文档）、来源、仅收藏筛选与关键词搜索（标题/标签/备注/提示词/路径），按创建时间倒序分页（每次 60 项，可「加载更多」），顶部显示数量/分类/占用统计。
  - 上传：选择本地文件（可多选）按原始字节流上传（`POST api/upload` + `X-Asset-Meta` base64url JSON 头，单文件不能超过当前上限），自动收录为来源 `upload` 的托管资产。
  - 导入工作区已有文件：填写工作区相对路径，登记为来源 `import` 的外部引用资产。
  - 详情面板：图片大图预览（缩略图通过 GET 文件路由加载）、音频播放器（支持 Range 拖动）、文本类文档前 8000 字符纯文本预览；可编辑标题、标签（逗号分隔）、提示词/歌词、备注、收藏，可下载/打开或删除（托管文件一并删除；外部引用默认保留源文件，可勾选「同时删除工作区源文件」）。
- **Agent 工具**（危险级别：列表/详情 `safe`，保存/修改/删除 `ask`）：

| 工具 | 参数 | 说明 |
| --- | --- | --- |
| `omni_asset_save` | `path` / `base64` / `content` 三选一；可选 `filename`、`mime`、`kind`（image/audio/document）、`source`（默认 `agent`）、`title`、`tags`（数组）、`note`、`prompt`、`favorite`、`metadata` | `path`：登记工作区已有文件（无 `personaId` 的公共服务调用为引用不复制；在人格会话中会把文件复制进该人格专属文件夹并托管，显式传入元数据会覆盖已有记录元数据）；`base64`：保存字节（支持 `data:...;base64,` 前缀，适合 Agent 保存图片/音频）；`content`：把文本保存为文档（filename 留空默认 `未命名.md`）。人格会话按当前人格归档到 `人格名-唯一后缀/`，无 personaId 归公共 `files/`。返回完整资产记录（含 `id`、`path`、`kind`、`source`、`title` 等） |
| `omni_asset_list` | 可选 `kind`、`source`、`tag`、`q`、`favorite`、`sort`（newest/oldest/updated/title/size）、`limit`（1–500，默认 120）、`offset` | 列出/搜索资产，返回 `total`、`count`、`stats` 与 `assets`（含 `missing` 标记） |
| `omni_asset_get` | `id` | 按 id 获取元数据；可把返回的 `path` 交给 `omni_read` / `omni_file_read` 查看内容 |
| `omni_asset_update` | `id` + 可选 `title`、`tags`、`note`、`prompt`、`favorite`、`metadata` | 修改元数据（`tags` 整体替换；`metadata` 合并），不改变文件与路径 |
| `omni_asset_delete` | `id` + 可选 `deleteFile`（默认 `false`） | 删除记录：托管文件总是一并删除；外部引用默认保留工作区源文件，`deleteFile=true` 才同时删除源文件 |

- **页面 API**（均挂在 `/plugins/omni/assets/` 下，通过宿主 `ctx.web.api` 注册为 POST）：
  - `api/status`（`{}`）：当前配置与统计；
  - `api/config`（`{enabled?, libraryDir?, maxFileMiB?, autoComfy?, autoSvg?, autoSing?, autoDocuments?}`）：保存配置并即时同步工具注册；
  - `api/list`（`{kind?, source?, tag?, q?, favorite?, sort?, limit?, offset?}`）：列表与统计；
  - `api/detail`（`{id, previewChars?}`）：详情与文档文本预览（`previewKind: "text" | "none"`）；
  - `api/update`（`{id, title?, tags?, note?, prompt?, favorite?, metadata?}`）；
  - `api/delete`（`{id, deleteFile?}`）；
  - `api/import`（`{path, title?, tags?, note?, source?}`）：登记工作区已有文件；
  - `api/upload`（POST 原始文件字节 + `X-Asset-Meta: base64url(JSON)` 请求头，JSON 支持 `{filename, mime?, title?, tags?, note?, source?}`）：上传并保存为托管资产。
  - 文件读取路由 `GET /plugins/omni/assets/file?id=<资产id>[&download=1]`（同一插件前缀下的 GET 页面路由，不显示在控制台页面列表）：返回文件字节，支持 `Range`（音频拖动/断点），带 `Content-Disposition`（`download=1` 为附件）、`X-Content-Type-Options: nosniff` 与 `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; sandbox`；页面 CSP 允许同源 `img-src`/`media-src`。
- **安全与限制**：
  - 路径解析限制在工作区内，拒绝 `..`、绝对路径越界、空字节以及符号链接文件；不支持的扩展名、空文件、kind 与扩展名不匹配、超过单文件上限都会返回明确错误。
  - `AssetLibrary` 所有写操作按工作区根目录串行排队，索引原子替换；托管文件写入前逐级检查目录不能是符号链接。
  - 索引位于工作区，工作区根目录切换后相当于使用新工作区的独立资产库；外部引用的资产依赖原文件仍在工作区内，不保存历史版本（文档每次编辑覆盖同一记录并更新大小/哈希/时间）。
  - 文档预览仅支持文本类格式（md/markdown/txt/rst/html/json/csv/tsv）前 8000 字符，PDF/docx 等只展示元数据与下载；页面不会执行文档或 SVG 内的脚本（文本预览用 `textContent`，文件响应带 sandbox CSP）。
  - `omni_speak` 的 TTS 音频与 Shell 命令生成的文件不会自动收录；可调用 `omni_asset_save`（`path`）或页面「导入工作区文件」登记。

### 工具管理（`toolbox`）

基础设施子插件：负责管理本插件需要的外部工具 **FFmpeg**、**Git**（固定清单下载 / 自定义下载 URL / 本地路径直接调用）以及**自定义工具**（手动上传或 URL 获取），安装文件落在插件自己的 `sub/toolbox/data/tools/` 下。

- **不提前预置进插件包**：源码仓库、发行包里没有任何 ffmpeg/git 二进制；安装插件、启动插件、打开页面、调用工具都不会联网下载。只有用户在「工具管理」页面点击按钮或提交上传/URL 后才会下载或写入文件，安装成功后文件落在插件 `data/` 下（随插件数据保留/迁移/备份）。
- **模型工具只读**：只注册 `omni_toolbox_status`（`danger: safe`），返回内置工具与已安装自定义工具的只读状态（是否已安装、版本、可执行文件等）；不提供任何可让模型触发下载/上传/删除的工具，所有安装与删除只能由用户在设置页手动操作。
- **独立于四大功能开关**：`toolbox` 不受「写」等开关影响（读/听的视频处理也需要 FFmpeg）；它自身由宿主插件管理页启停/重载。已安装文件保留在 `data/tools`，停用子插件不会删除已下载/自定义工具。
- **内置 FFmpeg / Git 由用户选择来源**：
  - **网上下载**：每张卡片有「下载地址」输入框，已预置当前平台固定清单中的有效地址（可修改为任意自定义 http/https URL）；自定义 URL 会自动识别 raw 单文件 / ZIP / gzip 并走自定义安装管线，可另填可选 SHA-256。地址保持预置值时走官方固定清单（完整 SHA-256、大小、版本校验）；安装会覆盖/优先于旧版本。
  - **使用本地路径**：卡片下方可填写本机 / 容器内已有可执行文件路径（如 `/usr/bin/ffmpeg`、`/usr/bin/git`、`C:\...\git.exe`）并点「使用本地路径」，**不下载**，直接调用本地二进制；选择保存在 `data/tools/.sources.json`，重启/重载后仍生效，页面会提示路径当前是否存在。之后点上方下载按钮会切回下载来源；「删除/清除本地路径」会移除已安装文件和本地选择。
  - 解析优先级：**设置页自定义路径**（`ffmpegPath` / `gitPath` 非默认值）→ **工具管理本地路径** → **工具管理自定义下载版本**（上传 / URL / 自定义 URL 的 ffmpeg/git）→ **固定清单官方安装版本** → **系统 PATH**。旧配置保留的 `"ffmpeg"` / `"git"` 仍兼容。
- **自定义工具（手动上传 / URL 获取）**：页面提供「自定义工具」表单，支持工具 ID（`ffmpeg` / `git` 或任意通用 ID）、显示名称、版本、获取方式（URL 或本地文件）、可执行文件相对路径（ZIP 内路径如 `bin/ffmpeg`；留空自动识别，如 `ffmpeg`/`ffprobe`/`git` 或唯一文件）、包类型（auto/raw/zip/gzip）和可选 SHA-256。
  - **工具 ID 填 `ffmpeg` 或 `git`**：作为对应内置工具的自定义版本，状态合并显示在内置卡片中（自定义列表不重复显示），自动带给「读/听」和 Git 子插件使用；例如没有固定 Git 清单的平台，或需要使用自己的 Git 版本时，可上传/URL 安装自定义 Git。
  - **其它 ID**：作为通用自定义工具安装到 `data/tools/custom/<id>/<version>-<平台>-<架构>/`，在页面下方列表显示状态与进度，支持取消、删除（只删自有目录）；不会自动执行或暴露为可调用命令，仅供用户管理/查看。
  - 上传采用原始字节流（`application/octet-stream` + `X-Toolbox-Meta` base64url JSON 头，单次上限 512 MiB），不经过 base64 膨胀；URL 只允许 http/https。自动识别文件头：ZIP 走安全全量解压（拒绝 ZIP64/加密/分卷/符号链接/重复成员/路径穿越/超限，最多 4000 个文件、解压上限 1 GiB），gzip 解单文件，其余按 raw 单文件处理；记录 `.install.json`（schema 2）包含来源、包类型、可执行文件 SHA-256 与实际大小。未填写 SHA-256 时只校验大小与结构，页面已提示仅安装可信来源。
  - 后台任务在页面断开后继续，每 1 秒轮询状态；安装失败/取消会清理 `.tmp` 暂存目录，不留下半安装状态；`ffmpeg` 自定义 ZIP 若同目录有 `ffprobe(.exe)` 会一并登记。
- 设置页 `/plugins/omni/toolbox/`（GET 打开页面），接口均通过宿主 `ctx.web.api` 注册为 **POST**（请求体 `{}` 或 JSON）：
  - `api/state`（POST `{}`）：平台、内置工具状态（含 `sourceMode`、`downloadUrl`、`localPath`、`localPathExists`、`installedSource`、下载进度与错误）以及自定义工具列表 `custom`；
  - `api/source`（POST `{tool:"ffmpeg"|"git", mode:"local"|"download", localPath?, downloadUrl?}`）：保存本地路径或下载来源选择；
  - `api/install`（POST `{tool:"ffmpeg"|"git", url?, sha256?}`）：显式开始下载安装，返回 202；`url` 等于固定清单预置地址（或省略且清单存在）时走官方清单，否则走自定义 URL 管线；同一工具安装中重复请求返回 `started:false`；
  - `api/cancel`（POST `{tool}`）：中止下载/解压并清理临时文件，已完成安装不受影响；
  - `api/remove`（POST `{tool}`）：删除固定清单安装、自定义安装文件并清除本地路径选择；安装中拒绝删除，记录/目录异常时拒绝自动删除；
  - `api/custom/url`（POST JSON `{id,name?,version?,url,executable?,sha256?,archive?}`）：启动自定义工具 URL 下载安装，返回 202；
  - `api/custom/upload`（POST 原始文件字节 + `X-Toolbox-Meta` 头）：流式上传到临时文件后启动自定义安装，返回 202；
  - `api/custom/cancel`（POST `{id}`）与 `api/custom/remove`（POST `{id}`）：取消 / 删除自定义工具。
- 页面显示每个工具的固定版本/来源/下载大小、自定义下载地址、本地路径、进度条与状态按钮（下载并安装 / 使用本地路径 / 取消 / 删除/清除），并动态列出通用自定义工具。

固定下载清单（`shared/toolbox.ts`）：

| 工具 | 平台 | 版本 | 来源 | 压缩包 SHA-256 | 大小 | 安装后校验 |
| --- | --- | --- | --- | --- | --- | --- |
| FFmpeg（含 ffprobe） | `win32-x64` | 9.0.2 | `https://www.gyan.dev/ffmpeg/builds/packages/ffmpeg-9.0.2-essentials_build.zip`（essentials build，GPL-3.0-or-later） | `60f467265b1e312373dbcd92200c2618a74850f98d3d078e94296bb3fa2047ba` | 压缩包上限 256 MiB；展开 ≤512 MiB、≤200 文件；只选择性提取 ffmpeg.exe / ffprobe.exe / LICENSE / README.txt 并逐个校验字节数与 SHA-256 | `ffmpeg -version` 匹配 `^ffmpeg version 9.0.2` |
| FFmpeg（含 ffprobe） | `linux-x64` | 6.0 | `https://github.com/eugeneware/ffmpeg-static/releases/download/b6.0/ffmpeg-linux-x64.gz` 与 `ffprobe-linux-x64.gz`（GPL-3.0-or-later） | gzip：`17c1ae10...`（28,928,723 字节）/ `88ca6818...`（28,861,806 字节）；解压后 78,683,840 / 78,557,440 字节，SHA-256 分别在清单中固定并二次校验 | 两个 gzip 单文件流式解压，`chmod 755` | `ffmpeg -version` 匹配 `^ffmpeg version 6\.0` |
| Git（MinGit 便携包） | `win32-x64` | 2.48.1.windows.1 | `https://github.com/git-for-windows/git/releases/download/v2.48.1.windows.1/MinGit-2.48.1-64-bit.zip`（GPL-2.0-only） | `11e8f462726827acccc7ecdad541f2544cbe5506d70fef4fa1ffac7c16288709` | 47,453,267 字节；展开 ≤256 MiB、≤2000 文件（实际约 347 个文件） | `cmd/git.exe --version` 匹配 `^git version 2.48.1` |
| Git（Linux 静态版） | `linux-x64` | 2.56.1 | `https://github.com/0ploy/zdev-static-tools/releases/download/git-2.56.1-4/git-linux-amd64.tar.gz`（GPL-2.0-only，musl 静态客户端版） | `c784ec9a09dc9814ac2eb0441265604788674c14c8e37a4f9c6ee4d22e75880e` | 7,334,933 字节；展开 ≤64 MiB、≤400 文件（实际约 218 条：`bin/git`、`libexec/git-core`、`share`，含指向归档内部的相对符号链接） | `bin/git --version` 匹配 `^git version 2.56.1`，并校验 `bin/git` 字节数与 SHA-256 |
| Git（Linux 静态版） | `linux-arm64` | 2.56.1 | `https://github.com/0ploy/zdev-static-tools/releases/download/git-2.56.1-4/git-linux-arm64.tar.gz`（GPL-2.0-only，musl 静态客户端版） | `e92f4b172ac540bfbe417792279522ea6c2b42b779f4e116a8f9af7d7b69b4f5` | 7,083,957 字节；展开 ≤64 MiB、≤400 文件 | `bin/git --version` 匹配 `^git version 2.56.1`，并校验 `bin/git` 字节数与 SHA-256 |

- `git` 固定清单覆盖 `win32-x64`（MinGit）、`linux-x64` 与 `linux-arm64`（zdev-static-tools 静态版，可在 Alpine / glibc 等 Linux 上运行，HTTPS 使用系统 CA 证书 `/etc/ssl/certs/ca-certificates.crt`）；其他平台仍可填写自定义下载 URL 或本地路径，也可继续使用 Git 子插件的 `auto` 后端回退内置纯 Node Git（本地操作完整可用）或设置 `gitPath`。Linux 静态版与 MinGit 一样不会自动下载，只在工具管理页显式点击安装且校验通过后使用。
- **下载/解压安全**：流式下载并实时计算 SHA-256、限制归档字节数；ZIP 由内置解析器读取中央目录，拒绝 ZIP64、加密、分卷、符号链接、重复成员、路径穿越（`..`、绝对路径、反斜杠、Windows 保留名）与超限成员，逐成员校验解压后大小与 CRC32（选择性提取还校验清单 SHA-256）；tar.gz 逐块校验 512 字节 tar 头与校验和，只允许普通文件、目录和指向归档内部的相对符号链接，拒绝硬链接/设备文件/越界符号链接/经符号链接写入/重复成员/缺结束块，并限制文件数与解压总量；gzip 校验解压后字节数与 SHA-256。固定清单全部文件先写入 `data/tools/.tmp/<工具>-<uuid>/` 暂存目录，校验可执行文件并运行版本命令通过后写 `.install.json` 记录，再原子重命名到正式版本目录；自定义下载/上传同样写入 `.tmp`，校验后原子安装到目标或 `custom/<id>/<version>-<平台>-<架构>/`；失败/取消会清理暂存目录，不会留下半安装状态。
- 解析时会重新核对 `.install.json` 与可执行文件存在性/大小（不一致按未安装处理）。`resolveFfmpegExecutable` / `resolveGitExecutable` 的优先级为：**设置页自定义路径覆盖**（`ffmpegPath` 非空且不是 `ffmpeg`；`gitPath` 非空且不是 `git`）→ **工具管理本地路径**（`.sources.json` 中 mode=local）→ **工具管理自定义安装**（上传/URL/自定义 URL 的 ffmpeg/git）→ **固定清单官方安装** → **回退系统 PATH 的 `ffmpeg` / `git` 命令**。因此旧配置里保留的 `"ffmpeg"` / `"git"` 仍兼容，但一旦通过工具管理选择本地路径或安装，就会自动优先使用对应版本。
- 读视频时若既没有自定义路径、也没有工具管理安装、系统 PATH 也找不到 ffmpeg，会报错并明确提示去「工具管理」子插件手动下载安装；Git `system` 后端找不到时同样提示从「工具管理」安装或改用内置后端。
- 限制：固定清单下载需要插件进程能直连上述 HTTPS 来源（当前没有下载代理配置项），仅支持清单列出的平台/架构；自定义 URL 下载支持 http/https 任意可达地址且仅校验大小/结构/SHA-256（未填 SHA-256 时不做哈希校验），本地路径要求插件进程有权访问并执行该路径；自定义工具是用户提供的任意可执行文件，插件不会校验其版本/签名，请只安装可信来源。工具许可与来源在页面展示，固定清单安装内容以下载的官方归档为准。

## 目录结构

```
whalelife-plugin-omni/
  plugin.yaml            # 父插件清单：id omni，sub [sing, svg, comfy, git, toolbox, assets]，groupChildren
  index.ts               # 父插件入口：配置、omni 服务、工具、设置页、广播
  package.json / tsconfig.json
  shared/                # 宿主契约类型、HTTP、音频（WAV/SILK/ffmpeg）、TTS/ASR 客户端、子插件设置页组件
  src/
    config.ts            # 配置类型、默认值、sanitize、脱敏、mergeSettings
    tools.ts             # 四大功能工具定义 + 按开关/主模型读图复选框动态注册注销 + 原生多模态输出校验
    read.ts              # 读：来源加载、PDF 提取、原生/远程多模态、视频画面+ASR
    probe.ts             # 设置页测试连接：按风格探测模型名称 / 音色名称（ZONOS / OpenAI / DeepSeek）
    video.ts             # 视频采样/场景切换/运动/兜底选帧、自动变化细节、裁剪、拼图、时间覆盖
    media-store.ts       # 会话绑定短期媒体引用：TTL/配额/并发/清理/停用
    scope.ts             # 工具运行作用域：在途跟踪、合并取消信号、关闭有界等待
    write.ts             # 写：工作区路径限制、文件读写/编辑/列表、Shell
    page.ts              # 父设置页与 /api/config、/api/apply、/api/probe、/api/status、revision/应用状态
  sub/
    sing/  (index.ts, sing.ts, plugin.yaml)
    svg/   (index.ts, svg.ts, plugin.yaml)
    comfy/ (index.ts, comfy.ts, plugin.yaml)
    git/   (index.ts, git.ts, common.ts, system.ts, builtin.ts, types.ts, plugin.yaml)
           # 工具/设置页、高层分发、公共校验、本机 git 后端、纯 Node 内置 Git 后端
    toolbox/ (index.ts, page.ts, toolbox.ts, plugin.yaml)
           # 工具管理子插件：固定清单下载/校验/安装/删除 FFmpeg 与 Git，页面 + API + 只读状态工具
    assets/ (index.ts, page.ts, assets.ts, plugin.yaml)
           # 资产库子插件：图片/音频/文档资产登记、索引/托管存储、画廊页面 + API + 5 个 Agent 工具 + 自动收录服务
  shared/toolbox.ts      # FFmpeg/Git 固定清单（版本/URL/SHA-256/大小）、安装记录检查与可执行文件解析
  vendor/silk-wasm/      # SILK v3 解码 WASM（QQ/微信语音）；仓库不预置 ffmpeg/git 二进制
  tests/                 # 202 个单元/集成测试（node:test，原生 TS 运行）
```

## 开发与验证

环境：Node ≥ 24（原生 TypeScript 运行与 `node:test`），`npm install` 后：

```bash
npm run check   # tsc --noEmit
npm test        # node --test --test-concurrency=1 tests/*.test.ts
```

测试覆盖：配置 sanitize / 脱敏 / 合并（含主模型读图复选框、视频画面准备与媒体配额新字段），TTS 三种风格与错误提示（含 ZONOS WAV 校验与 422 detail 数组），ASR 三种风格与取消（含 ZONOS 本地适配的 verbose_json、语言归一、SILK 解码上传与 404/503/413/400 错误映射），**设置页测试连接**（`normalizeBaseUrl` 裸 IP/域名、ZONOS `/v1/models` + `/v2/speakers` 与 ASR 固定 SenseVoice、OpenAI 模型与音色接口/内置回退、DeepSeek 内置音色与 401 鉴权失败、部分失败警告、取消与无效地址、API 使用未保存地址/令牌且不回退覆盖已保存配置、页面按钮与下拉框），PDF 文本提取（未压缩/FlateDecode/UTF-16BE/TJ），多模态请求，读图/文本/PDF/真实 ffmpeg 视频抽帧+音轨转写+模型总结，工作区路径越界与文件读写/编辑/列表，Shell 执行/超时/截断，父/子插件设置页、API 与密钥保留/清除，工具动态注册/注销与二次开关检查，父子事件联动，唱歌/SVG/ComfyUI 子插件端到端（本地模拟远程服务）；**鲸鱼歌声引擎**协议解析、挂载声线选择、multipart 提交/轮询/下载与大小/SHA-256/WAV 校验、MP3 回退 WAV、401/失败/超时处理、工作区 path/base64 原曲与路径越界拒绝。**原生多模态**：复选框勾选/取消/旧宿主回退与工具即时重注册、原生图片块与 PDF/文本资料不调远端模型、超长文本与非法图片签名限流、错误不抛异常、原生视频帧；**视频画面准备**：`validateCrop`、`resolveVideoRange`（30/60 秒与续看/单帧）、`jpegSize`、网格差、`selectFrameSamples`（cut/motion/floor/分桶限流/首尾）、`suggestFocus`（局部变化/整体变化/零散/样本不足）、真实 ffmpeg 下的概览多帧、时间段续看、拼图 `rect`、单帧裁剪/画质、自动聚焦与帧预算；**媒体引用**：TTL/过期清理、会话隔离、单文件/总量/每会话/全局配额、并发 `busy`、`clear`/`stop`/`init`、服务与工具读取、伪造 `sessionId` 拒绝、应用新设置后旧引用失效；**保存并应用**：revision 冲突、串行保存不丢字段、`apply:false` 待应用与 `/api/apply` 重试、失败保留配置并撤销全部工具入口后重试成功、旧作用域取消在途调用、事件只在成功应用后广播。Git 子插件覆盖配置/路径/分支名校验、本机探测与 auto 回退、内置后端全流程（init/status/ignore/add/commit/log/show/diff/branch/switch/remote）、与真实本机 git 的双向互操作（`git fsck`、读取内置仓库/被内置读取、packed-refs、index 兼容）、本机 git 后端的 push/clone/pull/fetch（本地裸仓库）以及 12 个工具与父功能开关联动。工具管理覆盖固定清单与平台支持、选择性/全量 ZIP 提取、路径穿越/数量/大小/CRC 校验、gzip 单文件、SHA/HTTP/大小失败、取消清理与重复安装合并、安装记录解析优先级（设置页自定义路径 > 工具管理本地路径 > 自定义下载 > 固定清单 > 系统 PATH）、页面与 API（POST 状态读取）、只读状态工具以及不预置二进制检查（测试用合成归档，不联网下载大文件）。**自定义工具与来源选择**：raw/zip/gzip 上传与 URL 获取、自动识别与 SHA-256 校验、ffmpeg/git 自定义版本合并到内置卡片、`ffprobe(.exe)` 自动登记、参数/平台隔离/删除、内置 FFmpeg/Git 预置 URL 官方清单 vs 自定义 URL vs 本地路径（持久化/重建保留/清除）、上传/URL API 与页面脚本语法（含二进制上传头）。**资产库**：配置/类型/MIME/标签清理，`AssetLibrary` 字节保存与托管文件、外部路径登记与同路径 upsert、用户元数据保留与显式覆盖、列表筛选/搜索/排序/分页/统计、文档预览、缺失标记、托管删除与外部源文件保留/同时删除、越界/符号链接/不支持类型/空文件/超限拒绝、索引损坏备份恢复；子插件页面/API/5 个工具/服务注册、页面脚本语法、启用开关即时下线、上传原始字节流与导入、详情/更新/列表/GET 文件（含 Range/下载/错误）、自动收录服务开关与类型过滤、SVG/ComfyUI/唱歌/Agent 文档写入与编辑的端到端自动收录及 `assetId` 返回。

## 限制与安全说明

- 密钥明文保存在插件私有 `data/config.json`（与其他 WhaleLife 插件一致），仅通过设置页/状态接口暴露「是否已配置」标记；请限制对宿主 `plugins/omni/data/` 的访问。
- `readApiKey` 等密钥不会写入日志、工具结果或页面 HTML。
- 工作区外路径一律拒绝；但 Shell 命令本身拥有当前进程权限，属于宿主「完整执行权限」工具（`danger: ask`），请按需启用「写」开关。
- PDF 仅支持文本型 PDF，不支持扫描图片 OCR、加密 PDF 与复杂 CMap 字体映射（可能输出乱码）；扫描件可转图片用读图处理。
- 视频抽帧依赖 `ffmpeg`：插件不预置二进制，请在「工具管理」子插件中手动下载安装（win32-x64 / linux-x64 有固定清单），或在设置里填写自定义路径/使用系统 PATH；未安装或路径不对时读视频会报明确错误并提示。
- 工具管理下载的工具未预置进插件包或发行包；需要运行环境能访问清单中的 HTTPS 来源，下载后存放在插件 `data/tools`（`.gitignore` 已忽略，不进入版本库）。Git 的固定下载清单覆盖 win32-x64（MinGit）、linux-x64 与 linux-arm64（Linux 静态版）；其他平台可用内置 Git 后端或手动配置 git 路径。
- 读图：用户可通过「优先用主模型读图」复选框选择——勾选且宿主提供 `ctx.tools.registerMultimodal` 时由主模型直接看原生图片块（不调用远端读模型）；取消勾选或宿主不支持时自动回退到配置的远端视觉模型。插件只能检测宿主是否提供原生多模态接口，无法探测当前主模型本身是否具备视觉能力；若主模型不能看图，请取消勾选并配置兼容 `/v1/chat/completions` 的远端视觉模型。原生模式单图限 PNG/JPEG/WebP ≤ 4 MiB、单次合计 ≤ 16 MiB、文字资料 ≤ 64 KiB。
- 读视频一律先抽帧成 JPEG 再按读图路径处理（主模型或远端视觉模型）；自动选帧基于低分辨率网格变化，可能遗漏极短画面；`coverage.timelineComplete` 恒为 `false`，自动聚焦热区只表示持续局部变化，不代表语义重要性。
- 短期媒体引用仅用于同一插件进程内的会话交接，临时文件在插件 `data/media/`，有效期内有权限访问该插件数据目录的人仍可读取这些文件；请限制对 `plugins/omni/data/` 的访问，并及时释放或等待过期/应用新设置清理。
- 资产库索引与托管文件位于工作区内（`.omni-assets/index.json`、公共 `<libraryDir>/files/` 与各人格 `<libraryDir>/<人格名>-<唯一后缀>/`），有工作区访问权限的人可读取；自动收录的外部引用只保存路径不复制文件，不保留历史版本，删除外部资产默认不会删除源文件。单文件上限受设置约束（默认 64 MiB，页面/上传均校验），大文件上传会完整读入内存后再写入，请避免在内存紧张时上传接近上限的文件。
- 不包含任何本地 TTS/ASR 推理、生图模型、唱歌模型或本地视觉理解模型；语音/唱歌/ComfyUI 调用远程 HTTP API，视觉理解由远端模型或宿主主模型原生多模态完成。`youning86/whale-song-engine:cuda12` 是独立 Docker 引擎（含运行环境，不含权重/声线），由用户在引擎宿主机挂载模型后通过 HTTP 调用。
- Git 子插件的本机 `system` 后端依赖宿主机器的 git（非交互环境不会弹出凭据输入，私有远程仓库请预先配置凭据助手/SSH 密钥/令牌）；`builtin` 后端不依赖 git，但只覆盖本地常用操作，不读取 packfile、不执行 hooks、不处理合并/冲突与网络操作。仓库路径全部限制在配置的仓库根目录内；远程 URL 与分支名均做参数校验并拒绝以 `-` 开头，避免被 git CLI 当作选项。

## License

AGPL-3.0-only，附加条款见 `LICENSE-ADDITIONAL`。第三方 SILK 解码器许可见 `vendor/silk-wasm/LICENSE`。
