<script lang="ts">
	import { enhance } from '$app/forms';
	import { invalidateAll } from '$app/navigation';
	import {
		ArrowLeft,
		ArrowRight,
		CheckCircle2,
		ClipboardList,
		FileSpreadsheet,
		Gauge,
		Sparkles,
		Store,
		Upload,
		X
	} from '@lucide/svelte';
	import StatusPill from '#lib/components/StatusPill.svelte';
	import {
		CAFE_VOLUME_TIERS,
		formatPence,
		scaleParForVolumeTier,
		STARTER_CAFE_ITEMS,
		type CafeVolumeTier
	} from '#lib/domain/inventory';
	import type { InventoryWorkspaceData } from '#lib/server/stores/inventory.store';

	interface Props {
		workspace: InventoryWorkspaceData;
		onClose: () => void;
		onComplete: () => void;
	}

	let { workspace, onClose, onComplete }: Props = $props();

	let step = $state<1 | 2 | 3 | 4 | 5>(1);
	let selectedTier = $state<CafeVolumeTier>('steady');
	let targetGmPct = $state(70);
	let uploadingCsv = $state(false);
	let csvStatus = $state('');
	let csvError = $state('');
	let finishing = $state(false);

	const stepLabels = [
		{ num: 1 as const, label: 'Suppliers', icon: Store },
		{ num: 2 as const, label: 'Items', icon: ClipboardList },
		{ num: 3 as const, label: 'Volume & Pars', icon: Gauge },
		{ num: 4 as const, label: 'Till Export', icon: FileSpreadsheet },
		{ num: 5 as const, label: 'Ready', icon: CheckCircle2 }
	];

	const previewItems = $derived(
		STARTER_CAFE_ITEMS.map((item) => ({
			...item,
			scaledMonWed: scaleParForVolumeTier(item.monWedPar, item.packSize, selectedTier),
			scaledThuSun: scaleParForVolumeTier(item.thuSunPar, item.packSize, selectedTier)
		}))
	);

	const starterSuppliers = $derived([
		...new Map(STARTER_CAFE_ITEMS.map((i) => [i.supplierName, i.supplierChannel])).entries()
	]);

	async function handleCsvFile(event: Event): Promise<void> {
		const input = event.currentTarget as HTMLInputElement;
		const file = input.files?.[0];
		if (!file) return;
		uploadingCsv = true;
		csvStatus = '';
		csvError = '';
		try {
			const fd = new FormData();
			fd.set('branchId', workspace.branchId);
			fd.set('file', file);
			const res = await fetch('/api/inventory/till-plu-import', { method: 'POST', body: fd });
			const data = (await res.json()) as {
				error?: string;
				duplicate?: boolean;
				rowsProcessed?: number;
				unmappedPluCount?: number;
				autoRulesCreated?: number;
			};
			if (!res.ok) {
				csvError = data.error || 'Import failed.';
				return;
			}
			csvStatus = data.duplicate
				? 'File already imported (duplicate skipped safely).'
				: `Imported ${data.rowsProcessed ?? 0} rows · ${data.autoRulesCreated ?? 0} auto-mapped · ${data.unmappedPluCount ?? 0} unmapped PLUs queued.`;
			await invalidateAll();
		} catch (err) {
			csvError = err instanceof Error ? err.message : 'Network error uploading file.';
		} finally {
			uploadingCsv = false;
			input.value = '';
		}
	}
</script>

<section
	aria-label="5-Minute Guided Café Setup Wizard"
	class="rounded-2xl border border-border-strong bg-white p-5 shadow-md sm:p-6"
