/**
 * Pure deterministic 6-week UK café till export generator.
 * Shared between `scripts/seed-till-fixtures.ts` and the in-app Onboarding / Demo button.
 */

interface FixturePlu {
	name: string;
	weekdayBase: number;
	weekendBase: number;
	unitPriceGbp: number;
}

const FIXTURE_PLUS: readonly FixturePlu[] = [
	{ name: 'Flat White Reg', weekdayBase: 42, weekendBase: 64, unitPriceGbp: 3.4 },
	{ name: 'Regular Latte', weekdayBase: 36, weekendBase: 58, unitPriceGbp: 3.6 },
	{ name: 'Cappuccino', weekdayBase: 28, weekendBase: 45, unitPriceGbp: 3.5 },
	{ name: 'Lrg Oat Latte', weekdayBase: 24, weekendBase: 40, unitPriceGbp: 4.3 },
	{ name: 'Oat Flat White', weekdayBase: 16, weekendBase: 26, unitPriceGbp: 3.9 },
	{ name: 'Double Espresso', weekdayBase: 18, weekendBase: 24, unitPriceGbp: 2.9 },
	{ name: 'Long Black', weekdayBase: 22, weekendBase: 32, unitPriceGbp: 3.1 },
	{ name: 'All Butter Croissant', weekdayBase: 20, weekendBase: 38, unitPriceGbp: 2.85 },
	{ name: 'Pain au Chocolat', weekdayBase: 14, weekendBase: 26, unitPriceGbp: 3.1 },
	{ name: 'Sourdough Toast', weekdayBase: 12, weekendBase: 22, unitPriceGbp: 3.5 },
	{ name: 'Bacon Roll', weekdayBase: 18, weekendBase: 34, unitPriceGbp: 5.5 },
	{ name: 'English Breakfast Tea', weekdayBase: 15, weekendBase: 21, unitPriceGbp: 2.8 },
	// Intentionally ambiguous items to exercise the Unmapped PLU triage queue
	{ name: 'Mystery Special #4', weekdayBase: 6, weekendBase: 12, unitPriceGbp: 4.5 },
	{ name: 'House Yuzu Tonic', weekdayBase: 4, weekendBase: 9, unitPriceGbp: 4.2 }
];

function deterministicVariance(dayIndex: number, itemIndex: number): number {
	const hash = Math.sin((dayIndex + 1) * 12.9898 + (itemIndex + 1) * 78.233) * 43758.5453;
	const frac = hash - Math.floor(hash); // 0..1
	return 0.88 + frac * 0.24; // 0.88..1.12
}

function toUkDate(date: Date): string {
	const dd = String(date.getUTCDate()).padStart(2, '0');
	const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
	const yyyy = date.getUTCFullYear();
	return `${dd}/${mm}/${yyyy}`;
}

export function generateSampleUkCafeTillCsv(endDateIso: string, weeks = 6): string {
	const safeWeeks = Math.max(1, Math.min(12, Math.floor(weeks)));
	const totalDays = safeWeeks * 7;
	const parsedEnd = new Date(`${endDateIso.slice(0, 10)}T12:00:00Z`);
	const endMs = Number.isNaN(parsedEnd.getTime())
		? Date.UTC(2026, 11, 26, 12, 0, 0)
		: parsedEnd.getTime();

	const lines: string[] = ['Trading Date,Product Name,Qty Sold,Net Sales'];
	let grandTotalUnits = 0;
	let grandTotalNet = 0;

	for (let offset = totalDays - 1; offset >= 0; offset--) {
		const dayDate = new Date(endMs - offset * 86_400_000);
		const dayIdx = totalDays - 1 - offset;
		const weekday = dayDate.getUTCDay(); // 0=Sun, 5=Fri, 6=Sat
		const isWeekend = weekday === 0 || weekday === 5 || weekday === 6;
		// Gentle growth in weeks 5–6 so Smart Par nudges fire realistically
		const growthFactor = offset < 14 ? 1.16 : offset < 28 ? 1.04 : 1.0;
		const ukDate = toUkDate(dayDate);

		for (let i = 0; i < FIXTURE_PLUS.length; i++) {
			const plu = FIXTURE_PLUS[i]!;
			const base = isWeekend ? plu.weekendBase : plu.weekdayBase;
			const qty = Math.max(1, Math.round(base * growthFactor * deterministicVariance(dayIdx, i)));
			const net = qty * plu.unitPriceGbp;
			grandTotalUnits += qty;
			grandTotalNet += net;
			lines.push(`${ukDate},${plu.name},${qty},£${net.toFixed(2)}`);
		}
	}

	// Include a realistic footer row that the parser must safely ignore
	lines.push(`Grand Total,,${grandTotalUnits},£${grandTotalNet.toFixed(2)}`);

	return lines.join('\n') + '\n';
}
