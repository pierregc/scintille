/** Which figures the private page shows for an address. */
import { exampleDays, exampleMonths } from './example';
import { utcDay } from './message';
import { addDays, type Cell, type Day, type Month, readDays, readMonths } from './read';
import { coverageOf, isComplete, leftOut, monthText, partsOf, recordOf, spanText } from './report';
import { DAYS_KEPT, type VisitsDatabase } from './store';

export const PERIODS = [14, 30, 90] as const;

const cellsOf = (days: Day[]): Cell[] => days.filter(isComplete).flatMap(({ cells }) => cells);

function figures(name: string, cells: Cell[], before: Cell[] | null) {
	return { cells, cellsBefore: before, parts: partsOf(cells, before), coverage: coverageOf(cells), record: recordOf(name, cells) };
}

async function daysView(db: VisitsDatabase | null, length: (typeof PERIODS)[number], today: string) {
	const first = addDays(today, -length);
	// The detail is kept 90 days: nothing to compare 90 days with.
	const start = 2 * length > DAYS_KEPT ? first : addDays(first, -length);
	const all = db ? await readDays(db, start, today) : exampleDays(start, today, today);
	const days = all.filter(({ day }) => day >= first && day < today);
	const earlier = all.filter(({ day }) => day < first);
	const complete = days.filter(isComplete).length;
	const completeBefore = earlier.filter(isComplete).length;
	const last = addDays(today, -1);
	const name = spanText(first, last);
	return {
		kind: 'days' as const,
		name,
		days,
		complete,
		before: completeBefore > 0 ? `${spanText(start, addDays(first, -1))}, ${completeBefore} of ${length} days complete` : null,
		missingBefore: earlier.length === 0 ? 'No period before: the detail is kept 90 days.' : 'The period before was not measured.',
		leftOut: leftOut(days),
		today: all[all.length - 1],
		...figures(`${name} ${last.slice(0, 4)}, ${complete} of ${length} days complete`, cellsOf(days), completeBefore > 0 ? cellsOf(earlier) : null),
	};
}

function monthView(months: Month[], index: number) {
	const { month, completeDays, cells } = months[index];
	const before = months[index + 1];
	const name = `${monthText(month)}, ${completeDays} complete ${completeDays === 1 ? 'day' : 'days'}`;
	return {
		kind: 'month' as const,
		name,
		months,
		month,
		before: before ? `${monthText(before.month)}, ${before.completeDays} complete ${before.completeDays === 1 ? 'day' : 'days'}` : null,
		missingBefore: 'No month before.',
		...figures(name, cells, before ? before.cells : null),
	};
}

/** `period`: 14, 30, 90, a month such as `2026-09`, or `months` for the latest one. A null database shows invented pages. */
export async function viewOf(db: VisitsDatabase | null, period: string | null, now: number) {
	const today = utcDay(now);
	if (period === 'months' || /^\d{4}-\d{2}$/.test(period ?? '')) {
		const months = db ? await readMonths(db, today) : exampleMonths(today);
		const index = months.findIndex(({ month }) => month === period);
		return months.length === 0 ? { kind: 'none' as const } : monthView(months, Math.max(0, index));
	}
	return daysView(db, PERIODS.find((length) => String(length) === period) ?? 30, today);
}
