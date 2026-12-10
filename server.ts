/**
 * "n8n Ticket Sync" (`plugin.n8n-sync`), SERVER-ONLY HALF (`server.ts`).
 *
 * A standalone SDK 1.1 runtime plugin. This file is bundled to `dist/server.mjs` at install time and imported ONLY by the
 * host's runtime server loader, and only while the plugin's persisted lifecycle row is `enabled`. It runs in the Sidecar
 * process with the application's own privileges — it is trusted code, not a sandbox.
 *
 * What the host gives this file:
 *  - `ctx.db.query(text, params)` — parameterized SQL against THIS plugin's private schema, with `search_path` set to
 *    `plg_<slug>_<hash>`, so migrations and queries use UNQUALIFIED table names (`n8n_sync_runs`). Writes are denied while
 *    the plugin is disabled, and a statement must contain exactly one SQL statement.
 *  - `ctx.host.tickets.list({ limit })` — read-only ticket projection; `ctx.host.tickets.updateStatus(id, status)` — the
 *    host-owned ticket status write (the host enforces `write` and stamps `updatedAt`/`closedAt`).
 *  - `ctx.host.settings.getIntegration('n8n')` / `saveIntegration('n8n', patch)` — administrator-only n8n configuration
 *    bridge. Secrets are NEVER returned: the host answers with `hasRefreshSecret` / `hasTablesApiKey` booleans instead.
 *  - `ctx.actor` (host-established), `ctx.params`, `ctx.query`, `ctx.body`, `ctx.method`, `ctx.path`.
 *
 * The import rules of the runtime server bundler are strict on purpose: only RELATIVE files and `zod` may be imported.
 * No `node:*`, no npm packages, no dynamic `import()`, no `require`.
 *
 * Nothing here echoes raw error text, row dumps or secrets: failures return a fixed `{ error: '<code>' }`.
 */
import { z } from 'zod';

/* -------------------------------------------------------------------------- */
/* Host-provided context (documented shape, narrowed defensively)             */
/* -------------------------------------------------------------------------- */

type SqlRow = Record<string, unknown>;

type SqlDatabase = {
    query<Row extends SqlRow = SqlRow>(text: string, params?: readonly unknown[]): Promise<Row[]>;
};

/** The host-established actor: `{ userId, securityLevel, displayName }`. */
type Actor = { userId?: string; id?: string; displayName?: string; securityLevel?: string } | null | undefined;

type TicketStatus = 'new' | 'in_progress' | 'waiting' | 'done';

type HostTicket = {
    id?: string;
    ticketNumber?: string;
    title?: string;
    status?: string;
    priority?: string;
    updatedAt?: string | Date;
};

type PluginHost = {
    tickets?: {
        list(options?: { limit?: number; offset?: number; status?: TicketStatus }): Promise<HostTicket[]>;
        updateStatus(id: string, status: TicketStatus): Promise<HostTicket | null>;
    };
    settings?: {
        getIntegration(kind: 'n8n'): Promise<Record<string, unknown>>;
        saveIntegration(kind: 'n8n', patch: Record<string, unknown>): Promise<unknown>;
    };
};

type RouteContext = {
    readonly pluginId?: string;
    readonly method?: string;
    readonly path?: string;
    readonly params?: Record<string, string | undefined>;
    readonly query?: Record<string, string | undefined>;
    readonly body?: unknown;
    readonly actor?: Actor;
    readonly db?: SqlDatabase;
    readonly host?: PluginHost;
};

/** A handler may answer with plain JSON (200) or with `{ status, body }`. */
const ok = (body: unknown, status = 200) => ({ status, body });
const fail = (status: number, code: string) => ({ status, body: { error: code } });

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

/** `ctx` is typed `unknown` by the host, so every field is narrowed instead of assumed. */
const asContext = (value: unknown): RouteContext => (isRecord(value) ? (value as RouteContext) : {});

const uuid = (value: unknown): value is string =>
    typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);

/** The acting user as the host established it (never from request input). */
const actorLabel = (actor: Actor): string => {
    const name = typeof actor?.displayName === 'string' ? actor.displayName.trim().slice(0, 80) : '';
    if (name) return name;
    const id = actor?.userId ?? actor?.id;
    return typeof id === 'string' && id.length > 0 ? id.slice(0, 64) : 'unknown';
};

