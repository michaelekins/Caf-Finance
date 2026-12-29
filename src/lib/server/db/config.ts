import type postgres from 'postgres';
import { resolvePostgresSsl } from './ssl';

export const SERVERLESS_DB_DEFAULTS = {
	max: 10,
	idle_timeout: 10,
	max_lifetime: 300,
	connect_timeout: 8,
	keep_alive: 30
} as const;

/**
 * Build hardened `postgres-js` options for serverless functions (Netlify / AWS Lambda)
 * talking to Supabase Supavisor transaction pooler (`:6543`) or local Postgres:
 * - `prepare: false` is required for Supavisor transaction pooling.
 * - `max: 10` lets a single parallel SSR wave complete in 1 cross-region RTT without queueing.
 * - `idle_timeout: 10` and `max_lifetime: 300` recycle sockets before NAT/pooler drops them.
 * - `keep_alive: 30` enables TCP keepalive probes to detect half-open sockets after thaw.
 * - `connect_timeout: 8` fails fast well below Netlify's ~26-30s edge inactivity timeout.
 */
export function buildPostgresClientOptions(
	databaseUrl: string | undefined
): postgres.Options<Record<string, postgres.PostgresType>> {
	return {
		prepare: false,
		fetch_types: false,
		ssl: resolvePostgresSsl(databaseUrl),
		max: SERVERLESS_DB_DEFAULTS.max,
		idle_timeout: SERVERLESS_DB_DEFAULTS.idle_timeout,
		max_lifetime: SERVERLESS_DB_DEFAULTS.max_lifetime,
		connect_timeout: SERVERLESS_DB_DEFAULTS.connect_timeout,
		keep_alive: SERVERLESS_DB_DEFAULTS.keep_alive
	};
}
