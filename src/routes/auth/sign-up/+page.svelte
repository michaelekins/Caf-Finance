<script lang="ts">
	import { AlertCircle, Coffee, ShieldCheck } from '@lucide/svelte';
	import type { PageProps } from './$types';

	let { data, form }: PageProps = $props();
</script>

<div class="grid min-h-screen bg-canvas lg:grid-cols-12">
	<!-- Brand Panel -->
	<div
		class="relative hidden flex-col justify-between overflow-hidden bg-linear-to-br from-pine-dark via-pine-mid to-pine-light p-12 text-white lg:col-span-5 lg:flex"
	>
		<div>
			<div class="inline-flex items-center gap-3">
				<div
					class="flex size-12 items-center justify-center rounded-2xl border border-sage-bright/40 bg-white/10 text-mint-light shadow-lg"
				>
					<Coffee class="size-6" />
				</div>
				<div>
					<p class="text-xl font-bold tracking-tight text-white">{data.org.orgName}</p>
					<p class="text-xs font-medium tracking-wider text-mint-soft uppercase">Team Onboarding</p>
				</div>
			</div>

			<div class="mt-16 max-w-md space-y-4">
				<h1 class="text-4xl leading-tight font-bold tracking-tight text-white">
					Managed team access for every branch.
				</h1>
				<p class="text-sm leading-relaxed text-mint-soft">
					Team accounts are provisioned directly by your café manager or director so your branch
					access and role permissions are configured from day one.
				</p>
			</div>
		</div>

		<p class="border-t border-white/15 pt-5 text-xs text-mint-soft">
			Ask your manager or director to add you in Team &amp; Roles.
		</p>
	</div>

	<!-- Notice Column -->
	<div class="flex flex-col items-center justify-center px-4 py-10 sm:px-8 lg:col-span-7">
		<div class="w-full max-w-md">
			<div class="mb-8 flex items-center justify-center gap-3 lg:hidden">
				<div
					class="flex size-11 items-center justify-center rounded-2xl bg-pine-dark text-mint-light shadow-md"
				>
					<Coffee class="size-6" />
				</div>
				<div>
					<p class="text-lg font-bold tracking-tight text-pine-dark">{data.org.orgName}</p>
					<p class="text-xs font-medium text-ink-muted">Team Onboarding</p>
				</div>
			</div>

			<div class="rounded-2xl border border-border-sage bg-white p-6 shadow-sm sm:p-8">
				<div class="mb-5 flex items-center gap-3">
					<div
						class="flex size-10 shrink-0 items-center justify-center rounded-xl bg-surface-tint text-ink-primary"
					>
						<ShieldCheck class="size-5" />
					</div>
					<div>
						<h2 class="text-xl font-bold tracking-tight text-ink-primary">
							Self-registration is disabled
						</h2>
						<p class="text-xs text-ink-muted">Accounts are created by invitation only.</p>
					</div>
				</div>

				{#if form?.error}
					<div
						class="mb-5 flex items-start gap-2.5 rounded-xl border border-status-danger/50 bg-status-danger-soft p-3.5 text-sm font-medium text-ink-primary"
						role="alert"
					>
						<AlertCircle class="mt-0.5 size-4 shrink-0 text-status-danger" />
						<span>{form.error}</span>
					</div>
				{/if}

				<p class="text-sm leading-relaxed text-ink-muted">
					Open account registration is turned off to protect branch operations and compliance
					records. Please ask your café manager or director to create your login in
					<strong class="text-ink-primary">Team &amp; Roles</strong>.
				</p>

				<div class="mt-6 border-t border-border-sage pt-5 text-center text-sm text-ink-muted">
					Already have an account?
					<a
						href="/auth/sign-in"
						class="font-semibold text-sage-accent underline-offset-4 hover:text-sage-hover hover:underline"
					>
						Sign in here
					</a>
				</div>
			</div>
		</div>
	</div>
</div>
