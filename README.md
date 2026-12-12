# Sidecar plugin — n8n Ticket Sync (`plugin.n8n-sync`)

A standalone, **zero-rebuild, full-stack** Sidecar runtime plugin (SDK 1.1). It provides an n8n ticket synchronization
console: recorded sync snapshots with run history, the administrator's n8n integration configuration, and a quick-status
panel that updates tickets through the host API.

| File | Purpose |
| --- | --- |
| `sidecar.plugin.json` | Manifest: id, version (`1.2.1`), `sidecarCompat: ^1.1.0`, `dependencies: ["plugin.tickets"]`, `permissions`, `storage`, `pages`, `apiRoutes`, declarative `extensions` (`nav`, `dashboardWidgets`). |
| `index.tsx` | Client half, bundled to `dist/client.mjs`: `N8nSyncPage` (`n8n-sync-home`) and `N8nSyncSummaryWidget` (`n8n-sync-summary`). Imports only `react`; icons are inline SVG. |
| `server.ts` | Server half, bundled to `dist/server.mjs`: the five API handlers and the `n8n-sync-context` AI provider. Imports only `zod`; the n8n configuration is owned entirely here via `ctx.store` + `ctx.secrets`. |
| `migrations/0001_init.sql` | The plugin's `n8n_sync_runs` table plus a `(created_at DESC)` index, unqualified SQL in its own schema. |

## What it contributes

- **Navigation** — `n8n-sync-nav` → `/p/plugin.n8n-sync` (hidden from users without `manage_settings`).
- **Page** — `/p/plugin.n8n-sync`: sync status header with a **Run Sync Snapshot** button, recent sync runs table, the
  administrator n8n configuration form and a recent-tickets quick-status panel.
- **Dashboard widget** — `n8n-sync-summary` (placement `main`, span `1`, needs `read`): the latest run's status and
  timestamp with a link to the console.
- **AI context** — `n8n-sync-context`: the last run's status/timestamp and the total number of recorded runs. Never run
  summaries, actor names or any n8n configuration value.
- **API** — under `/api/p/plugin.n8n-sync`:

| Method | Path | Permission | Behaviour |
| --- | --- | --- | --- |
| `GET` | `status` | `read` | Up to 25 recent runs, the open-ticket count (non-`done` among the first 50) and up to 10 recent tickets. |
| `POST` | `runs/trigger` | `manage_settings` | Snapshots up to 200 current tickets, records a run row and returns `{ run }` (`201`). |
| `GET` | `config` | `manage_settings` | The stored config (`refreshUrl`, `tablesBaseUrl`) plus `hasRefreshSecret` / `hasTablesApiKey`; secret values are never returned. |
| `PUT` | `config` | `manage_settings` | Patches `refreshUrl`, `refreshSecret`, `tablesBaseUrl`, `tablesApiKey` and returns `{ refreshUrl, hasRefreshSecret, tablesBaseUrl, hasTablesApiKey }`. |
| `POST` | `tickets/:id/status` | `write` | Sets one ticket's status to `new`, `in_progress`, `waiting` or `done` via `ctx.host.tickets.updateStatus`; returns `{ ticket }`. |

## Run snapshots

`POST runs/trigger` reads the plugin's own n8n configuration (`ctx.store` + `ctx.secrets`), reads up to 200 tickets
(`ctx.host.tickets.list({ limit: 200 })`) and inserts one `n8n_sync_runs` row:

- `triggered_by` — the host-established actor (display name, else user id);
- `status` — `completed` when a refresh webhook URL is configured, otherwise `unconfigured`;
- `summary` — the ticket total and open count, plus whether the refresh webhook is configured;
- `ticket_count` — the number of tickets in the snapshot.

The snapshot is recorded **in this plugin's own schema**. The plugin does not call n8n from the route and never writes a
host ticket; it records what Sidecar would hand to n8n so the history is auditable.

## Configuration

The plugin is **self-contained**: it owns its n8n URLs and secrets and never calls `ctx.host.settings`. Nothing here is
shared with the host's own n8n integration rows, so installing, reinstalling or purging this plugin cannot disturb them.

