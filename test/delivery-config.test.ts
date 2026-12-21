import { describe, expect, it } from 'vitest';
import { QUEUE_MAX_RETRIES } from '../src/link-status';
import packageText from '../package.json?raw';
import wranglerText from '../wrangler.jsonc?raw';
import { parseJsonc } from './jsonc';

/** A D1 binding entry. */
type D1Entry = { binding: string; database_name?: string; database_id?: string; migrations_dir?: string };
/** A queue producer entry. */
type Producer = { binding: string; queue?: string };
/** A queue consumer entry. */
type Consumer = {
	queue: string;
	dead_letter_queue?: string;
	max_retries?: number;
	max_batch_size?: number;
	max_batch_timeout?: number;
	max_concurrency?: number;
};
/** A Workflow binding entry. */
type WorkflowEntry = { binding: string; name?: string; class_name?: string };
/** An R2 bucket binding entry. */
type R2Entry = { binding: string; bucket_name?: string };
/** A rate limiter binding entry. */
type RateLimitEntry = { name: string; namespace_id?: string; simple?: unknown };

/** A Vectorize index binding entry. */
type VectorizeEntry = { binding: string; index_name?: string; remote?: boolean };
/** An Analytics Engine dataset binding entry (#10). */
type AnalyticsEntry = { binding: string; dataset?: string };
/** A KV namespace binding entry. */
type KvEntry = { binding: string; id?: string };

/** A Durable Object binding entry (#8). */
type DurableObjectEntry = { name: string; class_name?: string; script_name?: string };
/** A Durable Object migration (#8). */
type Migration = { tag: string; new_sqlite_classes?: string[]; new_classes?: string[] };

/** The bindings this app declares, at the top level, in an environment or in a previews block. */
type Bindings = {
	durable_objects?: { bindings?: DurableObjectEntry[] };
	migrations?: Migration[];
	compatibility_flags?: string[];
	vectorize?: VectorizeEntry[];
	analytics_engine_datasets?: AnalyticsEntry[];
	kv_namespaces?: KvEntry[];
	d1_databases?: D1Entry[];
	queues?: { producers?: Producer[]; consumers?: Consumer[] };
	workflows?: WorkflowEntry[];
	ratelimits?: RateLimitEntry[];
	r2_buckets?: R2Entry[];
	browser?: { binding?: string };
	ai?: { binding?: string };
	vars?: Record<string, unknown>;
};

/** An environment: its own Worker name, bindings and (staging only) a previews block. */
type Environment = Bindings & { name?: string; previews?: Bindings };

/** The parts of `wrangler.jsonc` these tests read. */
type WranglerConfig = Bindings & {
	name?: string;
	assets?: { run_worker_first?: unknown };
	env?: { production?: Environment; staging?: Environment };
};

/** The production D1 id (the live database). */
const PROD_DB_ID = '596503a5-2c20-4867-a2e3-7afa6a5982ee';

const config = parseJsonc<WranglerConfig>(wranglerText);
const production = config.env?.production;
const staging = config.env?.staging;

/** Returns the Vectorize index bound as `SEARCH_INDEX` (#6). */
function searchIndex(b: Bindings | undefined): VectorizeEntry | undefined {
	return b?.vectorize?.find((v) => v.binding === 'SEARCH_INDEX');
}

/** Returns the KV namespace bound as `CACHE` (#6). */
function cache(b: Bindings | undefined): KvEntry | undefined {
	return b?.kv_namespaces?.find((k) => k.binding === 'CACHE');
}

/** The production KV namespace id, read from the config (empty when it is missing, so the list never holds undefined). */
const PROD_CACHE_ID = cache(production)?.id ?? '';

/** The KV namespace `stash-oauth` (OAuth clients, grants, token hashes), production and top level (#9). */
const PROD_OAUTH_KV_ID = '4ea263aac34347f9a89449e2a9e23535';

/** The KV namespace `stash-oauth-staging`, staging and staging previews (#9). */
const STAGING_OAUTH_KV_ID = 'dc2d952266fa474ea9579c771615ddf0';

