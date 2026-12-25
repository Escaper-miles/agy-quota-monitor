# Antigravity Quota Monitor (`agy-quota-monitor`)

<p align="center">
  <img src="assets/logo.svg" alt="Quota Monitor Logo" width="84" height="84" />
</p>

<p align="center">
  <strong>Zero-dependency real-time quota monitor plugin for Google Antigravity — Auxiliary Side Panel + Draggable Windows Desktop Widget.</strong><br/>
  零外部依赖的 Google Antigravity 实时额度监控插件：内置侧边栏仪表盘 + 可拖动原生 Windows 桌面悬浮小组件。
</p>

---

## Features / 核心特性

- **Auto-starts with Antigravity / 随 Antigravity 自动启动**  
  Runs as a native Antigravity Sidecar (`restart_policy: "always"`). Launches automatically whenever Antigravity opens and exits cleanly when Antigravity closes.
- **Auxiliary Side Panel Dashboard / 原生侧边栏实时仪表盘**  
  - Top KPI summary: lowest remaining quota, live 1-second next-reset countdown, active quota pools.
  - Color-coded SVG ring gauges (`>=50%` green, `20–49%` amber, `<20%` red) with automatic pool grouping and a one-click **Detailed** all-models table.
  - Adaptive credits display (Prompt Credits / Flow Credits / AI Credits).
  - Live **SSE (`EventSource`)** updates with delta flash badges, burn-rate & exhaustion ETA estimation, interactive SVG trend chart, and persistent local change log.
  - Zero LLM token cost, zero external CDNs, automatic Light/Dark theme support.
- **Draggable Native Desktop Widget (Windows) / 可拖动原生桌面浮窗**  
  - Borderless, translucent, always-on-top WPF floating card (`ShowInTaskbar: False`).
  - Drag anywhere on the card with persistent screen position memory (multi-monitor safe).
  - Double-click or click `▾/▴` to switch between **Full** and **Compact** modes.
  - Right-click context menu for opacity (`100%` / `94%` / `84%` / `72%`), always-on-top toggle, instant refresh, and position reset.
  - Controlled directly from the sidebar (`桌面浮窗` toggle & `自启浮窗` checkbox).

---

## Quick Install / 快速安装

### Prerequisites / 环境要求
- [Google Antigravity](https://antigravity.google/) Desktop App
- [Node.js](https://nodejs.org/) 18+ (zero `npm install` required)
- Windows 10/11 for the native WPF desktop widget (the Auxiliary Side Panel works cross-platform on Windows, macOS, and Linux)

### Windows (PowerShell)

```powershell
git clone https://github.com/Escaper-miles/agy-quota-monitor.git
cd agy-quota-monitor
.\scripts\install.ps1
```

> **Why `install.ps1`?** On Windows machines with non-ASCII usernames, Antigravity's built-in `node` Electron shim can fail in `cmd.exe`. `install.ps1` automatically resolves your system `node.exe` absolute path into `sidecar.json` to avoid that issue completely.

### macOS / Linux

```bash
git clone https://github.com/Escaper-miles/agy-quota-monitor.git
cd agy-quota-monitor
bash ./scripts/install.sh
```

### Activation / 启用方式

1. Restart **Antigravity** (so the desktop UI refreshes the newly installed plugin).
2. Open **Plugins → Installed**, locate **Quota Monitor**, and ensure it is enabled.
3. Click **`+`** in the right-hand **Auxiliary Pane** and select **额度监控** (or run `/quota-monitor` in chat).
4. On Windows, the draggable desktop widget pops up automatically in the top-right corner of your screen.

---

## Project Structure / 目录结构

```text
agy-quota-monitor/
├── plugin.json                         # Antigravity plugin manifest
├── assets/
│   └── logo.svg                        # Plugin icon
├── skills/
│   └── quota-monitor/
│       └── SKILL.md                    # Companion Antigravity skill
├── sidecars/
│   └── quota-panel/
│       ├── sidecar.json                # Sidecar & Aux Pane UI entrypoint manifest
│       ├── server.mjs                  # Zero-dependency Node.js collector, SSE & widget manager
│       ├── desktop-widget.ps1          # Native Windows WPF draggable floating widget
│       └── public/
│           ├── index.html              # Sidebar dashboard markup
│           ├── styles.css              # Adaptive light/dark theme styles
│           └── app.js                  # SSE client, SVG trend chart & 1s countdown tickers
├── scripts/
│   ├── install.ps1                     # Windows installer (auto-configures native node.exe)
│   ├── install.sh                      # macOS / Linux installer
│   └── uninstall.ps1                   # Windows uninstaller
└── test/
    └── test.mjs                        # Zero-dependency end-to-end test suite
```

---

## How It Works / 工作原理

1. When Antigravity launches the sidecar, it injects `ANTIGRAVITY_SIDECAR_WEB_PORT`, `ANTIGRAVITY_LS_ADDRESS`, `ANTIGRAVITY_CSRF_TOKEN`, and `ANTIGRAVITY_EXECUTABLE_DATA_DIR`.
2. `server.mjs` queries the local Connect-RPC endpoint (`GetUserStatus`, with `agy usage --json` as an optional fallback), normalizes quota pools, tracks deltas/burn rates, persists trend history locally, and broadcasts updates via **SSE** (`/api/events`).
3. Both the sidebar web view and the optional Windows WPF floating widget consume the local loopback server (`127.0.0.1`) with zero external network calls and zero LLM token consumption.

---

## Testing / 本地测试

```bash
node test/test.mjs
```

---

## License

[MIT](./LICENSE) © 2026 [Escaper-miles](https://github.com/Escaper-miles)
