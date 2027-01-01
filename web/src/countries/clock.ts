const MINUTE = 60_000;

/** The clock a page tells its times on. */
export interface Clock {
	/** The instant as the clock shows it, to be written as if it were UTC. */
	shown(ms: number): number;
	/** The instant when the clock shows this one. */
	instant(shown: number): number;
	/** `UTC−5`, `UTC+5:30`, never a city. */
	zone(ms: number): string;
}

export const UTC: Clock = { shown: (ms) => ms, instant: (shown) => shown, zone: () => 'UTC' };

export function clockOf(timeZone: string): Clock {
	const format = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'shortOffset' });
	const name = (ms: number) => format.formatToParts(ms).find(({ type }) => type === 'timeZoneName')?.value ?? 'GMT';
	const offset = (ms: number) => {
		const [, sign, hours, minutes = '0'] = name(ms).match(/([+-])(\d+)(?::(\d+))?/) ?? [];
		return sign ? Number(`${sign}1`) * (Number(hours) * 60 + Number(minutes)) * MINUTE : 0;
	};
	return {
		shown: (ms) => ms + offset(ms),
		instant: (shown) => shown - offset(shown - offset(shown)),
		zone: (ms) => name(ms).replace('GMT', 'UTC').replace('+0', '').replace('-', '−'),
	};
}
