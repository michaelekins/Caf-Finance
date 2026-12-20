import { and, asc, eq, lte } from 'drizzle-orm';
import type { ExtractedContractTerms } from '#lib/domain/staff-profile';
import { db, schema } from '#lib/server/db';

export async function listDueStaffDocumentJobs(options?: {
	documentId?: string;
	limit?: number;
	now?: Date;
}) {
	const limit = options?.limit ?? 3;
	const now = options?.now ?? new Date();

	if (options?.documentId) {
		return db
			.select()
			.from(schema.staffDocuments)
			.where(
				and(
					eq(schema.staffDocuments.id, options.documentId),
					eq(schema.staffDocuments.extractionStatus, 'pending')
				)
			)
			.limit(1);
	}

	return db
		.select()
		.from(schema.staffDocuments)
		.where(
			and(
				eq(schema.staffDocuments.extractionStatus, 'pending'),
				lte(schema.staffDocuments.nextRetryAt, now)
			)
		)
		.orderBy(asc(schema.staffDocuments.nextRetryAt))
		.limit(limit);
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
