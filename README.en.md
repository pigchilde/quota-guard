<p align="center">
  <img src="assets/icon.png" width="112" height="112" alt="Quota Guard" />
</p>

# Quota Guard (Orca Plugin)

[简体中文](README.md) · **English**

Quota Guard is a native Orca plugin that monitors quota across multiple Codex accounts. It shows remaining quota in the status bar and sidebar and helps prevent you from using up someone else's quota on a shared account.

## Getting started

Quota Guard starts in **Monitor only** mode. Review the environment checks and configure protection for each account before enabling **Auto protect**. A fallback account is optional.

The status bar shows the active account’s remaining five-hour quota next to Orca’s quota indicator. It also shows whether the account is healthy, nearing a limit, under protection, below its reserve, paused, or missing reliable quota data.

## Per-account thresholds

Each account has independent thresholds and an automatic recovery setting. All percentages refer to **remaining quota**. The defaults are shown below.

| Quota window | Warning | Automatic switch | Reserve |
| --- | ---: | ---: | ---: |
| 5 hours | 35% | 30% | 10% |
| Weekly | 20% | 15% | 10% |

In Auto protect mode, Quota Guard switches away from a protected account when either window reaches or falls below its switching threshold. Reaching the reserve triggers a high-priority alert.

## How Quota Guard selects an account

Quota Guard picks randomly from eligible accounts, giving each an equal chance. Accounts with protection turned off can also be selected.

- Both quota readings must be valid and up to date. Each must be strictly above its own warning threshold.
- Quota Guard skips the current account, paused accounts, accounts under active protection, and accounts showing unusually rapid usage.
- It only tries the fallback account when no other account qualifies. The same checks apply to the fallback. If no account qualifies, Quota Guard sends an alert.

You can still switch to the fallback account manually without these checks.

## Monitoring and protection

- **Quota refresh** runs `orca account list --json` periodically to update all accounts.
- **Fast checks** use `orca account list --agent codex --json` to detect when an account under active protection is selected again. Quota Guard then applies the same selection rules.
- **Terminal protection** uses the `agent.launch.before` hook to block new Codex terminal launches on an account under active protection in Auto protect mode.
- **Automatic recovery** clears protection when both quota windows recover and the readings are valid. Recovery itself does not switch you back to that account.
- **Environment checks** cover Orca’s runtime status, fallback configuration, conflicts with the system default Codex account, and risks on paired remote hosts. The panel also identifies Orca settings you need to verify manually.

## Validate, test, and load locally

Run these commands from the plugin directory.

```bash
orca plugin validate . --json
orca plugin test . --json
orca plugin check . --json
orca plugin dev load . --json
```

> **Existing sessions stay on their original account.** `orca account select` affects only new sessions. Quota Guard cannot interrupt open Codex conversations. It does not modify Orca’s internal database or force processes to stop.