/** Every production id or name; none may appear as a value in a staging previews block. */
const PROD_VALUES = [
	PROD_DB_ID,
	'my-stash',
	'stash-links',
	'stash-links-dlq',
	'process-link',
	'1001',
	'1003',
	'1005',
	'1007',
	// No 'StashAgent' here: previews bind STASH_AGENT to the same class name, in their own namespace (#8).
	'stash-edge',
	'stash-screenshots',
	'stash-search',
	'stash-cache',
	...(PROD_CACHE_ID ? [PROD_CACHE_ID] : []),
	// #9: the production OAuth KV namespace and the production LOGIN_LIMITER namespace.
	PROD_OAUTH_KV_ID,
	'1009',
	// #41: the production OAUTH_LIMITER namespace.
	'1011',
	// #10: the production Analytics Engine dataset and the production STATS_LIMITER namespace.
	'stash_metrics',
	'1013',
];

/** Returns the D1 entry bound as `DB`. */
function db(b: Bindings | undefined): D1Entry | undefined {
	return b?.d1_databases?.find((d) => d.binding === 'DB');
}

/** Returns the producer bound as `LINKS_QUEUE`. */
function producer(b: Bindings | undefined): Producer | undefined {
	return b?.queues?.producers?.find((p) => p.binding === 'LINKS_QUEUE');
}

/** Returns the consumer of the queue `LINKS_QUEUE` sends to. */
function consumer(b: Bindings | undefined): Consumer | undefined {
	const queue = producer(b)?.queue;
	return b?.queues?.consumers?.find((c) => c.queue === queue);
}

/** Returns the Workflow bound as `PROCESS_LINK`. */
function workflow(b: Bindings | undefined): WorkflowEntry | undefined {
	return b?.workflows?.find((w) => w.binding === 'PROCESS_LINK');
}

/** Returns the rate limiter bound as `SAVE_LIMITER`. */
function limiter(b: Bindings | undefined): RateLimitEntry | undefined {
	return b?.ratelimits?.find((r) => r.name === 'SAVE_LIMITER');
}

/** Lists the binding names declared in a block, sorted. */
function bindingNames(b: Bindings | undefined): string[] {
	return [
		...(b?.d1_databases ?? []).map((d) => d.binding),
		...(b?.queues?.producers ?? []).map((p) => p.binding),
		...(b?.workflows ?? []).map((w) => w.binding),
		...(b?.ratelimits ?? []).map((r) => r.name),
	].sort();
}

/** Collects every string or number value in a JSON value, at any depth, as strings. */
function leafValues(value: unknown): string[] {
	if (typeof value === 'string' || typeof value === 'number') return [String(value)];
	if (Array.isArray(value)) return value.flatMap(leafValues);
	if (value && typeof value === 'object') return Object.values(value).flatMap(leafValues);
	return [];
}

describe('wrangler.jsonc environments: staging and production each declare their own bindings', () => {
	// CHAT_LIMITER: #8. LOGIN_LIMITER: #9. OAUTH_LIMITER: #41. STATS_LIMITER: #10.
	const expected = [
		'CHAT_LIMITER',
		'DB',
		'LINKS_QUEUE',
		'LOGIN_LIMITER',
		'OAUTH_LIMITER',
		'PROCESS_LINK',
		'REINDEX_LIMITER',
		'SAVE_LIMITER',
		'SEARCH_LIMITER',
		'STATS_LIMITER',
	];

	it('the top level declares CHAT_LIMITER, DB, LINKS_QUEUE, LOGIN_LIMITER, OAUTH_LIMITER, PROCESS_LINK, REINDEX_LIMITER, SAVE_LIMITER, SEARCH_LIMITER and STATS_LIMITER', () => {
		expect(bindingNames(config)).toEqual(expected);
	});

	for (const [label, getEnv] of [
		['production', () => production],
		['staging', () => staging],
	] as const) {
		it(`env.${label} declares d1_databases, queues.producers, queues.consumers, workflows and ratelimits`, () => {
			const e = getEnv();
			expect(e, `env.${label} is missing`).toBeDefined();
			expect(e?.d1_databases?.length).toBeGreaterThan(0);
			expect(e?.queues?.producers?.length).toBeGreaterThan(0);
			expect(e?.queues?.consumers?.length).toBeGreaterThan(0);
			expect(e?.workflows?.length).toBeGreaterThan(0);
			expect(e?.ratelimits?.length).toBeGreaterThan(0);
		});

		it(`env.${label} uses the same binding names as the top level`, () => {
			expect(bindingNames(getEnv())).toEqual(expected);
		});
	}
});

