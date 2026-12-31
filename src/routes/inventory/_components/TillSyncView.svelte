<script lang="ts">
	import { enhance } from '$app/forms';
	import { invalidateAll } from '$app/navigation';
	import { SvelteMap } from 'svelte/reactivity';
	import {
		Check,
		ClipboardCopy,
		FileSpreadsheet,
		Sparkles,
		Terminal,
		Upload
	} from '@lucide/svelte';
	import StatusPill from '#lib/components/StatusPill.svelte';
	import { TILL_PLU_CATEGORIES, type TillPluCategoryKey } from '#lib/domain/till-parser';
	import { formatUKDate } from '#lib/format';
	import type { InventoryWorkspaceData } from '#lib/server/stores/inventory.store';

	interface Props {
		workspace: InventoryWorkspaceData;
	}

	let { workspace }: Props = $props();

	let uploading = $state(false);
	let uploadMessage = $state('');
	let uploadError = $state('');
	let fallbackDate = $state('');
	let copiedCli = $state(false);
	let selectedCats = new SvelteMap<string, TillPluCategoryKey>();
	let selectedMults = new SvelteMap<string, string>();

	const cliSnippet =
		'npx tsx scripts/till-ingest.ts --watch-dir "C:\\TillExports" --url "https://your-portal.netlify.app" --token "$TILL_API_TOKEN"';

	async function handleFileUpload(event: Event): Promise<void> {
		const input = event.currentTarget as HTMLInputElement;
		const file = input.files?.[0];
		if (!file) return;
		await uploadFile(file);
		input.value = '';
	}

	async function uploadFile(file: File): Promise<void> {
		uploading = true;
		uploadMessage = '';
		uploadError = '';
		try {
			const fd = new FormData();
			fd.set('branchId', workspace.branchId);
			fd.set('file', file);
			if (fallbackDate.trim()) fd.set('fallbackDate', fallbackDate.trim());
			const res = await fetch('/api/inventory/till-plu-import', { method: 'POST', body: fd });
			const data = (await res.json()) as {
				error?: string;
				duplicate?: boolean;
				rowsProcessed?: number;
				autoRulesCreated?: number;
				unmappedPluCount?: number;
			};
			if (!res.ok) {
				uploadError = data.error || 'Import failed.';
				return;
			}
			uploadMessage = data.duplicate
				? `Duplicate skipped safely — "${file.name}" was already imported.`
				: `Imported ${data.rowsProcessed ?? 0} PLU rows (${data.autoRulesCreated ?? 0} auto-mapped, ${data.unmappedPluCount ?? 0} unmapped queued).`;
			await invalidateAll();
		} catch (err) {
			uploadError = err instanceof Error ? err.message : 'Network error uploading export.';
		} finally {
			uploading = false;
		}
	}

	async function copyCli(): Promise<void> {
		try {
			await navigator.clipboard.writeText(cliSnippet);
			copiedCli = true;
			setTimeout(() => (copiedCli = false), 2000);
		} catch {
			// Ignore if clipboard blocked
		}
	}

	function getCat(norm: string): TillPluCategoryKey {
		return selectedCats.get(norm) ?? 'tea_soft';
	}

	function usesMilk(cat: TillPluCategoryKey): boolean {
		return cat === 'coffee_dairy' || cat === 'coffee_alt_milk';
	}
</script>

