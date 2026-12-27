<script lang="ts">
	import { SvelteMap } from 'svelte/reactivity';
	import { enhance } from '$app/forms';
	import {
		Archive,
		ArrowDown,
		ArrowUp,
		Pencil,
		Plus,
		RotateCcw,
		Sparkles,
		Store,
		X
	} from '@lucide/svelte';
	import { DEFAULT_STORAGE_ZONES, formatPence, INVENTORY_CATEGORIES } from '#lib/domain/inventory';
	import type {
		InventoryItemView,
		InventoryWorkspaceData
	} from '#lib/server/stores/inventory.store';

	interface Props {
		workspace: InventoryWorkspaceData;
	}

	let { workspace }: Props = $props();

	let editingItemId = $state<string | null>(null);
	let showAddItemForm = $state(false);
	let showAddSupplierForm = $state(false);

	// Group active items by supplier for 80/20 catalogue clarity
	const groupedBySupplier = $derived.by(() => {
		const map = new SvelteMap<string, { supplierName: string; items: InventoryItemView[] }>();
		for (const item of workspace.items) {
			if (!item.active) continue;
			const key = item.supplierId ?? 'unassigned';
			const entry = map.get(key) ?? { supplierName: item.supplierName, items: [] };
			entry.items.push(item);
			map.set(key, entry);
		}
		for (const entry of map.values()) {
			entry.items.sort((a, b) => {
				if (a.storageZone !== b.storageZone) return a.storageZone.localeCompare(b.storageZone);
				if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
				return a.name.localeCompare(b.name);
			});
		}
		return [...map.entries()].map(([id, g]) => ({ id, ...g }));
	});

	const archivedItems = $derived(workspace.items.filter((i) => !i.active));
</script>

