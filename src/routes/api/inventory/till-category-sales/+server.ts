import { isHttpError, json } from '@sveltejs/kit';
import { parse } from 'csv-parse/sync';
import { z } from 'zod';
import { gbpToPence } from '#lib/domain/inventory';
import { requireApiAuth, toStoreActor } from '#lib/server/auth/guards';
import { inventoryStore } from '#lib/server/stores';
import type { RequestHandler } from './$types';

const rowSchema = z.object({
	saleDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'saleDate must be YYYY-MM-DD'),
	categoryKey: z.string().trim().min(1).max(80),
	unitsSold: z.coerce.number().int().min(0),
	netSalesPence: z.coerce.number().int().min(0),
	source: z.string().trim().max(40).optional()
});

const jsonPayloadSchema = z.object({
	branchId: z.string().trim().min(1).optional(),
	rows: z.array(rowSchema).min(1).max(2000)
});

function parseCsvRows(csvText: string): z.infer<typeof rowSchema>[] {
	const records = parse(csvText, {
		columns: true,
		skip_empty_lines: true,
		trim: true
	}) as Array<Record<string, string>>;

	return records.map((rec) => {
		const lower: Record<string, string> = {};
		for (const [k, v] of Object.entries(rec)) {
			lower[k.trim().toLowerCase()] = v;
		}
		const rawDate = lower.sale_date || lower.saledate || lower.date || '';
		const rawCat = lower.category_key || lower.categorykey || lower.category || '';
		const rawUnits = lower.units_sold || lower.unitssold || lower.units || '0';
		const rawPence = lower.net_sales_pence || lower.netsalespence || '';
		const rawGbp = lower.net_sales_gbp || lower.netsalesgbp || lower.net_sales || '';

		return rowSchema.parse({
			saleDate: rawDate,
			categoryKey: rawCat,
			unitsSold: rawUnits,
			netSalesPence: rawPence !== '' ? rawPence : gbpToPence(rawGbp),
			source: 'csv_import'
		});
	});
}

/**
 * POST /api/inventory/till-category-sales
 * Read-only till category sales import hook (JSON or CSV). Never writes back to any till system.
 */
export const POST: RequestHandler = async ({ locals, request }) => {
	const ctx = requireApiAuth(locals);
	const actor = toStoreActor(ctx.user);
	const contentType = request.headers.get('content-type') ?? '';

	try {
		if (contentType.includes('text/csv')) {
			const csvText = await request.text();
			const rows = parseCsvRows(csvText);
			if (rows.length === 0) {
				return json({ error: 'CSV contained no rows.' }, { status: 400 });
			}
			const branchId = ctx.activeBranch;
			const result = await inventoryStore.importTillCategorySales(actor, branchId, rows);
			return json({ ok: true, ...result });
		}

		const body = (await request.json()) as Record<string, unknown>;
		const branchId =
			typeof body.branchId === 'string' && body.branchId.trim()
				? body.branchId.trim()
				: ctx.activeBranch;

		if (typeof body.csv === 'string' && body.csv.trim()) {
			const rows = parseCsvRows(body.csv);
			if (rows.length === 0) {
				return json({ error: 'CSV contained no rows.' }, { status: 400 });
			}
			const result = await inventoryStore.importTillCategorySales(actor, branchId, rows);
			return json({ ok: true, ...result });
		}

		const parsed = jsonPayloadSchema.safeParse(body);
		if (!parsed.success) {
			return json(
				{ error: parsed.error.issues[0]?.message ?? 'Invalid category sales payload.' },
				{ status: 400 }
			);
		}
		const result = await inventoryStore.importTillCategorySales(actor, branchId, parsed.data.rows);
		return json({ ok: true, ...result });
	} catch (err) {
		if (isHttpError(err)) {
			return json({ error: err.body?.message ?? 'Request rejected.' }, { status: err.status });
		}
		if (err instanceof z.ZodError) {
			return json({ error: err.issues[0]?.message ?? 'Invalid CSV row format.' }, { status: 400 });
		}
		return json(
			{ error: err instanceof Error ? err.message : 'Failed to import category sales.' },
			{ status: 400 }
		);
	}
};
