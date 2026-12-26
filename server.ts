// The access kind on the server: the state's store, the thing's members and methods (each a `tailscale` call and a
// rewritten row), the dead-man's switch that closes the funnel of itself, and the PWA's pieces — the web app manifest,
// its icons, a tiny service worker, and the head script that links them into every page.

import { defineFacet, type Ctx } from "@earendil-works/pi-roam/v1";
import { Http, PageHeadScripts, PublicAddresses, ServerRuntime, thingServer, type Context } from "@earendil-works/pi-roam/v1/server";
import { ICONS } from "./assets.ts";
import { AccessId, AccessKind, type StatusData } from "./contract.ts";
import { roamPlugin } from "./plugin.ts";
import QRCode from "qrcode";
import { serveStore, AccessStore } from "./store.ts";
import {
	durationMs,
	freshOwnerLink,
	funnelIsOn,
	funnelOff,
	funnelOffSync,
	markerClear,
	markerFunnelOpen,
	markerRead,
	markerWrite,
	readTailscale,
	rewriteLink,
	tailscale,
} from "./tailscale.ts";

// --- The dead-man's switch -------------------------------------------------

/** The funnel the plugin armed, as this process keeps it: `0` with none armed. */
let armedUntil = 0;

/**
 * The base's runtime, captured at the facet's load: whether this is a live server (its tests serve the same facet
 * without one, and must arm nothing and close nothing), and the port when a close has to put the serve back.
 */
let runtimeRef: { readonly value: { listening?(): { readonly port: number } | undefined } } | undefined;

/** Whether this process is a live Pi Roam server (not a test's kind server). */
function liveServer(): boolean {
	return runtimeRef?.value.listening?.() !== undefined;
}

/** The one armed timer, and the safety net that runs every minute. */
let armedTimer: NodeJS.Timeout | undefined;
let guardTimer: NodeJS.Timeout | undefined;

/** The port this Pi listens on, as the object factories capture it (`0` while unknown). */
let serverPort = 0;

/** Closes the funnel (the CLI and the marker), and disarms. */
async function closeFunnel(): Promise<void> {
	if (armedTimer !== undefined) {
		clearTimeout(armedTimer);
		armedTimer = undefined;
	}
	if (guardTimer !== undefined) {
		clearInterval(guardTimer);
		guardTimer = undefined;
	}
	armedUntil = 0;
	markerClear();
	await funnelOff();
	// This CLI's `funnel --bg off` drops the whole serve config: put the tailnet's serve back.
	const port = serverPort !== 0 ? serverPort : (runtimeRef?.value.listening?.()?.port ?? 0);
	if (port > 0) {
		try {
			await tailscale(["serve", "--bg", String(port)]);
		} catch {
			// No serve then; the panel's Serve button brings it back.
		}
	}
}

/** Arms the timer that closes the funnel at `until` (epoch ms), and starts the minute guard. */
function armFunnelExpiry(until: number): void {
	armedUntil = until;
	if (armedTimer !== undefined) clearTimeout(armedTimer);
	armedTimer = setTimeout(() => {
		armedTimer = undefined;
		void closeFunnel().catch(() => {});
	}, Math.max(1_000, until - Date.now()));
	if (guardTimer === undefined) {
		guardTimer = setInterval(() => {
			if (armedUntil !== 0 && Date.now() >= armedUntil) void closeFunnel().catch(() => {});
		}, 60_000);
	}
}

/** A Pi Roam shutdown: an armed funnel closes first, then the server may go. */
function shutdownHook(): void {
	if (armedUntil === 0 && !markerFunnelOpen()) return;
	const marker = markerRead();
	if (armedUntil !== 0 || (marker !== null && marker > Date.now())) funnelOffSync();
}

/** Installs the shutdown hooks (once per process; only a live server's: a test's exit closes nothing). */
let hooksInstalled = false;
function installShutdownHooks(): void {
	if (hooksInstalled || !liveServer()) return;
	hooksInstalled = true;
	for (const signal of ["SIGTERM", "SIGINT", "SIGQUIT"] as const) {
		try {
			process.on(signal, () => {
				shutdownHook();
				process.exit(0);
			});
		} catch {
			// Not a signal of this platform (Windows names none of the three).
		}
	}
	process.on("exit", () => shutdownHook());
}

