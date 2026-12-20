# dsh-bili-course-notes · B站课程实时总结与知识笔记

一个纯 DSH 插件应用：**定时观察浏览器前台窗口 → 检测 B 站课程视频 → 学科分类与知识地图 → 结合视频内容 / 弹幕 / 评论生成知识总结 → 输出 Word 并投递到对话框**。

它本身不做「全能选手」，而是把两个插件的能力编成一条流水线：

| 环节 | 由谁完成 | 产出 |
| --- | --- | --- |
| 学科分类 + 知识地图 / 学习手册 | **dsh-video-coursemap** | `知识地图/课程总览.docx`、`知识地图/<学科>/学习手册.docx` |
| 长期记忆沉淀 | **dsh-memory-evolve** | 项目日志（project 轨）+ 今日日志（daily 轨） |
| 前台窗口观察、B 站识别、静默去重、内容抓取、知识总结、Word 交付 | **本插件** | `知识总结/<学科>/<日期>_<标题>.docx` + 对话里的文件卡片 |

## 三条功能怎么落地的

### 功能一：实时检测 + 新视频才生成，否则静默

- 每 `pollIntervalMs`（默认 8s）读一次 **Windows 前台窗口**的标题与进程名；
- 只认浏览器 / B 站客户端，并且要求窗口标题里带 `哔哩哔哩 / bilibili` 标记（`requireBilibili`），再把 `_哔哩哔哩_bilibili - Google Chrome` 这类后缀层层剥掉；
- 首页 / 搜索页 / 排行榜 / 直播间这类「非具体视频」的标题直接忽略；
- 连续 `stablePolls`（默认 2）次观察到**同一个新标题**才动手，避免在标签页之间来回切时误触发；
- 处理过的标题写进 `seen` 去重表，**再看到就一声不响**（不重复生成、不重复打扰）。

### 功能二：学科分类，旧学科更新 / 新学科建手册

分类与知识地图交给 `dsh-video-coursemap`：本插件把它注册的 `course_map_scan` 工具当函数直接调用，拿到「学科名 + 是不是新学科 + 该学科第几个视频」，然后：

- **旧学科** → 引擎把这次的知识点追加到已有的《学科/学习手册.docx》；
- **新学科** → 引擎新建该学科目录与《学习手册.docx》。

引擎判定「这不是课程」（纯音乐、直播、新闻、普通网页）时不写任何文件，本插件同步**静默跳过**并把标题记入去重表。

### 功能三：结合内容 + 弹幕 + 评论做总结，产出 Word 放进对话

对检测到的视频：

1. 按标题反查 B 站视频（搜索 → 详情），抓 **简介、标签、字幕（有则用）、弹幕（默认 150 条）、热评（默认 20 条）**；
2. LLM 只负责「内容」：输出一个 JSON（一句话概览、6~12 个知识点、弹幕疑问、评论补充、自测题、下一步建议）；
3. 排版由代码确定性拼装（信息表、Mermaid 知识地图、知识点分节、自测、建议），再交给捆绑 Python + python-docx 转成 **.docx**；
4. 结果分两处落地：
   - 磁盘：`<输出目录>/知识总结/<学科>/<日期>_<标题>.docx`，并刷新 `知识笔记索引.docx`；
   - 对话：向目标会话写一条 `deliverables/presented` 事件（和 `present` 工具同一套持久事件）→ 对话里出现**文件卡片**，同时注入一条说明消息。

## 安装

```bash
# 在应用所在目录
dsh plugin --profile desktop add "file:E:/B站智能插件/packages/dsh-bili-course-notes"
```

装完 DSH 会把本 bundle 写进 profile 的 `dsh.profile.bundles` 并热装配。改代码后需要重新装配（见下方「开发热重载」）。

## 配置

配置写在 profile 的 `cordis.patch.yml`（推荐），或 bundle patch 里：

```yaml
- id: dsh-bili-course-notes
  name: dsh-bili-course-notes
  config:
    workspaceDir: 'C:\path\to\bili-course-notes'
    outputDir: 'C:\path\to\bili-course-notes\课程笔记'
    coursemapOutputDir: 'C:\path\to\bili-course-notes\课程笔记\知识地图'
    pollIntervalMs: 8000
```