/** Host API errors carry an operator-facing `.code`; only the code is used, never the message. */
const errorCode = (error: unknown): string =>
    isRecord(error) && typeof error.code === 'string' ? error.code : '';

/** A host refusal (`forbidden`) is a 403; every other host failure degrades to `503 unavailable`. */
const hostFailure = (error: unknown) =>
    (errorCode(error) === 'forbidden' ? fail(403, 'forbidden') : fail(503, 'unavailable'));

/* -------------------------------------------------------------------------- */
/* Shapes                                                                    */
/* -------------------------------------------------------------------------- */

const TICKET_STATUSES = ['new', 'in_progress', 'waiting', 'done'] as const;

const asTicketStatus = (value: unknown): TicketStatus | null =>
    typeof value === 'string' && (TICKET_STATUSES as readonly string[]).includes(value) ? (value as TicketStatus) : null;

const MAX_RUNS = 25;
/** The status route snapshots at most 50 tickets: enough to count open ones without a second host query. */
const OPEN_TICKET_SAMPLE = 50;
/** The page's quick-status panel shows a bounded slice of that same snapshot. */
const RECENT_TICKET_SAMPLE = 10;
const SNAPSHOT_LIMIT = 200;

const RUN_COLUMNS = `id, triggered_by, status, summary, ticket_count,
    to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at`;

const iso = (value: unknown): string => {
    if (value instanceof Date) return value.toISOString();
    return typeof value === 'string' ? value.slice(0, 40) : '';
};

type TicketSummary = {
    id: string;
    ticketNumber: string;
    title: string;
    status: TicketStatus;
    priority: string;
    updatedAt: string;
};

/** One bounded, non-secret ticket projection: no requester name, no contact id, no description. */
const ticketProjection = (value: unknown): TicketSummary | null => {
    if (!isRecord(value) || typeof value.id !== 'string' || !uuid(value.id)) return null;
    return {
        id: value.id,
        ticketNumber: typeof value.ticketNumber === 'string' ? value.ticketNumber.slice(0, 64) : '',
        title: typeof value.title === 'string' ? value.title.slice(0, 160) : '',
        status: asTicketStatus(value.status) ?? 'new',
        priority: typeof value.priority === 'string' ? value.priority.slice(0, 32) : '',
        updatedAt: iso(value.updatedAt),
    };
};

/* -------------------------------------------------------------------------- */
/* n8n integration configuration (secrets stay write-only on the host)        */
/* -------------------------------------------------------------------------- */

type N8nConfig = {
    refreshUrl: string;
    hasRefreshSecret: boolean;
    tablesBaseUrl: string;
    hasTablesApiKey: boolean;
};

const normalizeConfig = (value: unknown): N8nConfig => {
    const record = isRecord(value) ? value : {};
    return {
        refreshUrl: typeof record.refreshUrl === 'string' ? record.refreshUrl.slice(0, 512) : '',
        hasRefreshSecret: record.hasRefreshSecret === true,
        tablesBaseUrl: typeof record.tablesBaseUrl === 'string' ? record.tablesBaseUrl.slice(0, 512) : '',
        hasTablesApiKey: record.hasTablesApiKey === true,
    };
};

/** An empty string clears a URL; anything else must be http(s). Secrets are write-only and may stay empty (= keep). */
const urlField = z.string().trim().max(512)
    .refine(value => value === '' || /^https?:\/\/\S+$/i.test(value), 'Expected an http(s) URL.');
const secretField = z.string().max(512);

const configSchema = z.object({
    refreshUrl: urlField.optional(),
    refreshSecret: secretField.optional(),
    tablesBaseUrl: urlField.optional(),
    tablesApiKey: secretField.optional(),
}).strict();

const statusSchema = z.object({ status: z.enum(TICKET_STATUSES) }).strict();

/**
 * Run id: a sortable, non-secret correlation key. Deliberately NOT a token and never used for authorisation.
 * `crypto` is not imported because the runtime server bundle imports only `zod`.
 */
const runId = (): string => {
    const stamp = Date.now().toString(36);
    let random = '';
    for (let index = 0; index < 8; index += 1) random += Math.floor(Math.random() * 36).toString(36);
    return `run_${stamp}${random}`;
};

