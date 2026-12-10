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
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" className={iconClass} aria-hidden="true">
        <path d="M21 12a9 9 0 1 1-3.1-6.7" />
        <path d="M21 4v5h-5" />
    </svg>
);

const ClockIcon = () => (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" className={iconClass} aria-hidden="true">
        <circle cx="12" cy="12" r="9" />
        <path d="M12 7v5l3 2" />
    </svg>
);

const TicketIcon = () => (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" className={iconClass} aria-hidden="true">
        <path d="M4 8a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v1a2 2 0 0 0 0 6v1a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-1a2 2 0 0 0 0-6V8Z" />
        <path d="M12 6v12" strokeDasharray="2 3" />
    </svg>
);

const HistoryIcon = () => (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" className={iconClass} aria-hidden="true">
        <path d="M3 12a9 9 0 1 0 9-9 9.2 9.2 0 0 0-6.4 2.6L3 8" />
        <path d="M3 3v5h5" />
        <path d="M12 8v4l3 2" />
    </svg>
);

const ShieldIcon = () => (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" className={iconClass} aria-hidden="true">
        <path d="M12 3l7 3v6c0 4.2-2.9 7.6-7 9-4.1-1.4-7-4.8-7-9V6l7-3Z" />
        <path d="M9.5 12l1.8 1.8L15 10" />
    </svg>
);

const ArrowUpRightIcon = () => (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" className={iconClass} aria-hidden="true">
        <path d="M7 17 17 7" />
        <path d="M8 7h9v9" />
    </svg>
);

/* -------------------------------------------------------------------------- */
/* Shared presentation                                                        */
/* -------------------------------------------------------------------------- */

const runStatusTone = (status: string): string => {
    if (status === 'completed') {
        return 'border-emerald-300/70 bg-emerald-50 text-emerald-800 dark:border-emerald-800 dark:bg-emerald-950 dark:text-emerald-300';
    }
    if (status === 'unconfigured') {
        return 'border-amber-300/70 bg-amber-50 text-amber-800 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-300';
    }
    if (status === 'failed') {
        return 'border-red-500/30 bg-red-500/10 text-red-700 dark:text-red-300';
    }
    return 'border-zinc-300 bg-zinc-100 text-zinc-700 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-300';
};

const ticketStatusTone = (status: TicketStatus): string => {
    if (status === 'done') {
        return 'border-emerald-300/70 bg-emerald-50 text-emerald-800 dark:border-emerald-800 dark:bg-emerald-950 dark:text-emerald-300';
    }
    if (status === 'in_progress') {
        return 'border-blue-500/30 bg-blue-500/10 text-blue-700 dark:text-blue-300';
    }
    if (status === 'waiting') {
        return 'border-amber-300/70 bg-amber-50 text-amber-800 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-300';
    }
    return 'border-zinc-300 bg-zinc-100 text-zinc-700 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-300';
};

