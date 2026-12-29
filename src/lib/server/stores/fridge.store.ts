import { error } from '@sveltejs/kit';
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import {
	evaluateTempStatus,
	getReadingDateForDay,
	getTodayDayKey,
	parseNumeric,
	snapToMondayISO,
	toNumericString
} from '#lib/domain/calculations';
import type { BranchId } from '#lib/domain/types';
import { assertStoreAccess } from '#lib/server/auth/guards';
import {
	db,
	schema,
	type ColdUnitRow,
	type CorrectiveActionRow,
	type TempReadingRow,
	type WeeklyTempVerificationRow
} from '#lib/server/db';
import { writeAuditLog } from './audit';
import type {
	LogTempReadingInput,
	StoreActor,
	TempReadingResult,
	UpdateColdUnitInput,
	VerifyFridgeWeekInput
} from './types';

export interface FridgeWeekData {
	branchId: BranchId;
	weekCommencing: string;
	units: ColdUnitRow[];
	readings: TempReadingRow[];
	correctiveActions: CorrectiveActionRow[];
	verification: WeeklyTempVerificationRow | null;
}

export interface TodayFridgeSummary {
	branchId: BranchId;
	weekCommencing: string;
	todayDayKey: string;
	totalUnits: number;
	amLogged: number;
	pmLogged: number;
	alertCount: number;
	criticalCount: number;
	cautionCount: number;
}

export async function getFridgeWeekData(
	actor: StoreActor,
	branchId: BranchId,
	weekCommencingInput?: string
): Promise<FridgeWeekData> {
	assertStoreAccess(actor, { resource: 'fridge', action: 'read', branchId });
	const weekCommencing = snapToMondayISO(weekCommencingInput);

	const [units, readings, correctiveActions, verifications] = await Promise.all([
		db
			.select()
			.from(schema.coldUnits)
			.where(and(eq(schema.coldUnits.branchId, branchId), eq(schema.coldUnits.active, true)))
			.orderBy(asc(schema.coldUnits.sortOrder)),
		db
			.select()
			.from(schema.tempReadings)
			.where(
				and(
					eq(schema.tempReadings.branchId, branchId),
					eq(schema.tempReadings.weekCommencing, weekCommencing)
				)
			),
		db
			.select()
			.from(schema.correctiveActions)
			.where(
				and(
					eq(schema.correctiveActions.branchId, branchId),
					eq(schema.correctiveActions.weekCommencing, weekCommencing)
				)
			)
			.orderBy(desc(schema.correctiveActions.createdAt)),
		db
			.select()
			.from(schema.weeklyTempVerifications)
			.where(
				and(
					eq(schema.weeklyTempVerifications.branchId, branchId),
					eq(schema.weeklyTempVerifications.weekCommencing, weekCommencing)
				)
			)
			.limit(1)
	]);

	return {
		branchId,
		weekCommencing,
		units,
		readings,
		correctiveActions,
		verification: verifications[0] ?? null
	};
}

export async function getTodayFridgeSummary(
	actor: StoreActor,
	branchId: BranchId
): Promise<TodayFridgeSummary> {
	assertStoreAccess(actor, { resource: 'fridge', action: 'read', branchId });
	const weekCommencing = snapToMondayISO();
	const todayDayKey = getTodayDayKey();

	const [units, todayReadings] = await Promise.all([
		db
			.select({ id: schema.coldUnits.id })
			.from(schema.coldUnits)
			.where(and(eq(schema.coldUnits.branchId, branchId), eq(schema.coldUnits.active, true))),
		db
			.select()
			.from(schema.tempReadings)
			.where(
				and(
					eq(schema.tempReadings.branchId, branchId),
					eq(schema.tempReadings.weekCommencing, weekCommencing),
					eq(schema.tempReadings.dayKey, todayDayKey)
				)
			)
	]);

	let amLogged = 0;
	let pmLogged = 0;
	let criticalCount = 0;
	let cautionCount = 0;

	for (const r of todayReadings) {
		if (r.shift === 'AM') amLogged++;
		if (r.shift === 'PM') pmLogged++;
		if (r.status === 'critical') criticalCount++;
		if (r.status === 'caution') cautionCount++;
	}

	return {
		branchId,
		weekCommencing,
		todayDayKey,
		totalUnits: units.length,
		amLogged,
		pmLogged,
		alertCount: criticalCount + cautionCount,
		criticalCount,
		cautionCount
	};
}