/* -------------------------------------------------------------------------- */
/* Host bridges                                                               */
/* -------------------------------------------------------------------------- */

/** At most `limit` tickets from the host, or `null` when the host bridge is unavailable/refuses. */
const listTickets = async (ctx: RouteContext, limit: number): Promise<HostTicket[] | null> => {
    const tickets = ctx.host?.tickets;
    if (!tickets || typeof tickets.list !== 'function') return null;
    try {
        const rows = await tickets.list({ limit });
        return Array.isArray(rows) ? rows : null;
    } catch {
        return null;
    }
};

/* -------------------------------------------------------------------------- */
/* Routes (ids match `apiRoutes[].id` in sidecar.plugin.json, exactly)        */
/* -------------------------------------------------------------------------- */

/** GET status — recent sync runs, the open-ticket count and a bounded recent-ticket projection (read-only). */
const getStatus = async (raw: unknown) => {
    const ctx = asContext(raw);
    const database = ctx.db;
    if (!database) return fail(503, 'unavailable');

    let runs: SqlRow[];
    try {
        runs = await database.query(`SELECT ${RUN_COLUMNS} FROM n8n_sync_runs ORDER BY created_at DESC LIMIT ${MAX_RUNS}`);
    } catch {
        return fail(503, 'unavailable');
    }

    // The host bridge degrades independently: a run history is still useful when tickets are unreadable.
    const snapshot = await listTickets(ctx, OPEN_TICKET_SAMPLE);
    const openTickets = snapshot ? snapshot.filter(ticket => ticket.status !== 'done').length : null;
    const tickets = snapshot
        ? snapshot.map(ticketProjection).filter((ticket): ticket is TicketSummary => ticket !== null)
            .slice(0, RECENT_TICKET_SAMPLE)
        : [];

    return ok({ runs, openTickets, tickets, hostAvailable: snapshot !== null });
};

/**
 * POST runs/trigger — snapshot the current tickets into `n8n_sync_runs`.
 *
 * This records what Sidecar would hand to n8n (a bounded snapshot of the live ticket list) together with whether the n8n
 * refresh webhook is configured. It never calls n8n from here and never writes to a host ticket.
 */
const triggerRun = async (raw: unknown) => {
    const ctx = asContext(raw);
    const database = ctx.db;
    const settings = ctx.host?.settings;
    if (!database) return fail(503, 'unavailable');
    if (!settings) return fail(503, 'unavailable');

    let config: N8nConfig;
    try {
        config = normalizeConfig(await settings.getIntegration('n8n'));
    } catch (error) {
        return hostFailure(error);
    }

    let tickets: HostTicket[];
    try {
        const rows = await ctx.host?.tickets?.list({ limit: SNAPSHOT_LIMIT });
        tickets = Array.isArray(rows) ? rows : [];
    } catch (error) {
        return hostFailure(error);
    }

    const open = tickets.filter(ticket => ticket.status !== 'done').length;
    const status = config.refreshUrl ? 'completed' : 'unconfigured';
    const summary = config.refreshUrl
        ? `Snapshot of ${tickets.length} ticket(s), ${open} open; n8n refresh webhook configured.`
        : `Snapshot of ${tickets.length} ticket(s), ${open} open; no n8n refresh webhook configured.`;

    try {
        const rows = await database.query(
            `INSERT INTO n8n_sync_runs (id, triggered_by, status, summary, ticket_count)
             VALUES ($1, $2, $3, $4, $5)
             RETURNING ${RUN_COLUMNS}`,
            [runId(), actorLabel(ctx.actor), status, summary, tickets.length],
        );
        return ok({ run: rows[0] ?? null }, 201);
    } catch {
        return fail(503, 'unavailable');
    }
};

/** GET config — the administrator's n8n configuration. Secrets are reported as `has*` booleans only. */
const getConfig = async (raw: unknown) => {
    const ctx = asContext(raw);
    const settings = ctx.host?.settings;
    if (!settings) return fail(503, 'unavailable');
    try {
        return ok({ config: normalizeConfig(await settings.getIntegration('n8n')) });
    } catch (error) {
        return hostFailure(error);
    }
};

