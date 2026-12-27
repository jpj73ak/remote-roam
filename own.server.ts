// Server-only reference to Pi Roam's own device-link store (`pi.sign-in.device-links`): the same local contract
// name, version and member schemas Chord serves on the server, so `mint` issues Pi Roam's native one-time device
// sign-in tokens for an EXISTING person row (their previous unused link is replaced, the link lasts 10 minutes and
// works once). Reached only from the owner-only recovery remote's methods; never served by us. Chord binds a local
// contract by name, version and schema fingerprint, so this reference binds to the running Pi's store with only
// public `/v1` imports. If a future Pi Roam changes `pi.sign-in`, `pi-roam plugin check` and the tests catch the
// fingerprint drift.

import { arr, EpochMs, method, nul, obj, PersonId, plugin, str, union } from "@earendil-works/pi-roam/v1";

export const DeviceLinks = plugin("pi.sign-in").local("device-links", {
	version: 1,
	params: {},
	members: {
		mint: method(obj({ person: PersonId }), obj({ token: str(), expiresAt: EpochMs })),
		redeem: method(str(), union([PersonId, nul()])),
		forget: method(obj({ persons: arr(PersonId) })),
	},
});

/** Formats a device sign-in URL exactly as Pi Roam's sign-in plugin does (`/_pi-roam/sign-in/link/#<token>`). */
export function deviceLinkUrl(origin: string, token: string): string {
	const base = new URL(origin);
	if (base.protocol !== "http:" && base.protocol !== "https:") throw new Error("invalid link origin");
	return `${base.origin}/_pi-roam/sign-in/link/#${token}`;
}
