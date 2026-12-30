// Longer-lived sign-in links: Pi Roam's own device links (`pi.sign-in.device-links`) last 10 minutes (`mint` takes no
// expiry). When the owner asks for another time, Remote Roam mints its own one-use sign-in link instead: the token is
// kept here only as its secret's hash, one per person (a newer one replaces the older), and our sign-in provider
// (`SignInProviders`, at `/_pi-roam/sign-in/<name>/`) redeems it through Pi Roam's own `SignInFlow`, as the built-in
// device-link provider does. The default 10-minute links stay Pi Roam's own device links.

import {
	arr,
	type Ctx,
	contribute,
	EpochMs,
	epochNow,
	evolveTable,
	type FacetHost,
	inArray,
	method,
	nul,
	obj,
	opt,
	PersonId,
	type PiRoamPrincipal,
	SIGN_IN_STORAGE,
	str,
	union,
} from "@earendil-works/pi-roam/v1";
import {
	type HttpRequest,
	type HttpResponse,
	hashToken,
	matchesHash,
	newToken,
	People,
	PersonsRemoved,
} from "@earendil-works/pi-roam/v1/server";
import {
	SIGN_IN_PREFIX,
	SignInFlow,
	type SignInProvider,
	SignInProviders,
} from "@earendil-works/pi-roam/v1/server/sign-in";
import { type LinkId, LinkId as LinkIdSchema } from "./contract.ts";
import { LedgerStore } from "./ledger.ts";
import { messages } from "./messages.ts";
import { roamPlugin } from "./plugin.ts";

/** The sign-in provider's name, and so its route prefix: `/_pi-roam/sign-in/<name>/`. */
export const SIGN_IN_PROVIDER = roamPlugin.id("link");

/** Where a longer-lived sign-in link opens (the canonical prefix). */
export const LONG_SIGN_IN_PATH = `${SIGN_IN_PREFIX}${SIGN_IN_PROVIDER}/`;

/** One row per person with an unused longer-lived sign-in link: its secret's hash and when it stops working. */
const TableV1 = roamPlugin.table("sign-in-links", {
	version: 1,
	columns: { person: PersonId, hash: str(), expiresAt: EpochMs },
	key: ["person"],
});
/** Version 2 adds its ledger row id, so redeeming the link can note the activity on that row. */
const Table = evolveTable(TableV1, (t) => t.add("link", opt(LinkIdSchema)));

/**
 * The longer-lived sign-in links (server only; it checks no caller): `mint`, a new link's token for person `person`
 * (their previous one invalid from then on) and when it expires; `redeem`, the person a token signs in, used up by its
 * first match, `null` for a token unknown, used, replaced or expired; `forget`, the links of the persons named gone.
 */
export const SignInLinks = roamPlugin.local("sign-in-links", {
	version: 1,
	params: {},
	members: {
		mint: method(
			obj({ person: PersonId, expiresAt: EpochMs, link: opt(LinkIdSchema) }),
			obj({ token: str(), expiresAt: EpochMs }),
		),
		redeem: method(str(), union([nul(), obj({ person: PersonId, link: opt(LinkIdSchema) })])),
		forget: method(obj({ persons: arr(PersonId) })),
	},
});

/** A longer-lived sign-in URL at `origin` carrying `token`. */
export function longerSignInUrl(origin: string, token: string): string {
	const base = new URL(origin);
	if (base.protocol !== "http:" && base.protocol !== "https:") throw new Error("invalid link origin");
	return `${base.origin}${LONG_SIGN_IN_PATH}#${token}`;
}

