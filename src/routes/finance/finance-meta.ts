import type { FinanceTabKey } from '#lib/permissions';
import { round2 } from '#lib/domain/calculations';

export type FinanceTabGroup = 'accounting' | 'planning' | 'operations';

export interface FinanceTabMeta {
	key: FinanceTabKey;
	num: number;
	group: FinanceTabGroup;
	label: string;
	shortLabel: string;
	href: string;
	subtitle: string;
}

export const FINANCE_TABS: readonly FinanceTabMeta[] = [
	{
		key: 'pnl',
		num: 1,
		group: 'accounting',
		label: 'Profit & Loss',
		shortLabel: 'Profit & Loss',
		href: '/finance/pnl',
		subtitle: 'Monthly profit and loss summary'
	},
	{
		key: 'wdb',
		num: 2,
		group: 'operations',
		label: 'Weekly Trading',
		shortLabel: 'Trading',
		href: '/finance/wdb',
		subtitle: 'Historical trading weeks and hourly sales'
	},
	{
		key: 'menu',
		num: 3,
		group: 'operations',
		label: 'Menu Margins',
		shortLabel: 'Menu',
		href: '/finance/menu',
		subtitle: 'Menu item costing and margin simulator'
	},
	{
		key: 'forecast',
		num: 4,
		group: 'planning',
		label: '12-Month Forecast',
		shortLabel: 'Forecast',
		href: '/finance/forecast',
		subtitle: '12-month cashflow forecast'
	},
	{
		key: 'hypothetical',
		num: 5,
		group: 'planning',
		label: 'Scenarios',
		shortLabel: 'Scenarios',
		href: '/finance/hypothetical',
		subtitle: 'What-if scenarios and opening-hours profitability'
	},
	{
		key: 'debt',
		num: 6,
		group: 'planning',
		label: 'Debt & Loans',
		shortLabel: 'Debt',
		href: '/finance/debt',
		subtitle: 'Creditors and repayment planner'
	},
	{
		key: 'drivers',
		num: 7,
		group: 'operations',
		label: 'Cost Breakdown',
		shortLabel: 'Costs',
		href: '/finance/drivers',
		subtitle: 'Spending categories vs hospitality targets'
	},
	{
		key: 'payroll',
		num: 8,
		group: 'operations',
		label: 'Payroll',
		shortLabel: 'Payroll',
		href: '/finance/payroll',
		subtitle: 'Payroll runs and holiday pay'
	},
	{
		key: 'suppliers',
		num: 9,
		group: 'operations',
		label: 'Suppliers',
		shortLabel: 'Suppliers',
		href: '/finance/suppliers',
		subtitle: 'Supplier spend and price increases'
	},
	{
		key: 'ledger',
		num: 10,
		group: 'accounting',
		label: 'Bank Transactions',
		shortLabel: 'Bank',
		href: '/finance/ledger',
		subtitle: 'Reconciled bank transactions'
	},
	{
		key: 'bookkeeping',
		num: 11,
		group: 'accounting',
		label: 'Accounting Books',
		shortLabel: 'Books',
		href: '/finance/bookkeeping',
		subtitle: 'General ledger, trial balance and journal entries'
	},
	{
		key: 'audit',
		num: 12,
		group: 'accounting',
		label: 'Audit & Import',
		shortLabel: 'Audit',
		href: '/finance/audit',
		subtitle: 'Bank statement reconciliation and CSV import'
	}
];

export const FINANCE_TAB_BY_KEY: Record<FinanceTabKey, FinanceTabMeta> = Object.fromEntries(
	FINANCE_TABS.map((t) => [t.key, t])
) as Record<FinanceTabKey, FinanceTabMeta>;

export function formatMonthShort(ym: string): string {
	const [y, m] = ym.split('-').map(Number);
	if (!y || !m) return ym;
	const months = [
		'Jan',
		'Feb',
		'Mar',
		'Apr',
		'May',
		'Jun',
		'Jul',
		'Aug',
		'Sep',
		'Oct',
		'Nov',
		'Dec'
	];
	return `${months[m - 1] ?? m} ${String(y).slice(2)}`;
}

// ============================================================================
// 12-Month Cashflow Forecast & Hypothetical Engine (Re-exported Pure Core)
// ============================================================================