// --- The state -------------------------------------------------------------

/** A status with no snapshot yet (what the members answer until the first refresh). */
const EMPTY_PEERS: StatusData["peers"] = [];

/** Reads the tailnet and Pi Roam's public address, and rewrites the row; answers what it stored. */
async function refresh(access: AccessId, store: StoreOf, ctx: Context): Promise<StatusData> {
	let hostname = "";
	let tailnet = "";
	let peers: StatusData["peers"] = [];
	let lastError: string | null = null;
	try {
		const read = await readTailscale();
		hostname = read.hostname;
		tailnet = read.tailnet;
		peers = read.peers;
	} catch (error) {
		lastError = String((error as Error).message ?? error).slice(0, 300);
	}
	const funnel = await funnelIsOn();
	let funnelExpiresAt: number | null = null;
	if (funnel === true) {
		const armed = armedUntil !== 0 ? armedUntil : markerRead();
		if (armedUntil !== 0 && Date.now() >= armedUntil) {
			// The dead-man's switch already ran while nobody looked: close now.
			await closeFunnel().catch(() => {});
		} else {
			funnelExpiresAt = armed !== null && armed > Date.now() ? armed : null;
		}
	} else if (armedUntil !== 0 || markerFunnelOpen()) {
		// The CLI says closed: forget an armed timer of a funnel that no longer exists.
		if (armedTimer !== undefined) {
			clearTimeout(armedTimer);
			armedTimer = undefined;
		}
		armedUntil = 0;
		markerClear();
	}
	const publicHost = publicHostNow();
	const serveOn = hostname === "" ? false : funnel === true ? true : await serveIsOn(hostname);
	const status: StatusData = {
		hostname,
		tailnet,
		url: serveOn ? `https://${hostname}` : "",
		serveOn,
		funnelOn: funnel === true,
		funnelExpiresAt,
		peers,
		publicHost,
		updatedAt: Date.now(),
		lastError,
	};
	await store.put({ access, status }, ctx);
	return status;
}

/** Whether `tailscale serve` has a proxy to this Pi for `hostname`. */
async function serveIsOn(hostname: string): Promise<boolean> {
	try {
		const raw = await tailscale(["serve", "status", "--json"]);
		const json = JSON.parse(raw) as { Web?: Record<string, { Handlers?: Record<string, unknown> }> };
		for (const [name, entry] of Object.entries(json.Web ?? {})) {
			if (name.startsWith(hostname) && Object.keys(entry.Handlers ?? {}).length > 0) return true;
		}
		return false;
	} catch {
		return false;
	}
}

/** The store as the facet's code uses it: the whole-row writes. */
type StoreOf = {
	put(input: { access: AccessId; status: StatusData }, ctx: Context): Promise<null>;
};

/** The public addresses, best first, as the facet's factories capture them (a host name's first of its kind wins). */
let publicAddresses: { readonly value: readonly { readonly kind: string; readonly origin?: string }[] } | undefined;