describe('wrangler.jsonc environments: staging has its own resources', () => {
	it('staging DB is my-stash-staging with its own, non-empty database_id', () => {
		const d = db(staging);
		expect(d?.database_name).toBe('my-stash-staging');
		expect(typeof d?.database_id).toBe('string');
		expect(d?.database_id?.trim()).not.toBe('');
		expect(d?.database_id).not.toBe(PROD_DB_ID);
	});

	it('staging DB keeps migrations_dir, so CI can apply migrations with --env staging', () => {
		expect(db(staging)?.migrations_dir).toBe('migrations');
	});

	it('staging uses queue stash-links-staging, DLQ stash-links-staging-dlq, Workflow process-link-staging and limiter 1002', () => {
		expect(producer(staging)?.queue).toBe('stash-links-staging');
		expect(consumer(staging)?.queue).toBe('stash-links-staging');
		expect(consumer(staging)?.dead_letter_queue).toBe('stash-links-staging-dlq');
		expect(workflow(staging)?.name).toBe('process-link-staging');
		expect(workflow(staging)?.class_name).toBe('ProcessLink');
		expect(limiter(staging)?.namespace_id).toBe('1002');
	});

	it('staging and production differ in every resource id and name', () => {
		expect(staging).toBeDefined();
		expect(production).toBeDefined();
		expect(db(staging)?.database_id).not.toBe(db(production)?.database_id);
		expect(db(staging)?.database_name).not.toBe(db(production)?.database_name);
		expect(producer(staging)?.queue).not.toBe(producer(production)?.queue);
		expect(consumer(staging)?.queue).not.toBe(consumer(production)?.queue);
		expect(consumer(staging)?.dead_letter_queue).not.toBe(consumer(production)?.dead_letter_queue);
		expect(workflow(staging)?.name).not.toBe(workflow(production)?.name);
		expect(limiter(staging)?.namespace_id).not.toBe(limiter(production)?.namespace_id);
	});
});

describe('wrangler.jsonc environments: production keeps the live Worker', () => {
	it('env.production.name is stash-edge and env.staging.name is stash-edge-staging', () => {
		expect(production?.name).toBe('stash-edge');
		expect(staging?.name).toBe('stash-edge-staging');
	});

	it('production bindings equal the top level (a bare deploy changes nothing)', () => {
		expect(production).toBeDefined();
		expect(production?.d1_databases).toEqual(config.d1_databases);
		expect(production?.queues).toEqual(config.queues);
		expect(production?.workflows).toEqual(config.workflows);
		expect(production?.ratelimits).toEqual(config.ratelimits);
	});

	it('production uses my-stash, stash-links, process-link and limiter 1001', () => {
		expect(db(production)?.database_id).toBe(PROD_DB_ID);
		expect(db(production)?.database_name).toBe('my-stash');
		expect(producer(production)?.queue).toBe('stash-links');
		expect(workflow(production)?.name).toBe('process-link');
		expect(limiter(production)?.namespace_id).toBe('1001');
	});
});

describe('wrangler.jsonc environments: both consumers have a DLQ and QUEUE_MAX_RETRIES retries', () => {
	it('production consumer sends to stash-links-dlq after QUEUE_MAX_RETRIES retries', () => {
		const c = consumer(production);
		expect(c).toBeDefined();
		expect(c?.dead_letter_queue).toBe('stash-links-dlq');
		expect(c?.max_retries).toBe(QUEUE_MAX_RETRIES);
	});

	it('staging consumer sends to stash-links-staging-dlq after QUEUE_MAX_RETRIES retries', () => {
		const c = consumer(staging);
		expect(c).toBeDefined();
		expect(c?.dead_letter_queue).toBe('stash-links-staging-dlq');
		expect(c?.max_retries).toBe(QUEUE_MAX_RETRIES);
	});

	it('staging consumer has the same batch settings as production', () => {
		expect(consumer(staging)).toBeDefined();
		expect(consumer(staging)?.max_batch_size).toBe(consumer(production)?.max_batch_size);
		expect(consumer(staging)?.max_batch_timeout).toBe(consumer(production)?.max_batch_timeout);
	});

	it('top level, production and staging consumers have max_concurrency 1, and staging equals production (#29)', () => {
		expect(consumer(config)?.max_concurrency).toBe(1);
		expect(consumer(production)?.max_concurrency).toBe(1);
		expect(consumer(staging)?.max_concurrency).toBe(1);
		expect(consumer(staging)?.max_concurrency).toBe(consumer(production)?.max_concurrency);
	});
});