export {
	DEFAULT_FORECAST_LEVERS,
	HYPOTHETICAL_PRESETS,
	computeForecastProjection,
	deriveLeversFromBaseMonths,
	hydrateHypotheticalPresets,
	projectHypothetical,
	resolveEffectiveForecastLevers,
	resolveOpeningBalancePence,
	type ForecastBaseMonth,
	type ForecastLevers,
	type ForecastProjectedRow,
	type HypotheticalLevers,
	type HypotheticalPreset,
	type HypotheticalPresetId
} from '#lib/domain/cashflow-forecast';

// ============================================================================
// RBS CSV Statement Parser (Client & Server Safe)
// ============================================================================

export interface ParsedRbsCsvRow {
	externalTxnId: number;
	txnDate: string;
	month: string;
	stmtLabel: string;
	description: string;
	paidIn: number;
	withdrawn: number;
	balance: number;
	flowType: string;
	category: string;
	subcat: string;
	supplier: string;
	costBehavior: string;
}

function splitCsvLine(line: string): string[] {
	const cols: string[] = [];
	let current = '';
	let inQuotes = false;
	for (let i = 0; i < line.length; i++) {
		const ch = line[i];
		if (ch === '"') {
			if (inQuotes && line[i + 1] === '"') {
				current += '"';
				i++;
			} else {
				inQuotes = !inQuotes;
			}
		} else if (ch === ',' && !inQuotes) {
			cols.push(current.trim());
			current = '';
		} else {
			current += ch;
		}
	}
	cols.push(current.trim());
	return cols;
}

function normalizeRbsDate(raw: string): string {
	const trimmed = raw.trim();
	if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
	const ukMatch = trimmed.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})$/);
	if (ukMatch) {
		const dd = (ukMatch[1] ?? '').padStart(2, '0');
		const mm = (ukMatch[2] ?? '').padStart(2, '0');
		const yr = ukMatch[3] ?? '';
		const yyyy = yr.length === 2 ? `20${yr}` : yr;
		return `${yyyy}-${mm}-${dd}`;
	}
	const d = new Date(trimmed);
	if (!Number.isNaN(d.getTime())) {
		return d.toISOString().slice(0, 10);
	}
	return '';
}

export interface BankClassifierRule {
	matchPattern: string;
	direction: string;
	flowType: string;
	category: string;
	subcat: string;
	supplier: string;
	costBehavior: string;
}

