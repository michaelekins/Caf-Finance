<script lang="ts">
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import {
		BarChart3,
		CheckCircle2,
		ClipboardList,
		FileSpreadsheet,
		Settings2,
		Sparkles,
		TriangleAlert
	} from '@lucide/svelte';
	import { cn } from '#lib/utils';
	import type { PageProps } from './$types';
	import CatalogueSetupView from './_components/CatalogueSetupView.svelte';
	import MarginInsightsView from './_components/MarginInsightsView.svelte';
	import OnboardingWizard from './_components/OnboardingWizard.svelte';
	import TillSyncView from './_components/TillSyncView.svelte';
	import WalkAndOrderView from './_components/WalkAndOrderView.svelte';

	let { data, form }: PageProps = $props();

	type TabKey = 'walk' | 'setup' | 'till' | 'insights';

	let showWizard = $state(false);
	let bannerDismissed = $state(false);

	const activeTab = $derived.by<TabKey>(() => {
		const raw = page.url.searchParams.get('tab');
		if (raw === 'setup' || raw === 'till' || raw === 'insights') return raw;
		return 'walk';
	});

	function setTab(next: TabKey): void {
		const url = new URL(page.url.href);
		if (next === 'walk') {
			url.searchParams.delete('tab');
		} else {
			url.searchParams.set('tab', next);
		}
		goto(url.pathname + url.search, { replaceState: true });
	}
</script>

