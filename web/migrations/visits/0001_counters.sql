-- Visit counters (ADR 0045). No row describes a visit, and nothing holds a time of day.
-- WITHOUT ROWID: rows are sorted by key, so nothing keeps the order they arrived in.

-- slice: '' for time, quiet, gestures and features; a device or a browser for display and smoothness.
CREATE TABLE counters (
	day TEXT NOT NULL,
	version INTEGER NOT NULL,
	position INTEGER NOT NULL,
	slice TEXT NOT NULL,
	pages INTEGER NOT NULL,
	PRIMARY KEY (day, version, position, slice)
) WITHOUT ROWID;

-- Messages already counted, by day of opening.
CREATE TABLE receipts (
	day TEXT NOT NULL,
	token TEXT NOT NULL,
	PRIMARY KEY (day, token)
) WITHOUT ROWID;

-- One row per day the collection was open. written: rows of the daily budget used that day.
-- gap: why the day is incomplete, or null. An incomplete day never reaches a monthly total.
CREATE TABLE days (
	day TEXT PRIMARY KEY,
	written INTEGER NOT NULL DEFAULT 0,
	gap TEXT
) WITHOUT ROWID;

-- Complete days older than 90 days, without slices.
CREATE TABLE months (
	month TEXT NOT NULL,
	version INTEGER NOT NULL,
	position INTEGER NOT NULL,
	pages INTEGER NOT NULL,
	PRIMARY KEY (month, version, position)
) WITHOUT ROWID;

CREATE TABLE deploys (
	day TEXT NOT NULL,
	build TEXT NOT NULL,
	PRIMARY KEY (day, build)
) WITHOUT ROWID;
