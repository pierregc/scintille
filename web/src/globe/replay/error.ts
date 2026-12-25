import { fill, type Text } from '../../i18n/text';

/** The `storms/chunks/` lifecycle rule; chunks are written after the storm starts, so never deleted before this. */
export const REPLAY_RETENTION_DAYS = 60;

export type ReplayError = 'expired' | 'unavailable';

export function replayErrorText(error: ReplayError, t: Text): string {
	return fill(t.replayErrors[error], { days: REPLAY_RETENTION_DAYS });
}