/** The Pi's public host name (its first host-name address), `""` with none. */
function publicHostNow(): string {
	const list = publicAddresses?.value ?? [];
	const host = list.find((address) => address.kind === "host");
	return host?.origin === undefined ? "" : host.origin.replace(/^https?:\/\//, "");
}

/** Serves Pi Roam on the tailnet at `port` (a port of `0`: not listening). */
async function serveUp(port: number): Promise<void> {
	if (port === 0) throw new Error("pi-roam: the server does not listen yet");
	await tailscale(["serve", "--bg", String(port)]);
}

// --- The QR codes ----------------------------------------------------------

/** A link's QR code, as terminal text and as SVG markup. */
async function qrOf(url: string): Promise<{ qr: string; svg: string }> {
	const svg = await QRCode.toString(url, { type: "svg", margin: 1, width: 240 });
	return { qr: qrBlocks(url), svg };
}

/** A QR code as block characters (no ANSI colors, so any terminal and transcript render it). */
function qrBlocks(url: string): string {
	const qr = QRCode.create(url, { errorCorrectionLevel: "M" });
	const size = qr.modules.size;
	const lines: string[] = [];
	for (let row = 0; row < size; row++) {
		let line = "";
		for (let col = 0; col < size; col++) {
			line += qr.modules.get(row, col) !== 0 ? "\u2588\u2588" : "\u3000";
		}
		lines.push(line);
	}
	return lines.join("\n");
}

// --- The PWA ---------------------------------------------------------------

/** The web app manifest: "Add to Home Screen" opens Pi Roam standalone. */
const MANIFEST = {
	name: "Pi Roam",
	short_name: "Pi Roam",
	description: "Pi Roam, over this machine's Tailscale.",
	start_url: "/",
	scope: "/",
	display: "standalone",
	orientation: "any",
	background_color: "#0f172a",
	theme_color: "#0f172a",
	icons: [
		{ src: "/_tailscale-roam/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
		{ src: "/_tailscale-roam/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any maskable" },
	],
};

/** The head script: links the manifest and the icons into every page, and registers the service worker. */
const HEAD_SCRIPT = `(function(){
	try {
		var head = document.head;
		var manifest = document.createElement("link");
		manifest.rel = "manifest";
		manifest.href = "/_tailscale-roam/manifest.webmanifest";
		head.appendChild(manifest);
		var icon = document.createElement("link");
		icon.rel = "apple-touch-icon";
		icon.href = "/_tailscale-roam/icon-192.png";
		head.appendChild(icon);
		var theme = document.createElement("meta");
		theme.name = "theme-color";
		theme.content = "#0f172a";
		head.appendChild(theme);
		var mobileWebApp = document.createElement("meta");
		mobileWebApp.name = "apple-mobile-web-app-capable";
		mobileWebApp.content = "yes";
		head.appendChild(mobileWebApp);
		if ("serviceWorker" in navigator) {
			window.addEventListener("load", function () {
				navigator.serviceWorker.register("/_tailscale-roam/sw.js").catch(function () {});
			});
		}
	} catch (error) {}
})();`;

/** The service worker: enough to make the installed app stand alone; it caches nothing. */
const SERVICE_WORKER = `// pi-tailscale-roam: the app shell's worker. It caches nothing: Pi Roam's pages are live.
self.addEventListener("install", function () {
	self.skipWaiting();
});
self.addEventListener("activate", function (event) {
	event.waitUntil(self.clients.claim());
});
`;

// --- The facet -------------------------------------------------------------

export default defineFacet((host) => {
	serveStore(host);
	// The base's runtime, for the live-server check and the port a close puts back.
	host.serve(
		roamPlugin.local("runtime", { version: 1, params: {}, members: {} }),
		(_params, self) => {
			runtimeRef = self.registry(ServerRuntime);
			return {};
		},
	);
	// The dead-man's switch's memory: a funnel armed before a restart closes as soon as its time has passed, even
	// if nobody opens the panel; and a live server's shutdown hooks go in now (a test's exit closes nothing).
	installShutdownHooks();
	const late = markerRead();
	if (late !== null && late <= Date.now()) {
		if (liveServer()) funnelOffSync();
	} else if (late !== null && liveServer()) {
		armFunnelExpiry(late);
	}
	thingServer(host, AccessKind, {
		implement: ({ thing, self }) => {
			const store = self.get(AccessStore, {});
			publicAddresses ??= self.registry(PublicAddresses);
			// The port this Pi listens on, as the base's runtime says it (read at the object's start).
			const port = self.registry(ServerRuntime).value.listening?.()?.port ?? 0;
			serverPort = port;
			const read = () => self.liveQuery(store.rows.one, { access: thing }, { first: 1 });
			let row: ReturnType<typeof read> | undefined;
			const theRow = () => {
				row ??= read();
				return row;
			};
			const field = <K extends keyof StatusData>(name: K, empty: StatusData[K]) =>
				self.derive([theRow()], ([answer]) => answer?.rows[0]?.[name] ?? empty);
			return {
				hostname: () => field("hostname", ""),
				tailnet: () => field("tailnet", ""),
				url: () => field("url", ""),
				serveOn: () => field("serveOn", false),
				funnelOn: () => field("funnelOn", false),
				funnelExpiresAt: () => field("funnelExpiresAt", null),
				peers: () => field("peers", EMPTY_PEERS),
				publicHost: () => field("publicHost", ""),
				updatedAt: () => field("updatedAt", 0),
				lastError: () => field("lastError", null),
				refresh: (_input, ctx) => refresh(thing, store, ctx),
				serveStart: async (_input, ctx) => {
					await serveUp(port);
					return refresh(thing, store, ctx);
				},
				serveStop: async (_input, ctx) => {
					await tailscale(["serve", "reset"]);
					return refresh(thing, store, ctx);
				},
				funnelStart: async ({ duration }, ctx) => {
					const ms = durationMs(duration);
					if (ms === undefined) throw new Error(`Not a duration, or past 30 days: ${duration}`);
					await tailscale(["funnel", "--bg", String(port)]);
					const until = Date.now() + ms;
					markerWrite(until);
					armFunnelExpiry(until);
					return refresh(thing, store, ctx);
				},
				funnelStop: async (_input, ctx) => {
					await closeFunnel();
					return refresh(thing, store, ctx);
				},
				loginLink: async (_input, ctx) => {
					const status = await refresh(thing, store, ctx);
					const raw = await freshOwnerLink();
					const url = rewriteLink(raw, status.hostname === "" ? "" : `https://${status.hostname}`);
					const codes = await qrOf(url);
					return { url, hostname: status.hostname, ...codes };
				},
				inviteLink: async ({ url }, ctx) => {
					const status = await refresh(thing, store, ctx);
					const host = status.publicHost !== "" ? status.publicHost : status.hostname;
					const rewritten = rewriteLink(url, host === "" ? "" : `https://${host}`);
					const codes = await qrOf(rewritten);
					return { url: rewritten, hostname: host, ...codes };
				},
			};
		},
		/** The seeded thing is fixed in Pi; its row goes with it all the same. */
		deleted: async (thing: AccessId, ctx: Ctx) => {
			await (await ctx.get(AccessStore, {})).clear({ access: thing }, ctx);
		},
	});
	// The PWA: the manifest, the icons, the worker, and the head script that links them into every page.
	host.serve(
		roamPlugin.local("pwa", { version: 1, params: {}, members: {} }),
		(_params, self) => {
			self.contribute(Http, {
				routes: {
					"GET /_tailscale-roam/manifest.webmanifest": {
						public: true,
						handler: async () => ({ kind: "json" as const, value: MANIFEST }),
					},
					"GET /_tailscale-roam/sw.js": swRoute(),
					"GET /_tailscale-roam/icon-192.png": iconRoute(192),
					"GET /_tailscale-roam/icon-512.png": iconRoute(512),
				},
			});
			self.contribute(PageHeadScripts, { source: HEAD_SCRIPT, when: "always" });
			return {};
		},
	);
});

/**
 * The worker script's route. A `kind: "bytes"` answer is a *ranged* read: the host calls `read(offset, length)` again
 * and again, walking through the body until a read comes back short, so `read` must cut from `offset` and `size` must
 * say how far the body goes - a read that answers the whole body whatever the offset streams it forever, and a browser
 * assembling the worker script then grows its buffer until it dies (issue #1).
 */
export function swRoute() {
	const bytes = new TextEncoder().encode(SERVICE_WORKER);
	return {
		public: true,
		handler: async () => ({
			kind: "bytes" as const,
			mime: "text/javascript",
			size: bytes.length,
			inline: true as const,
			read: async (offset: number, length: number) => bytes.subarray(offset, offset + length),
		}),
	};
}

/** One icon route: the PNG at `size`, answered whole (a ranged read like `swRoute`, at a declared `size`). */
export function iconRoute(size: number) {
	const body = ICONS.get(size);
	return {
		public: true,
		handler: async () => ({
			kind: "bytes" as const,
			mime: "image/png",
			size: body?.length,
			inline: true as const,
			read: async (offset: number, length: number) => (body ?? new Uint8Array()).subarray(offset, offset + length),
		}),
	};
}
