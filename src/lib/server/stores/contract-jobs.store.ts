import { and, asc, eq, lte, or } from 'drizzle-orm';
import type { ExtractedContractTerms } from '#lib/domain/staff-profile';
import { db, schema } from '#lib/server/db';

export async function listDueStaffDocumentJobs(options?: {
	documentId?: string;
	branchId?: string;
	staffOnly?: boolean;
	limit?: number;
	now?: Date;
}) {
	const limit = options?.limit ?? 3;
	const now = options?.now ?? new Date();

	const conditions = [eq(schema.staffDocuments.extractionStatus, 'pending')];
	if (options?.documentId) {
		conditions.push(eq(schema.staffDocuments.id, options.documentId));
	} else {
		conditions.push(lte(schema.staffDocuments.nextRetryAt, now));
	}

	if (options?.branchId) {
		if (options.staffOnly) {
			conditions.push(eq(schema.user.branchAccess, options.branchId));
			conditions.push(eq(schema.user.role, 'staff'));
		} else {
			conditions.push(
				or(eq(schema.user.branchAccess, options.branchId), eq(schema.user.branchAccess, 'all'))!
			);
		}
	} else if (options?.staffOnly) {
		conditions.push(eq(schema.user.role, 'staff'));
	}

	const rows = await db
		.select({ doc: schema.staffDocuments })
		.from(schema.staffDocuments)
		.innerJoin(schema.user, eq(schema.staffDocuments.userId, schema.user.id))
		.where(and(...conditions))
		.orderBy(asc(schema.staffDocuments.nextRetryAt))
		.limit(options?.documentId ? 1 : limit);

	return rows.map((r) => r.doc);
}

export async function claimStaffDocumentJob(jobId: string) {
	const [claimed] = await db
		.update(schema.staffDocuments)
		.set({
			extractionStatus: 'processing',
			lastAttemptedAt: new Date(),
			updatedAt: new Date()
		})
		.where(
			and(
				eq(schema.staffDocuments.id, jobId),
				eq(schema.staffDocuments.extractionStatus, 'pending')
			)
		)
		.returning();

	return claimed ?? null;
}

export async function completeStaffDocumentJob(
	jobId: string,
	attempts: number,
	model: string,
	terms: ExtractedContractTerms
) {
	await db
		.update(schema.staffDocuments)
		.set({
			extractionStatus: 'completed',
			extractionAttempts: attempts,
			extractedAt: new Date(),
			extractedModel: model,
			extractedTerms: terms,
			extractionError: null,
			nextRetryAt: null,
			updatedAt: new Date()
		})
		.where(eq(schema.staffDocuments.id, jobId));
}

export async function failStaffDocumentJob(jobId: string, attempts: number, message: string) {
	await db
		.update(schema.staffDocuments)
		.set({
			extractionStatus: 'failed',
			extractionAttempts: attempts,
			extractionError: message,
			nextRetryAt: null,
			updatedAt: new Date()
		})
		.where(eq(schema.staffDocuments.id, jobId));
}

export async function requeueStaffDocumentJob(
	jobId: string,
	attempts: number,
	message: string,
	nextRetryAt: Date
) {
	await db
		.update(schema.staffDocuments)
		.set({
			extractionStatus: 'pending',
			extractionAttempts: attempts,
			extractionError: message,
			nextRetryAt,
			updatedAt: new Date()
		})
		.where(eq(schema.staffDocuments.id, jobId));
}
