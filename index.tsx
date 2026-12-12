/**
 * "n8n Ticket Sync" (`plugin.n8n-sync`), CLIENT-SAFE HALF (`index.tsx`).
 *
 * This file is bundled to `dist/client.mjs` at install time and imported in the browser through the host's
 * `/api/plugins/plugin.n8n-sync/assets/client.mjs`. The installer rewrites `react` and `react/jsx-runtime` to shims, so the
 * components share the host's single React instance — but the bundle may import ONLY `react`: no app modules, no
 * `node:*`, no npm packages (icons are therefore inline SVG).
 *
 * Two contributions:
 *  - `pages`: the full-screen n8n synchronization console at `/p/plugin.n8n-sync` (`{ subpath, apiBase }` props);
 *  - `dashboardWidgets`: the compact `n8n-sync-summary` card.
 *
 * Every data call is same-origin `fetch` against `/api/p/plugin.n8n-sync/...`, i.e. this plugin's own `server.ts` behind
 * the host's per-route permission gate. No host table or secret is read directly, and n8n secrets are never returned by
 * the API — only `hasRefreshSecret` / `hasTablesApiKey` booleans.
 */
import { useCallback, useEffect, useState } from 'react';

/* -------------------------------------------------------------------------- */
/* Shapes                                                                     */
/* -------------------------------------------------------------------------- */

type TicketStatus = 'new' | 'in_progress' | 'waiting' | 'done';

type SyncRun = {
    id: string;
    triggered_by: string;
    status: string;
    summary: string;
    ticket_count: number;
    created_at: string;
};

type Ticket = {
    id: string;
    ticketNumber: string;
    title: string;
    status: TicketStatus;
    priority: string;
    updatedAt: string;
};

type N8nConfig = {
    refreshUrl: string;
    hasRefreshSecret: boolean;
    tablesBaseUrl: string;
    hasTablesApiKey: boolean;
};

/** Both host-supplied props are optional so a hand-mounted component still works in a standalone bundle. */
type PageProps = { subpath?: string; apiBase?: string };
type WidgetProps = { accountDisplayName?: string };

const DEFAULT_API_BASE = '/api/p/plugin.n8n-sync';
const MAX_URL_LENGTH = 512;

const TICKET_STATUSES: readonly { id: TicketStatus; label: string }[] = [
    { id: 'new', label: 'New' },
    { id: 'in_progress', label: 'In progress' },
    { id: 'waiting', label: 'Waiting' },
    { id: 'done', label: 'Done' },
];

const EMPTY_CONFIG: N8nConfig = { refreshUrl: '', hasRefreshSecret: false, tablesBaseUrl: '', hasTablesApiKey: false };

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

const asTicketStatus = (value: unknown): TicketStatus | null =>
    typeof value === 'string' && (TICKET_STATUSES as readonly { id: string }[]).some(entry => entry.id === value)
        ? (value as TicketStatus)
        : null;

/** Defensive read of the plugin's own API: an unexpected shape yields an empty record, never a crash. */
const parseRun = (value: unknown): SyncRun | null => {
    if (!isRecord(value) || typeof value.id !== 'string' || value.id.length === 0) return null;
    return {
        id: value.id,
        triggered_by: typeof value.triggered_by === 'string' ? value.triggered_by : '',
        status: typeof value.status === 'string' ? value.status : 'unknown',
        summary: typeof value.summary === 'string' ? value.summary : '',
        ticket_count: typeof value.ticket_count === 'number' && Number.isFinite(value.ticket_count) ? value.ticket_count : 0,
        created_at: typeof value.created_at === 'string' ? value.created_at : '',
    };
};

const parseTicket = (value: unknown): Ticket | null => {
    if (!isRecord(value) || typeof value.id !== 'string' || value.id.length === 0) return null;
    return {
        id: value.id,
        ticketNumber: typeof value.ticketNumber === 'string' ? value.ticketNumber : '',
        title: typeof value.title === 'string' && value.title.trim().length > 0 ? value.title : 'Untitled ticket',
        status: asTicketStatus(value.status) ?? 'new',
        priority: typeof value.priority === 'string' ? value.priority : '',
        updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : '',
    };
};