describe('wrangler.jsonc environments: previews use the staging resources', () => {
	const previews = staging?.previews;

	it('env.staging.previews exists', () => {
		expect(previews).toBeDefined();
	});

	it('previews bind DB to my-stash-staging with the staging id', () => {
		expect(db(previews)?.database_name).toBe('my-stash-staging');
		expect(db(previews)?.database_id).toBe(db(staging)?.database_id);
		expect(db(previews)?.database_id).not.toBe(PROD_DB_ID);
	});

	it('previews bind LINKS_QUEUE as a producer of stash-links-staging and declare no consumers', () => {
		expect(producer(previews)?.queue).toBe('stash-links-staging');
		expect(previews?.queues?.consumers ?? []).toEqual([]);
	});

	it('previews bind SAVE_LIMITER to 1002 and PROCESS_LINK to process-link-staging', () => {
		expect(limiter(previews)?.namespace_id).toBe('1002');
		expect(workflow(previews)?.name).toBe('process-link-staging');
	});

	it('no value anywhere in previews equals a production id or name', () => {
		expect(previews).toBeDefined();
		const values = leafValues(previews);
		for (const prod of PROD_VALUES) expect(values, `previews contains the production value ${prod}`).not.toContain(prod);
	});
});

describe('package.json: a hand deploy goes to production', () => {
	it('scripts.deploy is wrangler deploy --env production', () => {
		const pkg = JSON.parse(packageText) as { scripts?: Record<string, string> };
		expect(pkg.scripts?.deploy).toBe('wrangler deploy --env production');
	});
});

/** Returns the R2 bucket bound as `SCREENSHOTS`. */
function screenshots(b: Bindings | undefined): R2Entry | undefined {
	return b?.r2_buckets?.find((r) => r.binding === 'SCREENSHOTS');
}

describe('wrangler.jsonc: SCREENSHOTS (R2), BROWSER (Browser Run) and AI (Workers AI) bindings', () => {
	const previews = staging?.previews;

	it('the top level binds SCREENSHOTS to stash-screenshots, BROWSER and AI', () => {
		expect(screenshots(config)?.bucket_name).toBe('stash-screenshots');
		expect(config.browser?.binding).toBe('BROWSER');
		expect(config.ai?.binding).toBe('AI');
	});

	it('production binds SCREENSHOTS to stash-screenshots, BROWSER and AI', () => {
		expect(screenshots(production)?.bucket_name).toBe('stash-screenshots');
		expect(production?.browser?.binding).toBe('BROWSER');
		expect(production?.ai?.binding).toBe('AI');
	});

	it("production's r2_buckets, browser and ai equal the top level", () => {
		expect(production?.r2_buckets).toBeDefined();
		expect(production?.r2_buckets).toEqual(config.r2_buckets);
		expect(production?.browser).toEqual(config.browser);
		expect(production?.ai).toEqual(config.ai);
	});

	it('staging binds SCREENSHOTS to stash-screenshots-staging, BROWSER and AI', () => {
		expect(screenshots(staging)?.bucket_name).toBe('stash-screenshots-staging');
		expect(staging?.browser?.binding).toBe('BROWSER');
		expect(staging?.ai?.binding).toBe('AI');
	});

	it('previews bind SCREENSHOTS to stash-screenshots-staging and no BROWSER (they never run the Workflow)', () => {
		expect(screenshots(previews)?.bucket_name).toBe('stash-screenshots-staging');
		expect(previews?.browser).toBeUndefined();
	});

	it('previews bind AI, so a search on a preview can embed its query (#6)', () => {
		expect(previews?.ai?.binding).toBe('AI');
	});
});

