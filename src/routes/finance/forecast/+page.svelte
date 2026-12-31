<script lang="ts">
	import { enhance } from '$app/forms';
	import { Download, Pencil, RotateCcw, Save, Undo2, X } from '@lucide/svelte';
	import AndonPageStrip from '#lib/components/AndonPageStrip.svelte';
	import ContextStatBar from '#lib/components/ContextStatBar.svelte';
	import SimpleSvgChart from '#lib/components/SimpleSvgChart.svelte';
	import StatusPill from '#lib/components/StatusPill.svelte';
	import { evaluateCashRunwaySignal } from '#lib/domain/andon';
	import { downloadFile, formatGBP, formatPct, toCsv } from '#lib/format';
	import {
		DEFAULT_FORECAST_LEVERS,
		computeForecastProjection,
		formatMonthShort,
		type ForecastLevers
	} from '../finance-meta';
	import { penceToPounds, poundsToPence } from '#lib/domain/cashflow-forecast';
	import type { DetectedRecurringBill, RecurringCadence } from '#lib/domain/recurring-bills';
	import type { PageProps } from './$types';

	let { data, form }: PageProps = $props();

	let levers = $state<ForecastLevers>({ ...DEFAULT_FORECAST_LEVERS });
	let leversInitialized = $state(false);
	let overrides = $state<Record<string, number>>({});
	let scenarioName = $state('Working Forecast Plan');
	let activePreset = $state('base');

	// Inline recurring bill rule editor state
	let editingBillKey = $state<string | null>(null);
	let editAmountPounds = $state('');
	let editCadence = $state<RecurringCadence>('monthly');
	let editDueDay = $state('1');

	const ignoredRules = $derived(data.recurringRules.filter((r) => r.status === 'ignored'));

	function openBillEditor(bill: DetectedRecurringBill): void {
		editingBillKey = bill.merchantKey;
		editAmountPounds = penceToPounds(bill.amountPence).toFixed(2);
		editCadence = bill.cadence;
		editDueDay = String(bill.dueDay);
	}

	function closeBillEditor(): void {
		editingBillKey = null;
	}

	$effect(() => {
		if (!leversInitialized) {
			levers = {
				...data.defaultLevers,
				debtServiceMonthly: data.activeDebtMonthly || data.defaultLevers.debtServiceMonthly
			};
			leversInitialized = true;
		} else if (levers.debtServiceMonthly === 0 && data.activeDebtMonthly > 0) {
			levers.debtServiceMonthly = data.activeDebtMonthly;
		}
	});

	interface QuickPreset {
		id: string;
		label: string;
		desc: string;
		apply: () => ForecastLevers;
	}

	const PRESETS: readonly QuickPreset[] = [
		{
			id: 'base',
			label: '1. Base Run-Rate',
			desc: 'Current menu baseline',
			apply: () => ({ ...data.defaultLevers, debtServiceMonthly: data.activeDebtMonthly })
		},
		{
			id: 'roster',
			label: '2. Roster + NEST',
			desc: 'Current roster basis with NEST pension active',
			apply: () => ({
				...data.defaultLevers,
				payrollBasis: 'roster',
				includeNest: true,
				debtServiceMonthly: data.activeDebtMonthly
			})
		},
		{
			id: 'full_statutory',
			label: '3. Full Statutory + Debt',
			desc: 'Includes NEST, Director ER NI & all debt payments',
			apply: () => ({
				...data.defaultLevers,
				includeNest: true,
				includeDirectorErNi: true,
				includeDebtService: true,
				debtServiceMonthly: data.activeDebtMonthly
			})
		},
		{
			id: 'turnaround',
			label: '4. Turnaround (+8% Sales)',
			desc: '+8% revenue, 24% COGS, −6% payroll',
			apply: () => ({
				...data.defaultLevers,
				salesGrowthPct: 8,
				cogsPct: 24,
				payrollBasis: 'roster',
				payrollDeltaPct: -6,
				includeNest: true,
				debtServiceMonthly: data.activeDebtMonthly
			})
		},
		{
			id: 'downside',
			label: '5. Winter Stress (−8%)',
			desc: '−8% sales, 28.5% COGS, +£250/mo utilities',
			apply: () => ({
				...data.defaultLevers,
				salesGrowthPct: -8,
				cogsPct: 28.5,
				electricityMonthly: data.defaultLevers.electricityMonthly + 250,
				includeDebtService: true,
				debtServiceMonthly: data.activeDebtMonthly
			})
		}
	];

	function applyPreset(p: QuickPreset): void {
		activePreset = p.id;
		levers = p.apply();
	}

	function loadSavedScenario(s: (typeof data.savedScenarios)[number]): void {
		scenarioName = s.name;
		activePreset = 'saved';
		const cfg = s.configJson;
		levers = {
			salesGrowthPct: Number(cfg.salesGrowthPct ?? data.defaultLevers.salesGrowthPct),
			cogsPct: Number(cfg.cogsPct ?? data.defaultLevers.cogsPct),
			payrollBasis: cfg.payrollBasis === 'roster' ? 'roster' : 'ttm',
			payrollDeltaPct: Number(cfg.payrollDeltaPct ?? 0),
			quarterlyRent: Number(cfg.quarterlyRent ?? data.defaultLevers.quarterlyRent),
			electricityMonthly: Number(cfg.electricityMonthly ?? data.defaultLevers.electricityMonthly),
			utilitiesOtherMonthly: Number(
				cfg.utilitiesOtherMonthly ?? data.defaultLevers.utilitiesOtherMonthly
			),
			includeNest: Boolean(cfg.includeNest ?? false),
			nestMonthly: Number(cfg.nestMonthly ?? data.defaultLevers.nestMonthly),
			directorDrawMonthly: Number(
				cfg.directorDrawMonthly ?? data.defaultLevers.directorDrawMonthly
			),
			includeDirectorErNi: Boolean(cfg.includeDirectorErNi ?? false),
			directorErNiMonthly: Number(
				cfg.directorErNiMonthly ?? data.defaultLevers.directorErNiMonthly
			),
			hmrcPayeMonthly: Number(cfg.hmrcPayeMonthly ?? data.defaultLevers.hmrcPayeMonthly),
			includeDebtService: Boolean(cfg.includeDebtService ?? false),
			debtServiceMonthly: Number(cfg.debtServiceMonthly ?? data.activeDebtMonthly)
		};
		overrides = { ...(s.overridesJson ?? {}) };
	}

	function setCellOverride(month: string, field: string, raw: string): void {
		const key = `${month}|${field}`;
		const trimmed = raw.trim();
		if (trimmed === '') {
			const next = { ...overrides };
			delete next[key];
			overrides = next;
			return;
		}
		const num = Number(trimmed);
		if (Number.isFinite(num)) {
			overrides = { ...overrides, [key]: num };
		}
	}

	const rows = $derived(computeForecastProjection(data.baseMonths, levers, overrides));

	const summary = $derived.by(() => {
		const totalRevPence = rows.reduce((s, r) => s + poundsToPence(r.revenue), 0);
		const totalOutPence = rows.reduce((s, r) => s + poundsToPence(r.totalOutflows), 0);
		const totalOpProfitPence = rows.reduce((s, r) => s + poundsToPence(r.operatingCashProfit), 0);
		const totalNetMovePence = rows.reduce((s, r) => s + poundsToPence(r.netCashMovement), 0);
		const endingCash = rows.at(-1)?.closingBalance ?? 0;
		const endingMonthLabel = rows.at(-1)?.month
			? formatMonthShort(rows.at(-1)?.month ?? '')
			: 'End';
		let minCash = rows[0]?.closingBalance ?? 0;
		let minMonth: string | null = rows[0]?.month ?? null;
		for (const r of rows) {
			if (r.closingBalance < minCash) {
				minCash = r.closingBalance;
				minMonth = r.month;
			}
		}
		const negativeMonths = rows.filter((r) => r.closingBalance < 0).length;
		return {
			totalRev: penceToPounds(totalRevPence),
			avgMonthlyRev: penceToPounds(Math.round(totalRevPence / Math.max(rows.length, 1))),
			totalOut: penceToPounds(totalOutPence),
			totalOpProfit: penceToPounds(totalOpProfitPence),
			totalNetMove: penceToPounds(totalNetMovePence),
			endingCash,
			endingMonthLabel,
			minCash,
			minMonth,
			negativeMonths
		};
	});

	const liveForecastSignal = $derived([
		evaluateCashRunwaySignal({
			periodKey: data.asOfDate.slice(0, 7),
			closingBalance: data.baseMonths[0]?.openingBalance ?? 0,
			lowestForecastTrough: rows.length > 0 ? summary.minCash : null,
			lowestTroughMonth: summary.minMonth,
			thresholds: data.andon.thresholds
		})
	]);

	const chartLabels = $derived(rows.map((r) => formatMonthShort(r.month)));
	const chartSeries = $derived([
		{
			name: 'Net Cash Movement',
			values: rows.map((r) => r.netCashMovement),
			color: '#2E6F56',
			kind: 'bar' as const,
			yAxis: 'left' as const
		},
		{
			name: 'Projected Closing Cash',
			values: rows.map((r) => r.closingBalance),
			color: '#17231E',
			kind: 'line' as const,
			yAxis: 'right' as const
		}
	]);

	const overrideCount = $derived(Object.keys(overrides).length);

	function exportForecastCsv(): void {
		const csvRows = rows.map((r) => ({
			Month: r.month,
			OpeningBalance: r.openingBalance.toFixed(2),
			Revenue: r.revenue.toFixed(2),
			COGS: r.cogs.toFixed(2),
			Payroll: r.payroll.toFixed(2),
			Rent: r.rent.toFixed(2),
			Utilities: r.utilities.toFixed(2),
			HMRC_VAT: r.hmrcAndVat.toFixed(2),
			Fees_OpEx: r.feesAndOpEx.toFixed(2),
			DebtService: r.debtService.toFixed(2),
			TotalOutflows: r.totalOutflows.toFixed(2),
			OperatingProfit: r.operatingCashProfit.toFixed(2),
			DirectorDraw: r.directorDraw.toFixed(2),
			NetCashMovement: r.netCashMovement.toFixed(2),
			ClosingBalance: r.closingBalance.toFixed(2)
		}));
		downloadFile(toCsv(csvRows), `STB_12M_Forecast_${data.asOfDate}.csv`);
	}