export interface HomeFridgeSnapshot {
	summary: TodayFridgeSummary;
	weeklyCorrectiveActionsCount: number;
	weekVerified: boolean;
}

/**
 * Single-wave lightweight fridge snapshot for Home Overview and Andon.
 * Replaces calling both `getTodayFridgeSummary` and `getFridgeWeekData`.
 */
export async function getHomeFridgeSnapshot(
	actor: StoreActor,
	branchId: BranchId,
	weekCommencingInput?: string
): Promise<HomeFridgeSnapshot> {
	assertStoreAccess(actor, { resource: 'fridge', action: 'read', branchId });
	const weekCommencing = snapToMondayISO(weekCommencingInput);
	const todayDayKey = getTodayDayKey();

	const [unitCountRows, todayReadings, correctiveCountRows, verifications] = await Promise.all([
		db
			.select({ count: sql<number>`count(*)::int` })
			.from(schema.coldUnits)
			.where(and(eq(schema.coldUnits.branchId, branchId), eq(schema.coldUnits.active, true))),
		db
			.select({
				shift: schema.tempReadings.shift,
				status: schema.tempReadings.status
			})
			.from(schema.tempReadings)
			.where(
				and(
					eq(schema.tempReadings.branchId, branchId),
					eq(schema.tempReadings.weekCommencing, weekCommencing),
					eq(schema.tempReadings.dayKey, todayDayKey)
				)
			),
		db
			.select({ count: sql<number>`count(*)::int` })
			.from(schema.correctiveActions)
			.where(
				and(
					eq(schema.correctiveActions.branchId, branchId),
					eq(schema.correctiveActions.weekCommencing, weekCommencing)
				)
			),
		db
			.select({ id: schema.weeklyTempVerifications.id })
			.from(schema.weeklyTempVerifications)
			.where(
				and(
					eq(schema.weeklyTempVerifications.branchId, branchId),
					eq(schema.weeklyTempVerifications.weekCommencing, weekCommencing)
				)
			)
			.limit(1)
	]);

	let amLogged = 0;
	let pmLogged = 0;
	let criticalCount = 0;
	let cautionCount = 0;

	for (const r of todayReadings) {
		if (r.shift === 'AM') amLogged++;
		if (r.shift === 'PM') pmLogged++;
		if (r.status === 'critical') criticalCount++;
		if (r.status === 'caution') cautionCount++;
	}

	return {
		summary: {
			branchId,
			weekCommencing,
			todayDayKey,
			totalUnits: unitCountRows[0]?.count ?? 0,
			amLogged,
			pmLogged,
			alertCount: criticalCount + cautionCount,
			criticalCount,
			cautionCount
		},
		weeklyCorrectiveActionsCount: correctiveCountRows[0]?.count ?? 0,
		weekVerified: verifications.length > 0
	};
}

export type FridgeDbExecutor = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];

export interface UpsertTempReadingTxResult extends TempReadingResult {
	unitCode: string;
	unitName: string;
	tempStr: string;
	actionTaken: string;
}

export async function getColdUnitsForChecks(
	actor: StoreActor,
	branchId: BranchId,
	weekCommencingInput?: string
): Promise<{ weekCommencing: string; units: ColdUnitRow[]; readings: TempReadingRow[] }> {
	assertStoreAccess(actor, { resource: 'checks', action: 'read', branchId });
	const weekCommencing = snapToMondayISO(weekCommencingInput);

	const [units, readings] = await Promise.all([
		db
			.select()
			.from(schema.coldUnits)
			.where(and(eq(schema.coldUnits.branchId, branchId), eq(schema.coldUnits.active, true)))
			.orderBy(asc(schema.coldUnits.sortOrder)),
		db
			.select()
			.from(schema.tempReadings)
			.where(
				and(
					eq(schema.tempReadings.branchId, branchId),
					eq(schema.tempReadings.weekCommencing, weekCommencing)
				)
			)
	]);

	return { weekCommencing, units, readings };
}

interface PreparedTempReading {
	unit: ColdUnitRow;
	initials: string;
	status: TempReadingResult['status'];
	actionTaken: string;
	weekCommencing: string;
	readingDate: string;
	tempStr: string;
}

