/**
 * Server resilience primitives: bounded timeouts, short-TTL in-memory caching
 * with in-flight deduplication, and Server-Timing header formatting.
 */

export interface WithTimeoutOptions {
	timeoutMs?: number;
	operationName?: string;
	onTiming?: (ms: number) => void;
}

export async function withTimeout<T>(
	promise: Promise<T>,
	fallback: T,
	options?: WithTimeoutOptions
): Promise<T> {
	const timeoutMs = options?.timeoutMs ?? 1500;
	const start = performance.now();
	let timer: ReturnType<typeof setTimeout> | undefined;
	let timedOut = false;

	const timeoutPromise = new Promise<T>((resolve) => {
		timer = setTimeout(() => {
			timedOut = true;
			if (options?.operationName) {
				console.warn(`[resilience] ${options.operationName} timed out after ${timeoutMs}ms`);
			}
			resolve(fallback);
		}, timeoutMs);
	});

	try {
		return await Promise.race([
			promise.then((val) => {
				if (timer) clearTimeout(timer);
				return val;
			}),
			timeoutPromise
		]);
	} catch (err) {
		if (timer) clearTimeout(timer);
		if (!timedOut && options?.operationName) {
			console.warn(`[resilience] ${options.operationName} failed; using fallback`, err);
		}
		return fallback;
	} finally {
		options?.onTiming?.(performance.now() - start);
	}
}

interface CacheEntry<T> {
	value: T;
	expiresAt: number;
}

export class TtlCache<T> {
	private readonly store = new Map<string, CacheEntry<T>>();
	private readonly inflight = new Map<string, Promise<T>>();
	private readonly ttlMs: number;
	private readonly maxEntries: number;

	constructor(ttlMs: number, maxEntries = 64) {
		this.ttlMs = ttlMs;
		this.maxEntries = maxEntries;
	}

	get(key: string): T | undefined {
		const entry = this.store.get(key);
		if (!entry) return undefined;
		if (Date.now() >= entry.expiresAt) {
			this.store.delete(key);
			return undefined;
		}
		return entry.value;
	}

	set(key: string, value: T): void {
		if (this.store.size >= this.maxEntries && !this.store.has(key)) {
			const oldestKey = this.store.keys().next().value;
			if (oldestKey !== undefined) this.store.delete(oldestKey);
		}
		this.store.set(key, { value, expiresAt: Date.now() + this.ttlMs });
	}

	delete(key: string): void {
		this.store.delete(key);
		this.inflight.delete(key);
	}

	clear(): void {
		this.store.clear();
		this.inflight.clear();
	}

	async getOrLoad(key: string, loader: () => Promise<T>): Promise<T> {
		const cached = this.get(key);
		if (cached !== undefined) return cached;

		const pending = this.inflight.get(key);
		if (pending) return pending;

		const promise = loader()
			.then((val) => {
				this.set(key, val);
				return val;
			})
			.finally(() => {
				this.inflight.delete(key);
			});

		this.inflight.set(key, promise);
		return promise;
	}
}

export interface ServerTimingMetric {
	name: string;
	durMs: number;
	desc?: string;
}

export function formatServerTiming(metrics: readonly ServerTimingMetric[]): string {
	return metrics
		.map((m) => {
			const dur = Math.max(0, Math.round(m.durMs * 10) / 10);
			return m.desc ? `${m.name};dur=${dur};desc="${m.desc}"` : `${m.name};dur=${dur}`;
		})
		.join(', ');
}
