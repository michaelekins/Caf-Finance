<script lang="ts">
	import { SvelteMap } from 'svelte/reactivity';
	import { enhance } from '$app/forms';
	import {
		Check,
		ClipboardCopy,
		ExternalLink,
		Mail,
		MessageSquare,
		Minus,
		PackageCheck,
		Plus,
		RotateCcw,
		Save,
		Send,
		TrendingUp,
		WifiOff,
		X
	} from '@lucide/svelte';
	import StatusPill from '#lib/components/StatusPill.svelte';
	import {
		buildOrderDispatchLinks,
		calculateOrderSuggestion,
		DELIVERY_WINDOWS,
		formatPence,
		formatSupplierOrderMessage,
		type DeliveryWindowKey
	} from '#lib/domain/inventory';
	import { formatUKDate } from '#lib/format';
	import type {
		InventoryItemView,
		InventorySupplierView,
		InventoryWorkspaceData,
		StockOrderSessionView
	} from '#lib/server/stores/inventory.store';

	interface Props {
		workspace: InventoryWorkspaceData;
		cafeName: string;
		branchName: string;
		defaultWindowKey: DeliveryWindowKey;
		onOpenSetup: () => void;
	}

	let { workspace, cafeName, branchName, defaultWindowKey, onOpenSetup }: Props = $props();

	// Pick first supplier that actually has active items, fallback to first supplier
	const suppliersWithItems = $derived.by<InventorySupplierView[]>(() => {
		const activeSupIds = new Set(
			workspace.items.filter((i) => i.active && i.supplierId).map((i) => i.supplierId!)
		);
		const linked = workspace.suppliers.filter((s) => activeSupIds.has(s.id));
		return linked.length > 0 ? linked : workspace.suppliers;
	});

	let selectedSupplierId = $state('');
	let selectedWindowKey = $state<DeliveryWindowKey>('mon_wed');
	let initialisedDefaults = $state(false);
	let orderNotes = $state('');
	let onHandInputs = $state<Record<string, string>>({});
	let orderOverrides = $state<Record<string, number>>({});
	let saving = $state(false);
	let copySuccess = $state(false);
	let dispatchToast = $state<{
		supplierName: string;
		message: string;
		whatsappUrl: string | null;
		mailtoUrl: string | null;
		smsUrl: string | null;
	} | null>(null);
	let checkingInSessionId = $state<string | null>(null);
	let checkInCosts = $state<Record<string, string>>({});
	let restoredDraftFromDevice = $state(false);
	let lastLoadedDraftKey = $state('');

	interface OfflineWalkDraft {
		onHandInputs: Record<string, string>;
		orderOverrides: Record<string, number>;
		orderNotes: string;
		updatedAt: string;
	}

	const activeDraftKey = $derived(
		workspace.branchId && selectedSupplierId && selectedWindowKey
			? `caf_walk_draft:${workspace.branchId}:${selectedSupplierId}:${selectedWindowKey}`
			: ''
	);

	function persistDraftToStorage(
		nextOnHand: Record<string, string>,
		nextOverrides: Record<string, number>,
		nextNotes: string
	): void {
		if (typeof localStorage === 'undefined' || !activeDraftKey) return;
		const hasData =
			Object.keys(nextOnHand).length > 0 ||
			Object.keys(nextOverrides).length > 0 ||
			nextNotes.trim().length > 0;
		try {
			if (!hasData) {
				localStorage.removeItem(activeDraftKey);
				return;
			}
			const payload: OfflineWalkDraft = {
				onHandInputs: nextOnHand,
				orderOverrides: nextOverrides,
				orderNotes: nextNotes,
				updatedAt: new Date().toISOString()
			};
			localStorage.setItem(activeDraftKey, JSON.stringify(payload));
		} catch {
			// Ignore quota / private-mode storage errors
		}
	}

	function clearDeviceDraft(resetInputs = false): void {
		if (typeof localStorage !== 'undefined' && activeDraftKey) {
			try {
				localStorage.removeItem(activeDraftKey);
			} catch {
				// Ignore storage errors
			}
		}
		restoredDraftFromDevice = false;
		if (resetInputs) {
			onHandInputs = {};
			orderOverrides = {};
			orderNotes = '';
		}
	}

	$effect(() => {
		if (!initialisedDefaults) {
			selectedWindowKey = defaultWindowKey;
			selectedSupplierId = suppliersWithItems[0]?.id ?? '';
			initialisedDefaults = true;
		} else if (
			suppliersWithItems.length > 0 &&
			!suppliersWithItems.some((s) => s.id === selectedSupplierId)
		) {
			selectedSupplierId = suppliersWithItems[0]?.id ?? '';
		}
	});

	// Restore unsaved offline draft whenever active branch/supplier/window key changes
	$effect(() => {
		const key = activeDraftKey;
		if (!key || key === lastLoadedDraftKey || typeof localStorage === 'undefined') return;
		lastLoadedDraftKey = key;
		try {
			const raw = localStorage.getItem(key);
			if (!raw) {
				restoredDraftFromDevice = false;
				return;
			}
			const parsed = JSON.parse(raw) as Partial<OfflineWalkDraft>;
			const savedOnHand =
				parsed.onHandInputs && typeof parsed.onHandInputs === 'object' ? parsed.onHandInputs : {};
			const savedOverrides =
				parsed.orderOverrides && typeof parsed.orderOverrides === 'object'
					? parsed.orderOverrides
					: {};
			const savedNotes = typeof parsed.orderNotes === 'string' ? parsed.orderNotes : '';
			const hasRestored =
				Object.keys(savedOnHand).length > 0 ||
				Object.keys(savedOverrides).length > 0 ||
				savedNotes.trim().length > 0;

			onHandInputs = savedOnHand;
			orderOverrides = savedOverrides;
			orderNotes = savedNotes;
			restoredDraftFromDevice = hasRestored;
		} catch {
			restoredDraftFromDevice = false;
		}
	});

	const selectedSupplier = $derived(
		workspace.suppliers.find((s) => s.id === selectedSupplierId) ?? null
	);

	const activeWindowLabel = $derived(
		DELIVERY_WINDOWS.find((w) => w.key === selectedWindowKey)?.label ?? 'Mon–Wed'
	);

	const supplierActiveItems = $derived(
		workspace.items.filter((i) => i.active && i.supplierId === selectedSupplierId)
	);

	function getParForWindow(item: InventoryItemView, wk: DeliveryWindowKey): number {
		if (wk === 'thu_sun') return item.parTargets.thu_sun;
		if (wk === 'weekly') return item.parTargets.weekly || item.parTargets.thu_sun;
		return item.parTargets.mon_wed;
	}

	function getOnHandNumber(item: InventoryItemView): number {
		const raw = onHandInputs[item.id];
		if (raw === undefined || raw.trim() === '') return item.currentQty;
		const parsed = Number(raw);
		return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
	}

	function getLineCalculation(item: InventoryItemView) {
		const onHand = getOnHandNumber(item);
		const targetPar = getParForWindow(item, selectedWindowKey);
		const suggestion = calculateOrderSuggestion({
			onHandUnits: onHand,
			targetParUnits: targetPar,
			packSize: item.packSize
		});
		const orderedPacks =
			orderOverrides[item.id] !== undefined
				? Math.max(0, Math.floor(orderOverrides[item.id]!))
				: suggestion.suggestedPacks;
		const lineCostPence =
			item.currentUnitCostPence !== null ? orderedPacks * item.currentUnitCostPence : null;
		const nudgeHint =
			selectedWindowKey === 'thu_sun' ? item.parNudgeHint.thu_sun : item.parNudgeHint.mon_wed;
		const smartRecPair = workspace.smartParRecommendations[item.id];
		const smartRec = smartRecPair
			? selectedWindowKey === 'thu_sun'
				? smartRecPair.thu_sun
				: smartRecPair.mon_wed
			: null;

		return {
			onHand,
			targetPar,
			suggestedPacks: suggestion.suggestedPacks,
			deficitUnits: suggestion.deficitUnits,
			projectedPostOrderUnits: suggestion.projectedPostOrderUnits,
			orderedPacks,
			lineCostPence,
			nudgeHint,
			smartRec
		};
	}

	// Group items by storage_zone preserving physical shelf walk sort order
	const zoneGroups = $derived.by(() => {
		const map = new SvelteMap<string, InventoryItemView[]>();
		const sorted = [...supplierActiveItems].sort((a, b) => {
			if (a.storageZone !== b.storageZone) return a.storageZone.localeCompare(b.storageZone);
			if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
			return a.name.localeCompare(b.name);
		});
		for (const item of sorted) {
			const group = map.get(item.storageZone) ?? [];
			group.push(item);
			map.set(item.storageZone, group);
		}
		return [...map.entries()].map(([zone, items]) => ({ zone, items }));
	});

	const summary = $derived.by(() => {
		let totalPacks = 0;
		let totalItemsToOrder = 0;
		let totalCostPence = 0;
		for (const item of supplierActiveItems) {
			const calc = getLineCalculation(item);
			totalPacks += calc.orderedPacks;
			if (calc.orderedPacks > 0) totalItemsToOrder++;
			if (calc.lineCostPence !== null) totalCostPence += calc.lineCostPence;
		}
		return {
			totalPacks,
			totalItemsToOrder,
			totalCostPence: workspace.canReadCost ? totalCostPence : null
		};
	});

	const sentSessions = $derived(workspace.sessions.filter((s) => s.status === 'sent'));
	const draftSessions = $derived(
		workspace.sessions.filter((s) => s.status === 'draft').slice(0, 5)
	);

	function stepOnHand(item: InventoryItemView, delta: number): void {
		const cur = getOnHandNumber(item);
		const next = Math.max(0, Math.round((cur + delta) * 100) / 100);
		const updated = { ...onHandInputs, [item.id]: String(next) };
		onHandInputs = updated;
		persistDraftToStorage(updated, orderOverrides, orderNotes);
	}

	function stepOrderQty(item: InventoryItemView, delta: number): void {
		const cur = getLineCalculation(item).orderedPacks;
		const next = Math.max(0, cur + delta);
		const updated = { ...orderOverrides, [item.id]: next };
		orderOverrides = updated;
		persistDraftToStorage(onHandInputs, updated, orderNotes);
	}

	function buildSessionPayload(status: 'draft' | 'sent'): string {
		const lines = supplierActiveItems.map((item) => {
			const calc = getLineCalculation(item);
			return {
				itemId: item.id,
				onHandUnits: calc.onHand,
				orderedPacks: calc.orderedPacks
			};
		});
		return JSON.stringify({
			supplierId: selectedSupplierId,
			windowKey: selectedWindowKey,
			status,
			notes: orderNotes,
			lines
		});
	}

	function buildCurrentDispatchMessage(): string {
		if (!selectedSupplier) return '';
		return formatSupplierOrderMessage({
			supplierName: selectedSupplier.name,
			cafeName: `${cafeName} — ${branchName}`,
			deliveryWindowLabel: activeWindowLabel,
			lines: supplierActiveItems.map((item) => ({
				itemName: item.name,
				packLabel: item.packLabel,
				orderedPacks: getLineCalculation(item).orderedPacks
			})),
			notes: orderNotes
		});
	}

	async function copyText(text: string): Promise<void> {
		if (!text) return;
		try {
			await navigator.clipboard.writeText(text);
			copySuccess = true;
			setTimeout(() => (copySuccess = false), 2000);
		} catch {
			// Clipboard API may be unavailable in non-secure contexts
		}
	}

	function openCheckIn(session: StockOrderSessionView): void {
		if (checkingInSessionId === session.id) {
			checkingInSessionId = null;
			return;
		}
		const initial: Record<string, string> = {};
		for (const line of session.lines) {
			if (line.unitCostPenceSnapshot !== null && line.unitCostPenceSnapshot > 0) {
				initial[line.itemId] = (line.unitCostPenceSnapshot / 100).toFixed(2);
			}
		}
		checkInCosts = initial;
		checkingInSessionId = session.id;
	}

	function buildCheckInPayload(session: StockOrderSessionView): string {
		const costUpdates = workspace.canReadCost
			? session.lines
					.map((l) => ({
						itemId: l.itemId,
						unitCostGbp: checkInCosts[l.itemId] ?? ''
					}))
					.filter((u) => u.unitCostGbp.trim() !== '')
			: [];
		return JSON.stringify({
			sessionId: session.id,
			costUpdates
		});
	}

	function handleSupplierChange(id: string): void {
		selectedSupplierId = id;
		orderOverrides = {};
		onHandInputs = {};
		orderNotes = '';
		restoredDraftFromDevice = false;
		dispatchToast = null;
	}
