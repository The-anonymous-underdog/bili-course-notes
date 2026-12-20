# B 站课程笔记

DSH 插件根据 B 站课程视频生成知识总结和 Word 笔记。本地控制台可查看输出和引擎状态。用 Node.js 22 或更新版本运行：

    node server/app.mjs

打开 http://127.0.0.1:57421。可通过 BILI_NOTES_DIR 指定输出目录，BILI_NOTES_PORT 指定端口。

生成笔记需要 Windows 上的 DSH，以及 dsh-video-coursemap 和 dsh-memory-evolve。安装 Python 依赖后，按 [插件配置文档](packages/dsh-bili-course-notes/README.md) 将本仓库里的插件包添加到 DSH，并设定本机路径。通过 DSH 手动调用 bili_notes_scan 或使用控制台发起扫描。