describe('wrangler.jsonc: AI_GATEWAY var, the AI Gateway every summary call goes through (#5)', () => {
	const previews = staging?.previews;

	it('the top level sets AI_GATEWAY to stash', () => {
		expect(config.vars?.AI_GATEWAY).toBe('stash');
	});

	it('production sets AI_GATEWAY to stash', () => {
		expect(production?.vars?.AI_GATEWAY).toBe('stash');
	});

	it("production's vars equal the top level (a bare deploy changes nothing)", () => {
		expect(production?.vars).toBeDefined();
		expect(production?.vars).toEqual(config.vars);
	});

	it('staging sets AI_GATEWAY to stash-staging', () => {
		expect(staging?.vars?.AI_GATEWAY).toBe('stash-staging');
	});

	it('previews set AI_GATEWAY to stash-staging, so a preview search goes through the staging gateway (#6)', () => {
		expect(previews).toBeDefined();
		expect(previews?.vars?.AI_GATEWAY).toBe('stash-staging');
	});
});

describe('wrangler.jsonc: SEARCH_INDEX (Vectorize) and CACHE (KV) bindings (#6)', () => {
	const previews = staging?.previews;

	it('the top level binds SEARCH_INDEX to stash-search with remote: true (Vectorize has no local simulation)', () => {
		expect(searchIndex(config)?.index_name).toBe('stash-search');
		expect(searchIndex(config)?.remote).toBe(true);
	});

	it('production binds SEARCH_INDEX to stash-search with remote: true, equal to the top level', () => {
		expect(searchIndex(production)?.index_name).toBe('stash-search');
		expect(searchIndex(production)?.remote).toBe(true);
		expect(production?.vectorize).toEqual(config.vectorize);
	});

	it('staging and previews bind SEARCH_INDEX to stash-search-staging', () => {
		expect(searchIndex(staging)?.index_name).toBe('stash-search-staging');
		expect(searchIndex(previews)?.index_name).toBe('stash-search-staging');
	});

	it('the top level binds CACHE with a non-empty id, equal to production (a bare deploy changes nothing)', () => {
		const id = cache(config)?.id;
		expect(typeof id).toBe('string');
		expect(id?.trim()).not.toBe('');
		expect(cache(production)?.id).toBe(id);
		expect(production?.kv_namespaces).toEqual(config.kv_namespaces);
	});

	it("staging binds CACHE to its own non-empty id, and previews use staging's", () => {
		const id = cache(staging)?.id;
		expect(typeof id).toBe('string');
		expect(id?.trim()).not.toBe('');
		expect(id).not.toBe(cache(production)?.id);
		expect(cache(previews)?.id).toBe(id);
	});

	it('the production KV id is in PROD_VALUES, so the previews check covers it', () => {
		expect(PROD_CACHE_ID).not.toBe('');
		expect(PROD_VALUES).toContain(PROD_CACHE_ID);
	});
});

/** Returns the rate limiter bound under `name`. */
function namedLimiter(b: Bindings | undefined, name: string): RateLimitEntry | undefined {
	return b?.ratelimits?.find((r) => r.name === name);
}

