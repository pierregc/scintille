/** What the visitor asks for by hand, told to the visit counters (ADR 0045). The values stay in the page. */
import type { GlobeApp } from '../globe/app';
import type { SoundLevels } from '../globe/sound';
import type { WindLook } from '../globe/wind/types';
import type { Counter } from './dictionary';

export const ASKED = 'globe:asked';

export type Feature = Extract<Counter, `${string}_tried`> extends `${infer Name}_tried` ? Name : never;
/** A feature and whether this request works, read after each frame until it does. */
export type Asked = readonly [feature: Feature, works: () => boolean] | readonly [fact: 'replay_from_list', works?: undefined];

const say = (...detail: Asked) => {
	if (import.meta.env.PUBLIC_VISITS) window.dispatchEvent(new CustomEvent(ASKED, { detail }));
};

export const asked = {
	/** A tap that could select a storm. */
	liveStorm(selected: boolean): void {
		say('live_storm', () => selected);
	},
	recentStorms(listed: () => boolean): void {
		say('recent_storms', listed);
	},
	replayFromList(): void {
		say('replay_from_list');
	},
	follow({ focus, replay }: Pick<GlobeApp, 'focus' | 'replay'>): void {
		if (focus.subject && !focus.live?.end && !replay.state.loading) say('follow', () => focus.following);
	},
	horizon({ focus }: Pick<GlobeApp, 'focus'>): void {
		if (focus.subject) say('horizon', () => focus.onHorizon);
	},
	/** The past itself, or the storm `slug` in it. */
	past({ clock, replay, hasData }: Pick<GlobeApp, 'clock' | 'replay' | 'hasData'>, slug = replay.state.selected?.storm.slug): void {
		say('past', () => clock.mode === 'replay' && !replay.state.loading && replay.state.selected?.storm.slug === slug && hasData(clock.time()));
	},
	/** Call before the look changes. Turning it off asks for nothing. */
	wind({ wind, windShown }: Pick<GlobeApp, 'wind' | 'windShown'>, look: WindLook | null): void {
		if (look && look !== wind.look) say('wind', () => wind.look === look && windShown());
	},
	clouds({ clouds }: Pick<GlobeApp, 'clouds'>, on: boolean): void {
		say('clouds', () => clouds.visible === on && clouds.mesh.visible === on);
	},
	/** Call before the duration changes. */
	trails({ lightning }: Pick<GlobeApp, 'lightning'>, minutes: number): void {
		if (minutes !== lightning.displayMinutes) say('trails', () => lightning.displayMinutes === minutes);
	},
	/** Turned on, or one level moved. */
	sound({ sound }: Pick<GlobeApp, 'sound'>, levels: Partial<SoundLevels> = {}): void {
		const keys = Object.keys(levels) as (keyof SoundLevels)[];
		say('sound', () => sound.running && keys.every((key) => sound.levels[key] === levels[key]));
	},
};
