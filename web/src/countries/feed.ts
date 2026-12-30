import { type Country, type RegionDetail, type RegionIndex, type RegionNight, type RegionNights, SCHEMA_VERSION } from '../contract/types';

/** The part of an R2 bucket the pages read. */
export interface Bucket {
	get(key: string): Promise<{ text(): Promise<string> } | null>;
}

const MAJOR = SCHEMA_VERSION.split('.')[0];

export async function read<T extends { schema_version: string }>(bucket: Bucket, key: string): Promise<T> {
	const object = await bucket.get(key);
	if (!object) throw new Error(`${key} is missing`);
	const body = JSON.parse(await object.text()) as T;
	if (String(body.schema_version).split('.')[0] !== MAJOR) throw new Error(`${key} has schema ${body.schema_version}`);
	return body;
}

export interface CountryFiles {
	index: RegionIndex;
	detail: RegionDetail;
	/** Its last night, counted to `until`; New Zealand has none. */
	night?: RegionNight & { until: string };
}

/** The files a country page needs; throws when one is missing or unreadable, except the nights. */
export async function readCountry(bucket: Bucket, { code }: Country): Promise<CountryFiles> {
	const [index, detail, nights] = await Promise.all([
		read<RegionIndex>(bucket, 'regions/index.json'),
		read<RegionDetail>(bucket, `regions/${code}.json`),
		read<RegionNights>(bucket, 'regions/nights.json').catch((error: unknown) => console.error('nights:', error)),
	]);
	if (!Number.isFinite(Date.parse(index.until)) || detail.code !== code) throw new Error(`regions/${code}.json is unreadable`);
	const night = nights?.nights.find((item) => item.code === code);
	return { index, detail, night: nights && night ? { ...night, until: nights.until } : undefined };
}

/** The repository fixtures a Preview is built with. */
export function fixtureBucket(assets: { fetch(url: URL): Promise<Response> }): Bucket {
	return {
		get: async (key) => {
			const response = await assets.fetch(new URL(`/_replay-fixtures/${key}`, 'https://assets.local'));
			return response.ok ? response : null;
		},
	};
}
