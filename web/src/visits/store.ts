/** Visit counters in D1: one transaction per message, under a daily budget of written rows (ADR 0045). */
import { TECHNICAL_END } from './dictionary';
import type { Families } from './device';
import { type Message, utcDay } from './message';

/** The subset of a D1 binding the counters use. */
export interface VisitsStatement {
	bind(...values: unknown[]): VisitsStatement;
}
export interface VisitsDatabase {
	prepare(sql: string): VisitsStatement;
	batch<T = Record<string, unknown>>(statements: VisitsStatement[]): Promise<{ results: T[]; meta: { rows_written: number } }[]>;
}

/** Rows of the daily budget kept for the nightly job and the marks of a full day. */
export const RESERVED_ROWS = 1500;
export const DAYS_KEPT = 90;
export const MONTHS_KEPT = 13;
const DAY_MS = 86_400_000;

/** Contributions whose message is not counted yet. `?1`: [token, position, slice] triples, `?2`: day of opening. */
const FRESH = `WITH fresh AS (
SELECT value ->> 0 AS token, value ->> 1 AS position, value ->> 2 AS slice FROM json_each(?1)
WHERE NOT EXISTS (SELECT 1 FROM receipts WHERE day = ?2 AND token = value ->> 0))`;

/** Pays for the whole transaction first. Over budget the sum is NULL, which the column refuses: nothing is written. */
const PAY = `${FRESH}
INSERT INTO days (day, written)
SELECT ?3, CASE WHEN cost <= ?4 THEN cost END
FROM (SELECT count(*) + count(DISTINCT token) + 1 AS cost FROM fresh)
WHERE cost > 1
ON CONFLICT (day) DO UPDATE SET written = CASE WHEN written + excluded.written <= ?4 THEN written + excluded.written END`;

const COUNT = `${FRESH}
INSERT INTO counters (day, version, position, slice, pages)
SELECT ?2, ?3, position, slice, 1 FROM fresh WHERE true
ON CONFLICT DO UPDATE SET pages = pages + 1`;

const RECEIVE = `INSERT OR IGNORE INTO receipts (day, token) SELECT ?2, value FROM json_each(?1)`;

const FULL = `INSERT INTO days (day, written, gap) VALUES (?1, 1, 'full')
ON CONFLICT (day) DO UPDATE SET gap = 'full', written = written + 1 WHERE gap IS NULL`;

export type Outcome = 'counted' | 'full';

/** Adds the messages not counted yet. Throws when D1 fails. */
export async function addVisit(db: VisitsDatabase, message: Message, families: Families, now: number, budget: number): Promise<Outcome> {
	const rows = message.batches.flatMap(({ token, positions }) =>
		positions.flatMap((position) => (position <= TECHNICAL_END ? [families.device, families.browser] : ['']).map((slice) => [token, position, slice])),
	);
	const today = utcDay(now);
	const fresh = JSON.stringify(rows);
	try {
		await db.batch([
			db.prepare(PAY).bind(fresh, message.day, today, budget - RESERVED_ROWS),
			db.prepare(COUNT).bind(fresh, message.day, message.version),
			db.prepare(RECEIVE).bind(JSON.stringify(message.batches.map(({ token }) => token)), message.day),
		]);
		return 'counted';
	} catch (error) {
		if (!/NOT NULL constraint failed: days\.written/.test(String(error))) throw error;
	}
	await db.batch([...new Set([today, message.day])].map((day) => db.prepare(FULL).bind(day)));
	return 'full';
}

/** Two days at a time, so that a job that missed nights catches up within its reserve. */
const DUE = `day < ?1 AND day < (SELECT date(min(day), '+2 days') FROM counters)`;

/**
 * Deletes the receipts no message can repeat, turns old days into monthly totals,
 * deletes what is past its time. Safe to run again.
 */
export async function runNightly(db: VisitsDatabase, now: number, budget: number, open: boolean): Promise<void> {
	const today = utcDay(now);
	const firstDay = utcDay(now - DAYS_KEPT * DAY_MS);
	const date = new Date(now);
	const firstMonth = utcDay(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - MONTHS_KEPT, 1)).slice(0, 7);
	const results = await db.batch([
		db.prepare(`DELETE FROM receipts WHERE (day, token) IN (SELECT day, token FROM receipts WHERE day < ?1
LIMIT max(0, ?2 - coalesce((SELECT written FROM days WHERE day = ?3), 0)))`).bind(utcDay(now - DAY_MS), budget - RESERVED_ROWS, today),
		// Each page is in one device slice: their sum is the total.
		db.prepare(`INSERT INTO months (month, version, position, pages)
SELECT substr(day, 1, 7), version, position, sum(pages) FROM counters
WHERE ${DUE} AND slice IN ('', 'phone', 'tablet', 'computer') AND day NOT IN (SELECT day FROM days WHERE gap IS NOT NULL)
GROUP BY 1, 2, 3
ON CONFLICT DO UPDATE SET pages = pages + excluded.pages`).bind(firstDay),
		db.prepare(`DELETE FROM counters WHERE ${DUE}`).bind(firstDay),
		db.prepare('DELETE FROM months WHERE month < ?1').bind(firstMonth),
		db.prepare('DELETE FROM days WHERE day < ?1').bind(firstMonth),
		db.prepare('DELETE FROM deploys WHERE day < ?1').bind(firstMonth),
	]);
	// Without a row, the day reads as not measured.
	if (!open) return;
	const written = results.reduce((sum, { meta }) => sum + meta.rows_written, 0);
	await db.batch([
		db.prepare('INSERT INTO days (day, written) VALUES (?1, ?2) ON CONFLICT (day) DO UPDATE SET written = written + excluded.written').bind(today, written + 1),
	]);
}