/** Serves the longer-lived sign-in links and their sign-in provider on `host`. */
export function serveSignInLinks(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(SignInLinks, (_params, self) => {
		const links = self.table(Table);
		return {
			mint: ({ person, expiresAt, link }, ctx) =>
				self.tx(async (tx) => {
					// 128 bits: a link used once within its stated time, and short enough for an easy QR scan.
					const secret = newToken(16);
					tx.put(links, {
						person,
						hash: hashToken(secret),
						expiresAt,
						...(link === undefined ? {} : { link }),
					});
					return { token: `${person}.${secret}`, expiresAt };
				}, ctx),
			redeem: (token, ctx) => {
				const parsed = tokenParts(token);
				if (parsed === undefined) return Promise.resolve(null);
				return self.tx(async (tx) => {
					const row = await tx.get(links, { person: parsed.person });
					if (row === undefined || !matchesHash(parsed.secret, row.hash)) return null;
					tx.delete(links, { person: parsed.person });
					if (epochNow() >= row.expiresAt) return null;
					return {
						person: parsed.person,
						...(row.link === undefined ? {} : { link: row.link }),
					};
				}, ctx);
			},
			forget: ({ persons }, ctx) =>
				self.tx(async (tx) => {
					if (persons.length > 0) tx.deleteWhere(links, (row) => inArray(row.person, persons));
					return null;
				}, ctx),
		};
	});
	// A removed person's unused longer-lived link goes with them, as Pi Roam does for its own device links.
	contribute(host, roamPlugin.id("sign-in-links-gone"), (self) => {
		const links = self.get(SignInLinks, {});
		self.contribute(PersonsRemoved, async (persons, ctx) => {
			await links.forget({ persons: [...persons] }, ctx);
		});
	});
	contribute(host, roamPlugin.id("sign-in-provider"), (self) => {
		self.contribute(SignInProviders, Provider);
	});
}

/** The sign-in provider for longer-lived links: its page, its stylesheet and the redemption's post. */
const Provider = {
	name: SIGN_IN_PROVIDER,
	title: messages.message("signInProvider"),
	routes: {
		"GET /": async (request) => ({
			kind: "html",
			body: signInPage(atOf(request.path), request.nonce),
		}),
		"GET /link.css": async () => ({
			kind: "bytes",
			mime: "text/css; charset=utf-8",
			size: STYLESHEET.length,
			inline: true,
			read: async (offset: number, length: number) => STYLESHEET.subarray(offset, offset + length),
			headers: { "Cache-Control": "public, max-age=86400" },
		}),
		"POST /": async (request, ctx) => await redeem(request, ctx),
	},
} satisfies SignInProvider;

/** The prefix the page was asked at: canonical, or the old base prefix the sign-in plugin still serves. */
function atOf(requestPath: string): string {
	return requestPath.startsWith("/_p4/") ? `/_p4/sign-in/${SIGN_IN_PROVIDER}/` : LONG_SIGN_IN_PATH;
}

/** A token's person and secret (`<person>.<secret>`; a secret has no dot), `undefined` for a text that is no token. */
function tokenParts(token: string): { readonly person: PersonId; readonly secret: string } | undefined {
	if (token.length === 0 || token.length > 500) return undefined;
	const dot = token.lastIndexOf(".");
	if (dot <= 0 || dot === token.length - 1) return undefined;
	const person = token.slice(0, dot);
	const secret = token.slice(dot + 1);
	// Bound what reaches the store lookup: a person id is short, and a minted secret is 128 bits (16 bytes) base64url.
	if (person.length === 0 || person.length > 100) return undefined;
	if (secret.length < 16 || secret.length > 200) return undefined;
	return { person: person as PersonId, secret };
}