<div class="mx-auto max-w-4xl space-y-5 px-3 py-4 sm:px-5 sm:py-6">
	<!-- Deep Espresso-Pine Header -->
	<header
		class="rounded-2xl border border-pine-light bg-linear-to-br from-pine-dark via-pine-mid to-pine-light p-5 text-white shadow-sm sm:p-6"
	>
		<div class="flex flex-wrap items-end justify-between gap-4">
			<div>
				<p class="text-xs font-semibold tracking-wider text-mint-soft uppercase">
					{data.branchName} · Smart Par Loop
				</p>
				<h1 class="mt-1 text-2xl font-bold tracking-tight text-white">Walk &amp; Order</h1>
			</div>

			<div class="flex flex-wrap gap-2 text-xs tabular-nums">
				<div class="rounded-xl border border-sage-bright/40 bg-pine-dark/65 px-3.5 py-2">
					<span class="block text-[11px] text-mint-soft">Items</span>
					<span class="text-base font-bold text-white">{data.workspace.counts.activeItems}</span>
				</div>
				<div class="rounded-xl border border-sage-bright/40 bg-pine-dark/65 px-3.5 py-2">
					<span class="block text-[11px] text-mint-soft">Sent</span>
					<span class="text-base font-bold text-white">{data.workspace.counts.sentSessions}</span>
				</div>
				{#if data.workspace.canReadCost}
					<div class="rounded-xl border border-sage-bright/40 bg-pine-dark/65 px-3.5 py-2">
						<span class="block text-[11px] text-mint-soft">Price Creep</span>
						<span class="text-base font-bold text-mint-light">
							{data.workspace.counts.priceCreepAlertCount}
						</span>
					</div>
				{/if}
				{#if data.workspace.canManagePar}
					<button
						type="button"
						data-surface="inventory.open-setup-wizard"
						onclick={() => (showWizard = true)}
						class="inline-flex min-h-11 items-center gap-1.5 rounded-xl border border-sage-bright/60 bg-sage-accent px-3.5 py-2 text-xs font-semibold text-white transition hover:bg-sage-hover"
					>
						<Sparkles class="size-4" />
						<span>Setup Wizard</span>
					</button>
				{/if}
			</div>
		</div>
	</header>

	<!-- Dismissible Onboarding Banner -->
	{#if !data.workspace.onboarding.completedAt && !showWizard && !bannerDismissed && data.workspace.canManagePar}
		<div
			class="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-border-strong bg-surface-tint px-4 py-3.5 shadow-xs"
		>
			<div class="min-w-0">
				<p class="text-sm font-bold text-ink-primary">
					5-Minute Setup: Configure suppliers, volume pars &amp; till PLUs
				</p>
				<p class="text-xs text-ink-primary">
					Launch the guided wizard to pre-scale your café par levels and connect read-only till
					exports.
				</p>
			</div>
			<div class="flex items-center gap-2">
				<button
					type="button"
					onclick={() => (bannerDismissed = true)}
					class="min-h-9 rounded-lg border border-border-mid bg-white px-3 py-1.5 text-xs font-semibold text-ink-primary hover:bg-surface-subtle"
				>
					Later
				</button>
				<button
					type="button"
					onclick={() => (showWizard = true)}
					class="min-h-9 rounded-lg bg-pine-dark px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-pine-mid"
				>
					Launch Wizard
				</button>
			</div>
		</div>
	{/if}

	{#if showWizard}
		<OnboardingWizard
			workspace={data.workspace}
			onClose={() => (showWizard = false)}
			onComplete={() => {
				showWizard = false;
				if (activeTab !== 'walk') setTab('walk');
			}}
		/>
	{/if}

	<!-- Form Action Feedback -->
	{#if form && 'error' in form && form.error}
		<div
			role="alert"
			class="flex items-center gap-2.5 rounded-xl border border-status-danger/55 bg-status-danger-soft px-4 py-3 text-sm font-semibold text-ink-primary"
		>
			<TriangleAlert class="size-4.5 shrink-0" />
			<span>{form.error}</span>
		</div>
	{:else if form && 'message' in form && form.message}
		<div
			role="status"
			class="flex items-center gap-2.5 rounded-xl border border-status-pass/45 bg-status-pass-soft px-4 py-3 text-sm font-semibold text-ink-primary"
		>
			<CheckCircle2 class="size-4.5 shrink-0" />
			<span>{form.message}</span>
		</div>
	{/if}

	<!-- Contained Tab Track -->
	<nav
		aria-label="Inventory sections"
		class="grid grid-cols-2 gap-1.5 rounded-2xl border border-border-sage bg-surface-tint p-1.5 shadow-xs sm:grid-cols-4"
	>
		<button
			type="button"
			data-surface="inventory.tab-walk"
			aria-current={activeTab === 'walk' ? 'page' : undefined}
			onclick={() => setTab('walk')}
			class={cn(
				'flex min-h-11 items-center justify-center gap-2 rounded-xl px-2 text-xs font-semibold transition sm:text-sm',
				activeTab === 'walk'
					? 'bg-pine-dark text-white shadow-xs'
					: 'bg-surface-tint text-ink-primary hover:bg-surface-banner'
			)}
		>
			<ClipboardList class="size-4 shrink-0" />
			<span class="truncate">Walk &amp; Order</span>
		</button>

		<button
			type="button"
			data-surface="inventory.tab-setup"
			aria-current={activeTab === 'setup' ? 'page' : undefined}
			onclick={() => setTab('setup')}
			class={cn(
				'flex min-h-11 items-center justify-center gap-2 rounded-xl px-2 text-xs font-semibold transition sm:text-sm',
				activeTab === 'setup'
					? 'bg-pine-dark text-white shadow-xs'
					: 'bg-surface-tint text-ink-primary hover:bg-surface-banner'
			)}
		>
			<Settings2 class="size-4 shrink-0" />
			<span class="truncate">Items &amp; Pars</span>
		</button>

		<button
			type="button"
			data-surface="inventory.tab-till"
			aria-current={activeTab === 'till' ? 'page' : undefined}
			onclick={() => setTab('till')}
			class={cn(
				'flex min-h-11 items-center justify-center gap-2 rounded-xl px-2 text-xs font-semibold transition sm:text-sm',
				activeTab === 'till'
					? 'bg-pine-dark text-white shadow-xs'
					: 'bg-surface-tint text-ink-primary hover:bg-surface-banner'
			)}
		>
			<FileSpreadsheet class="size-4 shrink-0" />
			<span class="truncate">Till &amp; PLUs</span>
			{#if data.workspace.counts.unmappedPluCount > 0}
				<span
					class="inline-flex min-w-5 items-center justify-center rounded-full bg-status-warn-soft px-1.5 py-0.5 text-[10px] font-bold text-ink-primary tabular-nums ring-1 ring-status-warn"
				>
					{data.workspace.counts.unmappedPluCount}
				</span>
			{/if}
		</button>

		<button
			type="button"
			data-surface="inventory.tab-insights"
			aria-current={activeTab === 'insights' ? 'page' : undefined}
			onclick={() => setTab('insights')}
			class={cn(
				'flex min-h-11 items-center justify-center gap-2 rounded-xl px-2 text-xs font-semibold transition sm:text-sm',
				activeTab === 'insights'
					? 'bg-pine-dark text-white shadow-xs'
					: 'bg-surface-tint text-ink-primary hover:bg-surface-banner'
			)}
		>
			<BarChart3 class="size-4 shrink-0" />
			<span class="truncate">Margin</span>
			{#if data.workspace.canReadCost && data.workspace.counts.priceCreepAlertCount > 0}
				<span
					class="inline-flex min-w-5 items-center justify-center rounded-full bg-status-warn-soft px-1.5 py-0.5 text-[10px] font-bold text-ink-primary tabular-nums ring-1 ring-status-warn"
				>
					{data.workspace.counts.priceCreepAlertCount}
				</span>
			{/if}
		</button>
	</nav>

	<!-- Active Tab Panel -->
	{#if activeTab === 'walk'}
		<WalkAndOrderView
			workspace={data.workspace}
			cafeName={data.org.orgName}
			branchName={data.branchName}
			defaultWindowKey={data.defaultWindow.windowKey}
			onOpenSetup={() => setTab('setup')}
		/>
	{:else if activeTab === 'setup'}
		<CatalogueSetupView workspace={data.workspace} />
	{:else if activeTab === 'till'}
		<TillSyncView workspace={data.workspace} />
	{:else}
		<MarginInsightsView workspace={data.workspace} />
	{/if}
</div>
