# cua-worker-mcp

<p>
  <img src="https://img.shields.io/badge/Platform-Windows%2010%2F11-0078D6?style=flat-square&logo=windows&logoColor=white" alt="Windows" />
  <img src="https://img.shields.io/badge/Runtime-Node.js%20%3E%3D%2018-339933?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js" />
  <img src="https://img.shields.io/badge/Dependencies-Zero%20npm-0ea5e9?style=flat-square" alt="Zero npm dependencies" />
  <img src="https://img.shields.io/badge/Version-v0.4.1-1e293b?style=flat-square" alt="Version" />
  <img src="https://img.shields.io/badge/License-MIT-3fb950?style=flat-square" alt="MIT License" />
</p>

面向 **Windows 10/11** 的高速视觉桌面子 Agent MCP 服务器（`v0.4.1`）。零第三方 npm 运行时依赖，采用 **Node.js 原生模块 + 自编译轻量化 Win32 C# 组件 + `dsh-cua-windows` 原生桌面引擎** 构建，支持 **DeepSeek Harness**、**Codex**、**Antigravity** 等支持 MCP stdio 的客户端。

核心定位：让主对话负责拆解与汇总，把需要反复看图、定位、点击、翻页、批量下载的桌面/浏览器重复工作交给 MCP 内置的自主视觉子 Agent 高速闭环执行；遇到登录、人机验证或未约定歧义时，通过原生 Windows 置顶弹窗挂起并保活，等待用户处理后原地无缝续跑。

---

## 核心特性

### 1. 内置自主视觉子 Agent（`cua_run_task`）

- **DeepSeek 原生 `/responses` 流式增量执行**：默认启用 `deepseek_responses`（`stream: true` + `detail: "original"`），模型边吐出动作序列 `act.steps` 边顺序执行，显著降低首步与多步响应延迟。
- **分级 `effort` 自动升降级**：默认以 `effort: "none"` 追求最低延迟；遇到点击无响应、识别偏差或局部放大请求时自动升级至 `escalateEffort: "low"`，画面推进后回落。
- **`kept(w, h)` 42x42 无损视觉缩放**：将截图精确对齐到 14 的倍数与 <= 1024 tokens（例如 16:9 下为 `1722x966`），减少服务端二次缩放带来的坐标偏移，直接以整图原生像素坐标执行点击。
- **局部高清纠偏与放大**：
  - **`show_press`**：点击后画面未发生变化时，从最新原始高清截图中裁剪点击点周围 `400x300` 区域，并在中心绘制空心红圈与四向准星附带给下一轮模型纠偏。
  - **`look_closer`**：支持模型按需对局部区域做最高 3 倍高清裁剪放大，并返回整图映射坐标。
- **前缀稳定的多轮上下文与长期笔记**：`ConversationHistory` 保留完整 `reasoning` / `function_call` / `function_call_output` 链路以命中 Prompt Caching；支持通过 `take_note` 记录长期进展，并在达到水位阈值时清理过期历史截图。
- **精确子窗口置顶与硬件级兜底（`win-focus.exe`）**：针对多窗口或顽固浮窗（如聊天软件、独立文件弹窗）提供基于 Win32 `HWND` 的精确置顶与 `SendInput` 硬件点击/滚动兜底，结合 `settle` 画面停稳检测，减少切窗卡死与无效点击。
- **多协议兼容与断点续跑**：保留 `openai_compatible`（`/chat/completions` + 0-999 坐标网格标尺）与 `gemini` 回退协议；支持 115 秒软预算 `checkpoint` 与 `sessionId` 断点续跑，避免长任务触发 MCP 超时。

### 2. 人机协同挂起弹窗（`cua_wait_human`）

