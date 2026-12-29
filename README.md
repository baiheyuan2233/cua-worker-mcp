# relay-cua

<p>
  <img src="https://img.shields.io/badge/Platform-Windows%2010%2F11-16181D?style=flat-square&logo=windows&logoColor=EAE5DC" alt="Windows" />
  <img src="https://img.shields.io/badge/Runtime-Node.js%20%3E%3D%2018-16181D?style=flat-square&logo=nodedotjs&logoColor=EAE5DC" alt="Node.js" />
  <img src="https://img.shields.io/badge/Dependencies-Zero%20npm-16181D" alt="Zero npm dependencies" />
  <img src="https://img.shields.io/badge/Version-v0.4.1-16181D" alt="Version" />
  <img src="https://img.shields.io/badge/License-MIT-16181D" alt="MIT License" />
</p>

面向 **Windows 10/11** 的接力式视觉桌面子 Agent MCP 服务器（`v0.4.1`）。零第三方 npm 运行时依赖，一次配置即可接入 **DeepSeek Harness**、**Codex**、**Antigravity**，让主对话负责拆解任务与汇总结果，把反复看图、定位、点击、翻页、批量下载的重复桌面劳动交给 MCP 内置的视觉子 Agent 闭环完成。

---

## 借鉴了什么项目 vs 自己独立做了什么

### 借鉴与移植来源（Inspiration & Attribution）

1. **[`deepseek-ai/deepseek-harness`](https://github.com/deepseek-ai/deepseek-harness)（`@deepseek-ai/dsh-cua-windows` / `@deepseek-ai/dsh-cua`）**
   - 复用并封装其 MIT 授权的原生 Windows 桌面执行器 `dsh-cua-windows.exe` 作为底层屏幕截图、Windows UIA 无障碍树读取与键鼠通信协议（详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)）。
2. **[`Lenfaa/sayhand`](https://github.com/Lenfaa/sayhand)**
   - 在 v0.4.0 视觉定位与流式执行重构中，重点借鉴并移植了 `sayhand` 的核心算法：
     - `src/crops.mjs`：移植自 `sayhand/src/crops.rs` 与 `frame.rs` 的 `kept(w, h)` 42x42 无损视觉尺寸对齐、`show_press` 400x300 局部红圈准星裁剪与 `look_closer` 局部放大。
     - `src/deepseek-responses.mjs`：移植自 `sayhand/src/action.rs` 的 DeepSeek 原生 `/responses` SSE 流式增量 JSON 解析器与宽松动作修复。
     - `src/settle.mjs`：移植自 `sayhand/src/frame.rs`（`FrameStore::settle` / `Settle::patient`）的动作后画面停稳检测。
     - `src/conversation.mjs`：借鉴其前缀稳定的多轮上下文管理、`effort` 分级策略与 `take_note` 配合过期截图清理机制。

### 本项目独立构建的核心工程能力

- **MCP 子 Agent 接力架构（`src/mcp-server.mjs`, `src/tools.mjs`, `src/worker-agent.mjs`）**：把独立视觉 Agent 循环直接封装进 MCP 工具 `cua_run_task`，支持多客户端统一 `/cua` 派单、115 秒软预算 `checkpoint` + `sessionId` 断点续跑（规避长任务超时），并保留全部 28 个 `cua_*` 底层原子工具。
- **人机协同挂起续跑弹窗（`src/HandoffDialog.cs`, `src/human-handoff.mjs`）**：自编译零控制台闪屏的原生 WinForms 置顶弹窗 `bin/handoff-dialog.exe`。遇到人机验证（CAPTCHA / 滑块，**严格不绕过**）、登录、2FA 或歧义分支时，通过 MCP `notifications/progress` 心跳保活不中断对话，用户在弹窗处理或补充指令回车后原地无缝续跑。
- **Win32 精确子窗口置顶与硬件点击兜底（`src/WinFocus.cs`, `src/win-focus.mjs`）**：针对聊天软件或独立浮窗场景下 `FOREGROUND_REQUIRED` 死循环问题，自研常驻进程 `bin/win-focus.exe`，按精确 `HWND` 置顶目标子窗口并在必要时使用硬件级 `SendInput` 兜底点击与滚动。
- **原生 GDI+ 图像处理守护（`src/ImgPrep.cs`, `src/img-prep.mjs`）**：自编译 `bin/img-prep.exe` 完成高速缩放、红圈准星绘制、像素差分（`quietMs` / `changedSamples`）与 0-999 坐标网格叠加（用于 `openai_compatible` / `gemini` 回退协议）。
- **多协议配置与密钥防泄露（`src/llm-config.mjs`）**：统一支持 `deepseek_responses`、`openai_compatible`、`gemini` 三协议切换与 `redactSecrets` 脱敏，`cua_worker_status` 严格不回传 API Key。

---

## 快速开始

1. 环境要求：Windows 10/11（64 位）、Node.js >= 18（无需 `npm install`）。
2. 复制配置模板 [config.example.json](config.example.json) 为 `config.json` 并填入 `apiKey`（或通过环境变量 `CUA_API_KEY`、`CUA_API_BASE_URL`、`CUA_MODEL`、`CUA_API_PROTOCOL` 注入）。
3. 在支持 MCP stdio 的客户端注册：

```json
{
  "mcpServers": {
    "relay-cua": {
      "command": "node",
      "args": ["C:/path/to/relay-cua/src/mcp-server.mjs"]
    }
  }
}
```

## 测试与验证

```powershell
npm test        # 运行 v0.3 + v0.4 全部自动化回归测试
npm run test:v03
npm run smoke
npm run smoke:mcp
```

## 许可证

- 自研封装与 C#/JS 源码基于 [MIT License](LICENSE) 开源。
- 随附第三方二进制与算法出处见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
