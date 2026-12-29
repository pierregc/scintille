/** Never merged: shows on a real phone what the visit counters see and send (#567). */
import { isRefused, setRefused } from './refusal';

const KEY = 'trial';
interface Run {
	first?: number;
	median?: number;
	slow?: number;
	freezes?: number;
}
interface Kept {
	focus?: string;
	facts: string[];
	left?: string;
	failed?: number;
	runs: { with?: Run; without?: Run };
}
const kept: Kept = { facts: [], runs: {}, ...JSON.parse(localStorage.getItem(KEY) ?? '{}') };
const without = isRefused();
const mode = without ? 'without' : 'with';
const box = document.createElement('div');
box.style.cssText = 'position:fixed;left:8px;top:64px;z-index:99;padding:8px 10px;font:12px/1.5 ui-monospace,monospace;color:#fff;background:#000b;border-radius:8px;pointer-events:none;white-space:pre';
const lines = document.createElement('div');
const button = document.createElement('button');
button.textContent = without ? 'Run with the measure' : 'Run without the measure';
button.style.cssText = 'pointer-events:auto;margin-top:6px;padding:8px;font:inherit;color:#fff;background:#456;border:0;border-radius:6px';
button.addEventListener('click', () => {
	setRefused(!without);
	location.reload();
});
box.append(lines, button);

const show = (run?: Run) => (run?.first ? `${(run.first / 1000).toFixed(1)}s image, ${run.median ? `${run.median}/${run.slow}ms, ${run.freezes} freeze` : 'measuring…'}` : 'not run');
function draw() {
	localStorage.setItem(KEY, JSON.stringify(kept));
	const has = (...facts: string[]) => (facts.every((fact) => kept.facts.includes(fact)) ? '✓' : '·');
	lines.textContent = [
		`Now: ${mode} the measure`,
		`Focus at load: ${kept.focus ?? '?'}`,
		`${has('shown')} globe shown`,
		`${has('foreground_30s', 'quiet_20s')} 30 s without touching`,
		`${has('turn')} turn  ${has('zoom')} zoom  ${has('tilt')} tilt`,
		`${kept.left ? '✓' : '·'} sent when leaving ${kept.left ?? ''}`,
		`Failed messages: ${kept.failed ?? 0}`,
		`With:    ${show(kept.runs.with)}`,
		`Without: ${show(kept.runs.without)}`,
	].join('\n');
}

export function sent(facts: string[], status: number | undefined, leaving: boolean): void {
	kept.facts = [...new Set([...kept.facts, ...facts])];
	if (status !== 204) kept.failed = (kept.failed ?? 0) + 1;
	else if (leaving) kept.left = new Date().toTimeString().slice(0, 8);
	draw();
}

/** Same 20 s after the image with and without the measure. */
export function startTrial(): void {
	document.body.append(box);
	if (!without) kept.focus ??= document.hasFocus() ? 'yes' : 'no';
	const run: Run = {};
	kept.runs[mode] = run;
	const frames: number[] = [];
	let from = 0;
	let last = 0;
	const tick = (now: number) => {
		if (!run.first && document.querySelector<HTMLElement>('[data-intro]')?.hidden) {
			run.first = Math.round(now);
			from = now;
			draw();
		} else if (run.first) {
			const ms = now - last;
			if (ms < 9000) frames.push(ms);
			if (now - from > 20_000 && frames.length) {
				frames.sort((a, b) => a - b);
				run.median = Math.round(frames[frames.length >> 1]);
				run.slow = Math.round(frames[Math.floor(frames.length * 0.95)]);
				run.freezes = frames.filter((frame) => frame >= 1000).length;
				return draw();
			}
		}
		last = now;
		requestAnimationFrame(tick);
	};
	requestAnimationFrame(tick);
	draw();
}