>
	<div class="flex flex-wrap items-start justify-between gap-3 border-b border-border-sage pb-4">
		<div>
			<p class="text-xs font-bold tracking-wider text-ink-muted uppercase">5-Minute Guided Setup</p>
			<h2 class="mt-0.5 text-xl font-bold text-ink-primary">Get Walk &amp; Order Ready</h2>
		</div>
		<button
			type="button"
			onclick={onClose}
			aria-label="Close setup wizard"
			class="rounded-lg border border-border-sage bg-surface-subtle p-2 text-ink-primary hover:bg-surface-tint"
		>
			<X class="size-4" />
		</button>
	</div>

	<!-- Step Progress Track -->
	<ol class="mt-4 grid grid-cols-5 gap-1.5">
		{#each stepLabels as s (s.num)}
			{@const Icon = s.icon}
			{@const active = step === s.num}
			{@const done = step > s.num}
			<li>
				<button
					type="button"
					onclick={() => (step = s.num)}
					class="flex w-full flex-col items-center gap-1 rounded-xl border px-1.5 py-2 text-[11px] font-semibold transition {active
						? 'border-pine-dark bg-pine-dark text-white'
						: done
							? 'border-status-pass/45 bg-status-pass-soft text-ink-primary'
							: 'border-border-sage bg-surface-subtle text-ink-muted'}"
				>
					<Icon class="size-3.5" />
					<span class="hidden truncate sm:inline">{s.label}</span>
					<span class="sm:hidden">{s.num}</span>
				</button>
			</li>
		{/each}
	</ol>

	<!-- Step Body -->
	<div class="mt-5 min-h-48">
		{#if step === 1}
			<div class="space-y-3">
				<h3 class="text-base font-bold text-ink-primary">Step 1: Core Café Suppliers</h3>
				<p class="text-xs text-ink-muted">
					We will ensure these 4 staple suppliers exist alongside your existing directory (no
					duplicates created). You can add phone numbers or emails later in Items &amp; Pars.
				</p>
				<div class="grid gap-2.5 sm:grid-cols-2">
					{#each starterSuppliers as [name, channel] (name)}
						<div
							class="flex items-center justify-between rounded-xl border border-border-sage bg-surface-subtle px-4 py-3"
						>
							<span class="text-sm font-bold text-ink-primary">{name}</span>
							<StatusPill tone="neutral" label={channel.toUpperCase()} />
						</div>
					{/each}
				</div>
			</div>
		{:else if step === 2}
			<div class="space-y-3">
				<h3 class="text-base font-bold text-ink-primary">Step 2: 9 High-Impact Café Items</h3>
				<p class="text-xs text-ink-muted">
					Grouped by physical shelf-walk zone so your first pass takes under 5 minutes.
					{#if !workspace.canReadCost}
						Pack costs are restricted to owner/admin roles.
					{/if}
				</p>
				<div class="grid gap-2 sm:grid-cols-2">
					{#each previewItems as item (item.name)}
						<div class="rounded-xl border border-border-sage bg-surface-subtle px-3.5 py-2.5">
							<div class="flex items-center justify-between gap-2">
								<p class="text-sm font-bold text-ink-primary">{item.name}</p>
								<span class="text-[11px] font-medium text-ink-muted">{item.storageZone}</span>
							</div>
							<p class="mt-0.5 text-xs text-ink-muted tabular-nums">
								{item.supplierName} · {item.packLabel}
								{#if workspace.canReadCost}
									· {formatPence(item.unitCostPence)}/pack
								{/if}
							</p>
						</div>
					{/each}
				</div>
			</div>
		{:else if step === 3}
			<div class="space-y-4">
				<h3 class="text-base font-bold text-ink-primary">Step 3: Pick Your Café Volume Tier</h3>
				<p class="text-xs text-ink-muted">
					We will pre-fill sensible Mon–Wed and Thu–Sun par levels. Smart Par nudges will fine-tune
					them once till sales roll in.
				</p>

				<div class="grid gap-2.5 sm:grid-cols-3">
					{#each CAFE_VOLUME_TIERS as tier (tier.key)}
						{@const active = selectedTier === tier.key}
						<button
							type="button"
							onclick={() => (selectedTier = tier.key)}
							class="rounded-xl border p-4 text-left transition {active
								? 'border-pine-dark bg-pine-dark text-white shadow-xs'
								: 'border-border-sage bg-surface-subtle text-ink-primary hover:bg-surface-tint'}"
						>
							<p class="text-sm font-bold">{tier.label}</p>
							<p
								class="mt-0.5 text-xs {active
									? 'bg-pine-dark text-mint-light'
									: 'bg-surface-subtle text-ink-primary'}"
							>
								{tier.detail}
							</p>
						</button>
					{/each}
				</div>

				{#if workspace.canReadCost}
					<label class="block max-w-xs text-xs font-semibold text-ink-primary">
						Target Gross Margin (%) for Till Price-Update Advice
						<input
							type="number"
							min="40"
							max="90"
							step="1"
							bind:value={targetGmPct}
							class="mt-1 min-h-10 w-full rounded-xl border border-border-mid bg-white px-3 text-sm font-bold text-ink-primary tabular-nums"
						/>
					</label>
				{/if}

				<div
					class="rounded-xl border border-border-sage bg-surface-subtle p-3 text-xs tabular-nums"
				>
					<p class="font-semibold text-ink-primary">Preview scaled pars ({selectedTier}):</p>
					<p class="mt-1 text-ink-muted">
						Whole Milk: {previewItems[0]?.scaledMonWed}L / {previewItems[0]?.scaledThuSun}L · Oat
						Milk: {previewItems[1]?.scaledMonWed}L / {previewItems[1]?.scaledThuSun}L · Espresso
						Beans: {previewItems[6]?.scaledMonWed}kg / {previewItems[6]?.scaledThuSun}kg
					</p>
				</div>
			</div>
		{:else if step === 4}
			<div class="space-y-4">
				<h3 class="text-base font-bold text-ink-primary">Step 4: Connect Read-Only Till Export</h3>
				<p class="text-xs text-ink-muted">
					Drop any raw Sage, Square, Zettle, ICRTouch, or Goodtill product CSV/TSV export, or load
					the realistic 6-week sample café dataset to test Smart Par nudges and yield tracking right
					away.
				</p>

				<div class="grid gap-3 sm:grid-cols-2">
					<label
						class="flex cursor-pointer flex-col items-center justify-center rounded-xl border border-dashed border-border-strong bg-surface-subtle p-5 text-center transition hover:bg-surface-tint"
					>
						<Upload class="size-5 text-ink-primary" />
						<span class="mt-2 text-xs font-bold text-ink-primary">
							{uploadingCsv ? 'Uploading...' : 'Upload Raw Till CSV / TSV'}
						</span>
						<span class="mt-0.5 text-[11px] text-ink-muted">Read-only · never alters till</span>
						<input
							type="file"
							accept=".csv,.tsv,.txt"
							class="sr-only"
							disabled={uploadingCsv}
							onchange={handleCsvFile}
						/>
					</label>

					<form
						method="POST"
						action="?/loadDemoTillData"
						use:enhance={() => {
							uploadingCsv = true;
							return async ({ result, update }) => {
								await update();
								uploadingCsv = false;
								if (result.type === 'success') {
									csvStatus = '6-week sample café till export loaded.';
								}
							};
						}}
						class="flex flex-col items-center justify-center rounded-xl border border-border-sage bg-surface-tint p-5 text-center"
					>
						<Sparkles class="size-5 text-ink-primary" />
						<p class="mt-2 text-xs font-bold text-ink-primary">Try With Sample Café Data</p>
						<button
							type="submit"
							disabled={uploadingCsv}
							class="mt-2 min-h-9 rounded-lg bg-pine-dark px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-pine-mid disabled:opacity-50"
						>
							Load 6-Week Sample Café Data
						</button>
					</form>
				</div>

				{#if csvError}
					<p
						class="rounded-lg border border-status-danger/45 bg-status-danger-soft px-3 py-2 text-xs font-semibold text-ink-primary"
					>
						{csvError}
					</p>
				{/if}
				{#if csvStatus}
					<p
						class="rounded-lg border border-status-pass/45 bg-status-pass-soft px-3 py-2 text-xs font-semibold text-ink-primary"
					>
						{csvStatus}
					</p>
				{/if}
				<p class="text-[11px] text-ink-muted">
					Current imports logged: {workspace.tillImports.length} · Unmapped PLUs waiting:
					{workspace.counts.unmappedPluCount}
				</p>
			</div>
		{:else}
			<div class="space-y-3 py-3 text-center">
				<div
					class="mx-auto flex size-12 items-center justify-center rounded-xl border border-status-pass/45 bg-status-pass-soft text-pine-dark"
				>
					<CheckCircle2 class="size-6" />
				</div>
				<h3 class="text-lg font-bold text-ink-primary">Ready to Walk &amp; Order</h3>
				<p class="mx-auto max-w-md text-xs text-ink-muted">
					Clicking finish loads your selected <strong class="text-ink-primary">
						{selectedTier}
					</strong>
					volume par targets, links milk &amp; coffee yield benchmarks, and opens Walk &amp; Order.
				</p>
			</div>
		{/if}
	</div>

	<!-- Footer Navigation -->
	<div
		class="mt-6 flex flex-wrap items-center justify-between gap-2 border-t border-border-sage pt-4"
	>
		<button
			type="button"
			disabled={step === 1}
			onclick={() => (step = Math.max(1, step - 1) as 1 | 2 | 3 | 4 | 5)}
			class="inline-flex min-h-10 items-center gap-1.5 rounded-xl border border-border-mid bg-white px-4 py-2 text-xs font-semibold text-ink-primary hover:bg-surface-subtle disabled:opacity-40"
		>
			<ArrowLeft class="size-4" />
			<span>Back</span>
		</button>

		{#if step < 5}
			<button
				type="button"
				onclick={() => (step = Math.min(5, step + 1) as 1 | 2 | 3 | 4 | 5)}
				class="inline-flex min-h-10 items-center gap-1.5 rounded-xl bg-sage-accent px-5 py-2 text-xs font-semibold text-white hover:bg-sage-hover"
			>
				<span>Next Step</span>
				<ArrowRight class="size-4" />
			</button>
		{:else}
			<form
				method="POST"
				action="?/completeOnboarding"
				use:enhance={() => {
					finishing = true;
					return async ({ result, update }) => {
						await update();
						finishing = false;
						if (result.type === 'success') onComplete();
					};
				}}
			>
				<input type="hidden" name="cafeVolumeTier" value={selectedTier} />
				<input type="hidden" name="targetGrossMarginPct" value={targetGmPct} />
				<input type="hidden" name="applyTierScaling" value="true" />
				<button
					type="submit"
					disabled={finishing}
					class="inline-flex min-h-11 items-center gap-2 rounded-xl bg-pine-dark px-5 py-2.5 text-sm font-bold text-white hover:bg-pine-mid disabled:opacity-60"
				>
					<CheckCircle2 class="size-4" />
					<span>{finishing ? 'Saving Setup...' : 'Finish & Open Walk & Order'}</span>
				</button>
			</form>
		{/if}
	</div>
</section>