- **绝不绕过人机验证**：遇到 CAPTCHA / Turnstile / 滑块、登录态失效、2FA 验证、高风险确认或存在多个未约定目标时，主动挂起并通过 MCP `notifications/progress` 发送心跳保活，不中断主对话。
- **原生 WinForms 置顶弹窗（`handoff-dialog.exe`）**：在桌面最前端提示需要人工处理的事项；用户处理完成点「继续」或输入补充指令回车后，子 Agent 在当前进度原地续跑，无需回到聊天框重新发消息。

### 3. 完整底层原子工具与状态检查

- 保留全部 **28 个 `cua_*` 底层原子工具**（窗口枚举、激活、点击、拖拽、滚动、键入、粘贴、UIA 元素读取、截图等）供主 Agent 兜底调用。
- 提供 `cua_worker_status` 健康检查（默认严格脱敏，不返回 API Key）。

---

## 借鉴与开源致谢（Inspiration & Attribution）

本项目的实现与演进重点借鉴并移植了以下开源项目与组件：

1. **[`deepseek-ai/deepseek-harness`](https://github.com/deepseek-ai/deepseek-harness)（`@deepseek-ai/dsh-cua-windows` / `@deepseek-ai/dsh-cua`）**
   - 本项目基于 DeepSeek Harness 随附的原生 Windows CUA 组件 `dsh-cua-windows.exe` 构建底层桌面截图、Windows UIA 无障碍树探测与基础键鼠通信通道（详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)）。
