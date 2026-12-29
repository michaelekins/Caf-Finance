<script lang="ts">
	import '../app.css';
	import { onMount } from 'svelte';
	import { page } from '$app/state';
	import favicon from '#lib/assets/favicon.svg';
	import { andonClient, loadAndonBoard, resetAndonBoard } from '#lib/client/andon.svelte';
	import AppShell from '#lib/components/AppShell.svelte';
	import type { LayoutProps } from './$types';

	let { data, children }: LayoutProps = $props();

	onMount(() => {
		if ('serviceWorker' in navigator) {
			navigator.serviceWorker.register('/sw.js').catch(() => undefined);
		}
	});

	const isAuthRoute = $derived(
		page.url.pathname.startsWith('/auth/') || page.url.pathname === '/login'
	);
	const isPrintRoute = $derived(
		page.url.pathname.endsWith('/print') || page.url.pathname.includes('/print/')
	);
	const showShell = $derived(Boolean(data.user) && !isAuthRoute && !isPrintRoute);

	$effect(() => {
		const userId = data.user?.id;
		const branchId = data.activeBranch;
		if (userId && showShell) {
			void loadAndonBoard(branchId, { userId });
		} else if (!userId) {
			resetAndonBoard();
		}
	});

	const liveNavCounts = $derived(andonClient.loaded ? andonClient.navCounts : data.andon.navCounts);
	const liveFridgeAlertCount = $derived(
		andonClient.loaded ? andonClient.fridgeAlertCount : data.fridgeAlertCount
	);
</script>

<svelte:head>
	<link rel="icon" href={favicon} />
	<title>{data.org.orgName}</title>
</svelte:head>

{#if showShell && data.user}
	<AppShell
		user={data.user}
		activeBranch={data.activeBranch}
		org={data.org}
		branches={data.branches}
		fridgeAlertCount={liveFridgeAlertCount}
		openIssues={data.openIssues}
		andonNavCounts={liveNavCounts}
		navPermissions={data.navPermissions}
	>
		{@render children()}
	</AppShell>
{:else}
	{@render children()}
{/if}
