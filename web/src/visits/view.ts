/** Which figures the private page shows for an address. */
import { exampleDays, exampleMonths } from './example';
import { utcDay } from './message';
import { addDays, type Cell, type Month, readDays, readMonths } from './read';
import { coverageOf, isComplete, leftOut, monthText, partsOf, recordOf, spanText, totalsOf } from './report';
import { DAYS_KEPT, type VisitsDatabase } from './store';

export const PERIODS = [14, 30, 90] as const;

function figures(cells: Cell[], before: Cell[] | null) {
	return { cells, cellsBefore: before, parts: partsOf(cells, before), coverage: coverageOf(cells) };
}

function summarize(days: { counted: boolean; complete: boolean; cells: Cell[] }[]) {
	const measured = days.filter((day) => day.counted);
	const complete = days.filter((day) => day.complete);
	const whole = complete.flatMap((day) => day.cells);
	return {
		cells: measured.flatMap((day) => day.cells),
		measured: measured.length,
		complete: complete.length,
		whole,
		perDay: complete.length ? totalsOf(whole)('opened') / complete.length : null,
	};
}

async function daysView(db: VisitsDatabase | null, length: number, today: string) {
	const first = addDays(today, 1 - length);
	const compare = length > 1 && 2 * length <= DAYS_KEPT;
	const start = compare ? addDays(first, -length) : first;
	const raw = db ? await readDays(db, start, today) : exampleDays(start, today, today);
	const all = raw.map((day) => ({
		...day,
		current: day.day === today,
		counted: day.measured && day.gap !== 'tests',
		complete: day.day !== today && isComplete(day),
	}));
	const days = all.filter(({ day }) => day >= first);
	const now = summarize(days);
	const earlier = summarize(all.filter(({ day }) => day < first));
	const name = spanText(first, today);
	return {
		kind: 'days' as const,
		name,
		days,
		live: length === 1,
		today: days[days.length - 1],
		complete: now.complete,
		measured: now.measured,
		perDay: now.perDay,
		perDayBefore: earlier.perDay,
		before: earlier.measured ? `${spanText(start, addDays(first, -1))}, ${earlier.complete} of ${length} days complete` : null,
		missingBefore: compare ? 'No measured days to compare.' : 'The detail is kept 90 days.',
		gaps: leftOut(days),
		record: now.complete ? recordOf(`${name} ${today.slice(0, 4)}, ${now.complete} of ${length} days complete`, now.whole) : null,
		...figures(now.cells, earlier.measured ? earlier.cells : null),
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
		record: recordOf(name, cells),
		perDay: totalsOf(cells)('opened') / completeDays,
		perDayBefore: before ? totalsOf(before.cells)('opened') / before.completeDays : null,
		...figures(cells, before ? before.cells : null),
	};
}

/** `period`: today (default), 14, 30, 90, a month such as `2026-09`, or `months` for the latest one. A null database shows invented pages. */
export async function viewOf(db: VisitsDatabase | null, period: string | null, now: number) {
	const today = utcDay(now);
	if (period === 'months' || /^\d{4}-\d{2}$/.test(period ?? '')) {
		const months = db ? await readMonths(db, today) : exampleMonths(today);
		const index = months.findIndex(({ month }) => month === period);
		return months.length === 0 ? { kind: 'none' as const } : monthView(months, Math.max(0, index));
	}
	return daysView(db, PERIODS.find((length) => String(length) === period) ?? 1, today);
}