<div class="space-y-6">
	<!-- Action Header -->
	<section
		class="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-border-sage bg-white p-4 shadow-xs sm:p-5"
	>
		<div>
			<h2 class="text-base font-bold text-ink-primary">Key Items &amp; Par Levels (80/20)</h2>
			<p class="text-xs text-ink-muted">
				Track your 20–30 highest-impact café lines, grouped by supplier with physical walk order.
			</p>
		</div>

		{#if workspace.canManagePar}
			<div class="flex flex-wrap items-center gap-2">
				<form method="POST" action="?/loadStarterSet" use:enhance>
					<button
						type="submit"
						class="inline-flex min-h-10 items-center gap-2 rounded-xl {workspace.items.length === 0
							? 'bg-sage-accent text-white hover:bg-sage-hover'
							: 'border border-border-mid bg-surface-subtle text-ink-primary hover:bg-surface-tint'} px-3.5 py-2 text-xs font-semibold transition"
					>
						<Sparkles class="size-4" />
						<span>Load Café Essentials Starter Set</span>
					</button>
				</form>

				{#if workspace.canManageSuppliers}
					<button
						type="button"
						onclick={() => (showAddSupplierForm = !showAddSupplierForm)}
						class="inline-flex min-h-10 items-center gap-1.5 rounded-xl border border-border-mid bg-white px-3.5 py-2 text-xs font-semibold text-ink-primary hover:bg-surface-subtle"
					>
						<Store class="size-4" />
						<span>Add Supplier</span>
					</button>
				{/if}

				<button
					type="button"
					onclick={() => (showAddItemForm = !showAddItemForm)}
					class="inline-flex min-h-10 items-center gap-1.5 rounded-xl bg-pine-dark px-3.5 py-2 text-xs font-semibold text-white hover:bg-pine-mid"
				>
					<Plus class="size-4" />
					<span>Add Item</span>
				</button>
			</div>
		{/if}
	</section>

	<!-- Quick Add Supplier Form -->
	{#if showAddSupplierForm && workspace.canManageSuppliers}
		<form
			method="POST"
			action="?/createSupplier"
			use:enhance={() => {
				return async ({ update, result }) => {
					await update();
					if (result.type === 'success') showAddSupplierForm = false;
				};
			}}
			class="rounded-2xl border border-border-strong bg-surface-subtle p-4 shadow-xs sm:p-5"
		>
			<div class="mb-3 flex items-center justify-between">
				<h3 class="text-sm font-bold text-ink-primary">New Supplier</h3>
				<button
					type="button"
					onclick={() => (showAddSupplierForm = false)}
					aria-label="Close supplier form"
					class="rounded-lg p-1 text-ink-primary hover:bg-white"
				>
					<X class="size-4" />
				</button>
			</div>
			<div class="grid gap-3 sm:grid-cols-4">
				<input
					name="name"
					required
					placeholder="Supplier name"
					class="min-h-11 rounded-xl border border-border-mid bg-white px-3 text-sm text-ink-primary"
				/>
				<select
					name="orderingChannel"
					class="min-h-11 rounded-xl border border-border-mid bg-white px-3 text-sm text-ink-primary"
				>
					<option value="whatsapp">WhatsApp</option>
					<option value="email">Email</option>
					<option value="sms">SMS</option>
				</select>
				<input
					name="contactValue"
					placeholder="Phone or email"
					class="min-h-11 rounded-xl border border-border-mid bg-white px-3 text-sm text-ink-primary"
				/>
				<input
					name="notes"
					placeholder="Lead / delivery notes"
					class="min-h-11 rounded-xl border border-border-mid bg-white px-3 text-sm text-ink-primary"
				/>
			</div>
			<div class="mt-3 flex justify-end">
				<button
					type="submit"
					class="min-h-10 rounded-xl bg-sage-accent px-4 py-2 text-xs font-semibold text-white hover:bg-sage-hover"
				>
					Save Supplier
				</button>
			</div>
		</form>
	{/if}

	<!-- Quick Add Item Form -->
	{#if showAddItemForm && workspace.canManagePar}
		<form
			method="POST"
			action="?/saveItem"
			use:enhance={() => {
				return async ({ update, result }) => {
					await update();
					if (result.type === 'success') showAddItemForm = false;
				};
			}}
			class="rounded-2xl border border-border-strong bg-surface-subtle p-4 shadow-xs sm:p-5"
		>
			<div class="mb-3 flex items-center justify-between">
				<h3 class="text-sm font-bold text-ink-primary">Add Key Inventory Item</h3>
				<button
					type="button"
					onclick={() => (showAddItemForm = false)}
					aria-label="Close item form"
					class="rounded-lg p-1 text-ink-primary hover:bg-white"
				>
					<X class="size-4" />
				</button>
			</div>

			<div class="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
				<div class="lg:col-span-2">
					<label for="new-item-name" class="mb-1 block text-xs font-semibold text-ink-primary">
						Item Name
					</label>
					<input
						id="new-item-name"
						name="name"
						required
						placeholder="e.g. Whole Milk 2L"
						class="min-h-11 w-full rounded-xl border border-border-mid bg-white px-3 text-sm text-ink-primary"
					/>
				</div>

				<div>
					<label for="new-item-supplier" class="mb-1 block text-xs font-semibold text-ink-primary">
						Supplier
					</label>
					<select
						id="new-item-supplier"
						name="supplierId"
						class="min-h-11 w-full rounded-xl border border-border-mid bg-white px-3 text-sm text-ink-primary"
					>
						<option value="">Unassigned</option>
						{#each workspace.suppliers as sup (sup.id)}
							<option value={sup.id}>{sup.name}</option>
						{/each}
					</select>
				</div>

				<div>
					<label for="new-item-zone" class="mb-1 block text-xs font-semibold text-ink-primary">
						Storage Zone
					</label>
					<select
						id="new-item-zone"
						name="storageZone"
						class="min-h-11 w-full rounded-xl border border-border-mid bg-white px-3 text-sm text-ink-primary"
					>
						{#each DEFAULT_STORAGE_ZONES as zone (zone)}
							<option value={zone}>{zone}</option>
						{/each}
					</select>
				</div>

				<div>
					<label for="new-item-cat" class="mb-1 block text-xs font-semibold text-ink-primary">
						Category
					</label>
					<select
						id="new-item-cat"
						name="category"
						class="min-h-11 w-full rounded-xl border border-border-mid bg-white px-3 text-sm text-ink-primary"
					>
						{#each INVENTORY_CATEGORIES as cat (cat.key)}
							<option value={cat.key}>{cat.label}</option>
						{/each}
					</select>
				</div>

				<div>
					<label for="new-item-pack-size" class="mb-1 block text-xs font-semibold text-ink-primary">
						Pack Size &amp; Base Unit
					</label>
					<div class="flex gap-1.5">
						<input
							id="new-item-pack-size"
							name="packSize"
							type="number"
							step="0.01"
							min="0.01"
							value="1"
							required
							class="min-h-11 w-2/3 rounded-xl border border-border-mid bg-white px-3 text-sm text-ink-primary tabular-nums"
						/>
						<input
							name="baseUnit"
							value="each"
							aria-label="Base unit"
							placeholder="L / kg"
							class="min-h-11 w-1/3 rounded-xl border border-border-mid bg-white px-2 text-sm text-ink-primary"
						/>
					</div>
				</div>

				<div>
					<label
						for="new-item-pack-label"
						class="mb-1 block text-xs font-semibold text-ink-primary"
					>
						Pack Label
					</label>
					<input
						id="new-item-pack-label"
						name="packLabel"
						placeholder="e.g. 2L bottle / case of 6"
						class="min-h-11 w-full rounded-xl border border-border-mid bg-white px-3 text-sm text-ink-primary"
					/>
				</div>

				{#if workspace.canReadCost}
					<div>
						<label for="new-item-cost" class="mb-1 block text-xs font-semibold text-ink-primary">
							Pack Cost (£)
						</label>
						<input
							id="new-item-cost"
							name="unitCostGbp"
							type="number"
							step="0.01"
							min="0"
							placeholder="0.00"
							class="min-h-11 w-full rounded-xl border border-border-mid bg-white px-3 text-sm text-ink-primary tabular-nums"
						/>
					</div>
				{/if}

				<div>
					<label for="new-item-monwed" class="mb-1 block text-xs font-semibold text-ink-primary">
						Mon–Wed Par (units)
					</label>
					<input
						id="new-item-monwed"
						name="monWedPar"
						type="number"
						step="0.5"
						min="0"
						value="0"
						required
						class="min-h-11 w-full rounded-xl border border-border-mid bg-white px-3 text-sm text-ink-primary tabular-nums"
					/>
				</div>

				<div>
					<label for="new-item-thusun" class="mb-1 block text-xs font-semibold text-ink-primary">
						Thu–Sun Par (units)
					</label>
					<input
						id="new-item-thusun"
						name="thuSunPar"
						type="number"
						step="0.5"
						min="0"
						value="0"
						required
						class="min-h-11 w-full rounded-xl border border-border-mid bg-white px-3 text-sm text-ink-primary tabular-nums"
					/>
				</div>
			</div>

			<div class="mt-4 flex justify-end gap-2">
				<button
					type="button"
					onclick={() => (showAddItemForm = false)}
					class="min-h-10 rounded-xl border border-border-mid bg-white px-4 py-2 text-xs font-semibold text-ink-primary"
				>
					Cancel
				</button>
				<button
					type="submit"
					class="min-h-10 rounded-xl bg-sage-accent px-4 py-2 text-xs font-semibold text-white hover:bg-sage-hover"
				>
					Save Item
				</button>
			</div>
		</form>
	{/if}

	<!-- Supplier Groups -->
	{#if groupedBySupplier.length === 0}
		<div
			class="rounded-2xl border border-dashed border-border-mid bg-surface-subtle p-10 text-center"
		>
			<p class="text-sm font-semibold text-ink-primary">Your catalogue is empty.</p>
			<p class="mt-1 text-xs text-ink-muted">
				Use &ldquo;Load Café Essentials Starter Set&rdquo; above to get started in one click.
			</p>
		</div>
	{:else}
		<div class="space-y-5">
			{#each groupedBySupplier as group (group.id)}
				<section class="overflow-hidden rounded-2xl border border-border-sage bg-white shadow-xs">
					<header
						class="flex items-center justify-between border-b border-border-sage bg-surface-tint px-4 py-3 sm:px-5"
					>
						<h3 class="text-sm font-bold text-ink-primary">{group.supplierName}</h3>
						<span class="text-xs font-semibold text-ink-primary tabular-nums">
							{group.items.length} item{group.items.length === 1 ? '' : 's'}
						</span>
					</header>

					<div class="divide-y divide-border-sage">
						{#each group.items as item (item.id)}
							<div class="p-4 sm:px-5">
								{#if editingItemId === item.id}
									<form
										method="POST"
										action="?/saveItem"
										use:enhance={() => {
											return async ({ update, result }) => {
												await update();
												if (result.type === 'success') editingItemId = null;
											};
										}}
										class="space-y-3"
									>
										<input type="hidden" name="id" value={item.id} />
										<input type="hidden" name="sortOrder" value={item.sortOrder} />

										<div class="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
											<div class="lg:col-span-2">
												<label class="mb-1 block text-xs font-semibold text-ink-primary">
													Item Name
													<input
														name="name"
														required
														value={item.name}
														class="mt-1 min-h-10 w-full rounded-lg border border-border-mid bg-white px-3 text-sm text-ink-primary"
													/>
												</label>
											</div>
											<div>
												<label class="mb-1 block text-xs font-semibold text-ink-primary">
													Supplier
													<select
														name="supplierId"
														value={item.supplierId ?? ''}
														class="mt-1 min-h-10 w-full rounded-lg border border-border-mid bg-white px-3 text-sm text-ink-primary"
													>
														<option value="">Unassigned</option>
														{#each workspace.suppliers as sup (sup.id)}
															<option value={sup.id}>{sup.name}</option>
														{/each}
													</select>
												</label>
											</div>
											<div>
												<label class="mb-1 block text-xs font-semibold text-ink-primary">
													Storage Zone
													<select
														name="storageZone"
														value={item.storageZone}
														class="mt-1 min-h-10 w-full rounded-lg border border-border-mid bg-white px-3 text-sm text-ink-primary"
													>
														{#each DEFAULT_STORAGE_ZONES as zone (zone)}
															<option value={zone}>{zone}</option>
														{/each}
													</select>
												</label>
											</div>

											<input type="hidden" name="category" value={item.category} />

											<div>
												<label class="mb-1 block text-xs font-semibold text-ink-primary">
													Pack Size ({item.baseUnit})
													<input
														name="packSize"
														type="number"
														step="0.01"
														min="0.01"
														value={item.packSize}
														required
														class="mt-1 min-h-10 w-full rounded-lg border border-border-mid bg-white px-3 text-sm text-ink-primary tabular-nums"
													/>
												</label>
												<input type="hidden" name="baseUnit" value={item.baseUnit} />
											</div>

											<div>
												<label class="mb-1 block text-xs font-semibold text-ink-primary">
													Pack Label
													<input
														name="packLabel"
														value={item.packLabel}
														class="mt-1 min-h-10 w-full rounded-lg border border-border-mid bg-white px-3 text-sm text-ink-primary"
													/>
												</label>
											</div>

											{#if workspace.canReadCost}
												<div>
													<label class="mb-1 block text-xs font-semibold text-ink-primary">
														Pack Cost (£)
														<input
															name="unitCostGbp"
															type="number"
															step="0.01"
															min="0"
															value={item.currentUnitCostPence !== null
																? (item.currentUnitCostPence / 100).toFixed(2)
																: ''}
															class="mt-1 min-h-10 w-full rounded-lg border border-border-mid bg-white px-3 text-sm text-ink-primary tabular-nums"
														/>
													</label>
												</div>
											{/if}

											<div class="grid grid-cols-2 gap-2">
												<label class="block text-xs font-semibold text-ink-primary">
													Mon–Wed
													<input
														name="monWedPar"
														type="number"
														step="0.5"
														min="0"
														value={item.parTargets.mon_wed}
														required
														class="mt-1 min-h-10 w-full rounded-lg border border-border-mid bg-white px-2.5 text-sm text-ink-primary tabular-nums"
													/>
												</label>
												<label class="block text-xs font-semibold text-ink-primary">
													Thu–Sun
													<input
														name="thuSunPar"
														type="number"
														step="0.5"
														min="0"
														value={item.parTargets.thu_sun}
														required
														class="mt-1 min-h-10 w-full rounded-lg border border-border-mid bg-white px-2.5 text-sm text-ink-primary tabular-nums"
													/>
												</label>
											</div>
										</div>

										<div class="flex flex-wrap justify-end gap-2">
											<button
												type="button"
												onclick={() => (editingItemId = null)}
												class="min-h-9 rounded-lg border border-border-mid bg-white px-3 py-1.5 text-xs font-semibold text-ink-primary"
											>
												Cancel
											</button>
											<button
												type="submit"
												class="min-h-9 rounded-lg bg-sage-accent px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-sage-hover"
											>
												Save Changes
											</button>
										</div>
									</form>
								{:else}
									<div class="flex flex-wrap items-center justify-between gap-3">
										<div class="min-w-0">
											<div class="flex flex-wrap items-center gap-2">
												<p class="text-sm font-bold text-ink-primary">{item.name}</p>
												<span
													class="rounded-full border border-border-sage bg-surface-subtle px-2 py-0.5 text-[11px] font-medium text-ink-primary"
												>
													{item.storageZone}
												</span>
											</div>
											<p class="mt-0.5 text-xs text-ink-muted tabular-nums">
												{item.packLabel} ({item.packSize}
												{item.baseUnit}) · Mon–Wed Par {item.parTargets.mon_wed} · Thu–Sun Par
												{item.parTargets.thu_sun}
												{#if workspace.canReadCost && item.currentUnitCostPence !== null && item.currentUnitCostPence > 0}
													· {formatPence(item.currentUnitCostPence)}/pack
												{/if}
											</p>
										</div>

										{#if workspace.canManagePar}
											<div class="flex items-center gap-1">
												<form method="POST" action="?/reorderItem" use:enhance>
													<input type="hidden" name="itemId" value={item.id} />
													<input type="hidden" name="direction" value="up" />
													<button
														type="submit"
														aria-label={`Move ${item.name} up`}
														class="flex size-9 items-center justify-center rounded-lg border border-border-sage bg-white text-ink-primary hover:bg-surface-subtle"
													>
														<ArrowUp class="size-4" />
													</button>
												</form>
												<form method="POST" action="?/reorderItem" use:enhance>
													<input type="hidden" name="itemId" value={item.id} />
													<input type="hidden" name="direction" value="down" />
													<button
														type="submit"
														aria-label={`Move ${item.name} down`}
														class="flex size-9 items-center justify-center rounded-lg border border-border-sage bg-white text-ink-primary hover:bg-surface-subtle"
													>
														<ArrowDown class="size-4" />
													</button>
												</form>
												<button
													type="button"
													onclick={() => (editingItemId = item.id)}
													aria-label={`Edit ${item.name}`}
													class="flex size-9 items-center justify-center rounded-lg border border-border-sage bg-white text-ink-primary hover:bg-surface-subtle"
												>
													<Pencil class="size-4" />
												</button>
												<form method="POST" action="?/toggleItemActive" use:enhance>
													<input type="hidden" name="itemId" value={item.id} />
													<input type="hidden" name="active" value="false" />
													<button
														type="submit"
														aria-label={`Archive ${item.name}`}
														class="flex size-9 items-center justify-center rounded-lg border border-border-sage bg-white text-ink-primary hover:border-status-danger/45 hover:bg-status-danger-soft"
													>
														<Archive class="size-4" />
													</button>
												</form>
											</div>
										{/if}
									</div>
								{/if}
							</div>
						{/each}
					</div>
				</section>
			{/each}
		</div>
	{/if}

	{#if archivedItems.length > 0 && workspace.canManagePar}
		<details class="rounded-2xl border border-border-sage bg-white p-4 shadow-xs">
			<summary class="cursor-pointer text-xs font-bold tracking-wider text-ink-primary uppercase">
				Archived Items ({archivedItems.length})
			</summary>
			<div class="mt-3 divide-y divide-border-sage">
				{#each archivedItems as item (item.id)}
					<div class="flex items-center justify-between py-2">
						<span class="text-sm text-ink-muted">{item.name}</span>
						<form method="POST" action="?/toggleItemActive" use:enhance>
							<input type="hidden" name="itemId" value={item.id} />
							<input type="hidden" name="active" value="true" />
							<button
								type="submit"
								class="inline-flex min-h-8 items-center gap-1 rounded-lg border border-border-mid bg-white px-2.5 py-1 text-xs font-semibold text-ink-primary hover:bg-surface-subtle"
							>
								<RotateCcw class="size-3.5" />
								<span>Restore</span>
							</button>
						</form>
					</div>
				{/each}
			</div>
		</details>
	{/if}
</div>
