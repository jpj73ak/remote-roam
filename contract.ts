// The access kind (`tailscale.roam.access`): the one seeded thing that holds this Pi's Tailscale state — its
// MagicDNS name, whether Serve and Funnel are on, when the funnel closes, and the last snapshot of the tailnet's
// peers. Read sees the state; Control (Admin's) drives Serve, Funnel and the links. Data only: every facet imports it.

import {
	arr,
	bool,
	EpochMs,
	type IdOf,
	int,
	method,
	nul,
	obj,
	opt,
	PersonId,
	Server,
	str,
	type Static,
	union,
	viewer,
} from "@earendil-works/pi-roam/v1";
import { messages } from "./messages.ts";
import { roamPlugin } from "./plugin.ts";

/** The kind's one view (`tailscale.roam.access`). */
export const AccessView = roamPlugin.view("access");

/** One tailnet peer as the snapshot keeps it. */
export const Peer = obj({
	id: str({ max: 200 }),
	name: str({ max: 300 }),
	os: str({ max: 60 }),
	online: bool(),
	/** Whether the connection is a direct WireGuard path (`false`: a DERP relay carries it). */
	direct: bool(),
	relay: str({ max: 60 }),
	lastSeen: str({ max: 80 }),
	rx: int({ min: 0 }),
	tx: int({ min: 0 }),
});
export type PeerData = Static<typeof Peer>;

/** The peers of a snapshot, in `tailscale status`'s order. */
export const Peers = arr(Peer, { max: 1000 });

/** The state's scalar fields: the kind's state and the store's row columns share them (`peers` apart). */
export const StatusFields = {
	/** This host's MagicDNS name, no trailing dot (`pi.example.ts.net`); `""` while unknown. */
	hostname: str(),
	/** The tailnet's MagicDNS suffix (`example.ts.net`); `""` while unknown. */
	tailnet: str(),
	/** The public URL of this Pi on the tailnet (`https://<hostname>`); `""` while Serve is off. */
	url: str(),
	serveOn: bool(),
	funnelOn: bool(),
	/** When the funnel closes of itself (epoch ms); `null` with no funnel timer. */
	funnelExpiresAt: union([nul(), int()]),
	/** The Pi's public address as Pi Roam admits it (its first host name, `""` with none). */
	publicHost: str(),
	updatedAt: int(),
	lastError: union([nul(), str()]),
};

/** The whole state: what the panel and the tools read. */
export const Status = obj({ ...StatusFields, peers: Peers });
export type StatusData = Static<typeof Status>;

/** What a link method answers: the URL as it should be opened, and its QR code as terminal text and SVG. */
export const LinkAnswer = obj({
	url: str(),
	hostname: str(),
	/** The QR code as text, in a terminal's block characters. */
	qr: str(),
	/** The QR code as SVG markup, for the panel. */
	svg: str(),
});
export type LinkData = Static<typeof LinkAnswer>;

/** A funnel duration: `30m`, `2h`, `8h`; at most 30 days. */
export const Duration = str({ min: 2, max: 9, pattern: "^[1-9][0-9]*[smhd]$" });

/** The access thing: one in Pi, seeded when the kind registers, fixed there. */
export const AccessKind = roamPlugin.thing("access", {
	version: 1,
	seed: { name: "Tailscale access", input: {} },
	input: obj({}),
	state: { ...StatusFields, peers: Peers },
	methods: {
		/** Asks `tailscale` again and answers the state. */
		refresh: method(obj({}), Status),
		/** Serves Pi Roam on the tailnet (`tailscale serve --bg <port>`). */
		serveStart: method(obj({}), Status),
		/** Stops serving (which also ends the funnel). */
		serveStop: method(obj({}), Status),
		/** Opens the Pi to the whole internet for `duration`, closing itself after. */
		funnelStart: method(obj({ duration: Duration }), Status),
		/** Closes the funnel now. */
		funnelStop: method(obj({}), Status),
		/** A fresh owner link at the tailnet address, with its QR code. */
		loginLink: method(obj({}), LinkAnswer),
		/** An invite (or any localhost) link rewritten to the tailnet address, with its QR code. */
		inviteLink: method(obj({ url: str({ min: 1, max: 2000 }) }), LinkAnswer),
	},
	ticks: {
		read: {
			label: messages.message("tickRead"),
			gives: ["hostname", "tailnet", "url", "serveOn", "funnelOn", "funnelExpiresAt", "peers", "publicHost", "updatedAt", "lastError"],
			atLeast: viewer,
		},
		// No rung: Admin's (the machine's owner and their agents).
		control: {
			label: messages.message("tickControl"),
			gives: ["read", "refresh", "serveStart", "serveStop", "funnelStart", "funnelStop", "loginLink", "inviteLink"],
		},
	},
});

/** The one access thing's id, as `OneThing { kind }` takes it. */
export const ACCESS_KIND = AccessKind.name;

/** One person of this Pi, as the recovery remote lists them (`owner`: never removable). */
export const PersonRow = obj({ person: PersonId, name: str({ max: 300 }), owner: bool() });
export type PersonRowData = Static<typeof PersonRow>;

/** What a recovery link method answers: the URL, its expiry, and the QR code as terminal text and SVG. */
export const RecoveryAnswer = obj({
	url: str(),
	expiresAt: EpochMs,
	qr: str(),
	svg: str(),
});
export type RecoveryData = Static<typeof RecoveryAnswer>;

/**
 * The owner's recovery remote (`tailscale.roam.sign-in-recovery`): native sign-in links for an EXISTING person's
 * row, for the moment every browser they signed in with is gone. Stock Pi Roam mints a person's device link only
 * from one of that person's own signed-in browsers (`MySignIns.linkDevice`), so a person locked out of all of them
 * has no way back in without a duplicate person row. This remote mints through Pi Roam's own `DeviceLinks` store
 * (no new person is ever created), and admits the Pi's owner alone (`admit: admitOwner` on the server) — it is
 * deliberately NOT an agent tool, so a guest session's agent cannot mint a person's sign-in link.
 */
export const SignInRecovery = roamPlugin.remote("sign-in-recovery", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	state: {},
	methods: {
		/** The people of this Pi (root roles), by name. */
		listPeople: method(obj({}), arr(PersonRow)),
		/** A one-time sign-in link for that person's existing row, at this Pi's public address, with its QR code. */
		makeLink: method(obj({ person: PersonId, origin: opt(str({ min: 1, max: 500 })) }), RecoveryAnswer),
	},
});

/** An access thing's id. */
export type AccessId = IdOf<typeof AccessKind>;
export const AccessId = str<AccessId>();
