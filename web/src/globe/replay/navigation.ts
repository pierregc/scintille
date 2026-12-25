import { replayStart } from '../archive/storm';
import type { SceneClock } from '../clock';
import type { GlobeControls } from '../controls';
import type { StormReplay } from './index';
import { parseLiveView, parseReplayLocation, replayUrl, type ReplayLocation } from './url';

export interface NavigationHost {
	url(): URL;
	write(url: URL, push: boolean): void;
	onPop(listener: () => void): () => void;
	initialView?(slug: string): ReplayLocation['view'];
}

export class ReplayNavigation {
	#revision = 0;
	#applying = false;
	#disposed = false;
	#initial = true;
	readonly #off: (() => void)[];

	constructor(
		readonly replay: StormReplay,
		readonly clock: SceneClock,
		readonly controls: Pick<GlobeControls, 'view' | 'flyTo'>,
		readonly host: NavigationHost,
	) {
		this.#off = [host.onPop(() => { void this.restore(); }), clock.on('seek', () => {
			if (!this.#applying) this.#write(false);
		}), clock.on('playback', () => {
			if (!this.#applying) this.#write(false);
		}), replay.onChange((origin) => {
			if (origin !== 'user') return;
			this.#revision++;
			this.#applying = false;
			this.#write(true);
		})];
	}

	#snapshot(paused = !this.clock.playing, view?: ReplayLocation['view']): ReplayLocation | null {
		const detail = this.replay.state.selected;
		if (!detail || this.clock.mode !== 'replay') return null;
		return { slug: detail.storm.slug,
			time: Math.min(Math.max(this.clock.time(), replayStart(detail)), Date.parse(detail.storm.t_end)),
			speed: this.clock.speed, paused, view };
	}

	#write(push: boolean): void {
		if (this.#disposed || this.replay.state.loading) return;
		const current = this.host.url();
		const state = this.#snapshot();
		const requested = parseReplayLocation(current);
		if (!push && state && requested?.slug === state.slug) state.view = requested.view;
		const url = replayUrl(current, state);
		if (url.href !== current.href) this.host.write(url, push);
	}

	shareUrl(): string { return replayUrl(this.host.url(), this.#snapshot(true, this.controls.view())).href; }

	async restore(): Promise<void> {
		if (this.#disposed) return;
		const revision = ++this.#revision;
		const initial = this.#initial;
		this.#initial = false;
		this.#applying = true;
		try {
			const state = parseReplayLocation(this.host.url());
			const checkpoint = initial && state && !state.view ? this.host.initialView?.(state.slug) : undefined;
			if (!state && this.host.url().searchParams.has('storm')) await this.replay.open(this.host.url().searchParams.get('storm') ?? '', 60, undefined, 'navigation');
			else if (!state) {
				const live = this.replay.live('navigation');
				const view = parseLiveView(this.host.url(), this.replay.view().aspect);
				if (view) void this.controls.flyTo(initial ? { ...view, duration: 0 } : view, { preserveRange: true });
				await live;
			}
			else if (state.slug === this.replay.state.selected?.storm.slug && !this.replay.state.loading) await this.replay.restore(state);
			else await this.replay.open(state.slug, state.speed, state, 'navigation', checkpoint);
			if (revision === this.#revision) this.#write(false);
		} finally { if (revision === this.#revision) this.#applying = false; }
	}

	dispose(): void {
		this.#disposed = true;
		this.#revision++;
		for (const off of this.#off) off();
	}
}
