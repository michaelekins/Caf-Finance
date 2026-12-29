import { error } from '@sveltejs/kit';
import { requireApiPermission, toStoreActor } from '#lib/server/auth/guards';
import { loadInvoiceFileBytes } from '#lib/server/invoice-storage';
import { procurementStore } from '#lib/server/stores';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ params, locals }) => {
	const ctx = requireApiPermission(locals, 'procurement', 'read');
	const actor = toStoreActor(ctx.user);

	const inv = await procurementStore.getSupplierInvoiceById(actor, params.invoiceId);

	if (!inv) {
		throw error(404, 'Invoice not found.');
	}

	const bytes = await loadInvoiceFileBytes({
		storageProvider: inv.storageProvider,
		storagePath: inv.storagePath,
		fileDataBase64: inv.fileDataBase64
	});

	if (!bytes) {
		throw error(404, 'No stored document image/PDF for this invoice.');
	}

	return new Response(new Uint8Array(bytes), {
		headers: {
			'Content-Type': inv.mimeType || 'application/octet-stream',
			'Content-Disposition': `inline; filename="${(inv.fileName || 'invoice').replace(/"/g, '')}"`,
			'Cache-Control': 'private, max-age=300'
		}
	});
};