| Storage | Key | Contents |
| --- | --- | --- |
| `ctx.store` (shared record) | `collection: 'config'`, `key: 'n8n'` | `{ refreshUrl, tablesBaseUrl }` — non-secret URLs, merged on write. |
| `ctx.secrets` | `n8n_refresh_secret` | The refresh webhook secret. Write-only. |
| `ctx.secrets` | `n8n_tables_api_key` | The n8n Data Tables API key. Write-only. |

| Field | Meaning |
| --- | --- |
| `refreshUrl` | The n8n refresh webhook URL (`http(s)` or empty). |
| `refreshSecret` | The refresh webhook secret. Write-only: omitted keeps the stored value, `""` deletes it. |
| `tablesBaseUrl` | Base URL used for n8n Data Tables reads. |
| `tablesApiKey` | n8n Data Tables API key. Write-only: omitted keeps the stored value, `""` deletes it. |

URLs are trimmed and capped at 512 characters; a non-empty value must be a real `http(s)` URL with a host and without
embedded credentials, and an empty string clears the stored value. An omitted secret keeps its stored value (the form
only sends a non-blank field), while an explicit empty string deletes it. Secrets are **never returned** by the API —
only `hasRefreshSecret` / `hasTablesApiKey` booleans. Secret writes (`ctx.secrets.set` / `.delete`) are administrator-only
on the host side, so a non-administrator cannot change or clear a secret even if a route ever allowed the call.

## Privacy and permissions

- The page and widget read only the plugin's own run history plus a bounded ticket projection (id, number, title, status,
  priority, updated timestamp) — no requester names, contact ids or descriptions.
- Ticket status writes go through `ctx.host.tickets.updateStatus`, which enforces the `write` permission and stamps
  `updatedAt` / `closedAt`; the plugin never touches a ticket table directly.
- The n8n configuration is administrator-only on both layers: the manifest routes require `manage_settings` **and**
  `ctx.secrets` refuses `set` / `delete` to non-administrators.
- `permissions` in the manifest is review metadata, not a sandbox: a plugin is trusted code.

## Dependencies

Since `v1.2.0`, this plugin declares `"dependencies": ["plugin.tickets"]` in `sidecar.plugin.json` (and `requires: [plugin.tickets]` in the host's `config/plugin-catalog.yaml`). **Tickets** (`plugin.tickets`) must be installed and enabled before `plugin.n8n-sync` can be enabled, and Sidecar will refuse to disable `plugin.tickets` while `plugin.n8n-sync` is enabled.

## Install

1. Ensure **Tickets** (`plugin.tickets`) is installed and enabled in **Settings → Modules**.
2. Install **n8n Ticket Sync** with one click from **Available to Install** (built-in catalog), or choose **Install Plugin → Local folder / Git repo** and point it at this repository. It is installed as `plugin.n8n-sync` and seeded **disabled**.
3. Enable it. `migrations/0001_init.sql` runs the first time the plugin's schema is opened (`plg_n8n_sync_<hash>`).
4. Open **n8n Sync** in the navigation or go to `/p/plugin.n8n-sync`.

Reinstall the folder after edits; bump `version` when behaviour changes. Add `0002_*.sql` for new migrations — never edit
an applied one. The n8n configuration is plugin-owned (`ctx.store` record `config`/`n8n` plus the two `ctx.secrets` keys),
so a reinstall keeps it and a purge with "permanently delete records" removes it.

## Honest limits

- The trigger records a snapshot; it does not itself invoke the n8n webhook. Downstream workflows stay under n8n's
  control and are visible through the configured refresh URL.
- The client bundle may import only `react`; icons are inline SVG, dates use `Intl`/`Date`, and no npm package is
  available at runtime.
- The host enforces authentication, the permission gate, the 15 s deadline and the SQL deny-list. Failures return fixed
  `{ "error": "<code>" }` bodies — never SQL text, driver messages or secrets.