async function prepareTempReading(
	executor: FridgeDbExecutor,
	input: LogTempReadingInput
): Promise<PreparedTempReading> {
	if (!Number.isFinite(input.tempC)) {
		error(400, 'A valid numeric temperature is required');
	}
	const initials = input.initials.trim().toUpperCase().slice(0, 4);
	if (!initials) {
		error(400, 'Staff initials are required');
	}

	const [unit] = await executor
		.select()
		.from(schema.coldUnits)
		.where(
			and(eq(schema.coldUnits.id, input.unitId), eq(schema.coldUnits.branchId, input.branchId))
		)
		.limit(1);
	if (!unit) {
		error(404, 'Cold storage unit not found for this branch');
	}

	const status = evaluateTempStatus(
		{
			type: unit.type,
			targetMax: parseNumeric(unit.targetMax),
			criticalLimit: parseNumeric(unit.criticalLimit)
		},
		input.tempC
	);

	// Mandatory FSS CookSafe HACCP Principle 5 Gate
	const actionTaken = (input.actionTaken ?? '').trim();
	if (status !== 'pass' && !actionTaken) {
		error(
			400,
			'Mandatory HACCP Principle 5: corrective action details are required for caution/critical temperatures'
		);
	}

	const weekCommencing = snapToMondayISO(input.weekCommencing);
	const readingDate = getReadingDateForDay(weekCommencing, input.dayKey);
	const tempStr = toNumericString(input.tempC, 1);

	return { unit, initials, status, actionTaken, weekCommencing, readingDate, tempStr };
}

export async function upsertTempReadingInTx(
	tx: FridgeDbExecutor,
	actor: StoreActor,
	input: LogTempReadingInput,
	prepared?: PreparedTempReading
): Promise<UpsertTempReadingTxResult> {
	const { unit, initials, status, actionTaken, weekCommencing, readingDate, tempStr } =
		prepared ?? (await prepareTempReading(tx, input));

	const [reading] = await tx
		.insert(schema.tempReadings)
		.values({
			branchId: input.branchId,
			unitId: unit.id,
			weekCommencing,
			dayKey: input.dayKey,
			readingDate,
			shift: input.shift,
			tempC: tempStr,
			status,
			recordedTime: input.recordedTime.trim() || '08:00',
			initials,
			loggedByUserId: actor.id,
			loggedAt: new Date()
		})
		.onConflictDoUpdate({
			target: [
				schema.tempReadings.branchId,
				schema.tempReadings.weekCommencing,
				schema.tempReadings.dayKey,
				schema.tempReadings.shift,
				schema.tempReadings.unitId
			],
			set: {
				tempC: tempStr,
				status,
				recordedTime: input.recordedTime.trim() || '08:00',
				initials,
				loggedByUserId: actor.id,
				loggedAt: new Date()
			}
		})
		.returning();

	if (!reading) throw new Error('Failed to record temperature reading.');

	let correctiveActionId: string | null = null;
	if (status !== 'pass') {
		const [existingCa] = await tx
			.select({ id: schema.correctiveActions.id })
			.from(schema.correctiveActions)
			.where(eq(schema.correctiveActions.tempReadingId, reading.id))
			.orderBy(desc(schema.correctiveActions.createdAt))
			.limit(1);

		if (existingCa) {
			const [updatedCa] = await tx
				.update(schema.correctiveActions)
				.set({
					unitNameSnapshot: `${unit.code} — ${unit.name}`,
					recordedTempC: tempStr,
					actionTaken,
					recheckTempC: (input.recheckTempC ?? '').trim(),
					recheckTime: (input.recheckTime ?? '').trim(),
					foodDiscarded: Boolean(input.foodDiscarded),
					signedByInitials: initials,
					loggedByUserId: actor.id
				})
				.where(eq(schema.correctiveActions.id, existingCa.id))
				.returning();
			correctiveActionId = updatedCa?.id ?? existingCa.id;
		} else {
			const [ca] = await tx
				.insert(schema.correctiveActions)
				.values({
					branchId: input.branchId,
					tempReadingId: reading.id,
					unitId: unit.id,
					unitNameSnapshot: `${unit.code} — ${unit.name}`,
					weekCommencing,
					incidentDate: readingDate,
					dayKey: input.dayKey,
					shift: input.shift,
					recordedTempC: tempStr,
					actionTaken,
					recheckTempC: (input.recheckTempC ?? '').trim(),
					recheckTime: (input.recheckTime ?? '').trim(),
					foodDiscarded: Boolean(input.foodDiscarded),
					signedByInitials: initials,
					loggedByUserId: actor.id
				})
				.returning();
			correctiveActionId = ca?.id ?? null;
		}
	}

	return {
		id: reading.id,
		status,
		correctiveActionId,
		unitCode: unit.code,
		unitName: unit.name,
		tempStr,
		actionTaken
	};
}