/** The page's post: redeems the token through Pi Roam's own sign-in flow, as the built-in device-link provider does. */
async function redeem(request: HttpRequest, ctx: Ctx): Promise<HttpResponse> {
	let body: { readonly token?: unknown } | null = null;
	try {
		body = (await request.json()) as { readonly token?: unknown } | null;
	} catch {
		// A malformed or non-JSON body is a refused sign-in, never a thrown error.
		return refused(await signedInPerson(ctx));
	}
	if (typeof body?.token !== "string") return refused(undefined);
	const redeemed = await (await ctx.get(SignInLinks, {})).redeem(body.token, ctx);
	if (redeemed === null) return refused(await signedInPerson(ctx));
	const person = redeemed.person;
	const named = await (await ctx.get(People, {})).named({ person }, ctx);
	if (named === null) return refused(await signedInPerson(ctx));
	const flow = await ctx.get(SignInFlow, {});
	await flow.identify({ provider: SIGN_IN_PROVIDER, subject: person, person }, ctx);
	const done = await flow.complete(
		{
			provider: SIGN_IN_PROVIDER,
			subject: person,
			name: named.name,
			makes: "none",
			label: browserLabel(request.headers.get("user-agent")),
			kind: "browser",
		},
		ctx,
	);
	if (done.kind !== "signed-in") return refused(await signedInPerson(ctx));
	if (redeemed.link !== undefined) {
		await (await ctx.get(LedgerStore, {})).activity({ link: redeemed.link as LinkId }, ctx);
	}
	return { kind: "json", value: { token: done.issued.token, open: "/" } };
}

/** A person the link's request is signed in as: their id and their name now. */
async function signedInPerson(ctx: Ctx): Promise<{ readonly person: PersonId; readonly name: string } | undefined> {
	const me = ctx.principal as PiRoamPrincipal | undefined;
	if (me?.kind !== "person") return undefined;
	return (await (await ctx.get(People, {})).named({ person: me.person }, ctx)) ?? undefined;
}

/** A refused link's answer: 403, and the signed-in person's name when there is one, which the page offers Pi to. */
function refused(signedIn: { readonly name: string } | undefined): HttpResponse {
	return {
		kind: "json",
		status: 403,
		value: signedIn === undefined ? {} : { signedIn: signedIn.name },
	};
}

