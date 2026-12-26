/**
 * Pure, timezone-free Gregorian calendar date arithmetic for `YYYY-MM-DD` strings.
 *
 * Uses Howard Hinnant's civil-date epoch-day algorithms so calculations never
 * instantiate `Date`, never read local timezone offsets, and are completely
 * immune to UK BST/GMT 23-hour and 25-hour transition days.
 */

export interface CalendarDateParts {
	readonly year: number;
	readonly month: number; // 1..12
	readonly day: number; // 1..31
}

export interface YearMonthParts {
	readonly year: number;
	readonly month: number; // 1..12
}

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_YM_RE = /^(\d{4})-(\d{2})$/;

export function isLeapYear(year: number): boolean {
	return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

export function daysInMonth(year: number, month: number): number {
	switch (month) {
		case 1:
		case 3:
		case 5:
		case 7:
		case 8:
		case 10:
		case 12:
			return 31;
		case 4:
		case 6:
		case 9:
		case 11:
			return 30;
		case 2:
			return isLeapYear(year) ? 29 : 28;
		default:
			return 30;
	}
}

export function parseIsoDate(iso: string): CalendarDateParts | null {
	const match = ISO_DATE_RE.exec(iso.trim());
	if (!match) return null;
	const year = Number(match[1]);
	const month = Number(match[2]);
	const day = Number(match[3]);
	if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
	if (month < 1 || month > 12) return null;
	if (day < 1 || day > daysInMonth(year, month)) return null;
	return { year, month, day };
}

export function isValidIsoDate(iso: string): boolean {
	return parseIsoDate(iso) !== null;
}

export function formatIsoDate(year: number, month: number, day: number): string {
	return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export function parseYearMonth(ym: string): YearMonthParts | null {
	const match = ISO_YM_RE.exec(ym.trim());
	if (!match) return null;
	const year = Number(match[1]);
	const month = Number(match[2]);
	if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) return null;
	return { year, month };
}

export function formatYearMonth(year: number, month: number): string {
	return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}`;
}

/**
 * Converts a valid civil date (`YYYY-MM-DD`) to integer days since 1970-01-01.
 * Howard Hinnant's `days_from_civil`.
 */
export function toEpochDay(iso: string): number {
	const parts = parseIsoDate(iso);
	if (!parts) {
		throw new Error(`Invalid ISO calendar date: "${iso}"`);
	}
	const y = parts.year - (parts.month <= 2 ? 1 : 0);
	const era = Math.floor(y / 400);
	const yoe = y - era * 400; // [0, 399]
	const mp = parts.month + (parts.month > 2 ? -3 : 9); // [0, 11]
	const doy = Math.floor((153 * mp + 2) / 5) + parts.day - 1; // [0, 365]
	const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy; // [0, 146096]
	return era * 146097 + doe - 719468;
}

/**
 * Converts integer days since 1970-01-01 back to a civil date (`YYYY-MM-DD`).
 * Howard Hinnant's `civil_from_days`.
 */
export function fromEpochDay(epochDay: number): string {
	const z = Math.trunc(epochDay) + 719468;
	const era = Math.floor(z / 146097);
	const doe = z - era * 146097; // [0, 146096]
	const yoe = Math.floor(
		(doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365
	); // [0, 399]
	const y = yoe + era * 400;
	const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100)); // [0, 365]
	const mp = Math.floor((5 * doy + 2) / 153); // [0, 11]
	const d = doy - Math.floor((153 * mp + 2) / 5) + 1; // [1, 31]
	const m = mp + (mp < 10 ? 3 : -9); // [1, 12]
	const year = y + (m <= 2 ? 1 : 0);
	return formatIsoDate(year, m, d);
}

/**
 * Signed calendar-day difference: `b - a`.
 */
export function diffDays(startIso: string, endIso: string): number {
	return toEpochDay(endIso) - toEpochDay(startIso);
}

export function addDays(iso: string, deltaDays: number): string {
	return fromEpochDay(toEpochDay(iso) + Math.trunc(deltaDays));
}

/**
 * Day of week: 0 = Sunday, 1 = Monday, ..., 6 = Saturday.
 * 1970-01-01 was Thursday (4).
 */
export function dayOfWeek(iso: string): number {
	const mod = (toEpochDay(iso) + 4) % 7;
	return mod < 0 ? mod + 7 : mod;
}

/**
 * Adds `deltaMonths` to `iso`, clamping the day of month to the target month's
 * length while preserving the original `anchorDay` (so Jan 31 -> Feb 28 -> Mar 31).
 */
export function addMonthsClamped(iso: string, deltaMonths: number, anchorDay?: number): string {
	const parts = parseIsoDate(iso);
	if (!parts) {
		throw new Error(`Invalid ISO calendar date: "${iso}"`);
	}
	const desiredDay =
		anchorDay !== undefined && Number.isInteger(anchorDay)
			? Math.max(1, Math.min(31, anchorDay))
			: parts.day;
	const totalMonths = parts.year * 12 + (parts.month - 1) + Math.trunc(deltaMonths);
	const targetYear = Math.floor(totalMonths / 12);
	const targetMonth = (((totalMonths % 12) + 12) % 12) + 1;
	const clampedDay = Math.min(desiredDay, daysInMonth(targetYear, targetMonth));
	return formatIsoDate(targetYear, targetMonth, clampedDay);
}

export function addYearMonths(ym: string, deltaMonths: number): string {
	const parts = parseYearMonth(ym);
	if (!parts) {
		throw new Error(`Invalid ISO year-month: "${ym}"`);
	}
	const totalMonths = parts.year * 12 + (parts.month - 1) + Math.trunc(deltaMonths);
	const targetYear = Math.floor(totalMonths / 12);
	const targetMonth = (((totalMonths % 12) + 12) % 12) + 1;
	return formatYearMonth(targetYear, targetMonth);
}

export function getMonthRange(ym: string): {
	readonly start: string;
	readonly end: string;
	readonly days: number;
} {
	const parts = parseYearMonth(ym);
	if (!parts) {
		throw new Error(`Invalid ISO year-month: "${ym}"`);
	}
	const days = daysInMonth(parts.year, parts.month);
	return {
		start: formatIsoDate(parts.year, parts.month, 1),
		end: formatIsoDate(parts.year, parts.month, days),
		days
	};
}

export function generateMonthSequence(startYm: string, count: number): string[] {
	const safeCount = Math.max(0, Math.trunc(count));
	const out: string[] = [];
	for (let i = 0; i < safeCount; i++) {
		out.push(addYearMonths(startYm, i));
	}
	return out;
}

/**
 * Normalizes a `YYYY-MM` difference (`b - a` in whole months).
 */
export function diffMonths(startYm: string, endYm: string): number {
	const a = parseYearMonth(startYm);
	const b = parseYearMonth(endYm);
	if (!a || !b) {
		throw new Error(`Invalid ISO year-month pair: "${startYm}", "${endYm}"`);
	}
	return b.year * 12 + (b.month - 1) - (a.year * 12 + (a.month - 1));
}