const parseStatus = (body: unknown): {
    runs: SyncRun[];
    tickets: Ticket[];
    openTickets: number | null;
    error: string | null;
} => {
    if (!isRecord(body)) return { runs: [], tickets: [], openTickets: null, error: 'unavailable' };
    const error = typeof body.error === 'string' ? body.error : null;
    const runs = Array.isArray(body.runs)
        ? body.runs.map(parseRun).filter((run): run is SyncRun => run !== null)
        : [];
    const tickets = Array.isArray(body.tickets)
        ? body.tickets.map(parseTicket).filter((ticket): ticket is Ticket => ticket !== null)
        : [];
    const openTickets = typeof body.openTickets === 'number' && Number.isFinite(body.openTickets) ? body.openTickets : null;
    return { runs, tickets, openTickets, error };
};

const parseConfig = (body: unknown): { config: N8nConfig; error: string | null } => {
    if (!isRecord(body)) return { config: EMPTY_CONFIG, error: 'unavailable' };
    const error = typeof body.error === 'string' ? body.error : null;
    if (error) return { config: EMPTY_CONFIG, error };
    // The routes answer with the flat config object; a nested `{ config }` body is still accepted.
    const record = isRecord(body.config) ? body.config : body;
    return {
        config: {
            refreshUrl: typeof record.refreshUrl === 'string' ? record.refreshUrl : '',
            hasRefreshSecret: record.hasRefreshSecret === true,
            tablesBaseUrl: typeof record.tablesBaseUrl === 'string' ? record.tablesBaseUrl : '',
            hasTablesApiKey: record.hasTablesApiKey === true,
        },
        error,
    };
};

/** Same-origin JSON call with the session cookie; the host authorises it per declared route permission. */
const call = async (url: string, init?: RequestInit): Promise<unknown> => {
    const response = await fetch(url, {
        ...init,
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { accept: 'application/json', ...(init?.body ? { 'content-type': 'application/json' } : {}), ...init?.headers },
    });
    return response.json().catch(() => null) as Promise<unknown>;
};

const ERROR_COPY: Readonly<Record<string, string>> = Object.freeze({
    unavailable: 'The n8n sync service is unavailable right now.',
    invalid_request: 'That request was rejected. Check the values and try again.',
    not_found: 'That ticket or record no longer exists. Refresh the page.',
    forbidden: 'You do not have permission for this action.',
    plugin_handler_error: 'The n8n sync plugin failed while handling that request. Try again.',
});

const errorCopy = (code: string | null): string | null =>
    (code ? ERROR_COPY[code] ?? 'The request failed. Try again.' : null);

const formatWhen = (value: string): string => {
    if (!value) return '—';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return value.slice(0, 10);
    return date.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
};

const shortRunId = (value: string): string => (value.length > 14 ? `${value.slice(0, 14)}…` : value);

/* -------------------------------------------------------------------------- */
/* Inline SVG icons (no icon package is available inside a runtime bundle)    */
/* -------------------------------------------------------------------------- */

const iconClass = 'h-3.5 w-3.5 shrink-0';

const RefreshIcon = () => (
    <svg width={14} height={14} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" className={iconClass} aria-hidden="true">
        <path d="M21 12a9 9 0 1 1-3.1-6.7" />
        <path d="M21 4v5h-5" />
    </svg>
);

const ClockIcon = () => (
    <svg width={14} height={14} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" className={iconClass} aria-hidden="true">
        <circle cx="12" cy="12" r="9" />
        <path d="M12 7v5l3 2" />
    </svg>
);

const TicketIcon = () => (
    <svg width={14} height={14} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" className={iconClass} aria-hidden="true">
        <path d="M4 8a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v1a2 2 0 0 0 0 6v1a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-1a2 2 0 0 0 0-6V8Z" />
        <path d="M12 6v12" strokeDasharray="2 3" />
    </svg>
);

const HistoryIcon = () => (
    <svg width={14} height={14} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" className={iconClass} aria-hidden="true">
        <path d="M3 12a9 9 0 1 0 9-9 9.2 9.2 0 0 0-6.4 2.6L3 8" />
        <path d="M3 3v5h5" />
        <path d="M12 8v4l3 2" />
    </svg>
);

const ArrowUpRightIcon = () => (
    <svg width={14} height={14} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" className={iconClass} aria-hidden="true">
        <path d="M7 17 17 7" />
        <path d="M8 7h9v9" />
    </svg>
);

/* -------------------------------------------------------------------------- */
/* Shared presentation                                                        */
/* -------------------------------------------------------------------------- */