describe('wrangler.jsonc: SEARCH_LIMITER and REINDEX_LIMITER rate limiters (#35)', () => {
	const previews = staging?.previews;
	const blocks = [
		['top level', config],
		['production', production],
		['staging', staging],
		['previews', previews],
	] as const;

	it('SEARCH_LIMITER allows 10 a minute (simple { limit: 10, period: 60 }) in every block', () => {
		for (const [label, b] of blocks) expect(namedLimiter(b, 'SEARCH_LIMITER')?.simple, label).toEqual({ limit: 10, period: 60 });
	});

	it('SEARCH_LIMITER is namespace 1003 at the top level and in production, 1004 in staging and previews', () => {
		expect(namedLimiter(config, 'SEARCH_LIMITER')?.namespace_id).toBe('1003');
		expect(namedLimiter(production, 'SEARCH_LIMITER')?.namespace_id).toBe('1003');
		expect(namedLimiter(staging, 'SEARCH_LIMITER')?.namespace_id).toBe('1004');
		expect(namedLimiter(previews, 'SEARCH_LIMITER')?.namespace_id).toBe('1004');
	});

	it('REINDEX_LIMITER allows 1 a minute (simple { limit: 1, period: 60 }) in every block', () => {
		for (const [label, b] of blocks) expect(namedLimiter(b, 'REINDEX_LIMITER')?.simple, label).toEqual({ limit: 1, period: 60 });
	});

	it('REINDEX_LIMITER is namespace 1005 at the top level and in production, 1006 in staging and previews', () => {
		expect(namedLimiter(config, 'REINDEX_LIMITER')?.namespace_id).toBe('1005');
		expect(namedLimiter(production, 'REINDEX_LIMITER')?.namespace_id).toBe('1005');
		expect(namedLimiter(staging, 'REINDEX_LIMITER')?.namespace_id).toBe('1006');
		expect(namedLimiter(previews, 'REINDEX_LIMITER')?.namespace_id).toBe('1006');
	});

	it('production limiters equal the top level (a bare deploy changes nothing)', () => {
		expect(namedLimiter(production, 'SEARCH_LIMITER')).toEqual(namedLimiter(config, 'SEARCH_LIMITER'));
		expect(namedLimiter(production, 'REINDEX_LIMITER')).toEqual(namedLimiter(config, 'REINDEX_LIMITER'));
		expect(production?.ratelimits).toEqual(config.ratelimits);
	});

	it("the seven limiters' namespace ids are all different in each block (bindings that share an id share counters; CHAT_LIMITER #8, LOGIN_LIMITER #9, OAUTH_LIMITER #41, STATS_LIMITER #10)", () => {
		for (const [label, b] of blocks) {
			const ids = [
				'SAVE_LIMITER',
				'SEARCH_LIMITER',
				'REINDEX_LIMITER',
				'CHAT_LIMITER',
				'LOGIN_LIMITER',
				'OAUTH_LIMITER',
				'STATS_LIMITER',
			].map((name) => namedLimiter(b, name)?.namespace_id);
			for (const id of ids) expect(id, `${label}: a limiter has no namespace_id`).toEqual(expect.any(String));
			expect(new Set(ids).size, `${label}: ${ids.join(', ')}`).toBe(7);
		}
	});

	it('no production limiter id (1001, 1003, 1005, 1007, 1009, 1011, 1013) appears in previews', () => {
		const ids = (previews?.ratelimits ?? []).map((r) => r.namespace_id);
		expect(ids.length).toBe(7);
		for (const prod of ['1001', '1003', '1005', '1007', '1009', '1011', '1013']) expect(ids).not.toContain(prod);
	});
});

/** Returns the Durable Object binding named `STASH_AGENT` (#8). */
function stashAgent(b: Bindings | undefined): DurableObjectEntry | undefined {
	return b?.durable_objects?.bindings?.find((d) => d.name === 'STASH_AGENT');
}

describe('wrangler.jsonc: STASH_AGENT, the per-owner StashAgent on SQLite (#8)', () => {
	const previews = staging?.previews;
	const blocks = [
		['top level', config],
		['production', production],
		['staging', staging],
		['staging previews', previews],
	] as const;

	it('binds STASH_AGENT to the class StashAgent at the top level, in production, staging and staging previews', () => {
		for (const [label, b] of blocks) {
			const entry = stashAgent(b);
			expect(entry, `${label}: no STASH_AGENT`).toBeDefined();
			expect(entry?.class_name, label).toBe('StashAgent');
			expect(entry?.script_name, `${label}: the class lives in this Worker`).toBeUndefined();
		}
	});

	it('production durable_objects equal the top level (a bare deploy changes nothing)', () => {
		expect(production?.durable_objects).toEqual(config.durable_objects);
	});

	it('the top level has the migration v1 with new_sqlite_classes [StashAgent] (SQLite storage) and no new_classes', () => {
		expect(config.migrations).toEqual([{ tag: 'v1', new_sqlite_classes: ['StashAgent'] }]);
		for (const migration of config.migrations ?? []) expect(migration.new_classes).toBeUndefined();
	});

	it('production and staging repeat the same migrations as the top level', () => {
		expect(production?.migrations).toEqual(config.migrations);
		expect(staging?.migrations).toEqual(config.migrations);
	});

	it('compatibility_flags has nodejs_compat (the agents package needs it)', () => {
		expect(config.compatibility_flags ?? []).toContain('nodejs_compat');
	});
});

