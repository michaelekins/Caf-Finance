<script lang="ts">
	import { invalidateAll } from '$app/navigation';
	import {
		AlertTriangle,
		BarChart3,
		Check,
		ClipboardCopy,
		Droplets,
		Lock,
		Tag,
		TrendingUp,
		Upload
	} from '@lucide/svelte';
	import StatusPill from '#lib/components/StatusPill.svelte';
	import { formatPence, UK_CAFE_COGS_BAND } from '#lib/domain/inventory';
	import { formatPct, formatUKDate } from '#lib/format';
	import type { InventoryWorkspaceData } from '#lib/server/stores/inventory.store';

	interface Props {
		workspace: InventoryWorkspaceData;
	}

	let { workspace }: Props = $props();

	let csvText = $state('');
	let importing = $state(false);
	let importMessage = $state('');
	let importError = $state('');
	let copiedBrief = $state(false);

	async function copyPriceBrief(): Promise<void> {
		if (!workspace.priceBumpBrief?.briefText) return;
		try {
			await navigator.clipboard.writeText(workspace.priceBumpBrief.briefText);
			copiedBrief = true;
			setTimeout(() => (copiedBrief = false), 2000);
		} catch {
			// Ignore if clipboard blocked
		}
	}

	const cogs = $derived(workspace.rollingCogs);

	// Clamp gauge pointer between 0% and 50% CoGS range for clean visual band
	const cogsGaugeLeftPct = $derived.by(() => {
		if (!cogs || cogs.cogsPercent === null) return null;
		return Math.max(0, Math.min(100, (cogs.cogsPercent / 50) * 100));
	});

	async function submitCategoryCsv(): Promise<void> {
		if (!csvText.trim()) return;
		importing = true;
		importMessage = '';
		importError = '';
		try {
			const res = await fetch('/api/inventory/till-category-sales', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ branchId: workspace.branchId, csv: csvText })
			});
			const data = (await res.json()) as { error?: string; upserted?: number };
			if (!res.ok) {
				importError = data.error || 'Import failed.';
				return;
			}
			importMessage = `Imported ${data.upserted ?? 0} category sales rows (read-only).`;
			csvText = '';
			await invalidateAll();
		} catch (err) {
			importError = err instanceof Error ? err.message : 'Network error importing CSV.';
		} finally {
			importing = false;
		}
	}
</script>

