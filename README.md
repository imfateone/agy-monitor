# AGY监控

Antigravity 会话统计、分模型缓存命中分析、上下文占用拆解、每轮用量胶囊、历史 Token 用量统计与额度监控插件。

---

## 核心功能

- **底部监控胶囊**
  - 在聊天输入框下方展示**会话轮步与输出速度（TPS）**、**Token 总量 / 缓存命中率 / 缓存状态**和**上下文占用**。模型配额按宿主返回的窗口展示，当前模型缺少额度数据时显示「配额 —」。
  - **缓存状态**根据主会话当前模型最近一次调用，显示命中、未命中或暂无用量。闲置时间优先从本地关联步骤结束时起算，缺少结束记录时按开始时间与可用的模型耗时估算。完成上下文压缩后显示「压缩后待验证」，直到新上下文出现缓存用量。Antigravity 的公开用量字段提供读写 Token 数，未提供缓存到期时间。 [Antigravity 用量字段](https://antigravity.google/docs/cli/statusline#available-json-fields)
  - **自动档**显示闲置时间。提示中按闲置间隔列出本机大段前缀复用率，有至少 15 个模型样本和当前档至少 3 个样本时按该档结果标色。样本不足时使用有记录的较常命中区间或模型参考档。手动 `5m / 10m / 30m / 1h` 在观察到命中后提供本地参考倒计时，可切换为闲置时间或关闭。
  - 模型 API 的保留规则因缓存类型而异。Google Cloud 的 Gemini 隐式缓存最长 24 小时，多数更早淘汰。Claude API 默认 5 分钟，可选 1 小时。GPT-5.6 及更新模型的 Responses API 默认最短 30 分钟，也可选最短 12 小时。 [Google Cloud 缓存文档](https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/context-cache/context-cache-overview#implicit-caching) · [Claude 缓存文档](https://platform.claude.com/docs/en/build-with-claude/prompt-caching) · [OpenAI 缓存文档](https://developers.openai.com/api/docs/guides/prompt-caching#cache-lifetime)
  - 支持 **悬停预览**、**点击固定浮层**、鼠标移开自动收起及按 `Esc` / 点击空白处关闭。
- **每轮用量胶囊**
  - 自动挂载到每条已完成回复的操作栏右侧（`用量 XXX tok`）；
  - 展示该轮调用模型列表、缓存命中率、Token 构成、步数、子会话摘要、模型用时、工具调用用时、首 token 平均耗时（TTFT）、纯流式输出速度（TPS，剔除首 token 等待）及上下文压缩次数。
- **分模型二级栏核算**
  - 在底部浮层、每轮浮层和侧边栏均提供「汇总 / 分模型」二级栏切换；
  - 针对多模型混用或主/子会话切换不同模型的场景，按模型独立核算调用次数、缓存命中率、未缓存输入/缓存读取/输出 Token、耗时、TTFT 与 TPS。
- **子会话递归监控与上下文压缩统计**
  - 自动追踪嵌套子会话和 Swarm worker，按会话去重汇总，并按模型调用和步骤时间把用量计入主会话对应轮次。旧记录缺少时间时以已知的启动或压缩记录归属。
  - 记录并展示会话及单轮触发上下文压缩的次数，精确拆分当前上下文窗口与历史压缩分段。
- **上下文窗口构成拆解**
  - 通过彩色分段进度条直观展示当前上下文窗口中 **对话消息、工具定义、系统提示词、Skills、Mcp Tools** 等类别的占用体积（总占用取服务端实测，分类拆解附带客户端估算提示）。
- **历史 Token 用量统计（用量统计 Tab）**
  - 支持 **本日 / 本周 / 本月 / 全部** 四档时间切换，提供 **5 级纯色月历**、年度热力图、柱状图与日期/小时下钻交互；
  - 自动避免主/子会话重复计入，统计缓存命中率、思考/正文输出占比（自动识别未上报思考拆分的模型并提示）、等效费用与缓存节省估算，并按模型独立汇总调用次数、TTFT 与纯流式 TPS；
  - 历史数据库扫描与缓存持久化运行在独立 **Worker 线程** 中，使用单读事务 SQLite WAL 快照与本地时区感知缓存，常规刷新保留已删除会话的历史归档。可见的「用量统计」页每 **15 秒**更新，打开该页或返回前台时立即请求。
  - 缓存复用统计取同一会话、同一模型及思考档位的相邻调用，排除跨压缩、缺少时间、小于 4096 Token 的前次上下文和大幅缩短的上下文。当前读取的缓存达到上次上下文的一半才计为一次大段复用。Worker 按需在后台预热，遥测只读取当前模型的现成摘要。历史缓存从 v3 升到 v4 时保留原用量归档。
- **右侧「AGY监控」侧边栏与个性化设置**
  - 「统计总览 / 每轮明细」在可见时每 **1 秒**更新。总览顶部显示模型配额，每 **10 秒**向宿主读取额度，并高亮主会话最近使用的模型池。余额与重置倒计时按宿主返回的窗口展示。「Token 用量」卡片同步显示缓存时间，选择手动参考窗口后可点击切换显示。
  - 「统计总览」的 **Codex 额度**卡片默认开启，复用本机 Codex 的 ChatGPT 登录状态，显示账号上报的窗口、剩余百分比与重置倒计时。侧栏可见时约 **1 分钟**读取一次，倒计时随界面更新。支持 PATH 上的 Codex CLI 和 Windows Codex 桌面版。[Codex App Server](https://developers.openai.com/codex/app-server#6-rate-limits-chatgpt)
  - 支持独立开关底部监控栏、底部配额胶囊、缓存时间显示、每轮用量胶囊、侧边栏模型配额、Codex 额度与费用估算展示，支持 **简体中文 / English** 一键切换，并自适应宿主的深/浅色主题。
- **低开销常驻与稳定性**
  - 实时会话快照采用单遍线性扫表与二分定位，注入器将观察范围收敛至聊天容器并在排序前缓存布局坐标，同时对连续超时的 CDP 连接做退避回收；
  - 侧边栏采用 `AbortController` 超时控制、请求单飞锁、页面隐藏自动暂停轮询及零重排悬浮 Tooltip。
  - 侧栏断连时提示当前显示的是上次数据，连续 60 秒未收到有效遥测响应时隐藏旧额度百分比。历史用量刷新失败时保留上次统计并标注状态；设置保存失败按具体选项提示。

---

## 图片展示

> 以下图片均基于插件真实界面与示例数据渲染展示。

### 底部监控胶囊 & 分模型 Token 浮层

![底部监控胶囊与分模型浮层](docs/images/footer-bar-models.png)

### 每轮用量胶囊 & 单轮详情浮层

![每轮用量胶囊与单轮详情浮层](docs/images/turn-pill-popover.png)

### 右侧「AGY监控」侧边栏

| 统计总览 · 汇总 | 统计总览 · 分模型 | 每轮明细 | 用量统计 |
| :---: | :---: | :---: | :---: |
| ![侧边栏统计总览](docs/images/sidebar-overview.png) | ![侧边栏分模型明细](docs/images/sidebar-models.png) | ![侧边栏每轮明细](docs/images/sidebar-turns.png) | ![侧边栏用量统计](docs/images/sidebar-usage.png) |

---

## 一键安装与更新

### 1. 环境准备
- 已安装 **Google Antigravity**
- 已安装 **Node.js**（22.13+）及 **Git**

### 2. 克隆与安装

**Windows（PowerShell）**：
```powershell
git clone https://github.com/imfateone/agy-monitor.git
cd agy-monitor
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
```

**macOS / Linux（Bash）**：
```bash
git clone https://github.com/imfateone/agy-monitor.git
cd agy-monitor
bash ./install.sh
```

安装脚本会自动完成以下步骤：
1. 将插件安装/更新到 `~/.gemini/config/plugins/agy-monitor`（Windows 为 `%USERPROFILE%\.gemini\config\plugins\agy-monitor`；若已有旧版，自动备份至 `./backups/` 并按时间戳保留最近 5 份）；
2. 在独立临时目录验证清单、语法并运行 `node --test`，通过后再加锁切换版本。测试或切换失败时保留或恢复旧版本。自定义目标（Unix `--target`、Windows `-Target`）必须尚不存在、为空目录或属于 AGY Monitor，不能与源码及备份目录重叠。Windows 自定义目标不会改快捷方式；
3. **Windows 默认安装**会仅针对当前用户桌面、开始菜单、任务栏中**直接指向 `Antigravity.exe`** 的快捷方式，原地追加 `--remote-debugging-port=0` 以启用底部监控栏和每轮用量胶囊：
   - 修改前自动备份原 `.lnk` 至 `./backups/`；
   - **完整保留原有代理等其他参数、已有有效调试端口、图标和工作目录等设置**；
   - 若原入口为自定义代理脚本/启动器（非 `Antigravity.exe`），**保持原样不修改**，并提示透传方法。

**安装中断时**：先确认安装进程已退出，再重新运行原命令。安装器会核对本机进程、目标路径和事务标记，恢复未提交的旧版本，或保留已提交的新版本。若锁目录（默认目标旁的 `.agy-monitor.install-lock`）为空、归属不明，或检测到目标冲突，安装会停止。请先保留现有插件、锁目录中的 `previous` 和 `backups/`，确认没有安装进程后再检查恢复；不要直接删除锁目录或 `.update-in-progress`。

> 安装完成后，请**完全退出并重新启动 Antigravity**，即可同时使用右侧 AGY监控 面板与底部/每轮用量胶囊。
>
> **macOS / Linux 启用底部监控栏与每轮用量胶囊**：在启动 Antigravity 时附加 `--remote-debugging-port=0`（例如 macOS：`open -na "Antigravity" --args --remote-debugging-port=0`；Linux：在命令行或 `.desktop` 的 `Exec` 中追加 `--remote-debugging-port=0`）。`install.sh` 亦支持 `--target <dir>` 与 `--skip-tests` 参数。

### 3. 自定义启动入口与高级安装选项

- **不想改动任何快捷方式（仅装右侧面板，或自行管理启动参数）**：
  ```powershell
  powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -NoShortcut
  ```
- **保留原有快捷方式，另建桌面独立监控入口（系统级公共桌面安装时也适用）**：
  ```powershell
  powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -CreateMonitorShortcut
  ```
  安装器不修改已有快捷方式，并在当前用户桌面新建 `Antigravity (AGY Monitor)`。
- **使用自定义代理脚本 / 手动配置原入口**：
  - 若通过自定义脚本启动，请让原脚本把 `--remote-debugging-port=0` 透传给 `Antigravity.exe`；
  - 若手动修改快捷方式：右键快捷方式 →「属性」→ 在「目标」栏末尾加一个空格再加 `--remote-debugging-port=0`（程序路径带引号时放在引号外，保留原有其他参数）→ 完全退出并重启 Antigravity。

---

## 本地单元测试与目录说明

- **运行单元测试**：
  ```powershell
  npm test
  # 或直接运行：
  node --test .\plugin\test\telemetry.test.mjs
  ```
- **实时插件目录（仅本地）**：`~/.gemini/config/plugins/agy-monitor`（Windows：`%USERPROFILE%\.gemini\config\plugins\agy-monitor`）
- **插件设置文件（仅本地）**：`~/.gemini/config/agy-monitor/settings.json`
- **历史用量缓存文件（仅本地）**：`~/.gemini/config/agy-monitor/usage-stats-cache.json`

---

## 许可证

本项目基于 [MIT License](LICENSE) 开源。