const RunStatusPill = ({ status }: { status: string }) => (
    <span
        data-n8n-run-status={status}
        className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium ${runStatusTone(status)}`}
    >
        {status}
    </span>
);

const Stat = ({ label, value, hint }: { label: string; value: string; hint?: string }) => (
    <div className="app-panel-muted flex flex-col gap-1 p-3">
        <p className="text-[11px] font-medium uppercase tracking-wide text-zinc-500">{label}</p>
        <p className="text-base font-semibold text-zinc-900 dark:text-zinc-100">{value}</p>
        {hint && <p className="text-[11px] leading-4 text-zinc-500">{hint}</p>}
    </div>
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

    const latestRun = runs.length > 0 ? runs[0]! : null;

    const loadStatus = useCallback(async () => {
        setStatusError(null);
        try {
            const parsed = parseStatus(await call(`${base}/status`));
            setRuns(parsed.runs);
            setTickets(parsed.tickets);
            setOpenTickets(parsed.openTickets);
            setStatusError(errorCopy(parsed.error));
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
            setConfigSaved(true);
        } catch {
            setConfigError(ERROR_COPY.unavailable!);
        } finally {
            setSavingConfig(false);
        }
    };

    const changeTicketStatus = async (ticket: Ticket, status: TicketStatus) => {
        if (status === ticket.status) return;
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
        <section
            className="flex flex-col gap-4"
            data-plugin-extension="n8n-sync-home"
            data-n8n-subpath={subpathLabel}
        >
            <div className="app-panel flex flex-col gap-4 p-4 sm:p-5">
                <header className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                    <div className="flex min-w-0 flex-col gap-1">
                        <p className="app-eyebrow">Integrations</p>
                        <h2 className="app-title">n8n Ticket Sync</h2>
                        <p className="app-subtitle">
                            Record ticket snapshots for n8n, review the run history and keep the n8n integration
                            configuration in one place. Ticket status writes go through the host — this plugin never
                            writes a ticket row itself.
                        </p>
                    </div>
                    <button
                        type="button"
                        onClick={() => { void trigger(); }}
                        disabled={triggering}
                        data-n8n-trigger
                        className="app-primary-button shrink-0 text-xs"
                    >
                        <RefreshIcon />
                        {triggering ? 'Recording snapshot…' : 'Run Sync Snapshot'}
                    </button>
                </header>

                <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                    <Stat
                        label="Latest run"
                        value={loading ? 'Loading…' : latestRun ? latestRun.status : 'No runs yet'}
                        hint={latestRun ? formatWhen(latestRun.created_at) : 'Trigger the first snapshot above.'}
                    />
                    <Stat
                        label="Open tickets"
                        value={openTickets === null ? 'Unavailable' : String(openTickets)}
                        hint={openTickets === null ? 'Ticket data could not be read.' : 'Tickets not marked done (first 50).'}
                    />
                    <Stat
                        label="Runs recorded"
                        value={loading ? '…' : String(runs.length)}
                        hint="Most recent 25 runs are listed below."
                    />
                </div>

                {notice && (
                    <p role="status" data-n8n-notice className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-2 text-xs leading-5 text-emerald-800 dark:text-emerald-300">
                        {notice}
                    </p>
                )}
                {statusError && (
                    <p role="alert" data-n8n-error className="rounded-lg border border-red-500/30 bg-red-500/10 px-2.5 py-2 text-xs leading-5 text-red-700 dark:text-red-300">
                        {statusError}
                    </p>
                )}
            </div>

            <div className="grid grid-cols-1 gap-4 lg:grid-cols-5">
                <div className="app-panel flex flex-col gap-3 p-4 sm:p-5 lg:col-span-3">
                    <header className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                            <HistoryIcon />
                            <h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">Recent sync runs</h3>
                        </div>
                        <span className="text-[11px] text-zinc-500">{runs.length} recorded</span>
                    </header>

                    {loading ? (
                        <p className="text-xs leading-5 text-zinc-500" data-n8n-runs-loading>Loading runs…</p>
                    ) : runs.length === 0 ? (
                        <p className="text-xs leading-5 text-zinc-500" data-n8n-runs-empty>
                            No sync runs yet. Use <span className="font-medium">Run Sync Snapshot</span> to record one.
                        </p>
                    ) : (
                        <div className="-mx-1 overflow-x-auto px-1">
                            <table className="w-full min-w-[520px] border-collapse text-left text-xs" data-n8n-runs>
                                <thead>
                                    <tr className="text-[11px] uppercase tracking-wide text-zinc-500">
                                        <th scope="col" className="border-b border-zinc-200 py-1.5 pr-3 font-medium dark:border-zinc-800">Run</th>
                                        <th scope="col" className="border-b border-zinc-200 py-1.5 pr-3 font-medium dark:border-zinc-800">Status</th>
                                        <th scope="col" className="border-b border-zinc-200 py-1.5 pr-3 font-medium dark:border-zinc-800">Tickets</th>
                                        <th scope="col" className="border-b border-zinc-200 py-1.5 pr-3 font-medium dark:border-zinc-800">Summary</th>
                                        <th scope="col" className="border-b border-zinc-200 py-1.5 font-medium dark:border-zinc-800">When</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {runs.map(run => (
                                        <tr key={run.id} data-n8n-run-id={run.id} className="align-top">
                                            <td className="border-b border-zinc-100 py-2 pr-3 dark:border-zinc-900">
                                                <span className="font-mono text-[11px] text-zinc-700 dark:text-zinc-300" title={run.id}>
                                                    {shortRunId(run.id)}
                                                </span>
                                                <p className="mt-0.5 text-[11px] text-zinc-500">by {run.triggered_by || 'unknown'}</p>
                                            </td>
                                            <td className="border-b border-zinc-100 py-2 pr-3 dark:border-zinc-900">
                                                <RunStatusPill status={run.status} />
                                            </td>
                                            <td className="border-b border-zinc-100 py-2 pr-3 tabular-nums dark:border-zinc-900">{run.ticket_count}</td>
                                            <td className="max-w-[280px] border-b border-zinc-100 py-2 pr-3 text-zinc-600 dark:border-zinc-900 dark:text-zinc-400">
                                                {run.summary || '—'}
                                            </td>
                                            <td className="whitespace-nowrap border-b border-zinc-100 py-2 text-zinc-600 dark:border-zinc-900 dark:text-zinc-400">
                                                {formatWhen(run.created_at)}
                                            </td>
                                        </tr>
                                    ))}
                                </tbody>
                            </table>
                        </div>
                    )}
                </div>

                <div className="app-panel flex flex-col gap-3 p-4 sm:p-5 lg:col-span-2">
                    <header className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                            <TicketIcon />
                            <h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">Recent tickets</h3>
                        </div>
                        <span className="text-[11px] text-zinc-500">Quick status</span>
                    </header>

                    {ticketError && (
                        <p role="alert" data-n8n-ticket-error className="rounded-lg border border-red-500/30 bg-red-500/10 px-2.5 py-2 text-xs leading-5 text-red-700 dark:text-red-300">
                            {ticketError}
                        </p>
                    )}

                    {loading ? (
                        <p className="text-xs leading-5 text-zinc-500" data-n8n-tickets-loading>Loading tickets…</p>
                    ) : tickets.length === 0 ? (
                        <p className="text-xs leading-5 text-zinc-500" data-n8n-tickets-empty>
                            No recent tickets to show.
                        </p>
                    ) : (
                        <ul className="flex flex-col gap-2" data-n8n-tickets>
                            {tickets.map(ticket => (
                                <li
                                    key={ticket.id}
                                    data-n8n-ticket-id={ticket.id}
                                    className="flex flex-col gap-1.5 border-b border-zinc-100 pb-2 last:border-b-0 last:pb-0 dark:border-zinc-900"
                                >
                                    <div className="flex items-start justify-between gap-2">
                                        <div className="min-w-0">
                                            <p className="truncate text-xs font-medium text-zinc-900 dark:text-zinc-100" title={ticket.title}>
                                                {ticket.title}
                                            </p>
                                            <p className="mt-0.5 text-[11px] text-zinc-500">
                                                {ticket.ticketNumber ? `#${ticket.ticketNumber}` : shortRunId(ticket.id)}
                                                {ticket.priority ? ` · ${ticket.priority}` : ''}
                                                {ticket.updatedAt ? ` · ${formatWhen(ticket.updatedAt)}` : ''}
                                            </p>
                                        </div>
                                        <span className={`inline-flex shrink-0 items-center rounded-full border px-1.5 py-0.5 text-[10px] font-medium ${ticketStatusTone(ticket.status)}`}>
                                            {TICKET_STATUSES.find(entry => entry.id === ticket.status)?.label ?? ticket.status}
                                        </span>
                                    </div>
                                    <label className="flex items-center gap-2">
                                        <span className="sr-only">Status for {ticket.title}</span>
                                        <select
                                            value={ticket.status}
                                            onChange={event => {
                                                const next = asTicketStatus(event.target.value);
                                                if (next) void changeTicketStatus(ticket, next);
                                            }}
                                            disabled={pendingTicket === ticket.id}
                                            data-n8n-ticket-status-select={ticket.id}
                                            className="app-control h-7 w-full px-2 text-[11px]"
                                        >
                                            {TICKET_STATUSES.map(entry => (
                                                <option key={entry.id} value={entry.id}>{entry.label}</option>
                                            ))}
                                        </select>
                                    </label>
                                </li>
                            ))}
                        </ul>
                    )}

                    <p className="mt-auto text-[11px] leading-4 text-zinc-500">
                        Status changes are applied by the host and require the write permission.
                    </p>
                </div>
            </div>

            <div className="app-panel flex flex-col gap-3 p-4 sm:p-5">
                <header className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                        <ShieldIcon />
                        <h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">n8n configuration</h3>
                    </div>
                    <span className="text-[11px] text-zinc-500">Administrator only</span>
                </header>

                {configState === 'forbidden' ? (
                    <p className="rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-2 text-xs leading-5 text-zinc-600 dark:border-zinc-800 dark:bg-zinc-900 dark:text-zinc-400" data-n8n-config-forbidden>
                        Administrator access is required to read or change the n8n integration configuration.
                    </p>
                ) : configState === 'loading' ? (
                    <p className="text-xs leading-5 text-zinc-500" data-n8n-config-loading>Loading configuration…</p>
                ) : (
                    <>
                        {configError && (
                            <p role="alert" data-n8n-config-error className="rounded-lg border border-red-500/30 bg-red-500/10 px-2.5 py-2 text-xs leading-5 text-red-700 dark:text-red-300">
                                {configError}
                            </p>
                        )}
                        {configSaved && (
                            <p role="status" data-n8n-config-saved className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-2 text-xs leading-5 text-emerald-800 dark:text-emerald-300">
                                Configuration saved. Empty secret fields keep the stored values.
                            </p>
                        )}

                        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                            <label className="flex flex-col gap-1">
                                <span className="text-[11px] font-medium uppercase tracking-wide text-zinc-500">Refresh webhook URL</span>
                                <input
                                    value={refreshUrl}
                                    onChange={event => setRefreshUrl(event.target.value.slice(0, MAX_URL_LENGTH))}
                                    maxLength={MAX_URL_LENGTH}
                                    placeholder="https://n8n.example.com/webhook/ticket-refresh"
                                    spellCheck={false}
                                    disabled={savingConfig}
                                    data-n8n-config-refresh-url
                                    className="app-control h-9 w-full px-3 text-xs"
                                />
                                <span className="text-[11px] leading-4 text-zinc-500">
                                    Leave empty to record snapshots without a configured n8n webhook.
                                </span>
                            </label>

                            <label className="flex flex-col gap-1">
                                <span className="text-[11px] font-medium uppercase tracking-wide text-zinc-500">Refresh webhook secret</span>
                                <input
                                    type="password"
                                    value={refreshSecret}
                                    onChange={event => setRefreshSecret(event.target.value.slice(0, MAX_URL_LENGTH))}
                                    maxLength={MAX_URL_LENGTH}
                                    autoComplete="new-password"
                                    placeholder={config.hasRefreshSecret ? 'Stored — leave blank to keep' : 'Not set'}
                                    disabled={savingConfig}
                                    data-n8n-config-refresh-secret
                                    className="app-control h-9 w-full px-3 text-xs"
                                />
                                <span className="text-[11px] leading-4 text-zinc-500">
                                    {config.hasRefreshSecret ? 'A secret is stored. It is never returned by the API.' : 'No secret stored yet. It is never returned by the API.'}
                                </span>
                            </label>

                            <label className="flex flex-col gap-1">
                                <span className="text-[11px] font-medium uppercase tracking-wide text-zinc-500">n8n tables base URL</span>
                                <input
                                    value={tablesBaseUrl}
                                    onChange={event => setTablesBaseUrl(event.target.value.slice(0, MAX_URL_LENGTH))}
                                    maxLength={MAX_URL_LENGTH}
                                    placeholder="https://n8n.example.com/api/v1"
                                    spellCheck={false}
                                    disabled={savingConfig}
                                    data-n8n-config-tables-url
                                    className="app-control h-9 w-full px-3 text-xs"
                                />
                                <span className="text-[11px] leading-4 text-zinc-500">
                                    Base URL used for n8n Data Tables reads.
                                </span>
                            </label>

                            <label className="flex flex-col gap-1">
                                <span className="text-[11px] font-medium uppercase tracking-wide text-zinc-500">n8n tables API key</span>
                                <input
                                    type="password"
                                    value={tablesApiKey}
                                    onChange={event => setTablesApiKey(event.target.value.slice(0, MAX_URL_LENGTH))}
                                    maxLength={MAX_URL_LENGTH}
                                    autoComplete="new-password"
                                    placeholder={config.hasTablesApiKey ? 'Stored — leave blank to keep' : 'Not set'}
                                    disabled={savingConfig}
                                    data-n8n-config-tables-key
                                    className="app-control h-9 w-full px-3 text-xs"
                                />
                                <span className="text-[11px] leading-4 text-zinc-500">
                                    {config.hasTablesApiKey ? 'An API key is stored. It is never returned by the API.' : 'No API key stored yet. It is never returned by the API.'}
                                </span>
                            </label>
                        </div>

                        <div className="flex flex-wrap items-center justify-between gap-2">
                            <p className="text-[11px] leading-4 text-zinc-500">
                                Saved in this plugin’s own settings store. Secrets never leave the server.
                            </p>
                            <button
                                type="button"
                                onClick={() => { void saveConfig(); }}
                                disabled={savingConfig}
                                data-n8n-config-save
                                className="app-primary-button text-xs"
                            >
                                {savingConfig ? 'Saving…' : 'Save configuration'}
                            </button>
                        </div>
                    </>
                )}
            </div>

            <p className="flex items-center gap-1.5 px-1 text-[11px] leading-4 text-zinc-500">
                <ClockIcon />
                Runs are recorded in this plugin’s own schema. n8n secrets stay write-only on the host.
            </p>
        </section>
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
        <section className="app-panel flex h-full flex-col gap-2 p-4" data-plugin-extension="n8n-sync-summary">
            <header className="flex flex-col gap-0.5">
                <p className="app-eyebrow">n8n Sync</p>
                <h3 className="app-title">Ticket synchronization</h3>
            </header>

            {failed ? (
                <p className="app-subtitle" data-n8n-summary-error>n8n sync status is unavailable right now.</p>
            ) : runCount === null ? (
                <p className="app-subtitle" data-n8n-summary-loading>Loading…</p>
            ) : latest ? (
                <>
                    <div className="flex flex-wrap items-center gap-2">
                        <RunStatusPill status={latest.status} />
                        <span className="text-[11px] text-zinc-500">{formatWhen(latest.created_at)}</span>
                    </div>
                    <p className="app-subtitle" data-n8n-summary-count={runCount}>
                        {latest.ticket_count === 1 ? '1 ticket' : `${latest.ticket_count} tickets`} in the latest snapshot
                        {openTickets === null ? '' : `, ${openTickets} open`} · {runCount === 1 ? '1 run recorded' : `${runCount} runs recorded`} for {who}.
                    </p>
                </>
            ) : (
                <p className="app-subtitle" data-n8n-summary-empty>
                    No n8n sync runs recorded yet for {who}. Run the first snapshot from the console.
                </p>
            )}

            <a
                href="/p/plugin.n8n-sync"
                className="mt-auto inline-flex items-center gap-1 text-xs font-medium text-blue-600 underline-offset-2 hover:underline dark:text-blue-400"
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
