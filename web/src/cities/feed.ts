import type { City, CityDetail } from '../contract/types';
import { type Bucket, read } from '../countries/feed';

/** The file of a city; throws when it is missing or unreadable. */
export async function readCity(bucket: Bucket, { id, slug }: City): Promise<CityDetail> {
	const key = `cities/${slug}.json`;
	const detail = await read<CityDetail>(bucket, key);
	if (detail.id !== id || !Number.isFinite(Date.parse(detail.until))) throw new Error(`${key} is unreadable`);
	return detail;
}
