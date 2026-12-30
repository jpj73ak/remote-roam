// The PWA's pieces: the web app manifest, its icons, a tiny service worker, and the head script that links them
// into every page.

import { ICONS } from "./assets.ts";

/** The web app manifest: "Add to Home Screen" opens Pi Roam standalone. */
export const MANIFEST = {
	name: "Pi Roam",
	short_name: "Pi Roam",
	description: "Pi Roam, through Remote Roam's doors — Tailscale, Headscale, OpenTunnel and NetBird.",
	start_url: "/",
	scope: "/",
	display: "standalone",
	orientation: "any",
	background_color: "#0f172a",
	theme_color: "#0f172a",
	icons: [
		{ src: "/_remote-roam/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
		{ src: "/_remote-roam/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any maskable" },
	],
};

/** The head script: links the manifest and the icons into every page, and registers the service worker. */
export const HEAD_SCRIPT = `(function(){
	try {
		var head = document.head;
		var manifest = document.createElement("link");
		manifest.rel = "manifest";
		manifest.href = "/_remote-roam/manifest.webmanifest";
		head.appendChild(manifest);
		var icon = document.createElement("link");
		icon.rel = "apple-touch-icon";
		icon.href = "/_remote-roam/icon-192.png";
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
				navigator.serviceWorker.register("/_remote-roam/sw.js").catch(function () {});
			});
		}
	} catch (error) {}
})();`;

/** The service worker: enough to make the installed app stand alone; it caches nothing. */
const SERVICE_WORKER = `// pi-remote-roam: the app shell's worker. It caches nothing: Pi Roam's pages are live.
self.addEventListener("install", function () {
	self.skipWaiting();
});
self.addEventListener("activate", function (event) {
	event.waitUntil(self.clients.claim());
});
`;

/**
 * The worker script's route. A `kind: "bytes"` answer is a *ranged* read: the host calls `read(offset, length)` again
 * and again, walking through the body until a read comes back short, so `read` must cut from `offset` and `size` must
 * say how far the body goes - a read that answers the whole body whatever the offset streams it forever, and a browser
 * assembling the worker script then grows its buffer until it dies (issue #1).
 */
export function swRoute() {
	const bytes = new TextEncoder().encode(SERVICE_WORKER);
	return {
		public: true as const,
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
	const body = ICONS.get(size) ?? new Uint8Array();
	return {
		public: true as const,
		handler: async () => ({
			kind: "bytes" as const,
			mime: "image/png",
			size: body.length,
			inline: true as const,
			read: async (offset: number, length: number) => body.subarray(offset, offset + length),
		}),
	};
}