| 配置 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 定时观察总开关（关掉后工具与 HTTP 仍可手动触发一次扫描） |
| `pollIntervalMs` | `8000` | 读前台窗口的间隔（毫秒） |
| `stablePolls` | `2` | 连续 N 次看到同一新标题才处理（防抖动） |
| `requireBilibili` | `true` | 是否只认 B 站页面 |
| `titleMinLen` | `4` | 标题最短长度，过短的忽略 |
| `workspaceDir` | `null` | 工作区目录；用于选投递会话，缺省等于 `outputDir` |
| `outputDir` | `null` | 输出根目录，缺省 `<用户目录>/B站课程笔记` |
| `coursemapOutputDir` | `null` | dsh-video-coursemap 的输出目录，缺省 `<outputDir>/知识地图` |
| `fetchContent` | `true` | 是否抓 B 站简介/字幕/弹幕/评论（失败自动降级为仅标题总结） |
| `danmakuLimit` / `commentLimit` | `150` / `20` | 弹幕 / 评论条数上限 |
| `provider` / `model` | `null` | 显式指定 LLM；`null` 跟随 DSH 当前会话默认模型 |
| `maxTokens` | `4096` | 总结阶段的最大 token（实际取 `max(该值, 3000)`） |
| `deliverToChat` | `true` | 是否把 Word 投递到对话 |
| `deliverSessionId` | `null` | 指定投递会话；`null` 时优先选 cwd 等于 `workspaceDir` 的会话 |
| `memoryEnabled` | `true` | 是否写入 dsh-memory-evolve |
| `devSource` | `null` | 开发热重载：指向 `src/impl.js` 时每轮重新载入源码 |

## 输出目录

```text
<输出目录>/
├── 知识总结/                     ← 本插件
│   ├── <学科>/
│   │   ├── 2026-12-03_<视频标题>.docx   ← 每次检测到的视频的知识总结（交付物）
│   │   └── 2026-12-03_<视频标题>.md     ← 同名 Markdown 源
│   └── 知识笔记索引.docx          ← 所有已总结视频的索引（含学科 mindmap）
├── 知识地图/                     ← dsh-video-coursemap
│   ├── 课程总览.docx
│   └── <学科>/学习手册.docx
└── .state/                      ← 内部状态
    ├── state.json               ← 去重表 / 待处理 / 已总结列表
    ├── app.log                  ← 运行日志（超过 512KB 自动轮转）
    ├── observe.ps1 / observe.out
    └── ...
```

## 工具与接口

| 名称 | 说明 |
| --- | --- |
| `bili_notes_status` | 应用状态：开关、输出目录、已总结视频数、学科分布、最近观察到的窗口标题、最近生成的 Word |
| `bili_notes_scan` | 立即观察一次（或传 `title` 指定视频，`force` 忽略去重），跑完整条流水线 |
| `GET  /bili-notes/api/status` | 同 `bili_notes_status`，并附带当前生效的 `config`（仅本机回环） |
| `POST /bili-notes/api/scan` | `{"title"?: string, "force"?: boolean}` |
| `POST /bili-notes/api/summarize` | 强制重新总结某个标题 |
| `POST /bili-notes/api/config` | `{"enabled"?: boolean, "pollIntervalMs"?: number, "stablePolls"?: number}` 热更新参数（立即重建定时器，并写入 `.state/settings.json` 持久化） |
| `POST /bili-notes/api/toggle` | `{"enabled": boolean}` 临时开关定时观察（等价于 config 只传 enabled） |

## 实现要点（踩过的坑）

- **前台标题必须走文件**：PowerShell 的 stdout 受控制台代码页影响，中文标题经常变乱码；脚本用 UTF-8 写文件、Node 端读 UTF-8，标题才稳定。
- **B 站搜索必须带 UA + Referer**，否则 `-412`；先请求 `/x/frontend/finger/spi` 取 `buvid3` 塞 Cookie 成功率更高。
- **匿名评论接口封顶**（热评 ps 上限 20，实际常只返回 3 条），多数视频没有机器字幕 —— 都属于预期，抓不到就降级，不要让整条流水线失败。
- **模型输出 JSON、代码输出排版**：把 Mermaid/表格/标题层级交给确定性代码，换模型也不会把文档搞乱；mindmap 节点必须清洗括号等特殊字符，否则 Mermaid 解析失败、Word 里只剩一段代码。
- **同学科重复视频**：知识地图引擎按「标题相似度 + videos 增量」双路确认，避免它改写标题后本插件误判为「非课程」。

## 开发热重载

DSH 对插件模块做 import 缓存，改 `lib/` 下的入口**不会**热更新。所以入口做成了「薄引导」：

```js
// lib/boot.js
const load = (file) => devMode
  ? import(href + '?v=' + (++version))   // 每次带 cache-busting，改完即生效
  : import(href)                          // 生产模式：首次载入后走缓存
```

把 `devSource` 指向 `src/impl.js` 后，`src/` 下所有模块每轮都会重新载入（进程内几毫秒），改代码不用重启 DSH、也不用重装插件。**改动 `lib/boot.js` 本身仍需重新装配**（`dsh plugin remove` + `add`）。

## 已知限制

- 只观察**前台**窗口：浏览器在后台播放视频时不会触发（这是「定时观察当前窗口」本身的语义）。
- 依赖 Windows（前台窗口读取用 user32.dll）与 python-docx（DSH 捆绑 Python 已自带；缺失时 Word 生成会报错并写进 `app.log`）。
- Word 里的知识地图是**原生分级大纲**（根节点加粗 + 分级项目符号），不是图片 —— 这是有意为之：可编辑、可搜索、可复制。
