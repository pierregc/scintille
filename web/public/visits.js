const { document, location, DOMParser, fetch, setTimeout, clearTimeout, AbortSignal } = globalThis;

function localStart(page) {
	const start = page.querySelector('#period-note time');
	if (start) start.textContent = new Date(start.dateTime).toLocaleString(undefined, {
		day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZoneName: 'short',
	});
}

localStart(document);

if (document.querySelector('main[data-live]')) {
	const status = document.getElementById('refresh');
	let timer;
	let pending = false;
	let stopped = false;
	let next = Date.now() + 20_000;

	function schedule() {
		clearTimeout(timer);
		if (!document.hidden && !pending && !stopped) timer = setTimeout(update, Math.max(0, next - Date.now()));
	}

	async function update() {
		if (document.hidden) return;
		pending = true;
		try {
			const response = await fetch(location.href, { cache: 'no-store', signal: AbortSignal.timeout(15_000) });
			if (response.headers.get('cf-mitigated') === 'challenge' || [401, 403].includes(response.status)) {
				stopped = true;
				status.textContent = 'Reload this page to verify access and resume live updates.';
				return;
			}
			if (!response.ok) throw new Error();
			const page = new DOMParser().parseFromString(await response.text(), 'text/html');
			if (!page.querySelector('main[data-live]')) throw new Error();
			localStart(page);
			for (const id of ['total', 'period-note', 'figures', 'facts', 'coverage']) {
				const current = document.getElementById(id);
				const fresh = page.getElementById(id);
				if (!current || !fresh || current.isEqualNode(fresh)) continue;
				const focused = current.contains(document.activeElement) ? document.activeElement.getAttribute('href') : null;
				current.replaceWith(fresh);
				if (focused) {
					const link = [...fresh.querySelectorAll('a')].find((item) => item.getAttribute('href') === focused);
					link?.focus({ preventScroll: true });
				}
			}
			status.textContent = '';
		} catch {
			status.textContent = 'Update failed. Retrying in 20 seconds.';
		} finally {
			pending = false;
			next = Date.now() + 20_000;
			schedule();
		}
	}

	document.addEventListener('visibilitychange', schedule);
	schedule();
}
