-- Migration number: 0001 	 2026-12-03T12:33:22.236Z
CREATE TABLE links (
	id             TEXT PRIMARY KEY,
	url            TEXT NOT NULL UNIQUE,
	status         TEXT NOT NULL,      -- queued, processing, done, failed
	title          TEXT,
	summary        TEXT,
	screenshot_key TEXT,
	error          TEXT,
	created_at     TEXT NOT NULL
);

CREATE INDEX links_created ON links (created_at DESC);
