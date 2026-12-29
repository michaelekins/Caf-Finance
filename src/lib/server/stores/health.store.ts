import { sql } from 'drizzle-orm';
import { db } from '#lib/server/db';

export interface DatabasePingResult {
	ok: boolean;
	latencyMs: number;
}

const DEFAULT_PING_TIMEOUT_MS = 5_000;

/**
 * Lightweight database liveness probe (`SELECT 1`) with a bounded timeout.
 * Used by `GET /api/health` and the scheduled Supabase keep-alive heartbeat.
 */
export async function pingDatabase(
	timeoutMs: number = DEFAULT_PING_TIMEOUT_MS
): Promise<DatabasePingResult> {
	const startedAt = Date.now();
	let timer: ReturnType<typeof setTimeout> | undefined;

	try {
		await Promise.race([
			db.execute(sql`SELECT 1 AS ok`),
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => {
					reject(new Error(`Database ping timed out after ${timeoutMs}ms`));
				}, timeoutMs);
			})
		]);
		return { ok: true, latencyMs: Date.now() - startedAt };
	} catch (error) {
		console.warn(
			'[health] Database ping failed:',
			error instanceof Error ? error.message : String(error)
		);
		return { ok: false, latencyMs: Date.now() - startedAt };
	} finally {
		if (timer !== undefined) {
			clearTimeout(timer);
		}
	}
}
