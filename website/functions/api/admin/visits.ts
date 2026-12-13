// GET /api/admin/visits: visitor numbers for the "Visits" tab in /admin, from Cloudflare's own analytics of the zone
// secondsurf.ch (GraphQL Analytics API). Nothing extra runs on the shop: no script, no cookies. Only for the logged-in
// admin (api/admin/_middleware.ts).
//
// Needs two settings in Cloudflare Pages (Settings → Variables and Secrets), set by the owner:
//   CF_ANALYTICS_TOKEN  an API token with only "Zone → Analytics → Read" for secondsurf.ch (secret)
//   CF_ZONE_ID          the zone ID of secondsurf.ch (Overview page of the domain, right-hand column)
// Without them the answer is { configured: false } and the tab shows how to set them up.
//
// last 30 days, per day: visitors (unique IPs per day) and page views of people, page views of bots (left out of the
// numbers, see botReason), requests, threats blocked, data, cached share, countries and browsers. Last 24 hours: most
// viewed pages and where visitors came from, also without bots (left out if the plan or the token doesn't allow it).

import { json, type Handler } from '../../_lib/auth.ts';

type Day = {
	dimensions: { date: string };
	sum: {
		requests: number;
		pageViews: number;
		bytes: number;
		threats: number;
		cachedRequests: number;
		countryMap: { clientCountryName: string; requests: number }[];
		browserMap: { uaBrowserFamily: string; pageViews: number }[];
	};
	uniq: { uniques: number };
};
type Group = { count: number; dimensions: Record<string, string> };

const DAILY = `query ($zone: String!, $since: Date!, $until: Date!) {
	viewer { zones(filter: { zoneTag: $zone }) {
		days: httpRequests1dGroups(limit: 40, filter: { date_geq: $since, date_leq: $until }, orderBy: [date_ASC]) {
			dimensions { date }
			sum { requests pageViews bytes threats cachedRequests countryMap { clientCountryName requests } browserMap { uaBrowserFamily pageViews } }
			uniq { uniques }
		}
	} }
}`;

// Page views of real people. Cloudflare's daily totals above count every HTML page it served, bots included (search
// engines, AI crawlers, link previews, uptime checkers, scrapers). So the page views are fetched once more one by one
// (grouped by day, IP and browser string) and every group is sorted into "person" or "bot" here, see botReason below.
// Only HTML pages that answered 200 to a GET from outside ("eyeball"), and not the admin. The adaptive dataset keeps
// 30 days on every plan; it is split into windows of a few days so no answer runs into the row limit.
const GROUPS = 10_000;
const detail = (windows: [string, string][]) => `query ($zone: String!) {
	viewer { zones(filter: { zoneTag: $zone }) {
${windows
	.map(
		([since, until], i) => `		w${i}: httpRequestsAdaptiveGroups(limit: ${GROUPS}, filter: { datetime_geq: "${since}", datetime_lt: "${until}", ${HTML} }) {
			count dimensions { date clientIP userAgent clientCountryName userAgentBrowser }
		}`,
	)
	.join('\n')}
	} }
}`;
const HTML = `requestSource: "eyeball", edgeResponseContentTypeName: "html", edgeResponseStatus: 200, clientRequestHTTPMethodName: "GET", clientRequestPath_notlike: "/admin%"`;

// Pages and referrers of the last 24 hours, again per IP and browser string so bots can be left out.
const RECENT = `query ($zone: String!, $since: Time!, $until: Time!) {
	viewer { zones(filter: { zoneTag: $zone }) {
		pages: httpRequestsAdaptiveGroups(limit: ${GROUPS}, filter: { datetime_geq: $since, datetime_lt: $until, ${HTML} }) {
			count dimensions { clientRequestPath clientIP userAgent }
		}
		referrers: httpRequestsAdaptiveGroups(limit: ${GROUPS}, filter: { datetime_geq: $since, datetime_lt: $until, ${HTML}, clientRefererHost_neq: "" }) {
			count dimensions { clientRefererHost clientIP userAgent }
		}
	} }
}`;

