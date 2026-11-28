# 肥肥鱼 · QQ 机器人桌面版

一个不依赖 DeepSeek Harness 的独立 QQ 机器人程序。双击就能用，所有数据都在程序文件夹里。

## 下载绿色版

Windows 免安装绿色打包版（含运行时，解压即用）在 [Releases 页面](https://github.com/aozio-cn/feiyu-qqbot/releases) 下载；本仓库只存放源码。

## 它解决什么问题

官方 QQ 机器人插件（`@tencent-connect/dsh-qqbot`）需要先装上整套 DeepSeek Harness，
配 `cordis.patch.yml`、装 Node 环境、看命令行日志才能跑起来。对只想「让 QQ 里有个
能聊天的机器人」的人来说太重了。

这个程序把整条链路打包成一个桌面窗口：填一个 API Key，填 QQ 机器人的
AppID/Secret，点「开始运行」就能聊。

## 功能

| 功能 | 说明 |
|---|---|
| QQ 私聊 / 群聊 | WebSocket 直连官方网关；群里是否必须 @ 可配置 |
| **联网搜索** | 模型会自己调用 `web_search` 查最新信息，并附来源链接 |
| **读网页** | `read_url` 抓取网页正文，供模型引用 |
| **发图片** | `qqbot_search_image` 找图 + `qqbot_send_image` 发到聊天 |
| **发语音** | `qqbot_speak` 合成语音消息（女声/男声） |
| 图片理解 | 你发的图片能看懂：照片、截图、图表、识字 |
| 语音识别 | 你发的语音转成文字再回答（SILK → WAV → ASR） |
| 可视化设置 | 接口预设一键填入、Key、模型、人格、上下文轮数 |
| 运行状态 | 连接状态、收发条数、token 消耗、实时日志 |
| 聊天记录 | 查看每个会话大小、单独清空、彻底删除 |
| 插件系统 | 导入本地 `.js` 插件扩展能力，内置「图片理解」 |
| 系统托盘 | 点 ✕ 收进托盘继续在线，右键才真正退出 |
| 开机自启 | 登录 Windows 后自动启动 |
| **断线自动恢复** | 断线/启动失败按指数退避自动重连（2s→4s→8s→16s→32s） |
| **日志自动轮转** | 单文件上限 1 MB，超出自动换新，不会无限增长 |
| 窗口记忆 | 记住上次的位置和大小 |

## 快速开始

```bash
npm install
npm start
```

打包绿色版：

```bash
npm run package
```

生成 `release/肥肥鱼/`，把整个文件夹拷走就能用。

### 使用

1. 打开程序
2. **接口** 页：选「DeepSeek 官方」，填入 API Key
3. **机器人** 页：填入 QQ 开放平台的 AppID 和 AppSecret
4. **人格** 页：写机器人的性格
5. **运行** 页：点「开始运行」，状态变成「运行中」就好了
6. 去 QQ 里私聊机器人，或者群里 @ 它

## 工具调用

模型通过标准 OpenAI function calling 调用这些工具，引擎里跑一个循环
把结果喂回去，直到模型不再调用工具（最多 6 轮，防止绕圈）：

| 工具 | 作用 |
|---|---|
| `web_search` | 联网搜索，返回标题 + 链接 + 摘要 |
| `read_url` | 抓取网页并提取正文 |
| `qqbot_search_image` | 找图，返回真实图片直链 |
| `qqbot_send_image` | 把图片发到当前聊天 |
| `qqbot_speak` | 把文字合成语音发出去 |

> 图片和语音类工具在开关关闭时不会注册给模型，省 token。

### 关于找图

DeepSeek 的图片搜索只有在**传参考图**时才返回 `image_url`，纯文字查询只给网页链接。
所以文字搜图走必应图片结果页，从 `murl` 字段取原图直链。

## 支持的接口

任何 OpenAI 兼容的 `/chat/completions` 接口都能用。内置一键填入：

DeepSeek 官方、DeepSeek V4 Pro、月之暗面 Kimi、智谱 GLM、阿里通义千问、
硅基流动、OpenRouter、本地 Ollama、自定义。

> 语音识别 / 合成、联网搜索调用 DeepSeek 的 ASR / TTS / Search 接口。

## 数据存在哪

```
data/
├── config.json          设置（含密钥，别外传）
├── sessions/            聊天记录，一个会话一个文件
├── media/               下载的语音临时文件
├── plugins/             你导入的插件
├── logs/                运行日志（自动轮转）
└── window.json          窗口位置大小
```

**换电脑**：整个文件夹复制过去即可。

## 架构

```
app/main.cjs        Electron 主进程：窗口、托盘、开机自启、IPC
app/preload.cjs     安全桥，只暴露有限 API
core/config.js      配置读写，带预设
core/llm.js         OpenAI 兼容客户端（支持 tools 与图片）
core/engine.js      QQ ↔ 模型 的对话核心，含工具循环与守护重连
core/tools.js       工具实现：联网、读页、找图、发图、发语音
core/sessions.js    会话存储与历史裁剪
core/media.js       图片下载、SILK ⇄ WAV、ASR/TTS
core/plugins.js     插件加载与钩子
ui/                 毛玻璃界面（原生 HTML/CSS/JS，无框架）
```

## 踩过的坑

打包和对接过程中遇到的，记下来省得再踩：

1. **不能改 `electron.exe` 的名字**。改名后 Electron 会把 exe 当 Node 跑，
   报 `bad option: --remote-debugging-port`。用 `.cmd`/`.vbs` 做启动器。
2. **必须删掉 `resources/default_app.asar`**。它是 Electron 的兜底应用，
   会优先于我们的 app 加载，表现是白屏或静默退出。
3. **入口 `package.json` 必须在 `resources/app/` 里**。放错位置 Electron
   找不到入口，进程静默退出，没有任何报错。
4. **数据要放在 `resources/` 外面**。放里面用户看不到也搬不走。
5. **SILK 流开头有个 `0x02` 分隔字节**。判断格式时在前 16 字节里搜
   `#!SILK`，别只看第 0 字节。
6. **DeepSeek 的 TTS 返回的 WAV，`data` 块长度写成 `0xFFFFFFFF`**。
   有些解码器会因此失败，需要重写 RIFF 长度。
7. **DSH 的会话文件是多帧拼接的 zstd**。普通解压只读到第一帧，
   要按魔数切开逐帧解压。

## 性能上的取舍

- 日志用环形缓冲，写满后循环复用槽位，避免每次 `splice` 搬动整个数组
- 界面日志用 `requestAnimationFrame` 批量插入，一次重排搞定
- 运行时长在本地算，不再每秒向主进程要一次状态
- 日志节点只保留最近 300 条，防止 DOM 无限增长

## 从 DSH 迁移

```bash
node tools/migrate-from-dsh.mjs data <你的AppID>
```

## 已知限制

- QQ 主动消息有额度限制，本程序都用被动回复发送，正常聊天不受影响。
- DeepSeek 目前没有文生图接口，只能发网上找到的图。

## License

MIT