export function autoClassifyBankRow(
	desc: string,
	paidIn: number,
	withdrawn: number,
	rules?: readonly BankClassifierRule[]
): { flowType: string; category: string; subcat: string; supplier: string; costBehavior: string } {
	const upper = desc.toUpperCase();
	const dir = paidIn > 0 ? 'inflow' : 'outflow';

	if (rules && rules.length > 0) {
		for (const rule of rules) {
			if (rule.direction !== dir) continue;
			const tokens = rule.matchPattern
				.split('|')
				.map((t) => t.trim().toUpperCase())
				.filter(Boolean);
			if (tokens.some((tok) => upper.includes(tok))) {
				return {
					flowType: rule.flowType,
					category: rule.category,
					subcat: rule.subcat,
					supplier: rule.supplier || desc.slice(0, 32) || 'Imported',
					costBehavior: rule.costBehavior
				};
			}
		}
	}

	const isAlwaysNonOp =
		/\b(INTERNAL\s+TFR|INTERNAL\s+TRANSFER|OWN\s+ACCOUNT|SAVINGS\s+ACCOUNT|SAVINGS\s+TFR|TRANSFER\s+(?:TO|FROM)\s+SAVINGS|DIRECTOR\s+DRAW(?:ING)?S?|DIRECTOR\s+LOAN|SHAREHOLDER\s+LOAN)\b/.test(
			upper
		) || /\bTFR\b/.test(upper);

	const isOutflowCardSettlement =
		withdrawn > 0 &&
		paidIn === 0 &&
		/\b(CREDIT\s+CARD\s+PAYMENT|CARD\s+SETTLEMENT|CHARGE\s+CARD|AMEX|BARCLAYCARD|CAPITAL\s+ON\s+TAP)\b/.test(
			upper
		);

	const isInflowCreditCardRefund =
		paidIn > 0 &&
		/\bCREDIT\s+CARD\s+(?:PAYMENT\s+)?REFUND\b|\bCREDIT\s+CARD\s+PAYMENT\b/.test(upper);

	if (isAlwaysNonOp || isOutflowCardSettlement || isInflowCreditCardRefund) {
		const isTransfer = /\b(TFR|TRANSFER|OWN\s+ACCOUNT|SAVINGS)\b/.test(upper);
		const isCardSettlement = isOutflowCardSettlement || isInflowCreditCardRefund;
		const isDirector = /\b(DIRECTOR|SHAREHOLDER)\b/.test(upper);
		return {
			flowType: paidIn > 0 ? 'Non-Operating Inflow' : 'Non-Operating Outflow',
			category: isCardSettlement
				? 'Credit Card Settlement'
				: isDirector
					? 'Director Drawings'
					: isTransfer
						? 'Internal Transfer'
						: 'Non-Operating',
			subcat: isCardSettlement
				? 'Card Balance Payment'
				: isDirector
					? 'Director Account'
					: 'Account Transfer',
			supplier: desc.slice(0, 36) || 'Internal',
			costBehavior: 'Non-Operating'
		};
	}

	if (paidIn > 0) {
		if (
			/\b(CARD|CARDNET|SETTLEMENT|MERCHANT|PDQ|POS|TAKEPAYMENTS|ELAVON|BARCLAYCARD|TYL|DOJO|STRIPE|SQUARE|WORLDPAY|SUMUP|ZETTLE)\b/.test(
				upper
			)
		) {
			return {
				flowType: 'Operating Income',
				category: 'Card Takings',
				subcat: 'POS Card Sales',
				supplier: 'Card Settlement',
				costBehavior: 'Revenue'
			};
		}
		if (upper.includes('CASH') || upper.includes('DEPOSIT')) {
			return {
				flowType: 'Operating Income',
				category: 'Cash Deposits',
				subcat: 'Branch Cash Banked',
				supplier: 'Cash Deposit',
				costBehavior: 'Revenue'
			};
		}
		return {
			flowType: 'Non-Operating Inflow',
			category: 'Other Credits',
			subcat: 'Other Credit',
			supplier: desc.slice(0, 32) || 'Bank Credit',
			costBehavior: 'Non-Operating'
		};
	}

	if (
		upper.includes('HMRC') ||
		upper.includes('VAT') ||
		upper.includes('PAYE') ||
		upper.includes('TAX')
	) {
		return {
			flowType: 'Operating Expense',
			category: 'Taxes & Statutory',
			subcat: 'Tax Payment',
			supplier: 'Tax Authority',
			costBehavior: 'Statutory'
		};
	}
	if (upper.includes('RENT') || upper.includes('PROPERTY')) {
		return {
			flowType: 'Operating Expense',
			category: 'Rent & Property',
			subcat: 'Commercial Rent',
			supplier: 'Landlord / Property',
			costBehavior: 'Fixed'
		};
	}
	if (
		upper.includes('ENERGY') ||
		upper.includes('ELECTRIC') ||
		upper.includes('GAS') ||
		upper.includes('WATER')
	) {
		return {
			flowType: 'Operating Expense',
			category: 'Utilities & Waste',
			subcat: 'Energy Utility',
			supplier: 'Utility Provider',
			costBehavior: 'Semi-Fixed'
		};
	}
	if (upper.includes('WAGE') || upper.includes('PAYROLL') || upper.includes('PENSION')) {
		return {
			flowType: 'Operating Expense',
			category: 'Payroll & Wages',
			subcat: 'Staff Payroll',
			supplier: 'Payroll',
			costBehavior: 'Semi-Variable'
		};
	}
	return {
		flowType: withdrawn > 0 ? 'Operating Expense' : 'Non-Operating Outflow',
		category: 'Cost of Goods Sold',
		subcat: 'CSV Imported Expense',
		supplier: desc.slice(0, 36) || 'Imported Supplier',
		costBehavior: 'Variable'
	};
}