2. **[`Lenfaa/sayhand`](https://github.com/Lenfaa/sayhand)**
   - `v0.4.0` 视觉定位精度与流式执行引擎深度借鉴并移植了 `sayhand` 的多项核心算法与工程实践：
     - [src/crops.mjs](src/crops.mjs)：移植自 `sayhand/src/crops.rs` 与 `frame.rs` 的 `kept(w, h)` 42x42 无损尺寸算法、`show_press` 400x300 红圈准星裁剪与 `look_closer` 局部放大。
     - [src/deepseek-responses.mjs](src/deepseek-responses.mjs)：移植自 `sayhand/src/action.rs` 的 DeepSeek `/responses` 流式增量 JSON 解析器与宽松动作纠错规则。
     - [src/settle.mjs](src/settle.mjs)：移植自 `sayhand/src/frame.rs`（`FrameStore::settle` / `Settle::patient`）的动作后画面停稳检测逻辑。
     - [src/conversation.mjs](src/conversation.mjs)：借鉴其前缀稳定的多轮对话结构、`effort` 分级升级以及 `take_note` 配合旧截图裁剪的上下文控制思路。

---

## 目录结构

```text
cua-worker-mcp/
├── bin/
│   ├── dsh-cua-windows/        # 上游 MIT 授权原生 Windows UIA/输入执行器
│   ├── handoff-dialog.exe      # 原生 WinForms 人工协助置顶弹窗（由 HandoffDialog.cs 编译）
│   ├── img-prep.exe            # 原生 GDI+ 缩放/裁剪/网格标注工具（由 ImgPrep.cs 编译）
│   └── win-focus.exe           # 原生 Win32 精确 HWND 置顶与 SendInput 兜底（由 WinFocus.cs 编译）
├── src/
│   ├── mcp-server.mjs          # Zero-dependency MCP stdio 服务入口
│   ├── tools.mjs               # MCP 工具注册（cua_run_task / cua_wait_human / cua_*）
│   ├── worker-agent.mjs        # 视觉子 Agent 主循环与断点续跑调度
│   ├── deepseek-responses.mjs  # DeepSeek /responses SSE 流式引擎与增量解析
│   ├── conversation.mjs        # 前缀稳定多轮历史、笔记与截图裁剪
│   ├── crops.mjs               # kept(w, h) 无损尺寸、show_press 与 look_closer 裁剪
│   ├── settle.mjs              # 操作后画面停稳检测
│   ├── llm-config.mjs          # 配置加载、端点构建与密钥脱敏
│   ├── cua-client.mjs          # dsh-cua-windows 子进程 JSONL 客户端封装
│   ├── human-handoff.mjs       # 人工接管弹窗控制器
│   ├── img-prep.mjs            # 原生图像处理守护封装
│   ├── win-focus.mjs           # 原生精确置顶守护封装
│   ├── HandoffDialog.cs        # C# 人工接管弹窗源码
│   ├── ImgPrep.cs              # C# GDI+ 图像处理源码
│   └── WinFocus.cs             # C# Win32 焦点与 SendInput 源码
├── scripts/
│   ├── smoke.mjs               # 基础桌面/窗口冒烟脚本
│   ├── mcp-smoke.mjs           # MCP stdio 协议冒烟验证
│   └── benchmark-v04.mjs       # v0.4 视觉与延迟基准测试脚本
├── tests/
│   ├── worker.test.mjs         # v0.3 核心单测与回归用例
│   └── v04.test.mjs            # v0.4 流式协议、裁剪、停稳与焦点回归用例
├── config.example.json         # 配置模板（请复制为 config.json 后填写）
├── package.json
├── LICENSE
└── THIRD_PARTY_NOTICES.md
```

---

## 快速开始

### 1. 环境要求

- Windows 10 / 11（64 位）
- Node.js >= 18（推荐 Node.js 24）
- 无需运行 `npm install`（零第三方 npm 依赖）

### 2. 配置 API

将 [config.example.json](config.example.json) 复制为 `config.json` 并填入你的 API 密钥（`config.json` 已加入 `.gitignore`，不会被提交）：

```json
{
  "apiProtocol": "deepseek_responses",
  "baseUrl": "https://api.deepseek.com/v1",
  "apiKey": "your-api-key-here",
  "model": "deepseek-flash",
  "fallbackModel": "deepseek-flash",
  "timeoutMs": 45000,
  "effort": "none",
  "escalateEffort": "low",
  "keepTokens": 18000,
  "pruneHighWater": 6,
  "keepRecentImages": 1,
  "showPress": true,
  "jpegQuality": 85
}
```

也支持直接通过环境变量配置：`CUA_API_KEY`、`CUA_API_BASE_URL`、`CUA_MODEL`、`CUA_FALLBACK_MODEL`、`CUA_API_PROTOCOL`。

如需切换为通用 OpenAI 兼容协议或 Gemini 协议，可将 `apiProtocol` 设为 `"openai_compatible"` 或 `"gemini"`。

### 3. 注册到 MCP 客户端

在支持 MCP stdio 的客户端（如 Antigravity、Codex、DeepSeek Harness）配置中加入：

```json
{
  "mcpServers": {
    "cua-worker": {
      "command": "node",
      "args": ["C:/path/to/cua-worker-mcp/src/mcp-server.mjs"]
    }
  }
}
```

### 4. 重新编译原生 C# 辅助程序（可选）

仓库 `bin/` 目录已包含预编译的可执行文件；如需修改并重新编译 C# 源码，可使用系统自带的 .NET Framework 4.x `csc.exe`：

```powershell
$csc = "C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
& $csc /nologo /target:winexe /optimize /out:bin\handoff-dialog.exe /reference:System.Windows.Forms.dll,System.Drawing.dll src\HandoffDialog.cs
& $csc /nologo /target:exe /optimize /out:bin\img-prep.exe /reference:System.Drawing.dll src\ImgPrep.cs
& $csc /nologo /target:exe /optimize /out:bin\win-focus.exe /reference:System.Drawing.dll src\WinFocus.cs
```

---

## 测试与验证

```powershell
# 运行 v0.3 + v0.4 全部自动化测试
npm test

# 仅运行 v0.3 基础测试
npm run test:v03

# 运行基础冒烟与 MCP stdio 协议冒烟
npm run smoke
npm run smoke:mcp
```

---

## 许可证

- 本项目自研封装代码基于 [MIT License](LICENSE) 开源。
- 随附的第三方二进制组件及算法出处说明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
