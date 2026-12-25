---
name: quota-monitor
description: >-
  Open or query the Quota Monitor sidecar UI plugin to view live Antigravity
  remaining model quotas, reset countdowns, credits, burn rates, and usage
  trends. Use when the user asks to check their remaining quota, usage trend,
  or open the Quota Monitor panel.
---

# Quota Monitor Skill

The **Quota Monitor** plugin runs a lightweight local web sidecar
(`quota-monitor/quota-panel`) that automatically starts whenever Antigravity
opens (`restart_policy: "always"`).

## Opening the Side Panel

When the plugin is enabled and running, offer the one-click pill to open or
toggle the live dashboard in Antigravity's Auxiliary (Side) Pane:

```markdown
[额度监控](sidecar://quota-monitor/quota-panel/)
```

## Querying the Local Sidecar API

The sidecar listens on `127.0.0.1:$ANTIGRAVITY_SIDECAR_WEB_PORT` (default
`3899` if launched standalone) and exposes:

- `GET /health` — liveness and connection summary
- `GET /api/quota` — current normalized quota pools, all models, credits,
  burn-rate analytics, and local change history
- `GET /api/events` — real-time Server-Sent Events (`snapshot` and `delta`)
- `POST /api/refresh` — trigger an immediate quota sync
- `POST /api/config` — update `pollIntervalMs` (`5000`, `10000`, `30000`,
  `60000`) or `{ "action": "clearHistory" }`
- `GET /api/widget` — check native Windows floating desktop widget status
- `POST /api/widget` — `{ "action": "open" | "close" | "toggle" }` or
  `{ "autoStart": true | false }` to control the draggable desktop widget

The sidecar reads Antigravity's injected `ANTIGRAVITY_LS_ADDRESS` and
`ANTIGRAVITY_CSRF_TOKEN` environment variables (with `agy usage --json` as an
optional fallback) and persists local trend samples in its plugin data
directory.