<div class="space-y-6">
	<!-- 1. Raw Till CSV / TSV Uploader -->
	<section class="rounded-2xl border border-border-sage bg-white p-5 shadow-xs sm:p-6">
		<div class="flex flex-wrap items-start justify-between gap-3">
			<div>
				<div class="flex items-center gap-2">
					<FileSpreadsheet class="size-4.5 text-ink-primary" />
					<h2 class="text-base font-bold text-ink-primary">Read-Only Till PLU Export Importer</h2>
				</div>
				<p class="mt-1 text-xs text-ink-muted">
					Drop raw Sage, Square, Zettle, ICRTouch, or Goodtill CSV/TSV product reports. Duplicate
					files are automatically skipped by SHA-256 fingerprint.
				</p>
			</div>

			<StatusPill tone="pass" dot label={`${workspace.pluMappingCount} Rules Active`} />
		</div>

		<div class="mt-4 grid gap-3 sm:grid-cols-3">
			<label
				class="flex cursor-pointer flex-col items-center justify-center rounded-xl border border-dashed border-border-strong bg-surface-subtle p-5 text-center transition hover:bg-surface-tint sm:col-span-2"
			>
				<Upload class="size-5 text-ink-primary" />
				<span class="mt-2 text-sm font-bold text-ink-primary">
					{uploading ? 'Processing export...' : 'Choose CSV / TSV / TXT File'}
				</span>
				<span class="mt-0.5 text-xs text-ink-muted">
					Auto-detects comma, semicolon, or tab delimiters &amp; UK dates
				</span>
				<input
					type="file"
					accept=".csv,.tsv,.txt"
					class="sr-only"
					disabled={uploading || !workspace.canManagePar}
					onchange={handleFileUpload}
				/>
			</label>

			<div
				class="flex flex-col justify-between gap-3 rounded-xl border border-border-sage bg-surface-subtle p-4"
			>
				<label class="block text-xs font-semibold text-ink-primary">
					Date Override (optional)
					<input
						type="date"
						bind:value={fallbackDate}
						class="mt-1 min-h-10 w-full rounded-lg border border-border-mid bg-white px-2.5 text-xs text-ink-primary tabular-nums"
					/>
					<span class="mt-1 block text-[11px] font-normal text-ink-muted">
						Only for single-day exports missing a date column.
					</span>
				</label>

				{#if workspace.canManagePar}
					<form
						method="POST"
						action="?/loadDemoTillData&tab=till"
						data-surface="till.load-demo-form"
						use:enhance={() => {
							uploading = true;
							return async ({ update }) => {
								await update();
								uploading = false;
							};
						}}
					>
						<button
							type="submit"
							disabled={uploading}
							class="inline-flex min-h-10 w-full items-center justify-center gap-1.5 rounded-lg bg-pine-dark px-3 py-2 text-xs font-semibold text-white hover:bg-pine-mid disabled:opacity-50"
						>
							<Sparkles class="size-3.5" />
							<span>Load 6-Week Sample Data</span>
						</button>
					</form>
				{/if}
			</div>
		</div>

		{#if uploadError}
			<p
				class="mt-3 rounded-xl border border-status-danger/45 bg-status-danger-soft px-3.5 py-2.5 text-xs font-semibold text-ink-primary"
			>
				{uploadError}
			</p>
		{/if}
		{#if uploadMessage}
			<p
				class="mt-3 rounded-xl border border-status-pass/45 bg-status-pass-soft px-3.5 py-2.5 text-xs font-semibold text-ink-primary"
			>
				{uploadMessage}
			</p>
		{/if}
	</section>

	<!-- 2. Unmapped PLU Triage Queue -->
	<section class="rounded-2xl border border-border-sage bg-white p-5 shadow-xs sm:p-6">
		<div class="flex flex-wrap items-center justify-between gap-2">
			<div>
				<h2 class="text-base font-bold text-ink-primary">Unmapped PLU Triage Queue</h2>
				<p class="text-xs text-ink-muted">
					Assign a category once — all historical rows backfill immediately without re-uploading.
				</p>
			</div>
			<StatusPill
				tone={workspace.unmappedPlus.length > 0 ? 'caution' : 'pass'}
				dot
				label={workspace.unmappedPlus.length > 0
					? `${workspace.unmappedPlus.length} To Map`
					: 'All Mapped'}
			/>
		</div>

		{#if workspace.unmappedPlus.length === 0}
			<p
				class="mt-4 rounded-xl border border-border-sage bg-surface-subtle px-4 py-5 text-center text-xs text-ink-muted"
			>
				No unmapped PLU items waiting. Every imported till line is classified cleanly.
			</p>
		{:else}
			<div class="mt-4 divide-y divide-border-sage">
				{#each workspace.unmappedPlus as plu (plu.id)}
					{@const chosenCat = getCat(plu.normalizedPluName)}
					<form
						method="POST"
						action="?/resolveUnmappedPlu&tab=till"
						use:enhance
						class="flex flex-wrap items-center justify-between gap-3 py-3"
					>
						<input type="hidden" name="normalizedPluName" value={plu.normalizedPluName} />
						<div class="min-w-0">
							<p class="text-sm font-bold text-ink-primary">{plu.rawPluName}</p>
							<p class="text-xs text-ink-muted tabular-nums">
								{plu.totalUnitsSeen} units seen
								{#if plu.lastSeenDate}
									· last {formatUKDate(plu.lastSeenDate)}
								{/if}
							</p>
						</div>

						<div class="flex flex-wrap items-center gap-2">
							<select
								name="categoryKey"
								aria-label={`Category for ${plu.rawPluName}`}
								value={chosenCat}
								onchange={(e) => {
									selectedCats.set(
										plu.normalizedPluName,
										(e.currentTarget as HTMLSelectElement).value as TillPluCategoryKey
									);
								}}
								class="min-h-10 rounded-xl border border-border-mid bg-surface-subtle px-3 text-xs font-semibold text-ink-primary"
							>
								{#each TILL_PLU_CATEGORIES as cat (cat.key)}
									<option value={cat.key}>{cat.label}</option>
								{/each}
							</select>

							{#if usesMilk(chosenCat)}
								<input
									name="milkMultiplier"
									type="number"
									step="0.05"
									min="0"
									max="5"
									aria-label={`Milk multiplier for ${plu.rawPluName}`}
									value={selectedMults.get(plu.normalizedPluName) ?? '1.0'}
									oninput={(e) => {
										selectedMults.set(
											plu.normalizedPluName,
											(e.currentTarget as HTMLInputElement).value
										);
									}}
									class="min-h-10 w-20 rounded-xl border border-border-mid bg-white px-2.5 text-center text-xs font-bold text-ink-primary tabular-nums"
								/>
							{/if}

							<button
								type="submit"
								disabled={!workspace.canManagePar}
								class="min-h-10 rounded-xl bg-sage-accent px-3.5 py-2 text-xs font-semibold text-white hover:bg-sage-hover disabled:opacity-50"
							>
								Save &amp; Backfill
							</button>
						</div>
					</form>
				{/each}
			</div>
		{/if}
	</section>

	<!-- 3. Import History Table -->
	<section class="rounded-2xl border border-border-sage bg-white p-5 shadow-xs sm:p-6">
		<h2 class="text-base font-bold text-ink-primary">Import History</h2>
		{#if workspace.tillImports.length === 0}
			<p
				class="mt-3 rounded-xl border border-border-sage bg-surface-subtle px-4 py-5 text-center text-xs text-ink-muted"
			>
				No till exports imported yet.
			</p>
		{:else}
			<div class="mt-3 overflow-x-auto">
				<table class="w-full min-w-[520px] text-left text-xs">
					<thead class="bg-table-head text-mint-light uppercase">
						<tr>
							<th class="rounded-l-lg px-3 py-2.5">Filename</th>
							<th class="px-3 py-2.5">Date Range</th>
							<th class="px-3 py-2.5 text-right">Rows</th>
							<th class="px-3 py-2.5 text-right">Unmapped</th>
							<th class="rounded-r-lg px-3 py-2.5 text-right">Status</th>
						</tr>
					</thead>
					<tbody class="divide-y divide-border-sage tabular-nums">
						{#each workspace.tillImports as run (run.id)}
							<tr class="hover:bg-surface-subtle">
								<td class="px-3 py-2.5 font-semibold text-ink-primary">
									{run.filename || 'till-export.csv'}
								</td>
								<td class="px-3 py-2.5 text-ink-muted">
									{run.dateRangeStart ? formatUKDate(run.dateRangeStart) : '—'} –
									{run.dateRangeEnd ? formatUKDate(run.dateRangeEnd) : '—'}
								</td>
								<td class="px-3 py-2.5 text-right text-ink-primary">{run.rowsProcessed}</td>
								<td class="px-3 py-2.5 text-right text-ink-primary">{run.unmappedPluCount}</td>
								<td class="px-3 py-2.5 text-right">
									<StatusPill
										tone={run.status === 'completed'
											? 'pass'
											: run.status === 'needs_mapping'
												? 'caution'
												: 'neutral'}
										label={run.status === 'needs_mapping'
											? 'Needs Mapping'
											: run.status === 'duplicate_skipped'
												? 'Duplicate'
												: 'Completed'}
									/>
								</td>
							</tr>
						{/each}
					</tbody>
				</table>
			</div>
		{/if}
	</section>

	<!-- 4. Automated Watch-Dir CLI Helper -->
	<section class="rounded-2xl border border-border-sage bg-surface-subtle p-5 shadow-xs">
		<div class="flex flex-wrap items-center justify-between gap-2">
			<div class="flex items-center gap-2">
				<Terminal class="size-4 text-ink-primary" />
				<h3 class="text-sm font-bold text-ink-primary">Automated Drop-Folder CLI</h3>
			</div>
			<button
				type="button"
				onclick={copyCli}
				class="inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-border-mid bg-white px-3 py-1.5 text-xs font-semibold text-ink-primary hover:bg-surface-tint"
			>
				{#if copiedCli}
					<Check class="size-3.5" />
					<span>Copied</span>
				{:else}
					<ClipboardCopy class="size-3.5" />
					<span>Copy Command</span>
				{/if}
			</button>
		</div>
		<pre
			class="mt-2.5 overflow-x-auto rounded-xl border border-border-sage bg-pine-dark p-3 font-mono text-xs text-mint-light">{cliSnippet}</pre>
	</section>
</div>
