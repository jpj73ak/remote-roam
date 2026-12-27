// The access kind (`tailscale.roam.access`): the one seeded thing that holds this Pi's Tailscale state — its
// MagicDNS name, whether Serve and Funnel are on, when the funnel closes, and the last snapshot of the tailnet's
// peers. Read sees the state; Control (Admin's) drives Serve, Funnel and the links. Data only: every facet imports it.

import {
	arr,
	type Brand,
	bool,
	EpochMs,
	type IdOf,
	int,
	method,
	nul,
	obj,
	oneOf,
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

/** A link's id in the ledger: a UUIDv7 made when it is minted, never any of the link's secret. */
export type LinkId = Brand<string, "tailscale.roam.link">;
export const LinkId = str<LinkId>();

/** What a link was minted for: an owner's own login, an invite, a recovery sign-in, or a tailcat bridge. */
export const LinkPurpose = oneOf("owner-login", "invite", "recovery", "bridge");
export type LinkPurpose = Static<typeof LinkPurpose>;

/** The door a link was minted to travel: the tailnet (Serve), the public funnel, or the tailcat bridge. */
export const LinkChannel = oneOf("tailnet", "funnel", "bridge");
export type LinkChannel = Static<typeof LinkChannel>;

/** Where a ledger entry stands: live, past its own time, or superseded by a newer link of its kind. */
export const LinkState = oneOf("live", "expired", "replaced");
export type LinkState = Static<typeof LinkState>;

/** The ledger's fields: one row per link minted here, as kept and as read. */
const LedgerFields = {
	link: LinkId,
	purpose: LinkPurpose,
	/** The person the link is bound to (a recovery link's person); `null` when it is for someone not in this Pi. */
	person: union([nul(), PersonId]),
	/** The owner's words for who the link is for ("Real Name (Member)"); `""` when it was made unnamed. */
	intendedFor: str({ max: 300 }),
	/** The door it was minted to travel. */
	channel: LinkChannel,
	/** Where it opens: its origin only (`https://host`), never its secret. */
	origin: str({ max: 400 }),
	madeAt: EpochMs,
	/** When it stops working of itself; `null` when its time is not ours to say (an invite link's own expiry lives in Share). */
	expiresAt: union([nul(), EpochMs]),
	/** When a newer link of its kind took its place; `null` while none has. */
	replacedAt: union([nul(), EpochMs]),
};

/** One ledger row as the store keeps it. */
export const LedgerRow = obj(LedgerFields);
export type LedgerRowData = Static<typeof LedgerRow>;

/** One link in the ledger as the panel reads it: its row, and where it stands now (`state`). */
export const LedgerEntry = obj({ ...LedgerFields, state: LinkState });
export type LedgerEntryData = Static<typeof LedgerEntry>;

/** One person here, as the owner's Who's who lists them: their own name, and the owner's words for who they really are. */
export const WhoRow = obj({
	person: PersonId,
	name: str({ max: 300 }),
	alias: str({ max: 200 }),
	/** Whether this person is the Pi's owner (never removed, never renamed here). */
	owner: bool(),
});
export type WhoRowData = Static<typeof WhoRow>;

/**
 * The tailcat bridge: this Pi's own port shared behind one tailcat address — no account, no public door. The
 * address is a secret capability, alive only while this run is: it dies with the process and with its time.
 */
export const BridgeState = obj({
	/** Whether a bridge is running now. */
	on: bool(),
	/** The tailcat address (`tc…`); `""` with none. Never kept in the ledger: it is the capability itself. */
	address: str(),
	/** When the bridge closes of itself (epoch ms); `null` with none. */
	expiresAt: union([nul(), int()]),
	/** What the guest runs: `tailcat forward --open-browser <address> 0:<port>`; `""` with none. */
	command: str(),
	/** The address as a QR code: terminal block characters, and SVG markup. */
	qr: str(),
	svg: str(),
	/** The tailcat access log, newest last: who connected (by node key) and whether by DERP or a direct path. */
	log: arr(str(), { max: 20 }),
	/** Why the bridge is not up, or why it stopped before its time; `null` when all is well. */
	error: union([nul(), str()]),
});
export type BridgeStateData = Static<typeof BridgeState>;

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
		/** A fresh owner link at the tailnet address, with its QR code; recorded in the ledger for the owner. */
		loginLink: method(obj({}), LinkAnswer),
		/**
		 * An invite (or any localhost) link rewritten to the tailnet address, with its QR code, recorded in the ledger:
		 * `intendedFor` is the owner's name for who it is for, and `person` binds it to someone already in this Pi
		 * (their name stands in for an empty `intendedFor`).
		 */
		inviteLink: method(
			obj({
				url: str({ min: 1, max: 2000 }),
				intendedFor: opt(str({ min: 1, max: 300 })),
				person: opt(PersonId),
			}),
			LinkAnswer,
		),
		/** The link ledger, newest first: every link and QR made here, who it was for, and the door it was made to travel. */
		ledger: method(obj({}), arr(LedgerEntry, { max: 200 })),
		/**
		 * Puts the owner's words for who a link is for on a ledger row (again): the claim is the owner's to change as they
		 * learn who they were speaking to (`""` sets it back to unnamed); the bound person never changes. Answers the row.
		 */
		relabel: method(obj({ link: LinkId, intendedFor: str({ max: 300 }) }), LedgerEntry),
		/**
		 * Who's who: every person of this Pi with the owner's words for who they really are — `name` is the person's own
		 * name, `alias` the owner's ("Real Name" for "Member"; `""` while none), by name.
		 */
		who: method(obj({}), arr(WhoRow, { max: 1000 })),
		/**
		 * Puts the owner's words for who `person` really is — "Member is Real Name" — as `alias` (`""` clears them). The
		 * person's own name never changes: a name is a person's to set, the label for the owner. Answers the row.
		 */
		aliasPerson: method(obj({ person: PersonId, alias: str({ max: 200 }) }), WhoRow),
		/** The tailcat bridge's state: on (address, guest command, QR, access log, closing time) or off. */
		bridge: method(obj({}), BridgeState),
		/**
		 * Starts the tailcat bridge for `duration` (`30m`, `2h`, `8h`; at most `30d`) on this Pi's own port: a fresh
		 * ephemeral tailcat address each run, recorded in the ledger (`intendedFor`: who it is for; the address itself
		 * never). It closes of itself after `duration` and dies with Pi Roam's shutdown; a bridge already running is
		 * replaced (its address dies). Answers the bridge's state.
		 */
		bridgeStart: method(obj({ duration: Duration, intendedFor: opt(str({ min: 1, max: 300 })) }), BridgeState),
		/** Stops the tailcat bridge now: its address dies with the process. Answers the bridge's state (off). */
		bridgeStop: method(obj({}), BridgeState),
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
			gives: [
				"read",
				"refresh",
				"serveStart",
				"serveStop",
				"funnelStart",
				"funnelStop",
				"loginLink",
				"inviteLink",
				"ledger",
				"relabel",
				"who",
				"aliasPerson",
				"bridge",
				"bridgeStart",
				"bridgeStop",
			],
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
		/**
		 * A one-time sign-in link for that person's existing row, at this Pi's public address, with its QR code; recorded
		 * in the ledger bound to that person (`intendedFor`: the owner's name for them, the person's own name when empty).
		 */
		makeLink: method(
			obj({
				person: PersonId,
				origin: opt(str({ min: 1, max: 500 })),
				intendedFor: opt(str({ min: 1, max: 300 })),
			}),
			RecoveryAnswer,
		),
	},
});

/** An access thing's id. */
export type AccessId = IdOf<typeof AccessKind>;
export const AccessId = str<AccessId>();
