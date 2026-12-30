// Small pure helpers shared by the server modules: URL origin and host extraction, a link's path and query, and a
// failure's plain sentence.

/** A link's origin (`scheme://host`), with nothing of its path, query or hash: safe to keep in the ledger. */
export function originOnly(url: string): string {
	try {
		return new URL(url).origin;
	} catch {
		return "";
	}
}

/** A URL's `host` (with its port), or `undefined` when the text does not parse as a URL. */
export function hostOfUrl(url: string): string | undefined {
	try {
		const host = new URL(url).host;
		return host === "" ? undefined : host;
	} catch {
		return undefined;
	}
}

/** The path and query of a link (`/_pi-roam/invite/#…`), which is what a fresh route keeps; a relative path as it is. */
export function linkPathOf(url: string): string {
	if (url.startsWith("/")) return url;
	const parsed = new URL(url);
	return `${parsed.pathname}${parsed.search}${parsed.hash}`;
}

/** A failure's plain sentence, short enough for a stored error. */
export function plainFailure(error: unknown): string {
	return String((error as Error)?.message ?? error).slice(0, 300);
}