</script>

<div class="space-y-5">
	{#if form?.success}
		<div
			class="rounded-xl border border-status-pass/45 bg-status-pass-soft px-4 py-3 text-xs font-semibold text-ink-primary"
		>
			{form.success}
		</div>
	{/if}
	{#if form?.error}
		<div
			class="rounded-xl border border-status-danger/50 bg-status-danger-soft px-4 py-3 text-xs font-semibold text-ink-primary"
		>
			{form.error}
		</div>
	{/if}

	<!-- Quick Presets + Saved Scenarios -->
	<section class="rounded-2xl border border-border-sage bg-white p-4 shadow-xs">
		<div class="flex flex-wrap items-center justify-between gap-3">
			<div class="flex flex-wrap items-center gap-2">
				<span class="text-xs font-semibold tracking-wider text-ink-muted uppercase">Presets:</span>
				{#each PRESETS as p (p.id)}
					<button
						type="button"
						data-surface="forecast.apply-preset"
						onclick={() => applyPreset(p)}
						title={p.desc}
						class={`rounded-xl border px-3 py-1.5 text-xs font-semibold transition-colors ${
							activePreset === p.id
								? 'border-pine-dark bg-pine-dark text-white'
								: 'border-border-sage bg-surface-subtle text-ink-primary hover:bg-surface-tint'
						}`}
					>
						{p.label}
					</button>
				{/each}
			</div>

			<div class="flex flex-wrap items-center gap-2">
				{#if overrideCount > 0}
					<button
						type="button"
						onclick={() => (overrides = {})}
						class="inline-flex items-center gap-1 rounded-xl border border-status-warn/55 bg-status-warn-soft px-3 py-1.5 text-xs font-semibold text-ink-primary"
					>
						<RotateCcw class="size-3.5 text-status-warn" />
						Clear {overrideCount} Overrides
					</button>
				{/if}
				<button
					type="button"
					data-surface="forecast.export-csv"
					onclick={exportForecastCsv}
					class="inline-flex items-center gap-1.5 rounded-xl border border-border-strong bg-surface-tint px-3.5 py-1.5 text-xs font-semibold text-pine-dark hover:bg-surface-banner"
				>
					<Download class="size-3.5" />
					Export Forecast CSV
				</button>
			</div>
		</div>

		{#if data.savedScenarios.length > 0}
			<div class="mt-3 flex flex-wrap items-center gap-2 border-t border-border-sage/70 pt-3">
				<span class="text-[11px] font-semibold text-ink-muted uppercase">Saved Plans:</span>
				{#each data.savedScenarios as s (s.id)}
					<button
						type="button"
						onclick={() => loadSavedScenario(s)}
						class="rounded-full border border-border-strong bg-surface-tint px-3 py-1 text-xs font-semibold text-ink-primary hover:bg-surface-banner"
					>
						{s.name}
					</button>
				{/each}
			</div>
		{/if}
	</section>

	<!-- Live Cash Runway ANDON -->
	<AndonPageStrip signals={liveForecastSignal} canResolve={false} title="12-Month Cash Outlook" />

	<!-- Quiet Context Strip -->
	<ContextStatBar
		items={[
			{
				label: '12M Projected Revenue',
				value: formatGBP(summary.totalRev),
				subtext: `Avg ${formatGBP(summary.avgMonthlyRev)}/mo · Growth ${formatPct(levers.salesGrowthPct, 1, true)}`
			},
			{
				label: '12M Operating Cash Profit',
				value: formatGBP(summary.totalOpProfit, { signed: true }),
				subtext: `Total operating outflows: ${formatGBP(summary.totalOut)}`
			},
			{
				label: `Ending Cash (${summary.endingMonthLabel})`,
				value: formatGBP(summary.endingCash),
				subtext: `12M net movement: ${formatGBP(summary.totalNetMove, { signed: true })}`
			},
			{
				label: 'Lowest Bank Balance',
				value: formatGBP(Number.isFinite(summary.minCash) ? summary.minCash : 0),
				subtext:
					summary.negativeMonths > 0
						? `${summary.negativeMonths} of 12 months below £0`
						: 'Positive cash headroom all 12 months'
			}
		]}
	/>

	<!-- Levers Control Panel + Save Form -->
	<section class="rounded-2xl border border-border-sage bg-white p-5 shadow-xs">
		<div class="mb-4 flex flex-wrap items-center justify-between gap-2">
			<div>
				<h2 class="text-sm font-bold text-ink-primary">Forecast Controls</h2>
				<p class="text-xs text-ink-muted">
					Adjust sales, stock costs, payroll, quarterly rent (Dec/Mar/Jun/Sep), bills, and tax &amp;
					debt
				</p>
			</div>
			<form
				method="POST"
				action="?/saveScenario"
				data-surface="forecast.save-scenario-form"
				use:enhance
				class="flex flex-wrap items-center gap-2"
			>
				<input
					name="name"
					bind:value={scenarioName}
					placeholder="Scenario name..."
					class="w-48 rounded-xl border border-border-mid px-3 py-1.5 text-xs font-medium"
				/>
				<input type="hidden" name="configJson" value={JSON.stringify(levers)} />
				<input type="hidden" name="overridesJson" value={JSON.stringify(overrides)} />
				<button
					type="submit"
					data-surface="forecast.save-scenario"
					class="inline-flex items-center gap-1.5 rounded-xl bg-sage-accent px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-sage-hover"
				>
					<Save class="size-3.5" />
					Save Scenario
				</button>
			</form>
		</div>

		<div class="grid gap-3 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-5">
			<label class="space-y-1 text-xs">
				<span class="font-semibold text-ink-muted">Sales Growth (%)</span>
				<input
					type="number"
					step="0.5"
					bind:value={levers.salesGrowthPct}
					class="w-full rounded-xl border border-border-mid bg-cell-editable px-3 py-1.5 text-xs font-semibold tabular-nums"
				/>
			</label>
			<label class="space-y-1 text-xs">
				<span class="font-semibold text-ink-muted">Food &amp; Packaging (% of sales)</span>
				<input
					type="number"
					step="0.5"
					bind:value={levers.cogsPct}
					class="w-full rounded-xl border border-border-mid bg-cell-editable px-3 py-1.5 text-xs font-semibold tabular-nums"
				/>
			</label>
			<label class="space-y-1 text-xs">
				<span class="font-semibold text-ink-muted">Payroll Basis</span>
				<select
					bind:value={levers.payrollBasis}
					class="w-full rounded-xl border border-border-mid bg-white px-3 py-1.5 text-xs font-semibold"
				>
					<option value="ttm">Last 12 Months (100%)</option>
					<option value="roster">Current Roster (92%)</option>
				</select>
			</label>
			<label class="space-y-1 text-xs">
				<span class="font-semibold text-ink-muted">Payroll Change (%)</span>
				<input
					type="number"
					step="0.5"
					bind:value={levers.payrollDeltaPct}
					class="w-full rounded-xl border border-border-mid bg-cell-editable px-3 py-1.5 text-xs font-semibold tabular-nums"
				/>
			</label>
			<label class="space-y-1 text-xs">
				<span class="font-semibold text-ink-muted">Quarterly Rent (£)</span>
				<input
					type="number"
					step="100"
					bind:value={levers.quarterlyRent}
					class="w-full rounded-xl border border-border-mid bg-cell-editable px-3 py-1.5 text-xs font-semibold tabular-nums"
				/>
			</label>
			<label class="space-y-1 text-xs">
				<span class="font-semibold text-ink-muted">Electricity (£/mo)</span>
				<input
					type="number"
					step="50"
					bind:value={levers.electricityMonthly}
					class="w-full rounded-xl border border-border-mid bg-cell-editable px-3 py-1.5 text-xs font-semibold tabular-nums"
				/>
			</label>
			<label class="space-y-1 text-xs">
				<span class="font-semibold text-ink-muted">Other Utilities (£/mo)</span>
				<input
					type="number"
					step="20"
					bind:value={levers.utilitiesOtherMonthly}
					class="w-full rounded-xl border border-border-mid bg-cell-editable px-3 py-1.5 text-xs font-semibold tabular-nums"
				/>
			</label>
			<label class="space-y-1 text-xs">
				<span class="font-semibold text-ink-muted">HMRC PAYE (£/mo)</span>
				<input
					type="number"
					step="50"
					bind:value={levers.hmrcPayeMonthly}
					class="w-full rounded-xl border border-border-mid bg-cell-editable px-3 py-1.5 text-xs font-semibold tabular-nums"
				/>
			</label>
			<label class="space-y-1 text-xs">
				<span class="font-semibold text-ink-muted">Director Draw (£/mo)</span>
				<input
					type="number"
					step="100"
					bind:value={levers.directorDrawMonthly}
					class="w-full rounded-xl border border-border-mid bg-cell-editable px-3 py-1.5 text-xs font-semibold tabular-nums"
				/>
			</label>
			<label class="space-y-1 text-xs">
				<span class="font-semibold text-ink-muted">Debt Service (£/mo)</span>
				<input
					type="number"
					step="50"
					bind:value={levers.debtServiceMonthly}
					class="w-full rounded-xl border border-border-mid bg-cell-editable px-3 py-1.5 text-xs font-semibold tabular-nums"
				/>
			</label>
		</div>

		<div
			class="mt-3 flex flex-wrap items-center gap-4 border-t border-border-sage/70 pt-3 text-xs font-semibold text-ink-primary"
		>
			<label class="inline-flex items-center gap-2">
				<input
					type="checkbox"
					bind:checked={levers.includeNest}
					class="size-4 accent-sage-accent"
				/>
				<span>Include NEST Pension (+£{levers.nestMonthly}/mo)</span>
			</label>
			<label class="inline-flex items-center gap-2">
				<input
					type="checkbox"
					bind:checked={levers.includeDirectorErNi}
					class="size-4 accent-sage-accent"
				/>
				<span>Include Director Employer NI (+£{levers.directorErNiMonthly}/mo)</span>
			</label>
			<label class="inline-flex items-center gap-2">
				<input
					type="checkbox"
					bind:checked={levers.includeDebtService}
					class="size-4 accent-sage-accent"
				/>
				<span>Include Monthly Debt Repayments (+{formatGBP(levers.debtServiceMonthly)}/mo)</span>
			</label>
		</div>
	</section>

	<!-- 12M Projected Closing Cash & Net Movement Chart -->
	<section class="rounded-2xl border border-border-sage bg-white p-5 shadow-xs">
		<div class="mb-4 flex flex-wrap items-center justify-between gap-2">
			<div>
				<h2 class="text-base font-bold text-ink-primary">12-Month Cash Projection</h2>
				<p class="text-xs text-ink-muted">
					Data-driven recurring bills, rent (£{levers.quarterlyRent.toLocaleString('en-GB')}), and
					variable operating baseline as of {data.asOfDate}
				</p>
			</div>
			<StatusPill
				tone={summary.endingCash >= 0 ? 'pass' : 'critical'}
				label={`${summary.endingMonthLabel} Cash: ${formatGBP(summary.endingCash)}`}
			/>
		</div>
		<SimpleSvgChart
			type="combo"
			labels={chartLabels}
			series={chartSeries}
			height={280}
			valueFormat="gbp"
			secondaryFormat="gbp"
		/>
	</section>

	<!-- Inline Editable 12-Month Projection Matrix -->
	<section class="overflow-hidden rounded-2xl border border-border-sage bg-white shadow-xs">
		<div
			class="flex flex-wrap items-center justify-between gap-2 border-b border-border-sage px-5 py-4"
		>
			<div>
				<h2 class="text-base font-bold text-ink-primary">Month-by-Month Cashflow Table</h2>
			</div>
			<StatusPill
				tone="info"
				label={`${overrideCount} active cell override${overrideCount === 1 ? '' : 's'}`}
			/>
		</div>
		<div class="overflow-x-auto">
			<table class="w-full border-collapse text-left text-xs">
				<thead class="bg-table-head text-white">
					<tr>
						<th class="px-3 py-2.5 font-semibold">Month</th>
						<th class="px-3 py-2.5 text-right font-semibold">Opening</th>
						<th class="px-3 py-2.5 text-right font-semibold">Revenue</th>
						<th class="px-3 py-2.5 text-right font-semibold">Food &amp; Pkg</th>
						<th class="px-3 py-2.5 text-right font-semibold">Payroll</th>
						<th class="px-3 py-2.5 text-right font-semibold">Rent</th>
						<th class="px-3 py-2.5 text-right font-semibold">Utilities</th>
						<th class="px-3 py-2.5 text-right font-semibold">HMRC/VAT</th>
						<th class="px-3 py-2.5 text-right font-semibold">Fees+Debt</th>
						<th class="px-3 py-2.5 text-right font-semibold">Dir Draw</th>
						<th class="px-3 py-2.5 text-right font-semibold">Net Move</th>
						<th class="px-3 py-2.5 text-right font-semibold">Closing</th>
					</tr>
				</thead>
				<tbody class="divide-y divide-border-sage/70">
					{#each rows as r (r.month)}
						<tr class="hover:bg-surface-subtle">
							<td class="px-3 py-2 font-semibold whitespace-nowrap text-ink-primary">
								{r.month}
							</td>
							<td class="px-3 py-2 text-right text-ink-muted tabular-nums">
								{formatGBP(r.openingBalance, { decimals: 0 })}
							</td>
							<td class="px-2 py-1.5 text-right">
								<input
									type="number"
									step="50"
									value={Math.round(r.revenue)}
									onchange={(e) =>
										setCellOverride(
											r.month,
											'revenue',
											(e.currentTarget as HTMLInputElement).value
										)}
									class="w-24 rounded-lg border border-status-info/30 bg-cell-editable px-2 py-1 text-right text-xs font-semibold tabular-nums"
								/>
							</td>
							<td class="px-3 py-2 text-right tabular-nums">
								{formatGBP(r.cogs, { decimals: 0 })}
							</td>
							<td class="px-2 py-1.5 text-right">
								<input
									type="number"
									step="50"
									value={Math.round(r.payroll)}
									onchange={(e) =>
										setCellOverride(
											r.month,
											'payroll',
											(e.currentTarget as HTMLInputElement).value
										)}
									class="w-24 rounded-lg border border-status-info/30 bg-cell-editable px-2 py-1 text-right text-xs font-semibold tabular-nums"
								/>
							</td>
							<td class="px-2 py-1.5 text-right">
								<input
									type="number"
									step="100"
									value={Math.round(r.rent)}
									onchange={(e) =>
										setCellOverride(r.month, 'rent', (e.currentTarget as HTMLInputElement).value)}
									class="w-20 rounded-lg border border-status-info/30 bg-cell-editable px-2 py-1 text-right text-xs font-semibold tabular-nums"
								/>
							</td>
							<td class="px-3 py-2 text-right tabular-nums">
								{formatGBP(r.utilities, { decimals: 0 })}
							</td>
							<td class="px-3 py-2 text-right tabular-nums">
								{formatGBP(r.hmrcAndVat, { decimals: 0 })}
							</td>
							<td class="px-3 py-2 text-right tabular-nums">
								{formatGBP(r.feesAndOpEx + r.debtService, { decimals: 0 })}
							</td>
							<td class="px-3 py-2 text-right tabular-nums">
								{formatGBP(r.directorDraw, { decimals: 0 })}
							</td>
							<td
								class={`px-3 py-2 text-right font-semibold tabular-nums ${
									r.netCashMovement >= 0 ? 'text-status-pass' : 'text-status-danger'
								}`}
							>
								{formatGBP(r.netCashMovement, { decimals: 0, signed: true })}
							</td>
							<td
								class={`px-3 py-2 text-right font-bold tabular-nums ${
									r.closingBalance >= 0 ? 'text-pine-dark' : 'text-status-danger'
								}`}
							>
								{formatGBP(r.closingBalance, { decimals: 0 })}
							</td>
						</tr>
					{/each}
				</tbody>
			</table>
		</div>
	</section>

	{#if data.recurringBills.length > 0 || data.lapsedBills.length > 0 || ignoredRules.length > 0}
		<section class="overflow-hidden rounded-2xl border border-border-sage bg-white shadow-xs">
			<div
				class="flex flex-wrap items-center justify-between gap-2 border-b border-border-sage px-5 py-4"
			>
				<div>
					<h2 class="text-base font-bold text-ink-primary">Detected Recurring Bills &amp; Rules</h2>
					<p class="text-xs text-ink-muted">
						{data.recurringBills.length} active · {data.lapsedBills.length} lapsed
						{#if ignoredRules.length > 0}
							· {ignoredRules.length} ignored
						{/if}
						{#if data.dataDrivenSummary}
							· {data.dataDrivenSummary.bouncedPairsExcluded} bounced/reversed pairs excluded
						{/if}
					</p>
				</div>
				<StatusPill
					tone="info"
					label={`${data.recurringRules.length} saved rule${data.recurringRules.length === 1 ? '' : 's'}`}
				/>
			</div>
			{#if data.recurringBills.length > 0 || data.lapsedBills.length > 0}
				<div class="overflow-x-auto">
					<table class="w-full border-collapse text-left text-xs">
						<thead class="bg-table-head text-white">
							<tr>
								<th class="px-3 py-2.5 font-semibold">Payee</th>
								<th class="px-3 py-2.5 font-semibold">Status</th>
								<th class="px-3 py-2.5 font-semibold">Cadence</th>
								<th class="px-3 py-2.5 text-right font-semibold">Amount</th>
								<th class="px-3 py-2.5 text-right font-semibold">Due Day</th>
								<th class="px-3 py-2.5 font-semibold">Source</th>
								<th class="px-3 py-2.5 text-right font-semibold">Actions</th>
							</tr>
						</thead>
						<tbody class="divide-y divide-border-sage/70">
							{#each [...data.recurringBills, ...data.lapsedBills] as bill (bill.merchantKey)}
								<tr class="hover:bg-surface-subtle">
									<td class="px-3 py-2 font-semibold text-ink-primary">
										{bill.displayName}
										<div class="text-[11px] font-normal text-ink-muted">{bill.category}</div>
									</td>
									<td class="px-3 py-2">
										<StatusPill
											tone={bill.status === 'active' ? 'pass' : 'caution'}
											label={bill.status === 'active' ? 'Active' : 'Lapsed'}
										/>
									</td>
									<td class="px-3 py-2 text-ink-primary capitalize">
										{bill.cadence.replace('_', '-')}
									</td>
									<td class="px-3 py-2 text-right font-semibold text-ink-primary tabular-nums">
										{formatGBP(penceToPounds(bill.amountPence))}
									</td>
									<td class="px-3 py-2 text-right text-ink-muted tabular-nums">
										Day {bill.dueDay}
									</td>
									<td class="px-3 py-2">
										{#if bill.hasManualOverride}
											<StatusPill tone="info" label="Manual Rule" />
										{:else}
											<span class="text-ink-muted">Auto-detected</span>
										{/if}
									</td>
									<td class="px-3 py-2 text-right whitespace-nowrap">
										<div class="inline-flex items-center justify-end gap-1.5">
											<button
												type="button"
												onclick={() =>
													editingBillKey === bill.merchantKey
														? closeBillEditor()
														: openBillEditor(bill)}
												class="inline-flex items-center gap-1 rounded-lg border border-border-strong bg-surface-tint px-2.5 py-1 text-[11px] font-semibold text-pine-dark hover:bg-surface-banner"
											>
												<Pencil class="size-3" />
												Edit
											</button>
											<form method="POST" action="?/ignoreRecurringBill" use:enhance class="inline">
												<input type="hidden" name="merchantKey" value={bill.merchantKey} />
												<input type="hidden" name="displayName" value={bill.displayName} />
												<button
													type="submit"
													class="rounded-lg border border-border-sage bg-surface-subtle px-2.5 py-1 text-[11px] font-semibold text-ink-primary hover:bg-surface-tint"
												>
													Ignore
												</button>
											</form>
										</div>
									</td>
								</tr>
								{#if editingBillKey === bill.merchantKey}
									<tr class="bg-surface-subtle">
										<td colspan="7" class="px-4 py-3">
											<form
												method="POST"
												action="?/saveRecurringRule"
												use:enhance={() => {
													return async ({ result, update }) => {
														if (result.type === 'success') {
															editingBillKey = null;
														}
														await update();
													};
												}}
												class="flex flex-wrap items-end gap-3"
											>
												<input type="hidden" name="merchantKey" value={bill.merchantKey} />
												<input type="hidden" name="displayName" value={bill.displayName} />
												<input type="hidden" name="status" value="active" />
												<input type="hidden" name="category" value={bill.category} />

												<label class="space-y-1 text-xs">
													<span class="block font-semibold text-ink-primary">
														Custom Amount (£)
													</span>
													<input
														type="number"
														name="amountPounds"
														step="0.01"
														min="0"
														required
														bind:value={editAmountPounds}
														class="w-28 rounded-lg border border-border-mid bg-cell-editable px-2.5 py-1.5 text-xs font-semibold text-ink-primary tabular-nums"
													/>
												</label>

												<label class="space-y-1 text-xs">
													<span class="block font-semibold text-ink-primary">Cadence</span>
													<select
														name="cadence"
														bind:value={editCadence}
														class="rounded-lg border border-border-mid bg-white px-2.5 py-1.5 text-xs font-semibold text-ink-primary"
													>
														<option value="weekly">Weekly</option>
														<option value="fortnightly">Fortnightly</option>
														<option value="four_weekly">4-weekly</option>
														<option value="monthly">Monthly</option>
														<option value="quarterly">Quarterly</option>
														<option value="annual">Annual</option>
													</select>
												</label>

												<label class="space-y-1 text-xs">
													<span class="block font-semibold text-ink-primary">Due Day (1–31)</span>
													<input
														type="number"
														name="dueDay"
														min="1"
														max="31"
														step="1"
														required
														bind:value={editDueDay}
														class="w-24 rounded-lg border border-border-mid bg-cell-editable px-2.5 py-1.5 text-xs font-semibold text-ink-primary tabular-nums"
													/>
												</label>

												<div class="flex items-center gap-2 pb-0.5">
													<button
														type="submit"
														class="inline-flex items-center gap-1 rounded-lg bg-sage-accent px-3 py-1.5 text-xs font-semibold text-white hover:bg-sage-hover"
													>
														<Save class="size-3.5" />
														Save Rule
													</button>
													<button
														type="button"
														onclick={closeBillEditor}
														class="inline-flex items-center gap-1 rounded-lg border border-border-sage bg-white px-3 py-1.5 text-xs font-semibold text-ink-primary hover:bg-surface-tint"
													>
														<X class="size-3.5" />
														Cancel
													</button>
												</div>
											</form>
										</td>
									</tr>
								{/if}
							{/each}
						</tbody>
					</table>
				</div>
			{/if}

			{#if ignoredRules.length > 0}
				<details class="border-t border-border-sage bg-surface-subtle/60 px-5 py-3">
					<summary
						class="cursor-pointer text-xs font-semibold text-ink-primary select-none hover:text-pine-dark"
					>
						Ignored bills ({ignoredRules.length})
					</summary>
					<ul
						class="mt-3 divide-y divide-border-sage/70 rounded-xl border border-border-sage bg-white"
					>
						{#each ignoredRules as rule (rule.id ?? rule.merchantKey)}
							<li class="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2 text-xs">
								<div>
									<span class="font-semibold text-ink-primary">{rule.displayName}</span>
									<span class="ml-2 text-[11px] text-ink-muted">{rule.merchantKey}</span>
								</div>
								<form method="POST" action="?/restoreRecurringBill" use:enhance class="inline">
									{#if rule.id}
										<input type="hidden" name="ruleId" value={rule.id} />
									{/if}
									<input type="hidden" name="merchantKey" value={rule.merchantKey} />
									<input type="hidden" name="displayName" value={rule.displayName} />
									<button
										type="submit"
										class="inline-flex items-center gap-1 rounded-lg border border-border-strong bg-surface-tint px-2.5 py-1 text-[11px] font-semibold text-pine-dark hover:bg-surface-banner"
									>
										<Undo2 class="size-3" />
										Restore
									</button>
								</form>
							</li>
						{/each}
					</ul>
				</details>
			{/if}
		</section>
	{/if}
</div>