const runStatusTone = (status: string): string => {
    if (status === 'completed') {
        return 'border-emerald-900 bg-emerald-950/60 text-emerald-300';
    }
    if (status === 'unconfigured') {
        return 'border-amber-900/60 bg-amber-950/40 text-amber-300';
    }
    if (status === 'failed') {
        return 'border-red-500/30 bg-red-500/10 text-red-700 dark:text-red-300';
    }
    return 'border-zinc-300 bg-zinc-100 text-zinc-700 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-300';
};

const ticketStatusTone = (status: TicketStatus): string => {
    if (status === 'done') {
        return 'border-emerald-900 bg-emerald-950/60 text-emerald-300';
    }
    if (status === 'in_progress') {
        return 'border-blue-500/30 bg-blue-500/10 text-blue-700 dark:text-blue-300';
    }
    if (status === 'waiting') {
        return 'border-amber-900/60 bg-amber-950/40 text-amber-300';
    }
    return 'border-zinc-300 bg-zinc-100 text-zinc-700 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-300';
};

const RunStatusPill = ({ status }: { status: string }) => (
    <span
        data-n8n-run-status={status}
        className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${runStatusTone(status)}`}
    >
        {status}
    </span>
);

/* -------------------------------------------------------------------------- */
/* pages — n8n Ticket Sync console                                            */
/* -------------------------------------------------------------------------- */

export const N8nSyncPage = ({ subpath, apiBase = DEFAULT_API_BASE }: PageProps) => {
    const base = typeof apiBase === 'string' && apiBase.startsWith('/api/p/') ? apiBase : DEFAULT_API_BASE;

    const [runs, setRuns] = useState<SyncRun[]>([]);
    const [tickets, setTickets] = useState<Ticket[]>([]);
    const [openTickets, setOpenTickets] = useState<number | null>(null);
    const [loading, setLoading] = useState(true);
    const [statusError, setStatusError] = useState<string | null>(null);
    const [triggering, setTriggering] = useState(false);
    const [notice, setNotice] = useState<string | null>(null);

    const [config, setConfig] = useState<N8nConfig>(EMPTY_CONFIG);
    const [configState, setConfigState] = useState<'loading' | 'ready' | 'forbidden' | 'error'>('loading');
    const [refreshUrl, setRefreshUrl] = useState('');
    const [refreshSecret, setRefreshSecret] = useState('');
    const [tablesBaseUrl, setTablesBaseUrl] = useState('');
    const [tablesApiKey, setTablesApiKey] = useState('');
    const [savingConfig, setSavingConfig] = useState(false);
    const [configError, setConfigError] = useState<string | null>(null);
    const [configSaved, setConfigSaved] = useState(false);

    const [pendingTicket, setPendingTicket] = useState<string | null>(null);
    const [ticketError, setTicketError] = useState<string | null>(null);
    const [subpathLabel, setSubpathLabel] = useState('');


    const refreshReady = configState === 'ready' && config.refreshUrl.trim().length > 0;
    const tablesReady = configState === 'ready' && config.tablesBaseUrl.trim().length > 0;

    const readiness = configState === 'loading' ? 'Checking…' : configState === 'forbidden' ? 'Admin only' : configState === 'error' ? 'Unavailable' : null;
    const busy = loading || triggering || pendingTicket !== null;

    const loadStatus = useCallback(async () => {
        setLoading(true);
        setStatusError(null);
        try {
            const parsed = parseStatus(await call(`${base}/status`));
            if (parsed.error) { setStatusError(errorCopy(parsed.error)); return; }
            setRuns(parsed.runs);
            setTickets(parsed.tickets);
            setOpenTickets(parsed.openTickets);
        } catch {
            setStatusError(ERROR_COPY.unavailable!);
        } finally {
            setLoading(false);
        }
    }, [base]);

    const loadConfig = useCallback(async () => {
        setConfigState('loading');
        setConfigError(null);
        try {
            const parsed = parseConfig(await call(`${base}/config`));
            if (parsed.error === 'forbidden') {
                setConfigState('forbidden');
                return;
            }
            if (parsed.error) {
                setConfigState('error');
                setConfigError(errorCopy(parsed.error));
                return;
            }
            setConfig(parsed.config);
            setRefreshUrl(parsed.config.refreshUrl);
            setTablesBaseUrl(parsed.config.tablesBaseUrl);
            setRefreshSecret('');
            setTablesApiKey('');
            setConfigState('ready');
        } catch {
            setConfigState('error');
            setConfigError(ERROR_COPY.unavailable!);
        }
    }, [base]);

    useEffect(() => {
        void loadStatus();
    }, [loadStatus]);

    useEffect(() => {
        void loadConfig();
    }, [loadConfig]);

    // `subpath` is the host's normalized path below `/p/plugin.n8n-sync`; echoed so the page can declare routes.
    useEffect(() => {
        setSubpathLabel(typeof subpath === 'string' ? subpath : '');
    }, [subpath]);

    const trigger = async () => {
        setTriggering(true);
        setStatusError(null);
        setNotice(null);
        try {
            const body = await call(`${base}/runs/trigger`, { method: 'POST' });
            const record = isRecord(body) ? body : {};
            if (typeof record.error === 'string') {
                setStatusError(errorCopy(record.error));
            } else if (isRecord(record.run)) {
                setNotice(`Snapshot recorded: ${parseRun(record.run)?.ticket_count ?? 0} ticket(s).`);
                await loadStatus();
            }
        } catch {
            setStatusError(ERROR_COPY.unavailable!);
        } finally {
            setTriggering(false);
        }
    };

    const saveConfig = async () => {
        if (savingConfig || triggering || configState !== 'ready') return;
        setSavingConfig(true);
        setConfigError(null);
        setConfigSaved(false);
        try {
            const payload: Record<string, string> = {
                refreshUrl: refreshUrl.trim().slice(0, MAX_URL_LENGTH),
                tablesBaseUrl: tablesBaseUrl.trim().slice(0, MAX_URL_LENGTH),
            };
            // Secrets are write-only: a blank field keeps the stored one instead of clearing it.
            if (refreshSecret.trim().length > 0) payload.refreshSecret = refreshSecret.trim();
            if (tablesApiKey.trim().length > 0) payload.tablesApiKey = tablesApiKey.trim();

            const parsed = parseConfig(await call(`${base}/config`, { method: 'PUT', body: JSON.stringify(payload) }));
            if (parsed.error) {
                setConfigError(errorCopy(parsed.error));
                return;
            }
            setConfig(parsed.config);
            setRefreshSecret('');
            setTablesApiKey('');
            setRefreshUrl(parsed.config.refreshUrl);
            setTablesBaseUrl(parsed.config.tablesBaseUrl);
            setConfigSaved(true);
        } catch {
            setConfigError(ERROR_COPY.unavailable!);
        } finally {
            setSavingConfig(false);
        }
    };

    const changeTicketStatus = async (ticket: Ticket, status: TicketStatus) => {
        if (busy || status === ticket.status) return;
        setPendingTicket(ticket.id);
        setTicketError(null);
        try {
            const body = await call(`${base}/tickets/${encodeURIComponent(ticket.id)}/status`, {
                method: 'POST',
                body: JSON.stringify({ status }),
            });
            const record = isRecord(body) ? body : {};
            if (typeof record.error === 'string') setTicketError(errorCopy(record.error));
            await loadStatus();
        } catch {
            setTicketError(ERROR_COPY.unavailable!);
        } finally {
            setPendingTicket(null);
        }
    };

    return (
        <div style={{ overflowWrap: 'anywhere' }} className="min-w-0 space-y-6" data-plugin-extension="n8n-sync-home" data-n8n-subpath={subpathLabel}>
            {/* ------------------------------- readiness ------------------------------- */}
            <div className="space-y-3">
                <div className="grid gap-3 md:grid-cols-2">
                    <div className="app-panel-muted p-3 text-sm">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-2">
                                <span
                                    className={`inline-block h-2 w-2 rounded-full ${readiness ? 'bg-zinc-800' : refreshReady ? 'bg-green-500' : 'bg-amber-500'}`}
                                    aria-hidden="true"
                                    data-n8n-readiness="refresh"
                                />
                                <span className="font-medium text-zinc-100">Refresh webhook</span>
                            </div>
                            <span className="text-xs uppercase tracking-wide text-zinc-400">
                                {readiness ?? (refreshReady ? 'ready' : 'unconfigured')}
                            </span>
                        </div>
                        <p className="mt-1 text-xs leading-5 text-zinc-400">
                            {readiness ? 'Configuration details are not available.' : refreshReady
                                ? 'Configured. The snapshot records tickets and can ask n8n for a live refresh.'
                                : 'No webhook URL saved yet. A snapshot still records the current ticket state.'}
                        </p>
                    </div>
                    <div className="app-panel-muted p-3 text-sm">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-2">
                                <span
                                    className={`inline-block h-2 w-2 rounded-full ${readiness ? 'bg-zinc-800' : tablesReady ? 'bg-green-500' : 'bg-amber-500'}`}
                                    aria-hidden="true"
                                    data-n8n-readiness="tables"
                                />
                                <span className="font-medium text-zinc-100">Data tables</span>
                            </div>
                            <span className="text-xs uppercase tracking-wide text-zinc-400">
                                {readiness ?? (tablesReady ? 'ready' : 'unconfigured')}
                            </span>
                        </div>
                        <p className="mt-1 text-xs leading-5 text-zinc-400">
                            {readiness ? 'Configuration details are not available.' : tablesReady
                                ? 'Configured. Stored reads use the n8n Data Tables base URL and API key.'
                                : 'No Data Tables URL saved yet. Stored reads stay unavailable until one is set.'}
                        </p>
                    </div>
                </div>
                <div data-requires-write className="flex justify-end">
                    <button
                        type="button"
                        onClick={() => { void trigger(); }}
                        disabled={busy || savingConfig}
                        data-requires-write
                        data-n8n-trigger
                        className="app-primary-button app-touch-target shrink-0"
                    >
                        <RefreshIcon />
                        {triggering ? 'Recording snapshot…' : 'Run Sync Snapshot'}
                    </button>
                </div>
            </div>

            {notice && (
                <p role="status" data-n8n-notice className="rounded-lg border border-green-600/50 p-3 text-sm text-green-300">
                    {notice}
                </p>
            )}
            {statusError && (
                <div role="alert" data-n8n-error className="rounded-lg border border-red-500/40 p-3 text-sm text-red-400">
                    {statusError}
                    <button type="button" className="app-secondary-button app-touch-target ml-2" disabled={busy} onClick={() => { void loadStatus(); }}>Reload status</button>
                </div>
            )}

            {/* ------------------------------ configuration ----------------------------- */}
            <section className="app-panel p-5 sm:p-6 space-y-6">
                <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0">
                        <p className="text-xs font-semibold uppercase tracking-wide text-zinc-400">n8n integration</p>
                        <h2 className="mt-1 text-xl font-semibold text-white">Configuration</h2>
                        <p className="mt-1 text-sm leading-6 text-zinc-400">
                            Values saved in this plugin’s own settings store. Secrets never leave the server and are never
                            returned by the API.
                        </p>
                    </div>
                    <span className="text-xs uppercase tracking-wide text-zinc-400">Administrator only</span>
                </div>

                {configState === 'forbidden' ? (
                    <p
                        className="rounded-lg border border-zinc-800 bg-zinc-900/40 px-3 py-2 text-sm leading-5 text-zinc-400"
                        data-n8n-config-forbidden
                    >
                        Administrator access is required to read or change the n8n integration configuration.
                    </p>
                ) : configState === 'loading' ? (
                    <p role="status" className="text-sm leading-5 text-zinc-400" data-n8n-config-loading>Loading configuration…</p>
                ) : configState === 'error' ? (
                    <div className="flex flex-wrap items-center gap-2">
                        <p role="alert" data-n8n-config-error className="text-sm text-red-400">{configError}</p>
                        <button type="button" className="app-secondary-button app-touch-target" onClick={() => { void loadConfig(); }}>Retry</button>
                    </div>
                ) : (
                    <form data-requires-write className="space-y-4" onChange={() => { setConfigSaved(false); setConfigError(null); }} onSubmit={event => { event.preventDefault(); void saveConfig(); }}>
                        <div className="border-t border-zinc-800 pt-5">
                            <p className="text-xs font-semibold uppercase tracking-wide text-zinc-400">Refresh webhook</p>
                            <div className="mt-3 grid grid-cols-1 gap-4 sm:grid-cols-2">
                                <label className="flex flex-col gap-1.5">
                                    <span className="text-xs font-medium uppercase tracking-wide text-zinc-400">Refresh webhook URL</span>
                                    <input
                                        type="url"
                                        value={refreshUrl}
                                        onChange={event => setRefreshUrl(event.target.value.slice(0, MAX_URL_LENGTH))}
                                        maxLength={MAX_URL_LENGTH}
                                        placeholder="https://n8n.example.com/webhook/ticket-refresh"
                                        spellCheck={false}
                                        disabled={savingConfig}
                                        data-requires-write
                                        data-n8n-config-refresh-url
                                        className="app-control app-touch-target w-full px-3 py-2 font-mono text-xs"
                                    />
                                    <span className="text-xs leading-4 text-zinc-400">
                                        Leave empty to record snapshots without a configured n8n webhook.
                                    </span>
                                </label>

                                <label className="flex flex-col gap-1.5">
                                    <span className="text-xs font-medium uppercase tracking-wide text-zinc-400">Refresh webhook secret</span>
                                    <input
                                        type="password"
                                        value={refreshSecret}
                                        onChange={event => setRefreshSecret(event.target.value.slice(0, MAX_URL_LENGTH))}
                                        maxLength={MAX_URL_LENGTH}
                                        autoComplete="new-password"
                                        placeholder={config.hasRefreshSecret ? 'Stored — leave blank to keep' : 'Not set'}
                                        disabled={savingConfig}
                                        data-requires-write
                                        data-n8n-config-refresh-secret
                                        className="app-control app-touch-target w-full px-3 py-2 font-mono text-xs"
                                    />
                                    <span className="text-xs leading-4 text-zinc-400">
                                        {config.hasRefreshSecret ? 'A secret is stored. It is never returned by the API.' : 'No secret stored yet. It is never returned by the API.'}
                                    </span>
                                </label>
                            </div>
                        </div>

                        <div className="border-t border-zinc-800 pt-5">
                            <p className="text-xs font-semibold uppercase tracking-wide text-zinc-400">n8n data tables</p>
                            <div className="mt-3 grid grid-cols-1 gap-4 sm:grid-cols-2">
                                <label className="flex flex-col gap-1.5">
                                    <span className="text-xs font-medium uppercase tracking-wide text-zinc-400">n8n tables base URL</span>
                                    <input
                                        type="url"
                                        value={tablesBaseUrl}
                                        onChange={event => setTablesBaseUrl(event.target.value.slice(0, MAX_URL_LENGTH))}
                                        maxLength={MAX_URL_LENGTH}
                                        placeholder="https://n8n.example.com/api/v1"
                                        spellCheck={false}
                                        disabled={savingConfig}
                                        data-requires-write
                                        data-n8n-config-tables-url
                                        className="app-control app-touch-target w-full px-3 py-2 font-mono text-xs"
                                    />
                                    <span className="text-xs leading-4 text-zinc-400">
                                        Base URL used for n8n Data Tables reads.
                                    </span>
                                </label>

                                <label className="flex flex-col gap-1.5">
                                    <span className="text-xs font-medium uppercase tracking-wide text-zinc-400">n8n tables API key</span>
                                    <input
                                        type="password"
                                        value={tablesApiKey}
                                        onChange={event => setTablesApiKey(event.target.value.slice(0, MAX_URL_LENGTH))}
                                        maxLength={MAX_URL_LENGTH}
                                        autoComplete="new-password"
                                        placeholder={config.hasTablesApiKey ? 'Stored — leave blank to keep' : 'Not set'}
                                        disabled={savingConfig}
                                        data-requires-write
                                        data-n8n-config-tables-key
                                        className="app-control app-touch-target w-full px-3 py-2 font-mono text-xs"
                                    />
                                    <span className="text-xs leading-4 text-zinc-400">
                                        {config.hasTablesApiKey ? 'An API key is stored. It is never returned by the API.' : 'No API key stored yet. It is never returned by the API.'}
                                    </span>
                                </label>
                            </div>
                        </div>

                        <div className="flex flex-wrap items-center gap-2 border-t border-zinc-800 pt-5">
                            <button
                                type="submit"
                                disabled={savingConfig || triggering}
                                data-requires-write
                                data-n8n-config-save
                                className="app-primary-button app-touch-target"
                            >
                                {savingConfig ? 'Saving…' : 'Save configuration'}
                            </button>
                            <span aria-live="polite" className="text-sm">
                                {configSaved && (
                                    <span data-n8n-config-saved className="text-green-300">
                                        Saved. New values apply to the next request.
                                    </span>
                                )}
                                {configError && (
                                    <span role="alert" data-n8n-config-error className="text-red-400">
                                        {configError}
                                    </span>
                                )}
                            </span>
                        </div>
                    </form>
                )}
            </section>

            {/* --------------------------- runs and recent tickets --------------------------- */}
            <div className="grid grid-cols-1 gap-4 lg:grid-cols-5">
                <section className="app-panel flex flex-col gap-3 p-5 sm:p-6 lg:col-span-3">
                    <header className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                            <HistoryIcon />
                            <h3 className="text-base font-semibold text-zinc-100">Recent sync runs</h3>
                        </div>
                        <span className="text-xs text-zinc-400">{runs.length} recorded</span>
                    </header>

                    {loading ? (
                        <p role="status" className="text-xs leading-5 text-zinc-400" data-n8n-runs-loading>Loading runs…</p>
                    ) : statusError && runs.length === 0 ? null : runs.length === 0 ? (
                        <p className="app-empty-state p-4" data-n8n-runs-empty>
                            <span className="text-zinc-400">No sync runs yet.<span data-requires-write> Run a snapshot to record one.</span></span>
                        </p>
                    ) : (
                        <ul tabIndex={0} className="flex max-h-[32rem] flex-col overflow-y-auto pr-1 gap-2" data-n8n-runs>
                            {runs.map(run => (
                                <li key={run.id} data-n8n-run-id={run.id} className="app-panel-muted flex flex-col gap-1 p-4">
                                    <div className="flex flex-wrap items-center gap-2">
                                        <RunStatusPill status={run.status} />
                                        <span className="font-mono text-xs text-zinc-400" title={run.id}>{shortRunId(run.id)}</span>
                                        <span className="ml-auto text-xs text-zinc-400">{formatWhen(run.created_at)}</span>
                                    </div>
                                    <p className="text-sm leading-5 text-zinc-300">{run.summary || 'No summary recorded.'}</p>
                                    <p className="text-xs leading-4 text-zinc-400">
                                        {run.ticket_count} ticket{run.ticket_count === 1 ? '' : 's'} · by {run.triggered_by || 'unknown'}
                                    </p>
                                </li>
                            ))}
                        </ul>
                    )}
                </section>

                <section className="app-panel flex flex-col gap-3 p-5 sm:p-6 lg:col-span-2">
                    <header className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                            <TicketIcon />
                            <h3 className="text-base font-semibold text-zinc-100">Recent tickets</h3>
                        </div>
                        <span className="text-xs text-zinc-400">
                            {openTickets === null ? 'Quick status' : `${openTickets} open`}
                        </span>
                    </header>

                    {ticketError && (
                        <p role="alert" data-n8n-ticket-error className="rounded-lg border border-red-500/40 p-3 text-sm text-red-400">
                            {ticketError}
                        </p>
                    )}

                    {loading ? (
                        <p role="status" className="text-xs leading-5 text-zinc-400" data-n8n-tickets-loading>Loading tickets…</p>
                    ) : statusError && tickets.length === 0 ? null : tickets.length === 0 ? (
                        <p className="app-empty-state p-4" data-n8n-tickets-empty>
                            <span className="text-zinc-400">No recent tickets to show.</span>
                        </p>
                    ) : (
                        <ul tabIndex={0} className="flex max-h-[32rem] flex-col overflow-y-auto pr-1 gap-2" data-n8n-tickets>
                            {tickets.map(ticket => (
                                <li key={ticket.id} data-n8n-ticket-id={ticket.id} className="app-panel-muted flex flex-col gap-1.5 p-4">
                                    <div className="flex flex-wrap items-start justify-between gap-2">
                                        <div className="min-w-0">
                                            <p className="text-sm font-medium text-zinc-100" title={ticket.title}>
                                                {ticket.title}
                                            </p>
                                            <p className="mt-0.5 text-xs text-zinc-400">
                                                {ticket.ticketNumber ? `#${ticket.ticketNumber}` : shortRunId(ticket.id)}
                                                {ticket.priority ? ` · ${ticket.priority}` : ''}
                                                {ticket.updatedAt ? ` · ${formatWhen(ticket.updatedAt)}` : ''}
                                            </p>
                                        </div>
                                        <span className={`inline-flex shrink-0 items-center rounded-full border px-1.5 py-0.5 text-xs font-bold uppercase tracking-wide ${ticketStatusTone(ticket.status)}`}>
                                            {TICKET_STATUSES.find(entry => entry.id === ticket.status)?.label ?? ticket.status}
                                        </span>
                                    </div>
                                    <label data-requires-write className="flex items-center gap-2">
                                        <span className="sr-only">Status for {ticket.title}</span>
                                        <select
                                            value={ticket.status}
                                            onChange={event => {
                                                const next = asTicketStatus(event.target.value);
                                                if (next) void changeTicketStatus(ticket, next);
                                            }}
                                            disabled={busy}
                                            data-requires-write
                                            data-n8n-ticket-status-select={ticket.id}
                                            className="app-control app-touch-target w-full px-2 text-xs"
                                        >
                                            {TICKET_STATUSES.map(entry => (
                                                <option key={entry.id} value={entry.id}>{entry.label}</option>
                                            ))}
                                        </select>
                                    </label>
                                {pendingTicket === ticket.id && <p role="status" className="text-xs text-zinc-400">Updating status…</p>}
                                </li>
                            ))}
                        </ul>
                    )}

                    <p data-requires-write className="mt-auto text-xs leading-4 text-zinc-400">
                        Status changes are applied by the host and require the write permission.
                    </p>
                </section>
            </div>

            <p className="flex items-center gap-1.5 px-1 text-xs leading-4 text-zinc-400">
                <ClockIcon />
                Runs are recorded in this plugin’s own schema. n8n secrets stay write-only on the host.
            </p>
        </div>
    );
};