</script>

<div class="space-y-5 pb-32 md:pb-24">
	{#if workspace.items.length === 0}
		<section
			class="rounded-2xl border border-border-sage bg-white p-6 text-center shadow-xs sm:p-10"
		>
			<div
				class="mx-auto flex size-12 items-center justify-center rounded-xl border border-border-sage bg-surface-tint text-pine-dark"
			>
				<PackageCheck class="size-6" />
			</div>
			<h2 class="mt-4 text-lg font-bold text-ink-primary">No par items configured yet</h2>
			<p class="mx-auto mt-1 max-w-md text-sm text-ink-muted">
				Load the 9 café essentials starter set (milks, espresso beans, pastries, breakfast items,
				and cups) to run your first 5-minute walk and order pass.
			</p>
			<div class="mt-5 flex flex-wrap justify-center gap-3">
				<form method="POST" action="?/loadStarterSet" use:enhance>
					<button
						type="submit"
						class="inline-flex min-h-11 items-center gap-2 rounded-xl bg-sage-accent px-5 py-2.5 text-sm font-semibold text-white shadow-xs transition hover:bg-sage-hover"
					>
						<Plus class="size-4" />
						<span>Load Café Essentials Starter Set</span>
					</button>
				</form>
				<button
					type="button"
					onclick={onOpenSetup}
					class="inline-flex min-h-11 items-center gap-2 rounded-xl border border-border-mid bg-white px-4 py-2.5 text-sm font-semibold text-ink-primary hover:bg-surface-subtle"
				>
					Set Up Manually
				</button>
			</div>
		</section>
	{:else}
		<!-- Top Selector Bar: Supplier + Delivery Cover Window -->
		<section
			class="rounded-2xl border border-border-sage bg-white p-4 shadow-xs sm:p-5"
			aria-label="Walk and order controls"
		>
			<div class="grid gap-4 md:grid-cols-2">
				<div>
					<label
						for="walk-supplier-select"
						class="mb-1.5 block text-xs font-semibold tracking-wider text-ink-muted uppercase"
					>
						Supplier
					</label>
					<select
						id="walk-supplier-select"
						value={selectedSupplierId}
						onchange={(e) => handleSupplierChange((e.currentTarget as HTMLSelectElement).value)}
						class="min-h-11 w-full rounded-xl border border-border-mid bg-surface-subtle px-3.5 text-sm font-semibold text-ink-primary focus-visible:outline-2 focus-visible:outline-sage-accent"
					>
						{#each suppliersWithItems as sup (sup.id)}
							{@const count = workspace.items.filter(
								(i) => i.active && i.supplierId === sup.id
							).length}
							<option value={sup.id}>
								{sup.name} ({count} item{count === 1 ? '' : 's'})
							</option>
						{/each}
					</select>
				</div>

				<div>
					<p class="mb-1.5 text-xs font-semibold tracking-wider text-ink-muted uppercase">
						Cover Window
					</p>
					<div
						class="grid grid-cols-2 gap-1.5 rounded-xl border border-border-sage bg-surface-tint p-1"
						role="group"
						aria-label="Select delivery cover window"
					>
						{#each DELIVERY_WINDOWS.slice(0, 2) as win (win.key)}
							{@const active = selectedWindowKey === win.key}
							<button
								type="button"
								onclick={() => (selectedWindowKey = win.key)}
								class="min-h-9 rounded-lg px-3 text-sm font-semibold transition {active
									? 'bg-pine-dark text-white shadow-xs'
									: 'bg-surface-tint text-ink-primary hover:bg-surface-banner'}"
							>
								{win.label}
							</button>
						{/each}
					</div>
				</div>
			</div>

			{#if selectedSupplier?.notes}
				<p
					class="mt-3 rounded-xl border border-border-sage bg-surface-subtle px-3 py-2 text-xs text-ink-primary"
				>
					{selectedSupplier.notes}
				</p>
			{/if}
		</section>

		<!-- Restored Offline Draft Pill -->
		{#if restoredDraftFromDevice}
			<div
				role="status"
				data-testid="offline-draft-banner"
				class="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-status-info/45 bg-status-info-soft px-4 py-3 text-xs font-semibold text-ink-primary shadow-xs"
			>
				<span class="inline-flex items-center gap-2">
					<WifiOff class="size-4 shrink-0" />
					<span>Restored unsaved count from this device</span>
				</span>
				<button
					type="button"
					onclick={() => clearDeviceDraft(true)}
					class="inline-flex min-h-9 items-center gap-1.5 rounded-xl border border-border-mid bg-white px-3 py-1.5 text-xs font-semibold text-ink-primary hover:bg-surface-subtle"
				>
					<RotateCcw class="size-3.5" />
					<span>Discard draft</span>
				</button>
			</div>
		{/if}

		<!-- Order Dispatch Toast / Copy Drawer -->
		{#if dispatchToast}
			<section
				class="rounded-2xl border border-status-pass/45 bg-status-pass-soft p-4 shadow-xs sm:p-5"
				aria-live="polite"
			>
				<div class="flex items-start justify-between gap-3">
					<div class="flex items-center gap-2">
						<Check class="size-5 shrink-0 text-pine-dark" />
						<div>
							<h3 class="text-sm font-bold text-ink-primary">
								Order marked sent for {dispatchToast.supplierName}
							</h3>
							<p class="text-xs text-ink-primary">
								{copySuccess
									? 'Copied to clipboard — paste straight into WhatsApp, SMS, or email.'
									: 'Review the formatted message below or tap a quick-launch link.'}
							</p>
						</div>
					</div>
					<button
						type="button"
						onclick={() => (dispatchToast = null)}
						aria-label="Dismiss order message"
						class="rounded-lg p-1 text-ink-primary hover:bg-white/70"
					>
						<X class="size-4" />
					</button>
				</div>

				<pre
					class="mt-3 max-h-56 overflow-auto rounded-xl border border-border-sage bg-white p-3 font-sans text-xs whitespace-pre-wrap text-ink-primary">{dispatchToast.message}</pre>

				<div class="mt-3 flex flex-wrap gap-2">
					<button
						type="button"
						onclick={() => copyText(dispatchToast?.message ?? '')}
						class="inline-flex min-h-10 items-center gap-2 rounded-xl bg-pine-dark px-4 py-2 text-xs font-semibold text-white hover:bg-pine-mid"
					>
						<ClipboardCopy class="size-3.5" />
						<span>{copySuccess ? 'Copied!' : 'Copy Message'}</span>
					</button>
					{#if dispatchToast.whatsappUrl}
						<a
							href={dispatchToast.whatsappUrl}
							target="_blank"
							rel="noreferrer"
							class="inline-flex min-h-10 items-center gap-2 rounded-xl border border-border-mid bg-white px-3.5 py-2 text-xs font-semibold text-ink-primary hover:bg-surface-subtle"
						>
							<MessageSquare class="size-3.5" />
							<span>WhatsApp</span>
							<ExternalLink class="size-3" />
						</a>
					{/if}
					{#if dispatchToast.mailtoUrl}
						<a
							href={dispatchToast.mailtoUrl}
							class="inline-flex min-h-10 items-center gap-2 rounded-xl border border-border-mid bg-white px-3.5 py-2 text-xs font-semibold text-ink-primary hover:bg-surface-subtle"
						>
							<Mail class="size-3.5" />
							<span>Email</span>
						</a>
					{/if}
					{#if dispatchToast.smsUrl}
						<a
							href={dispatchToast.smsUrl}
							class="inline-flex min-h-10 items-center gap-2 rounded-xl border border-border-mid bg-white px-3.5 py-2 text-xs font-semibold text-ink-primary hover:bg-surface-subtle"
						>
							<MessageSquare class="size-3.5" />
							<span>SMS</span>
						</a>
					{/if}
				</div>
			</section>
		{/if}

		<!-- Items Grouped by Physical Storage Zone -->
		{#if zoneGroups.length === 0}
			<section class="rounded-2xl border border-border-sage bg-white p-8 text-center shadow-xs">
				<p class="text-sm font-semibold text-ink-primary">
					No active items linked to {selectedSupplier?.name ?? 'this supplier'}.
				</p>
				<button
					type="button"
					onclick={onOpenSetup}
					class="mt-3 inline-flex min-h-10 items-center gap-2 rounded-xl bg-sage-accent px-4 py-2 text-xs font-semibold text-white hover:bg-sage-hover"
				>
					Assign Items in Setup
				</button>
			</section>
		{:else}
			<div class="space-y-5">
				{#each zoneGroups as group (group.zone)}
					<section class="space-y-2.5">
						<div class="flex items-center justify-between px-1">
							<h2 class="text-xs font-bold tracking-wider text-ink-primary uppercase">
								{group.zone}
							</h2>
							<span class="text-xs font-medium text-ink-muted tabular-nums">
								{group.items.length} item{group.items.length === 1 ? '' : 's'}
							</span>
						</div>

						<div class="space-y-2.5">
							{#each group.items as item (item.id)}
								{@const calc = getLineCalculation(item)}
								<article
									class="rounded-2xl border border-border-sage bg-white p-4 shadow-xs transition hover:border-border-strong"
								>
									<div class="flex flex-wrap items-start justify-between gap-2">
										<div class="min-w-0">
											<h3 class="text-base font-bold text-ink-primary">{item.name}</h3>
											<p class="text-xs text-ink-muted tabular-nums">
												{item.packLabel} · Par {calc.targetPar}
												{item.baseUnit}
												{#if workspace.canReadCost && item.currentUnitCostPence !== null && item.currentUnitCostPence > 0}
													· {formatPence(item.currentUnitCostPence)}/pack
												{/if}
											</p>
										</div>

										<div class="flex flex-wrap items-center gap-1.5">
											{#if calc.suggestedPacks > 0}
												<StatusPill
													tone="caution"
													dot
													label={`Order ${calc.suggestedPacks} pack${calc.suggestedPacks === 1 ? '' : 's'}`}
												/>
											{:else}
												<StatusPill tone="pass" dot label="Stock OK" />
											{/if}
										</div>
									</div>

									{#if calc.smartRec && calc.smartRec.shouldNudge}
										<div
											class="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-status-info/40 bg-status-info-soft px-3 py-2 text-xs text-ink-primary"
										>
											<span class="inline-flex items-center gap-1.5 font-medium">
												<TrendingUp class="size-3.5 shrink-0" />
												<span>
													Till trend suggests <strong>
														{calc.smartRec.recommendedParUnits}{item.baseUnit}
													</strong>
													({calc.smartRec.deltaPct > 0 ? '+' : ''}{calc.smartRec.deltaPct}%) · {calc
														.smartRec.reason}
												</span>
											</span>
											{#if workspace.canManagePar}
												<form
													method="POST"
													action="?/applyRecommendedPar"
													use:enhance={() => {
														return async ({ update }) => {
															await update({ reset: false });
														};
													}}
												>
													<input type="hidden" name="itemId" value={item.id} />
													<input
														type="hidden"
														name="windowKey"
														value={selectedWindowKey === 'thu_sun' ? 'thu_sun' : 'mon_wed'}
													/>
													<input
														type="hidden"
														name="targetParUnits"
														value={calc.smartRec.recommendedParUnits}
													/>
													<button
														type="submit"
														class="min-h-8 rounded-lg bg-pine-dark px-2.5 py-1 text-xs font-semibold text-white hover:bg-pine-mid"
													>
														Apply
													</button>
												</form>
											{/if}
										</div>
									{:else if calc.nudgeHint}
										<p
											class="mt-2 inline-flex items-center gap-1.5 rounded-lg border border-status-info/35 bg-status-info-soft px-2.5 py-1 text-xs font-medium text-ink-primary"
										>
											<TrendingUp class="size-3.5 shrink-0" />
											<span>{calc.nudgeHint.message}</span>
										</p>
									{/if}

									<!-- Touch-friendly On Hand + Order Override Steppers -->
									<div class="mt-3.5 grid gap-3 sm:grid-cols-2">
										<div>
											<label
												for={`onhand-${item.id}`}
												class="mb-1 block text-[11px] font-semibold tracking-wider text-ink-muted uppercase"
											>
												On Hand ({item.baseUnit})
											</label>
											<div class="flex items-center gap-1.5">
												<button
													type="button"
													data-testid="walk-stepper-btn"
													onclick={() => stepOnHand(item, -1)}
													aria-label={`Decrease on hand for ${item.name}`}
													class="flex size-11 min-h-11 min-w-11 shrink-0 items-center justify-center rounded-xl border border-border-mid bg-surface-subtle text-ink-primary active:scale-95"
												>
													<Minus class="size-4" />
												</button>
												<input
													id={`onhand-${item.id}`}
													data-testid="walk-onhand-input"
													type="number"
													inputmode="decimal"
													autocomplete="off"
													step="0.5"
													min="0"
													value={onHandInputs[item.id] ?? String(item.currentQty)}
													oninput={(e) => {
														const updated = {
															...onHandInputs,
															[item.id]: (e.currentTarget as HTMLInputElement).value
														};
														onHandInputs = updated;
														persistDraftToStorage(updated, orderOverrides, orderNotes);
													}}
													class="min-h-11 w-full rounded-xl border border-border-mid bg-cell-editable px-3 text-center text-base font-bold text-ink-primary tabular-nums focus-visible:outline-2 focus-visible:outline-sage-accent"
												/>
												<button
													type="button"
													data-testid="walk-stepper-btn"
													onclick={() => stepOnHand(item, 1)}
													aria-label={`Increase on hand for ${item.name}`}
													class="flex size-11 min-h-11 min-w-11 shrink-0 items-center justify-center rounded-xl border border-border-mid bg-surface-subtle text-ink-primary active:scale-95"
												>
													<Plus class="size-4" />
												</button>
											</div>
										</div>

										<div>
											<label
												for={`orderqty-${item.id}`}
												class="mb-1 flex items-center justify-between text-[11px] font-semibold tracking-wider text-ink-muted uppercase"
											>
												<span>Order Qty (packs)</span>
												{#if calc.lineCostPence !== null && calc.orderedPacks > 0}
													<span class="font-bold text-ink-primary tabular-nums">
														{formatPence(calc.lineCostPence)}
													</span>
												{/if}
											</label>
											<div class="flex items-center gap-1.5">
												<button
													type="button"
													data-testid="walk-stepper-btn"
													onclick={() => stepOrderQty(item, -1)}
													aria-label={`Decrease order quantity for ${item.name}`}
													class="flex size-11 min-h-11 min-w-11 shrink-0 items-center justify-center rounded-xl border border-border-mid bg-surface-subtle text-ink-primary active:scale-95"
												>
													<Minus class="size-4" />
												</button>
												<input
													id={`orderqty-${item.id}`}
													type="number"
													inputmode="numeric"
													autocomplete="off"
													step="1"
													min="0"
													value={calc.orderedPacks}
													oninput={(e) => {
														const v = Number((e.currentTarget as HTMLInputElement).value);
														const updated = {
															...orderOverrides,
															[item.id]: Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0
														};
														orderOverrides = updated;
														persistDraftToStorage(onHandInputs, updated, orderNotes);
													}}
													class="min-h-11 w-full rounded-xl border border-border-mid bg-white px-3 text-center text-base font-bold text-ink-primary tabular-nums focus-visible:outline-2 focus-visible:outline-sage-accent"
												/>
												<button
													type="button"
													data-testid="walk-stepper-btn"
													onclick={() => stepOrderQty(item, 1)}
													aria-label={`Increase order quantity for ${item.name}`}
													class="flex size-11 min-h-11 min-w-11 shrink-0 items-center justify-center rounded-xl border border-border-mid bg-surface-subtle text-ink-primary active:scale-95"
												>
													<Plus class="size-4" />
												</button>
											</div>
										</div>
									</div>
								</article>
							{/each}
						</div>
					</section>
				{/each}

				<!-- Order Notes -->
				<div class="rounded-2xl border border-border-sage bg-white p-4 shadow-xs">
					<label
						for="order-notes-input"
						class="mb-1.5 block text-xs font-semibold tracking-wider text-ink-muted uppercase"
					>
						Delivery Note (Optional)
					</label>
					<input
						id="order-notes-input"
						type="text"
						autocomplete="off"
						value={orderNotes}
						oninput={(e) => {
							const next = (e.currentTarget as HTMLInputElement).value;
							orderNotes = next;
							persistDraftToStorage(onHandInputs, orderOverrides, next);
						}}
						placeholder="e.g. Bank holiday cover — please leave in back porch before 7am"
						class="min-h-11 w-full rounded-xl border border-border-mid bg-surface-subtle px-3.5 text-sm text-ink-primary focus-visible:outline-2 focus-visible:outline-sage-accent"
					/>
				</div>
			</div>
		{/if}

		<!-- Open Sent Orders (Quick Receive / Check-In) -->
		{#if sentSessions.length > 0}
			<section class="space-y-3" aria-label="Sent orders awaiting delivery">
				<h2 class="px-1 text-xs font-bold tracking-wider text-ink-primary uppercase">
					Sent Orders — Tap to Receive &amp; Check Costs
				</h2>
				<div class="space-y-2.5">
					{#each sentSessions as sess (sess.id)}
						<article class="rounded-2xl border border-border-sage bg-white p-4 shadow-xs">
							<div class="flex flex-wrap items-center justify-between gap-3">
								<div>
									<div class="flex flex-wrap items-center gap-2">
										<p class="text-sm font-bold text-ink-primary">{sess.supplierName}</p>
										<StatusPill tone="info" label={sess.windowLabel} />
										<StatusPill tone="caution" label="Sent" />
									</div>
									<p class="mt-0.5 text-xs text-ink-muted tabular-nums">
										{sess.totalPacks} packs · {formatUKDate(sess.orderedAt ?? sess.createdAt)}
										{#if sess.totalEstimatedPence !== null}
											· Est. {formatPence(sess.totalEstimatedPence)}
										{/if}
									</p>
								</div>

								<button
									type="button"
									onclick={() => openCheckIn(sess)}
									class="inline-flex min-h-10 items-center gap-2 rounded-xl border border-border-mid bg-surface-subtle px-3.5 py-2 text-xs font-semibold text-ink-primary hover:bg-surface-tint"
								>
									<PackageCheck class="size-4" />
									<span>{checkingInSessionId === sess.id ? 'Close' : 'Receive / Check-In'}</span>
								</button>
							</div>

							{#if checkingInSessionId === sess.id}
								<form
									method="POST"
									action="?/receiveSession"
									use:enhance={() => {
										saving = true;
										return async ({ update }) => {
											await update();
											checkingInSessionId = null;
											saving = false;
										};
									}}
									class="mt-4 space-y-3 border-t border-border-sage pt-4"
								>
									<input type="hidden" name="payload" value={buildCheckInPayload(sess)} />
									<p class="text-xs text-ink-muted">
										{workspace.canReadCost
											? 'Confirm delivery and update any pack cost that changed on the delivery note (automatically tracks price creep).'
											: 'Confirm this delivery has arrived on site.'}
									</p>

									<div class="space-y-2">
										{#each sess.lines.filter((l) => l.orderedPacks > 0) as line (line.id)}
											<div
												class="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border-sage bg-surface-subtle px-3 py-2"
											>
												<div class="min-w-0">
													<p class="text-sm font-semibold text-ink-primary">
														{line.orderedPacks} × {line.itemName}
													</p>
													<p class="text-xs text-ink-muted">{line.packLabel}</p>
												</div>
												{#if workspace.canReadCost}
													<label
														class="flex items-center gap-1.5 text-xs font-semibold text-ink-primary"
													>
														<span>£/pack</span>
														<input
															type="number"
															inputmode="decimal"
															step="0.01"
															min="0"
															aria-label={`Received pack cost for ${line.itemName}`}
															value={checkInCosts[line.itemId] ?? ''}
															oninput={(e) => {
																checkInCosts = {
																	...checkInCosts,
																	[line.itemId]: (e.currentTarget as HTMLInputElement).value
																};
															}}
															class="min-h-10 w-24 rounded-lg border border-border-mid bg-white px-2.5 text-right text-sm font-bold text-ink-primary tabular-nums"
														/>
													</label>
												{/if}
											</div>
										{/each}
									</div>

									<button
										type="submit"
										disabled={saving}
										class="inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-xl bg-sage-accent px-4 py-2.5 text-sm font-semibold text-white hover:bg-sage-hover disabled:opacity-60 sm:w-auto"
									>
										<Check class="size-4" />
										<span>Confirm Delivery Received</span>
									</button>
								</form>
							{/if}
						</article>
					{/each}
				</div>
			</section>
		{/if}

		<!-- Recent Drafts Summary -->
		{#if draftSessions.length > 0}
			<details class="rounded-2xl border border-border-sage bg-white p-4 shadow-xs">
				<summary class="cursor-pointer text-xs font-bold tracking-wider text-ink-primary uppercase">
					Saved Draft Passes ({draftSessions.length})
				</summary>
				<div class="mt-3 divide-y divide-border-sage">
					{#each draftSessions as draft (draft.id)}
						<div class="flex items-center justify-between py-2 text-xs">
							<span class="font-semibold text-ink-primary">
								{draft.supplierName} · {draft.windowLabel}
							</span>
							<span class="text-ink-muted tabular-nums">
								{draft.totalPacks} packs · {formatUKDate(draft.createdAt)}
							</span>
						</div>
					{/each}
				</div>
			</details>
		{/if}

		<!-- Sticky Bottom Action Bar -->
		{#if supplierActiveItems.length > 0}
			<div
				data-testid="walk-sticky-bar"
				class="sticky bottom-16 z-20 mx-0 rounded-2xl border border-pine-light bg-pine-dark p-3.5 text-white shadow-lg md:bottom-2 md:p-4"
			>
				<div class="flex flex-wrap items-center justify-between gap-3">
					<div class="min-w-0">
						<p class="text-xs font-medium text-mint-soft">
							{summary.totalItemsToOrder} item{summary.totalItemsToOrder === 1 ? '' : 's'} to order
						</p>
						<p class="text-lg font-bold tracking-tight text-white tabular-nums">
							{summary.totalPacks} pack{summary.totalPacks === 1 ? '' : 's'}
							{#if summary.totalCostPence !== null}
								<span class="ml-1.5 text-sm font-semibold text-mint-light">
									· Est. {formatPence(summary.totalCostPence)}
								</span>
							{/if}
						</p>
					</div>

					<div class="flex flex-wrap items-center gap-2">
						<form
							method="POST"
							action="?/saveSession"
							use:enhance={() => {
								saving = true;
								return async ({ result, update }) => {
									await update();
									saving = false;
									if (result.type === 'success') {
										clearDeviceDraft(false);
									}
								};
							}}
						>
							<input type="hidden" name="payload" value={buildSessionPayload('draft')} />
							<button
								type="submit"
								disabled={saving || !workspace.canCount}
								class="inline-flex min-h-11 items-center gap-1.5 rounded-xl border border-white/25 bg-white/10 px-3.5 py-2 text-xs font-semibold text-white transition hover:bg-white/20 disabled:opacity-50"
							>
								<Save class="size-4" />
								<span>Save Draft</span>
							</button>
						</form>

						<form
							method="POST"
							action="?/saveSession"
							use:enhance={() => {
								saving = true;
								const message = buildCurrentDispatchMessage();
								const supName = selectedSupplier?.name ?? 'Supplier';
								const links = buildOrderDispatchLinks({
									channel: selectedSupplier?.orderingChannel,
									phone: selectedSupplier?.orderPhone,
									email: selectedSupplier?.orderEmail,
									subject: `Order for ${cafeName} — ${branchName} (${activeWindowLabel})`,
									message
								});
								return async ({ result, update }) => {
									await update();
									saving = false;
									if (result.type === 'success') {
										clearDeviceDraft(false);
										if (message) {
											await copyText(message);
											dispatchToast = {
												supplierName: supName,
												message,
												whatsappUrl: links.whatsappUrl,
												mailtoUrl: links.mailtoUrl,
												smsUrl: links.smsUrl
											};
										}
									}
								};
							}}
						>
							<input type="hidden" name="payload" value={buildSessionPayload('sent')} />
							<button
								type="submit"
								disabled={saving || !workspace.canCount || summary.totalPacks <= 0}
								class="inline-flex min-h-11 items-center gap-2 rounded-xl bg-sage-accent px-4 py-2 text-xs font-bold text-white shadow-xs transition hover:bg-sage-hover disabled:opacity-50 sm:text-sm"
							>
								<Send class="size-4" />
								<span>Copy Order &amp; Mark Sent</span>
							</button>
						</form>
					</div>
				</div>
			</div>
		{/if}
	{/if}
</div>