/** The browsers a `User-Agent` names, the first that matches (Edge and Opera also say Chrome; Chrome says Safari). */
const BROWSERS: readonly (readonly [RegExp, string])[] = [
	[/\bEdg(e|A|iOS)?\//, "Edge"],
	[/\bOPR\/|\bOpera\b/, "Opera"],
	[/\bSamsungBrowser\//, "Samsung Internet"],
	[/\bFirefox\/|\bFxiOS\//, "Firefox"],
	[/\bCriOS\/|\bChrome\//, "Chrome"],
	[/\bSafari\//, "Safari"],
];

/** The systems a `User-Agent` names, the first that matches (Android says Linux; an iPhone says Mac OS X). */
const SYSTEMS: readonly (readonly [RegExp, string])[] = [
	[/\bAndroid\b/, "Android"],
	[/\biPhone\b/, "iPhone"],
	[/\biPad\b/, "iPad"],
	[/\bCrOS\b/, "ChromeOS"],
	[/\bMac OS X\b|\bMacintosh\b/, "Mac"],
	[/\bWindows\b/, "Windows"],
	[/\bLinux\b/, "Linux"],
];

/** The label of a sign-in made by a browser sending `userAgent` (none: the header was missing); `""` naming neither. */
function browserLabel(userAgent: string | null): string {
	const named = [BROWSERS, SYSTEMS]
		.map((names) => (userAgent === null ? undefined : names.find(([pattern]) => pattern.test(userAgent))?.[1]))
		.filter((name) => name !== undefined);
	return named.join(" · ");
}

/** Escapes a value for use in an HTML attribute position. */
function escapeAttr(value: string): string {
	return String(value).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** The link's page at `path`: it posts the fragment's token, keeps the sign-in token and opens Pi. The page's
 *  values (the route, the storage key, the two failure lines) travel as escaped `data-` attributes on `<main>`; the
 *  script is fixed text that reads them from the DOM, so no value is ever built into the page's code. */
function signInPage(path: string, nonce: string): string {
	return [
		"<!doctype html>",
		'<html lang="en">',
		'<meta charset="utf-8">',
		'<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content">',
		"<title>Pi Roam</title>",
		'<link rel="stylesheet" href="/fonts/elanor/niphra-sans.css">',
		'<link rel="stylesheet" href="/tokens.css">',
		'<link rel="stylesheet" href="link.css">',
		`<main id=page data-at="${escapeAttr(path)}" data-storage="${escapeAttr(SIGN_IN_STORAGE)}" data-failed="${escapeAttr(messages("signInPageFailed"))}" data-used="${escapeAttr(messages("signInPageUsed"))}">`,
		`<p id=status>${messages("signInPageSigningIn")}</p>`,
		"<div id=still hidden>",
		`<p>${messages("signInPageStillBefore")} <strong id=who></strong>.</p>`,
		`<p>${messages("signInPageNextBefore")} <a id=address href="/"></a>: ${messages("signInPageNextAfter")}</p>`,
		`<a id=open href="/">${messages("signInPageContinue")}</a>`,
		"</div>",
		"</main>",
		`<script nonce="${escapeAttr(nonce)}">`,
		"const page = document.getElementById('page').dataset;",
		"const at = page.at;",
		"const token = location.hash.slice(1) || location.pathname.slice(at.length);",
		"history.replaceState(null, '', at);",
		"const status = document.getElementById('status');",
		"const headers = { 'content-type': 'application/json' };",
		"const kept = localStorage.getItem(page.storage);",
		"if (kept) headers.authorization = 'Bearer ' + kept;",
		"const still = (answer) => { if (typeof answer?.signedIn !== 'string' || answer.signedIn === '') return;",
		"  document.getElementById('who').textContent = answer.signedIn;",
		"  document.getElementById('address').textContent = location.host;",
		"  document.getElementById('still').hidden = false; };",
		"fetch(at, { method: 'POST', headers, body: JSON.stringify({ token }) })",
		"  .then((r) => r.ok || r.status === 403 ? r.json().catch(() => undefined) : undefined, () => undefined)",
		"  .then((answer) => { if (answer?.token) localStorage.setItem(page.storage, answer.token);",
		"    if (answer?.open) { location.replace(answer.open); return; }",
		"    status.textContent = answer === undefined ? page.failed : page.used; still(answer); });",
		"</script>",
	].join("\n");
}

/** The page's look in Elanor's tokens (as Pi Roam's own link pages): a centred column, a phone's touch targets. */
const STYLESHEET = Buffer.from(`
:root { --semantic-font-family-ui: var(--primitive-font-family-sans-serif); }
body {
	margin: 0;
	min-block-size: 100dvh;
	display: grid;
	place-items: center;
	background: var(--semantic-color-background-canvas);
	color: var(--semantic-color-text-primary);
	font: var(--semantic-typography-ui-primary);
}
main {
	box-sizing: border-box;
	inline-size: min(100%, var(--semantic-dimension-size-max-width-modal));
	padding: var(--semantic-dimension-space-gap-large);
}
[hidden] { display: none !important; }
#still { display: flex; flex-direction: column; gap: var(--semantic-dimension-space-gap-small); }
#still p { margin: 0; overflow-wrap: anywhere; }
#address { color: var(--semantic-color-text-link); font-weight: 600; }
#open {
	box-sizing: border-box;
	display: flex;
	align-items: center;
	justify-content: center;
	margin-block-start: var(--semantic-dimension-space-gap-small);
	min-block-size: var(--semantic-dimension-size-x-large);
	border: 0;
	border-radius: var(--semantic-dimension-radius-small);
	box-shadow: inset 0 0 0 var(--semantic-dimension-border-width-default) var(--semantic-color-border-edge);
	background: var(--semantic-color-background-fill-primary);
	color: var(--semantic-color-text-on-primary-fill);
	font: var(--semantic-typography-ui-primary);
	padding-inline: var(--semantic-dimension-space-control-padding-inline-small);
	text-decoration: none;
}
#open:hover { background: var(--semantic-color-background-fill-primary-hover); }
`);