export async function logTempReading(
	actor: StoreActor,
	input: LogTempReadingInput
): Promise<TempReadingResult> {
	assertStoreAccess(actor, { resource: 'fridge', action: 'log', branchId: input.branchId });

	const prepared = await prepareTempReading(db, input);
	const result = await db.transaction((tx) => upsertTempReadingInTx(tx, actor, input, prepared));

	await writeAuditLog({
		actor,
		eventType: result.status === 'pass' ? 'temp_logged' : 'corrective_action',
		severity: result.status === 'critical' ? 'warning' : 'info',
		branch: input.branchId,
		targetName: `${result.unitCode} (${result.unitName})`,
		detail: `Logged ${input.dayKey} ${input.shift} temperature ${result.tempStr}°C [${result.status.toUpperCase()}] for ${result.unitCode}${result.actionTaken ? ` — CA: ${result.actionTaken}` : ''}`
	});

	return {
		id: result.id,
		status: result.status,
		correctiveActionId: result.correctiveActionId
	};
}

export async function updateColdUnits(
	actor: StoreActor,
	branchId: BranchId,
	updates: readonly UpdateColdUnitInput[]
): Promise<ColdUnitRow[]> {
	assertStoreAccess(actor, { resource: 'fridge', action: 'manageUnits', branchId });

	await db.transaction(async (tx) => {
		for (const u of updates) {
			const cleanName = u.name.trim();
			if (!cleanName) continue;
			await tx
				.update(schema.coldUnits)
				.set({
					name: cleanName,
					...(u.code ? { code: u.code.trim() } : {}),
					...(u.active !== undefined ? { active: u.active } : {})
				})
				.where(and(eq(schema.coldUnits.id, u.id), eq(schema.coldUnits.branchId, branchId)));
		}
	});

	await writeAuditLog({
		actor,
		eventType: 'cold_units_updated',
		severity: 'admin',
		branch: branchId,
		targetName: branchId,
		detail: `Updated ${updates.length} cold storage unit labels for ${branchId}`
	});

	return db
		.select()
		.from(schema.coldUnits)
		.where(and(eq(schema.coldUnits.branchId, branchId), eq(schema.coldUnits.active, true)))
		.orderBy(asc(schema.coldUnits.sortOrder));
}

export async function verifyFridgeWeek(
	actor: StoreActor,
	input: VerifyFridgeWeekInput
): Promise<WeeklyTempVerificationRow> {
	assertStoreAccess(actor, { resource: 'fridge', action: 'verify', branchId: input.branchId });
	const weekCommencing = snapToMondayISO(input.weekCommencing);

	const [row] = await db
		.insert(schema.weeklyTempVerifications)
		.values({
			branchId: input.branchId,
			weekCommencing,
			managerUserId: actor.id,
			managerName: actor.name,
			probeCalibrated: input.probeCalibrated,
			notes: input.notes.trim(),
			signedAt: new Date()
		})
		.onConflictDoUpdate({
			target: [
				schema.weeklyTempVerifications.branchId,
				schema.weeklyTempVerifications.weekCommencing
			],
			set: {
				managerUserId: actor.id,
				managerName: actor.name,
				probeCalibrated: input.probeCalibrated,
				notes: input.notes.trim(),
				signedAt: new Date()
			}
		})
		.returning();

	await writeAuditLog({
		actor,
		eventType: 'weekly_verify',
		severity: 'admin',
		branch: input.branchId,
		targetName: `WC ${weekCommencing}`,
		detail: `Verified CookSafe weekly temperature sheet WC ${weekCommencing} (probe calibrated: ${input.probeCalibrated ? 'Yes' : 'No'})`
	});

	if (!row) throw new Error('Failed to verify fridge week.');
	return row;
}
