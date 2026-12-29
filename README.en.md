<p align="center">
  <img src="assets/icon.png" width="112" height="112" alt="Quota Guard" />
</p>

# Quota Guard 2.0.1 (Orca Plugin)

[简体中文](README.md) · **English**

Quota Guard is a multi-provider AI quota monitoring and safe auto-protection plugin for Orca. It lives in Orca's status bar and sidebar, automatically discovers configured providers on the local host, and enables monitoring, alerts, manual switching, and safe auto-protection based on each provider's verified capabilities.

## 2.0 Provider Support Matrix

| Provider | Display | Alerts | Manual Switch | Auto-Protect / Switch | Terminal Launch Block | Notes |
| --- | :---: | :---: | :---: | :---: | :---: | --- |
| **Codex** | ✅ | ✅ | ✅ (`host` only) | ✅ (`host` only) | ✅ (terminal CLI only) | Full 5h + weekly protection, anti-switch-back, rapid-burn alert |
| **Antigravity** | ✅ (multi-group) | ✅ (per-group) | ✅ (`host` only) | 🔒 Disabled by default | ❌ | Tracks Gemini & Claude/GPT groups separately plus pending-launch selections |
| **ZCode** | ✅ (platform-level) | ✅ | ❌ | ❌ | ❌ | Accountless plan quota (5h + monthly) |
| **Claude / Copilot / Passive** | ✅ (by discovery state) | When stable | ❌ | ❌ | ❌ | Separates API-key / no-allowance configs from real read errors |

> **Important Boundaries**:
> - `orca account select` only affects **new** sessions started afterward; already open conversations remain on their original account.
> - `agent.launch.before` **only intercepts terminal CLI launches** — it does not intercept structured Chat sessions or restored sessions.
> - WSL, paired remote hosts, and uncertain runtimes remain strictly read-only.
> - Auto-switching is never enabled or promised for providers that have not been verified on live multi-account setups.

## Key Features

- **Status bar alerts** — After a switch, if only other accounts with separate quotas have alerts, the bell shows a gray count labeled “other account” or “other accounts”. Hover for details or open the sidebar for the full list.
- **Zero-config discovery**: Single `orca account list --json` poll separates active providers, configured no-quota providers (collapsed calmly without alerts), and disconnected providers.
- **Safe defaults & cross-organization guard**:
  - Splits **Protect Account** and **Allow Switch-In**; newly added accounts never enter the switch pool automatically.
  - Organization or unknown workspace categories require explicit confirmation before enabling switch-in; category drift automatically revokes switch-in.
  - Pre-switch fast check synchronously re-runs the full policy evaluation and candidate filter right before invoking `select`.
  - Auto-recovery requires all required metrics in the group to be valid and healthy, and never switches back to a protected account.
- **Cross-platform CLI resolution**: Supports macOS, Windows, and Linux (`ORCA_CLI_COMMAND` / `ORCA_CLI_BIN_DIR` first; Linux never falls back to bare `orca`).
- **Flexible metrics & bilingual UI**: Supports rolling percentages, multi-group quotas, accountless platforms, balances/counts/spend, and `zh-CN` / `en` switching.

## Upgrading from 1.2.0 & Downgrade Notice

- **Two-phase v2 migration**: Upgrading writes and verifies `guard.runtime.v2` before committing `guard.config.v2`, while keeping `guard.config.v1` and `guard.runtime.v1` strictly read-only.
- **No silent privilege escalation**: Historical switch-in carryover is verified once against the first authoritative host list and granted only to verified personal accounts from persisted v1 records.
- **Recovery lock**. If runtime data is damaged, monitoring continues across restarts until you review protected accounts and confirm recovery. If the V2 configuration is damaged, edits stay in memory until you confirm a rebuild. Rebuilding replaces the old configuration and runtime with the current policies. Previous protection latches cannot be restored automatically.
- **Downgrade note**: Rolling back to 1.2.0 reads the frozen pre-upgrade `v1` snapshot; edits made in 2.0 are not written back to `v1`.

## Validate, Test, and Load Locally

```bash
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
orca plugin dev load . --json
```