// The same without the bot filter, as before: used only if Cloudflare refuses the query above.
const RECENT_PLAIN = `query ($zone: String!, $since: Time!, $until: Time!) {
	viewer { zones(filter: { zoneTag: $zone }) {
		pages: httpRequestsAdaptiveGroups(limit: 15, orderBy: [count_DESC],
			filter: { datetime_geq: $since, datetime_lt: $until, requestSource: "eyeball", edgeResponseContentTypeName: "html", edgeResponseStatus: 200 }) {
			count dimensions { clientRequestPath }
		}
		referrers: httpRequestsAdaptiveGroups(limit: 15, orderBy: [count_DESC],
			filter: { datetime_geq: $since, datetime_lt: $until, requestSource: "eyeball", edgeResponseContentTypeName: "html", clientRefererHost_neq: "" }) {
			count dimensions { clientRefererHost }
		}
	} }
}`;

// ---------- Bot or person? ----------
// Browser strings of known bots and tools: search engines, AI crawlers, SEO tools, link previews (WhatsApp, Instagram,
// Telegram …), uptime monitors, headless browsers and HTTP libraries.
const BOT_UA =
	/bot\b|bot\/|crawl|spider|slurp|scrap|fetch|preview|archiver|facebookexternalhit|facebookcatalog|meta-externalagent|whatsapp|telegram|embedly|quora link|vkshare|w3c_validator|lighthouse|pagespeed|gtmetrix|ptst|headless|phantomjs|puppeteer|playwright|selenium|webdriver|curl|wget|python|aiohttp|httpx|httpclient|http-client|go-http|okhttp|java\/|libwww|perl|ruby|php|node-fetch|undici|axios|got \(|scrapy|postman|insomnia|uptime|pingdom|statuscake|monitor|checkly|datadog|newrelic|site24x7|zgrab|masscan|nmap|nuclei|censys|shodan|expanse|netcraft|semrush|ahrefs|majestic|mj12|dotbot|petalbot|bytespider|yandex|baidu|sogou|gptbot|chatgpt|oai-search|claude|anthropic|perplexity|ccbot|cohere|diffbot|amazonbot|applebot|google-extended|googleother|feedfetcher|mediapartners|adsbot|bingpreview|ia_archiver|dataprovider|seznam|qwant|mojeek|bravebot|duckduck/i;

// A person who browses the shop doesn't open more than this many pages a day; more from one IP is a scraper.
const MAX_PAGES_PER_DAY = 150;

/** Why this browser string is a bot, or null if it looks like a person's browser. */
function botReason(ua: string): string | null {
	const text = ua.trim();
	if (!text) return 'No browser string';
	if (BOT_UA.test(text)) return botName(text);
	// Every real browser (Chrome, Safari, Firefox, Edge, Samsung, in-app browsers) starts with Mozilla/5.0.
	if (!/^Mozilla\/5\.0 \(/.test(text)) return 'Tools and scripts';
	// Scrapers like to pretend to be a browser from years ago; Chrome 100 and Firefox 100 came out in 2022.
	const version = /(?:Chrome|Firefox)\/(\d+)\./.exec(text);
	if (version && Number(version[1]) < 100) return 'Outdated browser string (scraper)';
	return null;
}

/** A short name for a bot's browser string, for the list of bots. */
function botName(ua: string): string {
	const named = /([A-Za-z][\w.-]*?(?:bot|spider|crawler|fetcher|externalhit|externalagent|preview)|Headless\w+)\b/i.exec(ua);
	if (named) return named[1];
	const tool = /^([A-Za-z][\w.-]+)\//.exec(ua);
	if (tool && tool[1] !== 'Mozilla') return tool[1];
	return 'Other bots';
}

export const onRequestGet: Handler = async ({ env }) => {
	const token = env.CF_ANALYTICS_TOKEN;
	const zone = env.CF_ZONE_ID;
	if (!token || !zone) return json({ configured: false });
	const api = env.CF_API ?? 'https://api.cloudflare.com/client/v4';

	const query = async <T>(text: string, variables: Record<string, string>) => {
		const res = await fetch(`${api}/graphql`, {
			method: 'POST',
			headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
			body: JSON.stringify({ query: text, variables: { zone, ...variables } }),
		});
		const body = (await res.json().catch(() => null)) as { data?: { viewer?: { zones?: T[] } }; errors?: { message: string }[] | null } | null;
		if (!res.ok || body?.errors?.length || !body?.data?.viewer?.zones?.[0]) {
			throw new Error(body?.errors?.[0]?.message ?? `Cloudflare answered ${res.status}`);
		}
		return body.data.viewer.zones[0];
	};

	const now = new Date();
	const date = (d: Date) => d.toISOString().slice(0, 10);
	let days: Day[];
	try {
		({ days } = await query<{ days: Day[] }>(DAILY, { since: date(new Date(now.getTime() - 29 * 86400_000)), until: date(now) }));
	} catch (error) {
		console.error('Cloudflare analytics', error);
		return json({ configured: true, error: `Cloudflare didn't give the numbers: ${(error as Error).message}. Check the token (Zone → Analytics → Read for secondsurf.ch) and the zone ID.` }, 502);
	}

	// Page views per day, split into people and bots. If Cloudflare refuses the detail (older plan, token), the daily
	// totals are shown as before, unfiltered, with a note.
	type Detail = { count: number; dimensions: { date: string; clientIP: string; userAgent: string; clientCountryName: string; userAgentBrowser: string } };
	const human = new Map<string, { ips: Set<string>; pageViews: number }>();
	const botViews = new Map<string, number>();
	const bots = new Map<string, number>();
	const countries = new Map<string, number>();
	const browsers = new Map<string, number>();
	let filtered = true;
	let truncated = false;
	let filterError: string | null = null;
	try {
		const start = Date.parse(`${date(new Date(now.getTime() - 29 * 86400_000))}T00:00:00Z`);
		const windows: [string, string][] = [];
		for (let from = start; from < now.getTime(); from += 5 * 86400_000) {
			windows.push([new Date(from).toISOString(), new Date(Math.min(from + 5 * 86400_000, now.getTime())).toISOString()]);
		}
		const result = await query<Record<string, Detail[]>>(detail(windows), {});
		const groups = Object.values(result).flat();
		truncated = Object.values(result).some((list) => list.length >= GROUPS);
		const perIpDay = new Map<string, number>();
		for (const g of groups) {
			const key = `${g.dimensions.date} ${g.dimensions.clientIP}`;
			perIpDay.set(key, (perIpDay.get(key) ?? 0) + g.count);
		}
		for (const g of groups) {
			const d = g.dimensions;
			const reason = botReason(d.userAgent ?? '') ?? ((perIpDay.get(`${d.date} ${d.clientIP}`) ?? 0) > MAX_PAGES_PER_DAY ? 'Too many pages from one IP' : null);
			if (reason) {
				botViews.set(d.date, (botViews.get(d.date) ?? 0) + g.count);
				bots.set(reason, (bots.get(reason) ?? 0) + g.count);
				continue;
			}
			const day = human.get(d.date) ?? { ips: new Set<string>(), pageViews: 0 };
			day.ips.add(d.clientIP);
			day.pageViews += g.count;
			human.set(d.date, day);
			countries.set(d.clientCountryName, (countries.get(d.clientCountryName) ?? 0) + g.count);
			browsers.set(d.userAgentBrowser, (browsers.get(d.userAgentBrowser) ?? 0) + g.count);
		}
	} catch (error) {
		filtered = false;
		filterError = (error as Error).message;
		console.warn('Cloudflare analytics, bot filter not available', filterError);
	}

	// The last 24 hours in detail, without bots; optional.
	let pages: { path: string; views: number }[] | null = null;
	let referrers: { host: string; visits: number }[] | null = null;
	try {
		type Recent = { count: number; dimensions: { clientRequestPath?: string; clientRefererHost?: string; clientIP?: string; userAgent?: string } };
		const vars = { since: new Date(now.getTime() - 86400_000).toISOString(), until: now.toISOString() };
		let plain = false;
		const recent = await query<{ pages: Recent[]; referrers: Recent[] }>(RECENT, vars).catch((error) => {
			console.warn('Cloudflare analytics, last 24 hours without bot filter', (error as Error).message);
			plain = true;
			return query<{ pages: Recent[]; referrers: Recent[] }>(RECENT_PLAIN, vars);
		});
		const perIp = new Map<string, number>();
		for (const g of recent.pages) perIp.set(g.dimensions.clientIP ?? '', (perIp.get(g.dimensions.clientIP ?? '') ?? 0) + g.count);
		const person = (g: Recent) => plain || (!botReason(g.dimensions.userAgent ?? '') && (perIp.get(g.dimensions.clientIP ?? '') ?? 0) <= MAX_PAGES_PER_DAY);
		const tally = (list: Recent[], key: (g: Recent) => string) =>
			[...list.filter(person).reduce((map, g) => map.set(key(g), (map.get(key(g)) ?? 0) + g.count), new Map<string, number>())]
				.sort((a, b) => b[1] - a[1])
				.slice(0, 15);
		pages = tally(recent.pages, (g) => g.dimensions.clientRequestPath ?? '').map(([path, views]) => ({ path, views }));
		referrers = tally(
			recent.referrers.filter((g) => !/(^|\.)secondsurf\.(ch|pages\.dev)$/.test(g.dimensions.clientRefererHost ?? '')),
			(g) => g.dimensions.clientRefererHost ?? '',
		).map(([host, visits]) => ({ host, visits }));
	} catch (error) {
		console.warn('Cloudflare analytics, last 24 hours not available', (error as Error).message);
	}

	const sum = (list: Day[], pick: (d: Day) => number) => list.reduce((total, d) => total + pick(d), 0);
	const visitors = (d: Day) => (filtered ? human.get(d.dimensions.date)?.ips.size ?? 0 : d.uniq.uniques);
	const pageViews = (d: Day) => (filtered ? human.get(d.dimensions.date)?.pageViews ?? 0 : d.sum.pageViews);
	const period = (n: number) => {
		const list = days.slice(-n);
		const requests = sum(list, (d) => d.sum.requests);
		return {
			visitors: sum(list, visitors),
			pageViews: sum(list, pageViews),
			botPageViews: filtered ? sum(list, (d) => botViews.get(d.dimensions.date) ?? 0) : null,
			requests,
			threats: sum(list, (d) => d.sum.threats),
			bytes: sum(list, (d) => d.sum.bytes),
			cached: requests ? Math.round((sum(list, (d) => d.sum.cachedRequests) / requests) * 100) : 0,
		};
	};
	const top = (entries: [string, number][], n: number) =>
		[...entries.reduce((map, [key, value]) => map.set(key, (map.get(key) ?? 0) + value), new Map<string, number>())]
			.filter(([key]) => key)
			.sort((a, b) => b[1] - a[1])
			.slice(0, n)
			.map(([name, count]) => ({ name, count }));

	return json({
		configured: true,
		generated: Math.floor(now.getTime() / 1000),
		filtered,
		filterError,
		truncated,
		today: period(1),
		week: period(7),
		month: period(30),
		days: days.map((d) => ({ date: d.dimensions.date, visitors: visitors(d), pageViews: pageViews(d), bots: filtered ? botViews.get(d.dimensions.date) ?? 0 : null })),
		bots: filtered ? top([...bots], 10) : null,
		countries: filtered
			? top([...countries], 10)
			: top(days.flatMap((d) => d.sum.countryMap.map((c) => [c.clientCountryName, c.requests] as [string, number])), 10),
		browsers: filtered
			? top([...browsers], 8)
			: top(days.flatMap((d) => d.sum.browserMap.map((b) => [b.uaBrowserFamily, b.pageViews] as [string, number])), 8),
		pages,
		referrers,
	});
};
