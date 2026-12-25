import { handle } from '@astrojs/cloudflare/handler';
// Loaded before the first request, whose CPU time is limited, instead of during it.
import './middleware';
import './pages/[...lang]/live/[country].astro';

export default { fetch: handle };
