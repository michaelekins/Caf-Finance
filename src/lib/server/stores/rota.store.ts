import { and, asc, desc, eq, isNull, or } from 'drizzle-orm';
import type { BranchId } from '#lib/domain/types';
import { assertStoreAccess, type StoreActor } from '#lib/server/auth/guards';
import { db, schema } from '#lib/server/db';

export async function getRotaDraftContext(actor: StoreActor, branchId: BranchId) {
	assertStoreAccess(actor, { resource: 'rota', action: 'manage', branchId });

	const [activeUsers, shiftPatternRows, recentWdbWeeks] = await Promise.all([
		db
			.select({
				id: schema.user.id,
				name: schema.user.name,
				displayName: schema.user.displayName,
				jobTitle: schema.user.jobTitle,
				schedulingProfile: schema.user.schedulingProfile
			})
			.from(schema.user)
			.where(
				and(
					eq(schema.user.active, true),
					or(eq(schema.user.branchAccess, branchId), eq(schema.user.branchAccess, 'all'))
				)
			)
			.orderBy(asc(schema.user.name)),
		db
			.select()
			.from(schema.shiftPatterns)
			.where(
				and(
					eq(schema.shiftPatterns.active, true),
					or(eq(schema.shiftPatterns.branchId, branchId), isNull(schema.shiftPatterns.branchId))
				)
			)
			.orderBy(asc(schema.shiftPatterns.sortOrder), asc(schema.shiftPatterns.startTime)),
		db
			.select()
			.from(schema.wdbWeeks)
			.where(eq(schema.wdbWeeks.branchId, branchId))
			.orderBy(desc(schema.wdbWeeks.weekEnding))
			.limit(8)
	]);

	return { activeUsers, shiftPatternRows, recentWdbWeeks };
}

export async function listActiveRotaStaff(actor: StoreActor, branchId: BranchId) {
	assertStoreAccess(actor, { resource: 'rota', action: 'view', branchId });

	return db
		.select({
			id: schema.user.id,
			name: schema.user.name,
			displayName: schema.user.displayName,
			jobTitle: schema.user.jobTitle,
			schedulingProfile: schema.user.schedulingProfile
		})
		.from(schema.user)
		.where(
			and(
				eq(schema.user.active, true),
				or(eq(schema.user.branchAccess, branchId), eq(schema.user.branchAccess, 'all'))
			)
		)
		.orderBy(asc(schema.user.name));
}

export async function listRotaEntriesForWeek(
	actor: StoreActor,
	branchId: BranchId,
	wdbWeekId: string
) {
	assertStoreAccess(actor, { resource: 'rota', action: 'manage', branchId });

	return db
		.select()
		.from(schema.rotaEntries)
		.where(eq(schema.rotaEntries.wdbWeekId, wdbWeekId))
		.orderBy(asc(schema.rotaEntries.sortOrder));
}