<div class="space-y-6">
	{#if !workspace.canReadCost}
		<section class="rounded-2xl border border-border-sage bg-white p-6 text-center shadow-xs">
			<div
				class="mx-auto flex size-11 items-center justify-center rounded-xl border border-border-sage bg-surface-tint text-pine-dark"
			>
				<Lock class="size-5" />
			</div>
			<h2 class="mt-3 text-base font-bold text-ink-primary">
				Cost &amp; margin data is restricted
			</h2>
			<p class="mt-1 text-xs text-ink-muted">
				Your role can run Walk &amp; Order passes and manage par quantities, while owner/admin
				accounts view pack costs, CoGS %, and supplier price-creep alerts.
			</p>
		</section>
	{:else}
		<!-- 1. Rolling 4-Week CoGS % & Gross Margin Card -->
		<section class="rounded-2xl border border-border-sage bg-white p-5 shadow-xs sm:p-6">
			<div class="flex flex-wrap items-start justify-between gap-3">
				<div>
					<p class="text-xs font-bold tracking-wider text-ink-muted uppercase">
						Rolling 4-Week CoGS &amp; Gross Margin
					</p>
					<div class="mt-2 flex flex-wrap items-baseline gap-3">
						{#if cogs && cogs.cogsPercent !== null}
							<span class="text-3xl font-bold tracking-tight text-ink-primary tabular-nums">
								{formatPct(cogs.cogsPercent)}
							</span>
							<span class="text-sm font-semibold text-ink-muted tabular-nums">
								CoGS · {formatPct(cogs.grossMarginPercent ?? 0)} Gross Margin
							</span>
						{:else}
							<span class="text-xl font-bold text-ink-primary">Needs 2 Stock Snapshots</span>
						{/if}
					</div>
				</div>

				{#if cogs}
					{#if cogs.status === 'healthy'}
						<StatusPill tone="pass" dot label="Healthy (25–32%)" />
					{:else if cogs.status === 'watch'}
						<StatusPill tone="caution" dot label="Watch (>32%)" />
					{:else if cogs.status === 'high'}
						<StatusPill tone="critical" dot label="High (>36%)" />
					{:else}
						<StatusPill tone="neutral" dot label={`${cogs.snapshotCount}/2 Snapshots`} />
					{/if}
				{/if}
			</div>

			<!-- Target Band Gauge (0% to 50% scale) -->
			<div class="mt-5">
				<div class="relative h-3 w-full overflow-hidden rounded-full bg-surface-tint">
					<div
						class="absolute inset-y-0 bg-status-pass-soft"
						style={`left: ${(UK_CAFE_COGS_BAND.healthyMinPct / 50) * 100}%; width: ${((UK_CAFE_COGS_BAND.healthyMaxPct - UK_CAFE_COGS_BAND.healthyMinPct) / 50) * 100}%;`}
					></div>
					<div
						class="absolute inset-y-0 bg-status-warn-soft"
						style={`left: ${(UK_CAFE_COGS_BAND.healthyMaxPct / 50) * 100}%; width: ${((UK_CAFE_COGS_BAND.watchMaxPct - UK_CAFE_COGS_BAND.healthyMaxPct) / 50) * 100}%;`}
					></div>
					<div
						class="absolute inset-y-0 right-0 bg-status-danger-soft"
						style={`left: ${(UK_CAFE_COGS_BAND.watchMaxPct / 50) * 100}%;`}
					></div>
					{#if cogsGaugeLeftPct !== null}
						<div
							class="absolute top-0 bottom-0 w-1 -translate-x-1/2 rounded-full bg-pine-dark"
							style={`left: ${cogsGaugeLeftPct}%;`}
						></div>
					{/if}
				</div>
				<div
					class="mt-1.5 flex justify-between text-[11px] font-medium text-ink-muted tabular-nums"
				>
					<span>0%</span>
					<span>Target 25–32%</span>
					<span>36%</span>
					<span>50%+</span>
				</div>
			</div>

			{#if cogs && cogs.status !== 'insufficient_data'}
				<div class="mt-5 grid grid-cols-2 gap-3 sm:grid-cols-4">
					<div class="rounded-xl border border-border-sage bg-surface-subtle p-3">
						<p class="text-[11px] font-semibold text-ink-muted uppercase">Opening Stock</p>
						<p class="mt-1 text-base font-bold text-ink-primary tabular-nums">
							{formatPence(cogs.openingStockPence)}
						</p>
					</div>
					<div class="rounded-xl border border-border-sage bg-surface-subtle p-3">
						<p class="text-[11px] font-semibold text-ink-muted uppercase">
							Purchases ({cogs.purchasesSource === 'wdb_goods' ? 'WDB' : 'Orders'})
						</p>
						<p class="mt-1 text-base font-bold text-ink-primary tabular-nums">
							{formatPence(cogs.purchasesPence)}
						</p>
					</div>
					<div class="rounded-xl border border-border-sage bg-surface-subtle p-3">
						<p class="text-[11px] font-semibold text-ink-muted uppercase">Closing Stock</p>
						<p class="mt-1 text-base font-bold text-ink-primary tabular-nums">
							{formatPence(cogs.closingStockPence)}
						</p>
					</div>
					<div class="rounded-xl border border-border-sage bg-surface-subtle p-3">
						<p class="text-[11px] font-semibold text-ink-muted uppercase">4-Wk Net Sales</p>
						<p class="mt-1 text-base font-bold text-ink-primary tabular-nums">
							{formatPence(cogs.netSalesPence)}
						</p>
					</div>
				</div>
			{:else}
				<p
					class="mt-4 rounded-xl border border-border-sage bg-surface-subtle px-3.5 py-2.5 text-xs text-ink-primary"
				>
					Every completed Walk &amp; Order pass automatically records a stock valuation snapshot.
					Once at least 2 passes are logged alongside WDB net till sales, rolling CoGS % calculates
					automatically — zero manual waste logs required.
				</p>
			{/if}
		</section>

		<!-- 2. Supplier Price-Creep Alerts (>= 3%) -->
		<section class="rounded-2xl border border-border-sage bg-white p-5 shadow-xs sm:p-6">
			<div class="flex flex-wrap items-center justify-between gap-2">
				<div class="flex items-center gap-2">
					<AlertTriangle class="size-4.5 text-ink-primary" />
					<h2 class="text-base font-bold text-ink-primary">Supplier Price-Creep Alerts (up 3%+)</h2>
				</div>
				<span class="text-xs font-semibold text-ink-muted tabular-nums">
					{workspace.priceCreepAlerts.length} alert{workspace.priceCreepAlerts.length === 1
						? ''
						: 's'}
				</span>
			</div>

			{#if workspace.priceCreepAlerts.length === 0}
				<p
					class="mt-4 rounded-xl border border-border-sage bg-surface-subtle px-4 py-5 text-center text-xs text-ink-muted"
				>
					No supplier price jumps of 3% or more recorded yet. Update a pack cost during delivery
					check-in or verify a supplier invoice to trigger tracking automatically.
				</p>
			{:else}
				<div class="mt-4 divide-y divide-border-sage">
					{#each workspace.priceCreepAlerts as alert (alert.id)}
						<div class="flex flex-wrap items-center justify-between gap-3 py-3">
							<div class="min-w-0">
								<div class="flex flex-wrap items-center gap-2">
									<p class="text-sm font-bold text-ink-primary">{alert.itemName}</p>
									<StatusPill
										tone={alert.pctChange >= 8 ? 'critical' : 'caution'}
										dot
										label={`+${alert.pctChange.toFixed(1)}%`}
									/>
								</div>
								<p class="mt-0.5 text-xs text-ink-muted tabular-nums">
									{alert.supplierName} · {formatPence(alert.previousCostPence)} &rarr;
									{formatPence(alert.newCostPence)} ({alert.packLabel}) ·
									{formatUKDate(alert.recordedAt)}
								</p>
							</div>

							<div class="text-right tabular-nums">
								<p class="text-sm font-bold text-ink-primary">
									{formatPence(alert.annualisedImpactPence)}/yr
								</p>
								<p class="text-[11px] text-ink-muted">
									{formatPence(alert.monthlyImpactPence)}/mo · {alert.avgWeeklyPacks} pk/wk{alert.estimatedVolume
										? ' (est.)'
										: ''}
								</p>
							</div>
						</div>
					{/each}
				</div>
			{/if}
		</section>

		<!-- 2b. Next Till Price-Update Sheet (Read-Only Advisory, Gated by readCost) -->
		<section class="rounded-2xl border border-border-sage bg-white p-5 shadow-xs sm:p-6">
			<div class="flex flex-wrap items-start justify-between gap-3">
				<div>
					<div class="flex items-center gap-2">
						<Tag class="size-4.5 text-ink-primary" />
						<h2 class="text-base font-bold text-ink-primary">Next Till Price-Update Sheet</h2>
					</div>
					<p class="mt-1 text-xs text-ink-muted">
						Read-only quarterly menu bump brief generated from active 3%+ supplier hikes. Never
						pushes prices directly to your till.
					</p>
				</div>
				{#if workspace.priceBumpBrief}
					<button
						type="button"
						onclick={copyPriceBrief}
						class="inline-flex min-h-10 items-center gap-1.5 rounded-xl bg-pine-dark px-3.5 py-2 text-xs font-semibold text-white hover:bg-pine-mid"
					>
						{#if copiedBrief}
							<Check class="size-3.5" />
							<span>Copied Brief</span>
						{:else}
							<ClipboardCopy class="size-3.5" />
							<span>Copy Brief for Till Update</span>
						{/if}
					</button>
				{/if}
			</div>

			{#if !workspace.priceBumpBrief || workspace.priceBumpBrief.items.length === 0}
				<p
					class="mt-4 rounded-xl border border-border-sage bg-surface-subtle px-4 py-5 text-center text-xs text-ink-muted"
				>
					No menu price bumps recommended yet — no active supplier price-creep alerts above 3%.
				</p>
			{:else}
				<div class="mt-4 overflow-x-auto">
					<table class="w-full min-w-[520px] text-left text-xs">
						<thead class="bg-table-head text-mint-light uppercase">
							<tr>
								<th class="rounded-l-lg px-3 py-2.5">Item</th>
								<th class="px-3 py-2.5 text-right">Hike</th>
								<th class="px-3 py-2.5 text-right">Extra / Serving</th>
								<th class="px-3 py-2.5 text-right">Suggested Bump</th>
								<th class="rounded-r-lg px-3 py-2.5 text-right">Margin Protected / Yr</th>
							</tr>
						</thead>
						<tbody class="divide-y divide-border-sage tabular-nums">
							{#each workspace.priceBumpBrief.items as bump (bump.itemName)}
								<tr class="hover:bg-surface-subtle">
									<td class="px-3 py-2.5">
										<p class="font-bold text-ink-primary">{bump.itemName}</p>
										<p class="text-[11px] text-ink-muted">{bump.supplierName}</p>
									</td>
									<td class="px-3 py-2.5 text-right">
										<StatusPill tone="caution" label={`+${bump.pctChange.toFixed(1)}%`} />
									</td>
									<td class="px-3 py-2.5 text-right text-ink-primary">
										{formatPence(bump.extraCostPerServingPence)}
									</td>
									<td class="px-3 py-2.5 text-right font-bold text-ink-primary">
										+{formatPence(bump.suggestedMenuBumpPence)}
									</td>
									<td class="px-3 py-2.5 text-right font-bold text-ink-primary">
										{formatPence(bump.annualisedMarginProtectedPence)}
									</td>
								</tr>
							{/each}
						</tbody>
					</table>
				</div>
				<p class="mt-3 text-right text-xs font-bold text-ink-primary tabular-nums">
					Total est. annualised margin protected: {formatPence(
						workspace.priceBumpBrief.totalAnnualisedProtectedPence
					)} (target GM {workspace.priceBumpBrief.targetGrossMarginPct}%)
				</p>
			{/if}
		</section>
	{/if}

	<!-- 2c. Drink Yield & Implicit Waste Proxy Cards -->
	{#if workspace.yieldMetrics.length > 0}
		<section class="rounded-2xl border border-border-sage bg-white p-5 shadow-xs sm:p-6">
			<div class="flex items-center gap-2">
				<Droplets class="size-4.5 text-ink-primary" />
				<h2 class="text-base font-bold text-ink-primary">Drink Yield &amp; Waste Proxy</h2>
			</div>
			<p class="mt-1 text-xs text-ink-muted">
				Compares real shelf consumption (or rolling orders) against linked till sales to spot
				over-pouring without manual barista waste logs.
			</p>

			<div class="mt-4 grid gap-3 sm:grid-cols-2">
				{#each workspace.yieldMetrics as ym (ym.itemId)}
					<article class="rounded-xl border border-border-sage bg-surface-subtle p-4">
						<div class="flex flex-wrap items-start justify-between gap-2">
							<div>
								<h3 class="text-sm font-bold text-ink-primary">{ym.itemName}</h3>
								<p class="text-[11px] text-ink-muted tabular-nums">
									Target: {ym.benchmarkMinPer100}–{ym.benchmarkMaxPer100}
									{ym.baseUnit} / 100 sales · {ym.basis === 'stock_delta'
										? 'Shelf delta'
										: 'Order proxy'}
								</p>
							</div>
							{#if ym.status === 'healthy' || ym.status === 'efficient'}
								<StatusPill
									tone="pass"
									dot
									label={ym.status === 'efficient' ? 'Efficient' : 'Healthy'}
								/>
							{:else if ym.status === 'leakage_watch'}
								<StatusPill tone="caution" dot label="Leakage Watch" />
							{:else if ym.status === 'high_waste'}
								<StatusPill tone="critical" dot label="High Waste" />
							{:else}
								<StatusPill tone="neutral" label="Needs Data" />
							{/if}
						</div>

						<div class="mt-3 flex items-baseline justify-between gap-2 tabular-nums">
							<p class="text-lg font-bold text-ink-primary">
								{#if ym.actualPer100 !== null}
									{ym.actualPer100}
									{ym.baseUnit}
									<span class="text-xs font-medium text-ink-muted">/ 100 sales</span>
								{:else}
									—
								{/if}
							</p>
							{#if workspace.canReadCost && ym.estimatedWeeklyLeakagePence !== null && ym.estimatedWeeklyLeakagePence > 0}
								<span class="text-xs font-bold text-ink-primary">
									Est. {formatPence(ym.estimatedWeeklyLeakagePence)}/wk waste
								</span>
							{/if}
						</div>
					</article>
				{/each}
			</div>
		</section>
	{/if}

	<!-- 3. Usage & Spend Ratio Panel (Implicit Waste Tracker) -->
	<section class="rounded-2xl border border-border-sage bg-white p-5 shadow-xs sm:p-6">
		<div class="flex flex-wrap items-center justify-between gap-2">
			<div class="flex items-center gap-2">
				<BarChart3 class="size-4.5 text-ink-primary" />
				<h2 class="text-base font-bold text-ink-primary">Usage &amp; Spend Ratio</h2>
			</div>
			<StatusPill
				tone={workspace.tillSalesSummary.hasCategorySales ? 'pass' : 'neutral'}
				label={workspace.tillSalesSummary.hasCategorySales
					? 'Category Sales Linked'
					: 'Total Till Sales Only'}
			/>
		</div>
		<p class="mt-1 text-xs text-ink-muted">
			Read-only till net sales paired with weekly order passes to spot over-pouring or waste trends.
		</p>

		{#if workspace.usageRatios.length === 0}
			<p
				class="mt-4 rounded-xl border border-border-sage bg-surface-subtle px-4 py-5 text-center text-xs text-ink-muted"
			>
				No WDB trading weeks with sales found yet for this branch.
			</p>
		{:else}
			<div class="mt-4 overflow-x-auto">
				<table class="w-full min-w-[520px] text-left text-xs">
					<thead class="bg-table-head text-mint-light uppercase">
						<tr>
							<th class="rounded-l-lg px-3 py-2.5">Week Ending</th>
							<th class="px-3 py-2.5 text-right">Net Sales</th>
							{#if workspace.canReadCost}
								<th class="px-3 py-2.5 text-right">Orders Est.</th>
								<th class="px-3 py-2.5 text-right">Spend / £1k Sales</th>
							{/if}
							<th class="px-3 py-2.5 text-right">Units Ordered</th>
							<th class="rounded-r-lg px-3 py-2.5 text-right">Units / 100 Coffees</th>
						</tr>
					</thead>
					<tbody class="divide-y divide-border-sage tabular-nums">
						{#each workspace.usageRatios as row (row.weekEnding)}
							<tr class="hover:bg-surface-subtle">
								<td class="px-3 py-2.5 font-semibold text-ink-primary">
									{formatUKDate(row.weekEnding)}
								</td>
								<td class="px-3 py-2.5 text-right text-ink-primary">
									{formatPence(row.netSalesPence)}
								</td>
								{#if workspace.canReadCost}
									<td class="px-3 py-2.5 text-right text-ink-primary">
										{row.orderedSpendPence !== null ? formatPence(row.orderedSpendPence) : '—'}
									</td>
									<td class="px-3 py-2.5 text-right font-bold text-ink-primary">
										{row.spendPer1000GbpSalesPence !== null
											? formatPence(row.spendPer1000GbpSalesPence)
											: '—'}
									</td>
								{/if}
								<td class="px-3 py-2.5 text-right text-ink-primary">{row.unitsOrdered}</td>
								<td class="px-3 py-2.5 text-right text-ink-primary">
									{row.unitsPer100CoffeeDrinks !== null ? row.unitsPer100CoffeeDrinks : '—'}
								</td>
							</tr>
						{/each}
					</tbody>
				</table>
			</div>
		{/if}

		<!-- Optional Read-Only Till Category Sales CSV Import Hook -->
		{#if workspace.canManagePar}
			<details class="mt-5 rounded-xl border border-border-sage bg-surface-subtle p-4">
				<summary class="flex cursor-pointer items-center gap-2 text-xs font-bold text-ink-primary">
					<Upload class="size-4" />
					<span>Import Till Category Sales CSV (Read-Only Hook)</span>
				</summary>
				<div class="mt-3 space-y-2.5">
					<p class="text-xs text-ink-muted">
						Paste rows with headers <code>sale_date,category_key,units_sold,net_sales_gbp</code>
						(e.g. <code>2026-12-20,espresso_drinks,142,482.80</code>) to enable units per 100 coffee
						drinks ratios.
					</p>
					<textarea
						bind:value={csvText}
						rows="4"
						placeholder="sale_date,category_key,units_sold,net_sales_gbp&#10;2026-12-20,espresso_drinks,142,482.80"
						class="w-full rounded-xl border border-border-mid bg-white p-3 font-mono text-xs text-ink-primary"
					></textarea>
					{#if importError}
						<p
							class="rounded-lg border border-status-danger/45 bg-status-danger-soft px-3 py-2 text-xs font-semibold text-ink-primary"
						>
							{importError}
						</p>
					{/if}
					{#if importMessage}
						<p
							class="rounded-lg border border-status-pass/45 bg-status-pass-soft px-3 py-2 text-xs font-semibold text-ink-primary"
						>
							{importMessage}
						</p>
					{/if}
					<button
						type="button"
						disabled={importing || !csvText.trim()}
						onclick={submitCategoryCsv}
						class="inline-flex min-h-10 items-center gap-2 rounded-xl bg-pine-dark px-4 py-2 text-xs font-semibold text-white hover:bg-pine-mid disabled:opacity-50"
					>
						<TrendingUp class="size-3.5" />
						<span>{importing ? 'Importing...' : 'Import Category Sales'}</span>
					</button>
				</div>
			</details>
		{/if}
	</section>
</div>