describe('wrangler.jsonc: CHAT_LIMITER, 5 questions a minute per owner (#8)', () => {
	const previews = staging?.previews;

	it('allows 5 a minute (simple { limit: 5, period: 60 }) in every block', () => {
		for (const [label, b] of [
			['top level', config],
			['production', production],
			['staging', staging],
			['previews', previews],
		] as const) {
			expect(namedLimiter(b, 'CHAT_LIMITER')?.simple, label).toEqual({ limit: 5, period: 60 });
		}
	});

	it('is namespace 1007 at the top level and in production, 1008 in staging and previews', () => {
		expect(namedLimiter(config, 'CHAT_LIMITER')?.namespace_id).toBe('1007');
		expect(namedLimiter(production, 'CHAT_LIMITER')?.namespace_id).toBe('1007');
		expect(namedLimiter(staging, 'CHAT_LIMITER')?.namespace_id).toBe('1008');
		expect(namedLimiter(previews, 'CHAT_LIMITER')?.namespace_id).toBe('1008');
	});
});

/** Returns the KV namespace bound as `OAUTH_KV` (#9). */
function oauthKv(b: Bindings | undefined): KvEntry | undefined {
	return b?.kv_namespaces?.find((k) => k.binding === 'OAUTH_KV');
}

describe('wrangler.jsonc: OAUTH_KV, the OAuth provider storage of the MCP server (#9)', () => {
	const previews = staging?.previews;

	it('the top level and production bind OAUTH_KV to stash-oauth (4ea263aa...)', () => {
		expect(oauthKv(config)?.id).toBe(PROD_OAUTH_KV_ID);
		expect(oauthKv(production)?.id).toBe(PROD_OAUTH_KV_ID);
	});

	it('production kv_namespaces still equal the top level (a bare deploy changes nothing)', () => {
		expect(production?.kv_namespaces).toEqual(config.kv_namespaces);
	});

	it('staging and staging previews bind OAUTH_KV to stash-oauth-staging (dc2d9522...)', () => {
		expect(oauthKv(staging)?.id).toBe(STAGING_OAUTH_KV_ID);
		expect(oauthKv(previews)?.id).toBe(STAGING_OAUTH_KV_ID);
	});

	it('the production OAUTH_KV id and the LOGIN_LIMITER namespace 1009 are in PROD_VALUES, so previews cannot hold them', () => {
		expect(PROD_VALUES).toContain(PROD_OAUTH_KV_ID);
		expect(PROD_VALUES).toContain('1009');
		expect(leafValues(previews)).not.toContain(PROD_OAUTH_KV_ID);
	});
});

describe('wrangler.jsonc: LOGIN_LIMITER, 5 sign-in tries a minute per IP (#9)', () => {
	const previews = staging?.previews;

	it('allows 5 a minute (simple { limit: 5, period: 60 }) in every block', () => {
		for (const [label, b] of [
			['top level', config],
			['production', production],
			['staging', staging],
			['previews', previews],
		] as const) {
			expect(namedLimiter(b, 'LOGIN_LIMITER')?.simple, label).toEqual({ limit: 5, period: 60 });
		}
	});

	it('is namespace 1009 at the top level and in production, 1010 in staging and previews', () => {
		expect(namedLimiter(config, 'LOGIN_LIMITER')?.namespace_id).toBe('1009');
		expect(namedLimiter(production, 'LOGIN_LIMITER')?.namespace_id).toBe('1009');
		expect(namedLimiter(staging, 'LOGIN_LIMITER')?.namespace_id).toBe('1010');
		expect(namedLimiter(previews, 'LOGIN_LIMITER')?.namespace_id).toBe('1010');
	});
});

describe('wrangler.jsonc: the Worker answers the MCP and OAuth paths before Static Assets (#9)', () => {
	it('run_worker_first has /api/*, /mcp, /authorize, /oauth/* and /.well-known/*', () => {
		const paths = config.assets?.run_worker_first;
		expect(Array.isArray(paths)).toBe(true);
		expect(paths).toEqual(expect.arrayContaining(['/api/*', '/mcp', '/authorize', '/oauth/*', '/.well-known/*']));
	});
});