/** PUT config — patch the n8n configuration; an empty secret keeps the stored one (write-only secrets). */
const saveConfig = async (raw: unknown) => {
    const ctx = asContext(raw);
    const settings = ctx.host?.settings;
    if (!settings) return fail(503, 'unavailable');

    const parsed = configSchema.safeParse(ctx.body);
    if (!parsed.success) return fail(400, 'invalid_request');
    const patch: Record<string, unknown> = {};
    if (parsed.data.refreshUrl !== undefined) patch.refreshUrl = parsed.data.refreshUrl;
    if (parsed.data.refreshSecret !== undefined) patch.refreshSecret = parsed.data.refreshSecret;
    if (parsed.data.tablesBaseUrl !== undefined) patch.tablesBaseUrl = parsed.data.tablesBaseUrl;
    if (parsed.data.tablesApiKey !== undefined) patch.tablesApiKey = parsed.data.tablesApiKey;
    if (Object.keys(patch).length === 0) return fail(400, 'invalid_request');

    try {
        await settings.saveIntegration('n8n', patch);
        return ok({ config: normalizeConfig(await settings.getIntegration('n8n')) });
    } catch (error) {
        return hostFailure(error);
    }
};

/** POST tickets/:id/status — set one ticket's status through the host API (the host enforces `write`). */
const updateTicketStatus = async (raw: unknown) => {
    const ctx = asContext(raw);
    const id = ctx.params?.id;
    if (!uuid(id)) return fail(400, 'invalid_request');

    const parsed = statusSchema.safeParse(ctx.body);
    if (!parsed.success) return fail(400, 'invalid_request');

    const tickets = ctx.host?.tickets;
    if (!tickets || typeof tickets.updateStatus !== 'function') return fail(503, 'unavailable');

    try {
        const ticket = await tickets.updateStatus(id, parsed.data.status);
        return ticket ? ok({ ticket }) : fail(404, 'not_found');
    } catch (error) {
        return hostFailure(error);
    }
};

/* -------------------------------------------------------------------------- */
/* AI context provider                                                        */
/* -------------------------------------------------------------------------- */

const n8nSyncContextProvider = {
    id: 'n8n-sync-context',
    label: 'n8n Ticket Sync',
    scope: 'custom' as const,
    description: 'Latest n8n ticket sync run status and timestamp, plus the total number of recorded runs.',
    /** Validated by the host BEFORE `read` runs; this provider takes no input. */
    inputSchema: z.object({}).strict(),
    /**
     * Bounded, non-secret projection: the last run's status/timestamp and a run count. Never the run summary text, the
     * actor names or any n8n configuration value.
     */
    async read(actor: Actor, _input: unknown, ctx?: RouteContext) {
        const id = actor?.userId ?? actor?.id;
        if (typeof id !== 'string' || id.length === 0) {
            return { data: { available: false, reason: 'unauthenticated' } };
        }
        const database = ctx?.db;
        if (!database) return { data: { available: false, reason: 'unavailable' } };
        try {
            const latest = await database.query(
                `SELECT status, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at
                   FROM n8n_sync_runs ORDER BY created_at DESC LIMIT 1`,
            );
            const counted = await database.query('SELECT count(*)::int AS total FROM n8n_sync_runs');
            return {
                data: {
                    available: true,
                    lastRunStatus: latest[0] ? String(latest[0].status ?? '').slice(0, 40) : null,
                    lastRunAt: latest[0] ? String(latest[0].created_at ?? '').slice(0, 40) : null,
                    totalRuns: Number(counted[0]?.total ?? 0),
                },
                sources: [{ type: 'plugin', label: 'n8n Ticket Sync', ref: 'plugin.n8n-sync' }],
            };
        } catch {
            return { data: { available: false, reason: 'unavailable' } };
        }
    },
};

/** SDK 1.1 server entry: route ids MUST match `apiRoutes[].id`; method, path and permission come from the manifest. */
export const routes = [
    { id: 'get-status', handler: getStatus },
    { id: 'trigger-run', handler: triggerRun },
    { id: 'get-config', handler: getConfig },
    { id: 'save-config', handler: saveConfig },
    { id: 'update-ticket-status', handler: updateTicketStatus },
];

export const aiContextProviders = [n8nSyncContextProvider];

export default { routes, aiContextProviders };
