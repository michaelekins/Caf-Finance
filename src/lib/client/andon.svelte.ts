import {
	DEFAULT_ANDON_THRESHOLDS,
	summarizeAndonBoard,
	type AndonNavCount,
	type AndonNavSection,
	type AndonSignal,
	type AndonThresholds
} from '#lib/domain/andon';

export interface ClientAndonState {
	loaded: boolean;
	loading: boolean;
	branchId: string;
	fridgeAlertCount: number;
	thresholds: AndonThresholds;
	signals: AndonSignal[];
	navCounts: Record<AndonNavSection, AndonNavCount>;
	totalCritical: number;
	totalCaution: number;
	totalActive: number;
	totalControls: number;
	canResolve: boolean;
}

const emptySummary = summarizeAndonBoard([]);

export const andonClient = $state<ClientAndonState>({
	loaded: false,
	loading: false,
	branchId: '',
	fridgeAlertCount: 0,
	thresholds: DEFAULT_ANDON_THRESHOLDS,
	signals: [],
	navCounts: emptySummary.navCounts,
	totalCritical: 0,
	totalCaution: 0,
	totalActive: 0,
	totalControls: 0,
	canResolve: false
});

let activeController: AbortController | null = null;
let lastLoadedKey = '';

export function resetAndonBoard(): void {
	if (activeController) {
		activeController.abort();
		activeController = null;
	}
	lastLoadedKey = '';
	andonClient.loaded = false;
	andonClient.loading = false;
	andonClient.branchId = '';
	andonClient.fridgeAlertCount = 0;
	andonClient.signals = [];
	andonClient.navCounts = summarizeAndonBoard([]).navCounts;
	andonClient.totalCritical = 0;
	andonClient.totalCaution = 0;
	andonClient.totalActive = 0;
	andonClient.totalControls = 0;
}

export async function loadAndonBoard(
	branchId?: string,
	options?: { force?: boolean; userId?: string }
): Promise<void> {
	if (typeof window === 'undefined') return;
	const targetBranch = branchId ?? andonClient.branchId;
	const key = `${options?.userId ?? ''}:${targetBranch}`;
	if (!options?.force && key === lastLoadedKey && (andonClient.loaded || andonClient.loading)) {
		return;
	}

	if (activeController) {
		activeController.abort();
	}
	const controller = new AbortController();
	activeController = controller;
	lastLoadedKey = key;
	andonClient.loading = true;

	try {
		const res = await fetch('/api/andon', {
			credentials: 'same-origin',
			cache: 'no-store',
			signal: controller.signal
		});
		if (!res.ok) return;
		const payload = (await res.json()) as {
			branchId: string;
			fridgeAlertCount: number;
			thresholds: AndonThresholds;
			signals: AndonSignal[];
			navCounts: Record<AndonNavSection, AndonNavCount>;
			totalCritical: number;
			totalCaution: number;
			totalActive: number;
			totalControls: number;
			canResolve: boolean;
		};
		if (controller.signal.aborted) return;
		andonClient.branchId = payload.branchId;
		andonClient.fridgeAlertCount = payload.fridgeAlertCount;
		andonClient.thresholds = payload.thresholds;
		andonClient.signals = payload.signals;
		andonClient.navCounts = payload.navCounts;
		andonClient.totalCritical = payload.totalCritical;
		andonClient.totalCaution = payload.totalCaution;
		andonClient.totalActive = payload.totalActive;
		andonClient.totalControls = payload.totalControls;
		andonClient.canResolve = payload.canResolve;
		andonClient.loaded = true;
	} catch {
		// Ignore aborts and transient network errors; nav badges remain clean.
	} finally {
		if (activeController === controller) {
			activeController = null;
			andonClient.loading = false;
		}
	}
}
