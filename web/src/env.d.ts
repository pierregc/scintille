interface ImportMetaEnv {
	readonly PUBLIC_CF_WEB_ANALYTICS_TOKEN?: string;
}

declare module 'cloudflare:workers' {
	export const env: import('./visits/receive').VisitsEnv & {
		SEARCH?: import('./search/search').SearchDatabase;
		LIVE: import('./countries/feed').Bucket;
		ASSETS: { fetch(url: URL): Promise<Response> };
	};
}