describe('wrangler.jsonc: OAUTH_LIMITER, 10 sign-in page loads and registrations a minute per IP (#41)', () => {
	const previews = staging?.previews;

	it('allows 10 a minute (simple { limit: 10, period: 60 }) in every block', () => {
		for (const [label, b] of [
			['top level', config],
			['production', production],
			['staging', staging],
			['previews', previews],
		] as const) {
			expect(namedLimiter(b, 'OAUTH_LIMITER')?.simple, label).toEqual({ limit: 10, period: 60 });
		}
	});

	it('is namespace 1011 at the top level and in production, 1012 in staging and previews', () => {
		expect(namedLimiter(config, 'OAUTH_LIMITER')?.namespace_id).toBe('1011');
		expect(namedLimiter(production, 'OAUTH_LIMITER')?.namespace_id).toBe('1011');
		expect(namedLimiter(staging, 'OAUTH_LIMITER')?.namespace_id).toBe('1012');
		expect(namedLimiter(previews, 'OAUTH_LIMITER')?.namespace_id).toBe('1012');
	});

	it('production OAUTH_LIMITER equals the top level (a bare deploy changes nothing)', () => {
		expect(namedLimiter(production, 'OAUTH_LIMITER')).toEqual(namedLimiter(config, 'OAUTH_LIMITER'));
	});

	it("'1011' is in PROD_VALUES, so previews cannot hold it", () => {
		expect(PROD_VALUES).toContain('1011');
		expect(leafValues(previews)).not.toContain('1011');
	});
});

/** Returns the Analytics Engine dataset bound as `METRICS` (#10). */
function metricsDataset(b: Bindings | undefined): AnalyticsEntry | undefined {
	return b?.analytics_engine_datasets?.find((a) => a.binding === 'METRICS');
}

describe('wrangler.jsonc: METRICS (Analytics Engine) and METRICS_DATASET (#10)', () => {
	const previews = staging?.previews;
	const blocks = [
		['top level', config, 'stash_metrics'],
		['production', production, 'stash_metrics'],
		['staging', staging, 'stash_metrics_staging'],
		['staging previews', previews, 'stash_metrics_staging'],
	] as const;

	it('binds METRICS to stash_metrics at the top level and in production, stash_metrics_staging in staging and previews', () => {
		for (const [label, b, dataset] of blocks) expect(metricsDataset(b)?.dataset, label).toBe(dataset);
	});

	it('sets METRICS_DATASET to the dataset METRICS writes to, in every block (the SQL names the table)', () => {
		for (const [label, b, dataset] of blocks) {
			expect(b?.vars?.METRICS_DATASET, label).toBe(dataset);
			expect(b?.vars?.METRICS_DATASET, label).toBe(metricsDataset(b)?.dataset);
		}
	});

	it('every dataset name is a plain SQL name (^[a-z0-9_]+$), so it can stand in the query', () => {
		for (const [label, b] of blocks) expect(metricsDataset(b)?.dataset ?? '', label).toMatch(/^[a-z0-9_]+$/);
	});

	it('production analytics_engine_datasets equal the top level (a bare deploy changes nothing)', () => {
		expect(production?.analytics_engine_datasets).toBeDefined();
		expect(production?.analytics_engine_datasets).toEqual(config.analytics_engine_datasets);
	});

	it("'stash_metrics' is in PROD_VALUES, so previews cannot hold it", () => {
		expect(PROD_VALUES).toContain('stash_metrics');
		expect(leafValues(previews)).not.toContain('stash_metrics');
	});
});

describe('wrangler.jsonc: STATS_LIMITER, 10 stats reads a minute per IP (#10)', () => {
	const previews = staging?.previews;

	it('allows 10 a minute (simple { limit: 10, period: 60 }) in every block', () => {
		for (const [label, b] of [
			['top level', config],
			['production', production],
			['staging', staging],
			['previews', previews],
		] as const) {
			expect(namedLimiter(b, 'STATS_LIMITER')?.simple, label).toEqual({ limit: 10, period: 60 });
		}
	});

	it('is namespace 1013 at the top level and in production, 1014 in staging and previews', () => {
		expect(namedLimiter(config, 'STATS_LIMITER')?.namespace_id).toBe('1013');
		expect(namedLimiter(production, 'STATS_LIMITER')?.namespace_id).toBe('1013');
		expect(namedLimiter(staging, 'STATS_LIMITER')?.namespace_id).toBe('1014');
		expect(namedLimiter(previews, 'STATS_LIMITER')?.namespace_id).toBe('1014');
	});

	it('production STATS_LIMITER equals the top level (a bare deploy changes nothing)', () => {
		expect(namedLimiter(production, 'STATS_LIMITER')).toEqual(namedLimiter(config, 'STATS_LIMITER'));
	});

	it("'1013' is in PROD_VALUES, so previews cannot hold it", () => {
		expect(PROD_VALUES).toContain('1013');
		expect(leafValues(previews)).not.toContain('1013');
	});
});
