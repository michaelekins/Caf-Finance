import { json } from '@sveltejs/kit';
import { healthStore } from '#lib/server/stores';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async () => {
	const ping = await healthStore.pingDatabase();
	const body = {
		status: ping.ok ? 'ok' : 'degraded',
		database: ping.ok ? 'ok' : 'unreachable',
		latencyMs: ping.latencyMs,
		timestamp: new Date().toISOString()
	};

	return json(body, {
		status: ping.ok ? 200 : 503,
		headers: {
			'cache-control': 'no-store'
		}
	});
};
