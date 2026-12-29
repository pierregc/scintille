import type { APIRoute } from 'astro';
import { env } from 'cloudflare:workers';
import { receiveVisit } from '../../visits/receive';

export const prerender = false;

export const ALL: APIRoute = ({ request }) => receiveVisit(request, env, Date.now());
