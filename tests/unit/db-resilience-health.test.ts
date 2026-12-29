import { describe, expect, it, vi } from 'vitest';

vi.mock('$env/dynamic/private', () => ({ env: process.env }));
vi.mock('$app/env', () => ({ building: false }));
vi.mock('$app/server', () => ({ getRequestEvent: () => undefined }));

import { handle } from '../../src/hooks.server';
import { buildPostgresClientOptions, SERVERLESS_DB_DEFAULTS } from '../../src/lib/server/db/config';
import { healthStore } from '../../src/lib/server/stores';
import { GET } from '../../src/routes/api/health/+server';

type HandleInput = Parameters<typeof handle>[0];
type GetEvent = Parameters<typeof GET>[0];

describe('Serverless Postgres client options', () => {
	it('configures bounded serverless timeouts, keepalive, and SSL for Supabase pooler URLs', () => {
		const opts = buildPostgresClientOptions(
			'postgresql://postgres.ref:pass@aws-1-eu-west-1.pooler.supabase.com:6543/postgres'
		);

		expect(opts.prepare).toBe(false);
		expect(opts.fetch_types).toBe(false);
		expect(opts.ssl).toBe('require');
		expect(opts.max).toBe(SERVERLESS_DB_DEFAULTS.max);
		expect(opts.idle_timeout).toBe(SERVERLESS_DB_DEFAULTS.idle_timeout);
		expect(opts.max_lifetime).toBe(SERVERLESS_DB_DEFAULTS.max_lifetime);
		expect(opts.connect_timeout).toBe(SERVERLESS_DB_DEFAULTS.connect_timeout);
		expect(opts.keep_alive).toBe(SERVERLESS_DB_DEFAULTS.keep_alive);
	});

	it('disables SSL for local loopback Postgres URLs', () => {
		const opts = buildPostgresClientOptions(
			'postgresql://postgres:postgres@127.0.0.1:5432/postgres'
		);
		expect(opts.ssl).toBe(false);
	});
});

describe('GET /api/health & hook bypass', () => {
	it('allows unauthenticated /api/health requests directly through handle()', async () => {
		const resolve = vi.fn(async () => new Response('ok', { status: 200 }));
		const event = {
			url: new URL('https://caf-finance-stb.netlify.app/api/health'),
			request: new Request('https://caf-finance-stb.netlify.app/api/health'),
			locals: { user: null, session: null, activeBranch: '' },
			cookies: { get: () => undefined }
		} as unknown as HandleInput['event'];

		const response = await handle({ event, resolve });
		expect(response.status).toBe(200);
		expect(resolve).toHaveBeenCalledTimes(1);
	});

	it('returns 200 JSON with no-store when database ping succeeds', async () => {
		const spy = vi.spyOn(healthStore, 'pingDatabase').mockResolvedValueOnce({
			ok: true,
			latencyMs: 12
		});

		try {
			const response = await GET({} as GetEvent);
			expect(response.status).toBe(200);
			expect(response.headers.get('cache-control')).toBe('no-store');
			const body = await response.json();
			expect(body).toMatchObject({
				status: 'ok',
				database: 'ok',
				latencyMs: 12
			});
			expect(typeof body.timestamp).toBe('string');
		} finally {
			spy.mockRestore();
		}
	});

	it('returns 503 JSON when database ping fails', async () => {
		const spy = vi.spyOn(healthStore, 'pingDatabase').mockResolvedValueOnce({
			ok: false,
			latencyMs: 5000
		});

		try {
			const response = await GET({} as GetEvent);
			expect(response.status).toBe(503);
			expect(response.headers.get('cache-control')).toBe('no-store');
			const body = await response.json();
			expect(body).toMatchObject({
				status: 'degraded',
				database: 'unreachable',
				latencyMs: 5000
			});
		} finally {
			spy.mockRestore();
		}
	});
});