/* -------------------------------------------------------------------------- */
/* dashboardWidgets — compact summary card                                    */
/* -------------------------------------------------------------------------- */

export const N8nSyncSummaryWidget = ({ accountDisplayName }: WidgetProps) => {
    const [latest, setLatest] = useState<SyncRun | null>(null);
    const [runCount, setRunCount] = useState<number | null>(null);
    const [openTickets, setOpenTickets] = useState<number | null>(null);
    const [failed, setFailed] = useState(false);

    useEffect(() => {
        let cancelled = false;
        void call(`${DEFAULT_API_BASE}/status`)
            .then(body => {
                if (cancelled) return;
                const parsed = parseStatus(body);
                if (parsed.error) {
                    setFailed(true);
                    return;
                }
                setLatest(parsed.runs[0] ?? null);
                setRunCount(parsed.runs.length);
                setOpenTickets(parsed.openTickets);
            })
            .catch(() => { if (!cancelled) setFailed(true); });
        return () => { cancelled = true; };
    }, []);

    const who = typeof accountDisplayName === 'string' && accountDisplayName.trim().length > 0
        ? accountDisplayName.trim().slice(0, 80)
        : 'this workspace';

    return (
        <section style={{ overflowWrap: 'anywhere' }} className="app-panel flex h-full min-w-0 flex-col gap-2 p-4" data-plugin-extension="n8n-sync-summary">
            <header className="flex flex-col gap-0.5">
                <p className="text-xs font-semibold uppercase tracking-wide text-zinc-400">n8n Sync</p>
                <h3 className="text-base font-semibold">Ticket synchronization</h3>
            </header>

            {failed ? (
                <p role="alert" className="text-sm leading-5 text-zinc-400" data-n8n-summary-error>n8n sync status is unavailable right now.</p>
            ) : runCount === null ? (
                <p role="status" className="text-sm leading-5 text-zinc-400" data-n8n-summary-loading>Loading…</p>
            ) : latest ? (
                <>
                    <div className="flex flex-wrap items-center gap-2">
                        <RunStatusPill status={latest.status} />
                        <span className="text-xs text-zinc-400">{formatWhen(latest.created_at)}</span>
                    </div>
                    <p className="text-sm leading-5 text-zinc-400" data-n8n-summary-count={runCount}>
                        {latest.ticket_count === 1 ? '1 ticket' : `${latest.ticket_count} tickets`} in the latest snapshot
                        {openTickets === null ? '' : `, ${openTickets} open`} · {runCount === 1 ? '1 run recorded' : `${runCount} runs recorded`} for {who}.
                    </p>
                </>
            ) : (
                <p className="text-sm leading-5 text-zinc-400" data-n8n-summary-empty>
                    No n8n sync runs recorded yet for {who}.<span data-requires-write> Run the first snapshot from the console.</span>
                </p>
            )}

            <a
                href="/p/plugin.n8n-sync"
                className="mt-auto app-touch-target inline-flex items-center gap-1 text-sm font-medium text-blue-600 underline-offset-2 hover:underline dark:text-blue-400"
            >
                Open n8n sync
                <ArrowUpRightIcon />
            </a>
        </section>
    );
};

/* -------------------------------------------------------------------------- */
/* Runtime bundle export                                                      */
/* -------------------------------------------------------------------------- */

/**
 * The documented runtime bundle shape: `export default { extensions: { <kind>: [{ id, component }] } }`. Ids match
 * `sidecar.plugin.json` (`pages[].id`, `extensions.dashboardWidgets[].id`); the host resolves the component for the
 * matched id and mounts it inside its own error boundary. `nav` stays declarative in the manifest.
 */
export const extensions = {
    pages: [{ id: 'n8n-sync-home', component: N8nSyncPage }],
    dashboardWidgets: [{ id: 'n8n-sync-summary', component: N8nSyncSummaryWidget }],
};

export default { extensions };