function stableHashInt(input: string): number {
	let hash = 2166136261;
	for (let i = 0; i < input.length; i++) {
		hash ^= input.charCodeAt(i);
		hash = Math.imul(hash, 16777619);
	}
	// Put CSV imports into high positive range (100,000 - 1,999,999,999) so they never collide with 1..1612
	return 100_000 + (Math.abs(hash) % 1_900_000_000);
}

export function parseRbsStatementCsv(
	csvText: string,
	stmtLabelOverride = '',
	rules?: readonly BankClassifierRule[]
): ParsedRbsCsvRow[] {
	const rawLines = csvText
		.replace(/^\uFEFF/, '')
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter((l) => l.length > 0);
	if (rawLines.length < 2) return [];

	const headers = splitCsvLine(rawLines[0] ?? '').map((h) =>
		h.toLowerCase().replace(/[^a-z0-9]/g, '')
	);
	const idxDate = headers.findIndex((h) => h === 'date' || h === 'txndate' || h.includes('date'));
	const idxDesc = headers.findIndex(
		(h) => h === 'description' || h === 'details' || h.includes('desc')
	);
	const idxValue = headers.findIndex((h) => h === 'value' || h === 'amount');
	const idxPaidIn = headers.findIndex((h) => h === 'paidin' || h === 'credit' || h === 'in');
	const idxWithdrawn = headers.findIndex(
		(h) => h === 'withdrawn' || h === 'debit' || h === 'out' || h === 'paidout'
	);
	const idxBalance = headers.findIndex((h) => h === 'balance');
	const idxId = headers.findIndex((h) => h === 'id' || h === 'externaltxnid');

	if (idxDate === -1 || idxDesc === -1) return [];

	const rows: ParsedRbsCsvRow[] = [];
	const occurrenceCounts = new Map<string, number>();
	for (let i = 1; i < rawLines.length; i++) {
		const rawLine = rawLines[i];
		if (!rawLine) continue;
		const cols = splitCsvLine(rawLine);
		const txnDate = normalizeRbsDate(cols[idxDate] ?? '');
		if (!txnDate) continue;
		const description = (cols[idxDesc] ?? '').trim();
		if (!description) continue;

		let paidIn = 0;
		let withdrawn = 0;
		if (idxPaidIn !== -1 || idxWithdrawn !== -1) {
			paidIn = Math.max(0, Number((cols[idxPaidIn] ?? '0').replace(/[^0-9.-]/g, '')) || 0);
			withdrawn = Math.abs(Number((cols[idxWithdrawn] ?? '0').replace(/[^0-9.-]/g, '')) || 0);
		} else if (idxValue !== -1) {
			const val = Number((cols[idxValue] ?? '0').replace(/[^0-9.-]/g, '')) || 0;
			if (val >= 0) paidIn = val;
			else withdrawn = Math.abs(val);
		}

		const balance =
			idxBalance !== -1 ? Number((cols[idxBalance] ?? '0').replace(/[^0-9.-]/g, '')) || 0 : 0;

		const normalizedDesc = description.replace(/\s+/g, ' ').trim().toUpperCase();
		const contentKey = `${txnDate}|${round2(paidIn).toFixed(2)}|${round2(withdrawn).toFixed(2)}|${normalizedDesc}`;
		const occurrence = (occurrenceCounts.get(contentKey) ?? 0) + 1;
		occurrenceCounts.set(contentKey, occurrence);

		const parsedId = idxId !== -1 ? Number((cols[idxId] ?? '').replace(/[^0-9]/g, '')) : Number.NaN;
		const externalTxnId =
			Number.isInteger(parsedId) && parsedId > 0
				? parsedId
				: stableHashInt(`${contentKey}|${occurrence}`);

		const cls = autoClassifyBankRow(description, paidIn, withdrawn, rules);
		rows.push({
			externalTxnId,
			txnDate,
			month: txnDate.slice(0, 7),
			stmtLabel: stmtLabelOverride.trim() || `CSV Import ${txnDate.slice(0, 7)}`,
			description,
			paidIn: round2(paidIn),
			withdrawn: round2(withdrawn),
			balance: round2(balance),
			flowType: cls.flowType,
			category: cls.category,
			subcat: cls.subcat,
			supplier: cls.supplier,
			costBehavior: cls.costBehavior
		});
	}

	return rows;
}

export const parseBankStatementCsv = parseRbsStatementCsv;
