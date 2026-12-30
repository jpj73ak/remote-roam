// The access kind (`remote.roam.access`): the one seeded thing that holds this Pi's Tailscale state — its
// MagicDNS name, whether Serve and Funnel are on, when the funnel closes, and the last snapshot of the tailnet's
// peers. Both ticks are Admin's alone: the state names this Pi's addresses and every device on the tailnet, so a
// Viewer, Participant or Editor is not given a tick of the kind — they neither see the thing listed nor read it.
// Data only: every facet imports it.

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
	type Static,
	str,
	union,
} from "@earendil-works/pi-roam/v1";
import { messages } from "./messages.ts";
import { roamPlugin } from "./plugin.ts";

/** The kind's one view (`remote.roam.access`). */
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

/**
 * The NetBird door: Pi Roam answering on this Pi's own NetBird address, behind a TLS certificate the plugin makes
 * itself (NetBird gives peer addresses no TLS of their own). Open while this Pi is a peer of its NetBird network and
 * the door could bind that address; `origin` is `https://<NetBird IP>:<port>` while open, `""` otherwise; `error` is
 * a plain sentence when the door could not open (say, the address would not bind), `""` otherwise; `visits` is its
 * in-memory connection log (time, client address, open/close), empty while closed; `caFingerprint` names the local
 * root CA that signs the door's leaf certificate, so a person can check the CA they installed is the current one.
 */
export const NetbirdDoor = obj({
	open: bool(),
	origin: str(),
	error: str(),
	/** SHA-256 fingerprint of the plugin's local root CA, colon-separated uppercase hex (e.g. `AB:CD:…`); `""` while no
	 *  CA exists in the cache yet (and non-empty while closed once one does). */
	caFingerprint: str(),
	/** Recent connections through the door, newest last (at most 40); empty while the door is closed. */
	visits: arr(
		obj({
			at: int(),
			event: oneOf("open", "close"),
			/** The client's address as the door's TLS socket saw it; `""` when unknown. */
			peer: str({ max: 100 }),
		}),
		{ max: 40 },
	),
});

/**
 * The NetBird part of the state: what the last check said about this Pi's self-hosted NetBird network — never a
 * call of its own (a status read stays fast and never throws; `netbirdCheck` refreshes it) — with the door's own
 * state beside it.
 */
export const NetbirdStatusFields = {
	/** `unset` (no configuration saved), `unchecked` (saved, never proven), `unreachable`, or `ready`. */
	state: oneOf("unset", "unchecked", "unreachable", "ready"),
	/** The management server's URL — its origin only, never the token; `""` while unset. */
	url: str(),
	/** A plain sentence about the last check's failure; `""` when all is well. */
	error: str(),
	/** The NetBird network's peers; `0` unless ready. */
	peers: int({ min: 0 }),
	/** This machine's own peer when one was found (best effort, by its host name); `null` without. */
	self: union([nul(), obj({ name: str({ max: 300 }), address: str({ max: 100 }) })]),
	/** The NetBird door's own state: open on this Pi's NetBird address, its origin, or why it could not open. */
	door: NetbirdDoor,
};
export const NetbirdStatus = obj(NetbirdStatusFields);
export type NetbirdStatusData = Static<typeof NetbirdStatus>;

/** One peer of the NetBird network, as the panel reads it (its NetBird IP is its address). */
export const NetbirdPeer = obj({
	id: str({ max: 200 }),
	name: str({ max: 300 }),
	/** The peer's NetBird IP. */
	address: str({ max: 100 }),
	connected: bool(),
	/** When the peer last reached management (ISO); `""` when NetBird has nothing to say. */
	lastSeen: str({ max: 80 }),
	user: str({ max: 200 }),
	groups: arr(str({ max: 200 }), { max: 50 }),
});
export type NetbirdPeerData = Static<typeof NetbirdPeer>;

/** What `netbirdSnapshot` answers: one check's NetBird state part and the peers list together. */
export const NetbirdSnapshot = obj({
	/** The fresh NetBird part, with its door state, as `netbirdCheck` answers it. */
	part: NetbirdStatus,
	/** The network's peers when the check was `ready`; empty otherwise. */
	list: arr(NetbirdPeer, { max: 1000 }),
});
export type NetbirdSnapshotData = Static<typeof NetbirdSnapshot>;

/**
 * The control server this Pi's `tailscale` client is joined to: `tailscale` (Tailscale's own control plane) or
 * `headscale` (a self-hosted Headscale — or another custom control server) — with its URL (`tailscale debug prefs`'s
 * `ControlURL`; the default Tailscale one when prefs keep none). Read fresh, never kept in a stored row.
 */
export const ControlServer = obj({
	server: oneOf("tailscale", "headscale"),
	url: str({ max: 400 }),
});
export type ControlServerData = Static<typeof ControlServer>;

/** One device (node) of a Headscale network, as the panel reads it. */
export const HeadscaleDevice = obj({
	id: str({ max: 100 }),
	/** Its MagicDNS name (the FQDN, no trailing dot). */
	name: str({ max: 300 }),
	/** Its tailnet IP. */
	address: str({ max: 100 }),
	user: str({ max: 200 }),
	online: bool(),
	/** When the device was last seen (ISO); `""` when Headscale has nothing to say. */
	lastSeen: str({ max: 80 }),
	/** Whether the device is approved (always true unless Headscale's device approval is on). */
	authorized: bool(),
	os: str({ max: 100 }),
});
export type HeadscaleDeviceData = Static<typeof HeadscaleDevice>;

/**
 * The Headscale part of the state (0.30 or newer; self-hosted control server): what the last check of its API
 * said — never a call of its own; `headscaleCheck` refreshes it. The API key is never in any answer.
 */
export const HeadscaleStatusFields = {
	/** `unset` (no API key saved), `unreachable`, or `ready`. */
	state: oneOf("unset", "unreachable", "ready"),
	/** The Headscale server's URL — its origin only, never the API key; `""` while unset. */
	url: str(),
	/** A plain sentence about the last check's failure; `""` when all is well. */
	error: str(),
	/** How many devices the network has; `0` unless ready. */
	devices: int({ min: 0 }),
	/** Whether device approval is on (`devicesApprovalOn`): new devices wait until approved. */
	approvalOn: bool(),
	/** Whether Headscale has certificates for nodes configured (`httpsEnabled`): Serve's HTTPS. */
	httpsEnabled: bool(),
};
export const HeadscaleStatus = obj(HeadscaleStatusFields);
export type HeadscaleStatusData = Static<typeof HeadscaleStatus>;

/** What `headscaleSnapshot` answers: one check's Headscale state part and the devices list together. */
export const HeadscaleSnapshot = obj({
	/** The fresh Headscale part, as `headscaleCheck` answers it. */
	part: HeadscaleStatus,
	/** The network's devices when the check was `ready`; empty otherwise. */
	list: arr(HeadscaleDevice, { max: 1000 }),
});
export type HeadscaleSnapshotData = Static<typeof HeadscaleSnapshot>;

/** The whole state: what the panel and the tools read. The NetBird part is the last known check, never a fresh call. */
export const Status = obj({ ...StatusFields, peers: Peers, netbird: opt(NetbirdStatus), control: opt(ControlServer) });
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
export type LinkId = Brand<string, "remote.roam.link">;
export const LinkId = str<LinkId>();

/**
 * A freshly minted NetBird setup key: the ledger row it made (`link`), its name, when it dies — and the PLAIN key,
 * answered here this once and kept nowhere (no log, no answer and no ledger row after this one carries it).
 */
export const NetbirdKeyAnswer = obj({
	link: LinkId,
	/** The key's name, as NetBird's own key list and the ledger's row keep it (`Pi — <who>`). */
	label: str({ max: 300 }),
	/** The key's plain text — this answer alone. */
	key: str(),
	/** The management server's URL (its origin only, never the token). */
	url: str({ max: 400 }),
	expiresAt: EpochMs,
});
export type NetbirdKeyAnswerData = Static<typeof NetbirdKeyAnswer>;

/** A freshly minted Headscale join key (an auth key): the ledger row it made, the key's plain text and command
 *  (answered here this once, kept nowhere), and when it dies. */
export const HeadscaleKeyAnswer = obj({
	link: LinkId,
	/** The key's description, as Headscale's key list keeps it (`Pi — <who>`, at most 50 characters). */
	label: str({ max: 100 }),
	/** The plain key (`hskey-auth-…`) — this answer alone; never in the ledger, a log or any later answer. */
	key: str(),
	/** The command to run on the joining device (`tailscale up --login-server <url> --authkey <key>`). */
	command: str({ max: 800 }),
	/** The Headscale server's URL (its origin only, never the API key). */
	url: str({ max: 400 }),
	expiresAt: EpochMs,
});
export type HeadscaleKeyAnswerData = Static<typeof HeadscaleKeyAnswer>;

/**
 * What a link was minted for: an owner's own login, an invite, a recovery sign-in, a tailcat bridge, the OpenTunnel
 * door's own address, or a NetBird setup key.
 */
export const LinkPurpose = oneOf("owner-login", "invite", "recovery", "bridge", "door", "netbird-key", "headscale-key");
export type LinkPurpose = Static<typeof LinkPurpose>;

/**
 * The door a link was minted to travel: the tailnet (Serve), the public funnel, the tailcat bridge, OpenTunnel, or
 * NetBird (a setup key row: NetBird's own network is the door).
 */
export const LinkChannel = oneOf("tailnet", "funnel", "bridge", "opentunnel", "netbird", "headscale");
export type LinkChannel = Static<typeof LinkChannel>;

/**
 * Where a ledger entry stands: live, past its own time, superseded by a newer link of its kind, or revoked (an
 * OpenTunnel address taken away before its time: rotated, stopped, or its link's own route removed).
 */
export const LinkState = oneOf("live", "expired", "replaced", "revoked");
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
	/** When the link was last put to use (a visit, a connection, a sign-in); `null` while never used. */
	lastUsedAt: union([nul(), EpochMs]),
	/** How many times the link has been used (visits, connections, sign-ins); `0` while never used. */
	uses: int({ min: 0 }),
	/**
	 * A NetBird setup key row's key id — a plain id, never the key's plain text (that leaves its mint alone). Absent
	 * on every other row (and on this kind's older rows, written before the field existed).
	 */
	netbirdKey: opt(str({ max: 200 })),
	/**
	 * A Headscale join key row's key id (a plain id, never the key's plain text). Absent on every other row (and on
	 * this kind's older rows, written before the field existed).
	 */
	headscaleKey: opt(str({ max: 200 })),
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

/** One line of the tailcat bridge's access log, kept with the time it arrived and its kind. */
export const BridgeLogEntry = obj({
	at: int(),
	kind: oneOf("peer", "conn", "other"),
	/** The line without its `[peer]`/`[conn]` tag (the whole line for an unlabelled one). */
	text: str({ max: 600 }),
});
export type BridgeLogEntryData = Static<typeof BridgeLogEntry>;

/**
 * The tailcat bridge: this Pi's own port shared behind one tailcat address — no account, no public door. The
 * address is a secret capability, alive only while this run is: it dies with the process and with its time.
 */
export const BridgeState = obj({
	/** Whether a bridge is running now. */
	on: bool(),
	/** The bridge's owner-given name (the ledger's `intendedFor`); `""` with none. */
	intendedFor: str({ max: 300 }),
	/** The tailcat address (`tc…`); `""` with none. Never kept in the ledger: it is the capability itself. */
	address: str(),
	/** When the bridge closes of itself (epoch ms); `null` with none. */
	expiresAt: union([nul(), int()]),
	/** What the guest runs: `tailcat forward --open-browser <address> 0:<port>`; `""` with none. */
	command: str(),
	/** The address as a QR code: terminal block characters, and SVG markup. */
	qr: str(),
	svg: str(),
	/** The tailcat access log, newest last: timestamped lines tagged `peer`, `conn` or `other` (node key/path). */
	log: arr(BridgeLogEntry, { max: 30 }),
	/** Why the bridge is not up, or why it stopped before its time; `null` when all is well. */
	error: union([nul(), str()]),
});
export type BridgeStateData = Static<typeof BridgeState>;

/** One live per-link route of the OpenTunnel door: a link on an address of its own under the tunnel. */
export const TunnelLink = obj({
	link: LinkId,
	purpose: LinkPurpose,
	/** The owner's name for who the link is for; `""` when unnamed. */
	intendedFor: str(),
	/** The person the link is bound to, if one was picked; `null` with none. */
	person: union([nul(), PersonId]),
	/** The link's public URL on its own random route. The ledger never keeps it: the route is the link's secret. */
	url: str(),
	/** When it stops working of itself (epoch ms): the door's closing time; `null` with no time. */
	expiresAt: union([nul(), int()]),
});
export type TunnelLinkData = Static<typeof TunnelLink>;

/** One visit in the OpenTunnel access log: a visitor the relay handed to the door, and which route they came in on. */
export const TunnelVisit = obj({
	at: int(),
	event: oneOf("open", "close"),
	/** Who connected, as the relay saw them: an address and port (IPv6 in brackets); `""` on a close with no match. */
	peer: str(),
	/** Whether the route was the door's own address (`label` is then unused), or a link's. */
	door: bool(),
	/** The link's owner-given name (the ledger's `intendedFor`); `""` for a link made unnamed or no longer known. */
	label: str(),
});
export type TunnelVisitData = Static<typeof TunnelVisit>;

/**
 * The OpenTunnel door: this Pi on a public HTTPS address through opentunnel.xyz's blind TLS relay — no Tailscale
 * account, no guest software — driven by this machine's `opentunnel` binary. One stable door address for the
 * duration, plus optional per-link addresses of their own; all close of themselves after the duration, die with
 * Pi Roam's shutdown, and can be revoked one by one. The tunnel's host is public (its certificate is in
 * certificate transparency logs); a route name is not — it is random (64 bits) and the link's secret.
 */
export const TunnelState = obj({
	/** The door is open now (a session whose closing time is in the future). */
	on: bool(),
	/** `off` (closed), `provisioning` (making the tunnel or waiting for its certificate), `on`, or `error`. */
	phase: oneOf("off", "provisioning", "on", "error"),
	/** The tunnel's own public host (`<id>.opentunnel.xyz`); `""` before one exists. */
	hostname: str(),
	/** The public door's address (`https://<16 hex>.<hostname>`); `""` while the door is closed. */
	url: str(),
	/** When the door closes of itself (epoch ms); `null` while closed. */
	expiresAt: union([nul(), int()]),
	/** The door address as a QR code: terminal block characters, and SVG markup; `""` while closed. */
	qr: str(),
	svg: str(),
	/** Per-link addresses alive now, each tied to its own ledger row. */
	links: arr(TunnelLink, { max: 256 }),
	/** The access log, newest last (at most the latest 40 visits). */
	visits: arr(TunnelVisit, { max: 40 }),
	/** Connections open right now, as the tunnel's own status says. */
	connections: int(),
	/** Whether a user-installed `opentunnel` CLI was found (`$OPENTUNNEL_BIN`, the plugin's cache copy, or PATH). */
	installed: bool(),
	/** Why the door is not running, or why it stopped; `null` when all is well. */
	error: union([nul(), str()]),
});
export type TunnelStateData = Static<typeof TunnelState>;

/** The role an OpenTunnel invite gives at this Pi: viewer, participant, editor or admin (Admin reaches private places too). */
export const InviteRole = oneOf("viewer", "participant", "editor", "admin");
export type InviteRole = Static<typeof InviteRole>;

/**
 * Where a link made here opens: the tailnet (`https://<hostname>`, Serve), the OpenTunnel door's own address, or the
 * NetBird door (this Pi's own NetBird address, `https://<NetBird IP>:<port>`).
 */
export const LinkVia = oneOf("tailnet", "opentunnel", "netbird");
export type LinkVia = Static<typeof LinkVia>;

/** A duration: `30m`, `2h`, `8h`, `90d`; at most 90 days (3 months). */
export const Duration = str({ min: 2, max: 9, pattern: "^[1-9][0-9]*[smhd]$" });

/** The access thing: one in Pi, seeded when the kind registers, fixed there. */
export const AccessKind = roamPlugin.thing("access", {
	version: 1,
	seed: { name: "Remote Access", input: {} },
	input: obj({}),
	state: { ...StatusFields, peers: Peers },
	methods: {
		/** Asks `tailscale` again and answers the state. */
		refresh: method(obj({}), Status),
		/**
		 * Which control server this Pi's `tailscale` client is joined to — `tailscale` (Tailscale's own) or `headscale` (a
		 * self-hosted control server) — and its URL, read now from `tailscale debug prefs`. Funnel is Tailscale's hosted
		 * service and is refused on Headscale; Serve's HTTPS needs Headscale 0.30+ with `dns.certificates`.
		 */
		controlServer: method(obj({}), ControlServer),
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
		 * An invite (or any localhost) link rewritten onto a door's address, with its QR code, recorded in the ledger:
		 * `via` picks the door — the tailnet (when left out) or the open NetBird door (OpenTunnel's rewrite is
		 * `tunnelLink`'s); `intendedFor` is the owner's name for who it is for, and `person` binds it to someone
		 * already in this Pi (their name stands in for an empty `intendedFor`).
		 */
		inviteLink: method(
			obj({
				url: str({ min: 1, max: 2000 }),
				intendedFor: opt(str({ min: 1, max: 300 })),
				person: opt(PersonId),
				via: opt(LinkVia),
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
		 * Starts the tailcat bridge for `duration` (`30m`, `2h`, `8h`; at most `90d`) on this Pi's own port: a fresh
		 * ephemeral tailcat address each run, recorded in the ledger (`intendedFor`: who it is for; the address itself
		 * never). It closes of itself after `duration` and dies with Pi Roam's shutdown; a bridge already running is
		 * replaced (its address dies). Answers the bridge's state.
		 */
		bridgeStart: method(obj({ duration: Duration, intendedFor: opt(str({ min: 1, max: 300 })) }), BridgeState),
		/** Stops the tailcat bridge now: its address dies with the process. Answers the bridge's state (off). */
		bridgeStop: method(obj({}), BridgeState),
		/** The OpenTunnel door's state: closed, starting or open (address, QR, closing time), its per-link addresses, its access log, errors. */
		tunnel: method(obj({}), TunnelState),
		/**
		 * Opens the OpenTunnel door for `duration` (`30m`, `2h`, `8h`; at most `90d`): creates the tunnel on first use
		 * (waiting for its certificate), serves this Pi on a fresh random address — recorded in the ledger as a `door`
		 * row for `intendedFor` — and closes of itself after `duration`; it also dies with Pi Roam's shutdown. An
		 * open door is refused: stop it first, or rotate its address. Answers the door's state.
		 */
		tunnelStart: method(obj({ duration: Duration, intendedFor: opt(str({ min: 1, max: 300 })) }), TunnelState),
		/** Closes the OpenTunnel door now: every address of it dies and its ledger rows read `revoked`. */
		tunnelStop: method(obj({}), TunnelState),
		/** Puts the door on a fresh random address: the old address dies (its ledger row `revoked`), a new `door` row opens. */
		tunnelRotate: method(obj({}), TunnelState),
		/**
		 * Extends the open door's time by `duration` (its closing time moves out; the door's address, its links and
		 * the access log keep as they stand, and the ledger rows follow the new closing time). Refused when the door
		 * is not open.
		 */
		tunnelExtend: method(obj({ duration: Duration }), TunnelState),
		/**
		 * A link on its own OpenTunnel address, while the door is open: `url`'s path rewritten onto a fresh random
		 * route, with its QR code, recorded in the ledger as `invite` on the `opentunnel` door (`intendedFor`/`person`
		 * as `inviteLink` names them). The ledger keeps the tunnel's host, never the random route. The link dies with
		 * the door and can be revoked on its own (`tunnelRevoke`).
		 */
		tunnelLink: method(
			obj({
				url: str({ min: 1, max: 2000 }),
				intendedFor: opt(str({ min: 1, max: 300 })),
				person: opt(PersonId),
			}),
			LinkAnswer,
		),
		/** Revokes one per-link OpenTunnel address now: its route dies and its ledger row reads `revoked`. Answers the door's state. */
		tunnelRevoke: method(obj({ link: LinkId }), TunnelState),
		/**
		 * A one-time sign-in link at the open door's own address, for `person` (the owner by default): opening it on a
		 * device signs that browser in as them through the door — the door only shows Pi Roam's signed-out page until a
		 * browser is signed in there. `duration` (`30m`, `2h`, `8h`, at most `90d`; 10 minutes by default) says how long
		 * it lasts; at the door it never outlasts the door. The default is a device link minted through Pi Roam's own
		 * `DeviceLinks` store; another duration is one of the plugin's own longer-lived sign-in links. Recorded in the
		 * ledger — `owner-login` for the owner, `recovery` for another, channel `opentunnel`, origin the tunnel's host
		 * (never its random route) — with its QR code.
		 */
		tunnelSignIn: method(obj({ person: opt(PersonId), duration: opt(Duration) }), LinkAnswer),
		/**
		 * A NEW person's invite: Pi Roam's own one-use invite link to this Pi (`intendedFor`: who it is for, e.g. "Guest" —
		 * its note and the ledger's name; `role`: at this Pi, `participant` by default), put on a fresh random OpenTunnel
		 * route for the door's remaining time (the invite expires when the door closes), with its QR code. Whoever opens
		 * it gives their name, joins with the role and is signed in at that address. Recorded in the ledger as `invite`
		 * on the `opentunnel` door (origin the tunnel's host only, never the route).
		 */
		tunnelInvite: method(obj({ intendedFor: str({ min: 1, max: 300 }), role: opt(InviteRole) }), LinkAnswer),
		/**
		 * A one-time sign-in link for `person` (the owner by default) at the door `via`: the tailnet's address
		 * (`https://<hostname>`), the open OpenTunnel door's own address, or the open NetBird door's own address
		 * (`https://<NetBird IP>:<port>`) — opening it signs that browser in as them there. `duration` (`30m`, `2h`, `8h`,
		 * at most `90d`; 10 minutes by default) says how long it lasts; at the open OpenTunnel door it never outlasts the
		 * door. Without `duration` it is Pi Roam's own device link (through `DeviceLinks`, 10 minutes); another duration
		 * is one of the plugin's own longer-lived sign-in links. Recorded in the ledger bound to that person: `owner-login`
		 * for the owner, `recovery` for another person; channel `opentunnel` at the door (origin the tunnel's host only)
		 * or `netbird` (origin the door's own), else the tailnet's (`funnel` while the funnel is open). With its QR code.
		 */
		signInLink: method(obj({ via: LinkVia, person: opt(PersonId), duration: opt(Duration) }), LinkAnswer),
		/**
		 * A NEW person's invite at the door `via`: Pi Roam's own one-use invite link to this Pi (role at this Pi, note
		 * = `intendedFor`), rewritten onto the chosen address — a fresh random OpenTunnel route (expiring when the door
		 * closes), the tailnet address or the NetBird door's own address (each lasting 7 days) — with its QR code.
		 * Whoever opens it gives their name, joins with the role and is signed in there. Recorded in the ledger as
		 * `invite` on that door (for OpenTunnel: the tunnel's host only, never the route).
		 */
		inviteNewLink: method(
			obj({ via: LinkVia, intendedFor: str({ min: 1, max: 300 }), role: opt(InviteRole) }),
			LinkAnswer,
		),
		/**
		 * Revokes a live link by its ledger row and answers the row as it now stands (`revoked`): an OpenTunnel link
		 * route (its route dies at once), a recovery or owner sign-in link on the tailnet, the funnel or the NetBird door
		 * (the person's unused device link is forgotten), a tailcat bridge row (the bridge stops), or a NetBird setup key
		 * (revoked in NetBird when its configuration is saved; without it, marked revoked here so the row can be cleared;
		 * a device that already joined stays joined until its peer is removed). Not the open door's
		 * own address (rotate or stop it in Ways in), not an owner sign-in link (10 minutes; a new one replaces it), not
		 * a Share invite (revoke it in Share).
		 */
		revokeLink: method(obj({ link: LinkId }), LedgerEntry),
		/**
		 * Takes one row out of the ledger when it is no longer live (`expired`, `replaced` or `revoked`): history the
		 * owner clears. A live row is refused — revoke it, or wait for it to end. Answers null.
		 */
		removeLink: method(obj({ link: LinkId }), nul()),
		/**
		 * Calls the NetBird management API now and answers the fresh NetBird part of the state: `ready` (with the peers
		 * count and this Pi's own peer when found) or `unreachable` with a plain sentence naming the server — never a
		 * thrown fetch error — with the NetBird door's own state beside it: the door opens on this Pi's NetBird address
		 * while it is a peer of its network, and closes when it is not. The Status answer keeps the last known check;
		 * this is the one that goes and looks.
		 */
		netbirdCheck: method(obj({}), NetbirdStatus),
		/**
		 * The NetBird network's peers (their NetBird IPs, their groups, whether connected), when configured — a
		 * friendly plain error when NetBird is not set up.
		 */
		netbirdPeers: method(obj({}), arr(NetbirdPeer, { max: 1000 })),
		/**
		 * One API round trip for the NetBird network: checks the management server now and answers the fresh NetBird
		 * part (with its door state) together with the peers list (empty unless `ready`).
		 */
		netbirdSnapshot: method(obj({}), NetbirdSnapshot),
		/**
		 * Mints a one-off NetBird setup key named `Pi — <intendedFor>` — `days` to live (1 to 365, 7 by default; one day
		 * is NetBird's own floor), one use, no groups — for a device to join the NetBird network with. Recorded in the
		 * ledger: purpose `netbird-key`, channel `netbird`, origin the management URL's host, `netbirdKey` the key's id
		 * — the PLAIN key is answered here this once and kept nowhere.
		 */
		netbirdSetupKey: method(
			obj({ intendedFor: str({ min: 1, max: 300 }), days: opt(int({ min: 1, max: 365 })) }),
			NetbirdKeyAnswer,
		),
		/**
		 * Removes one NetBird peer: its id, or a name that matches exactly one peer (a name matching none or several
		 * is a plain error naming it). A device that already joined stays joined until its peer is removed.
		 */
		netbirdRemovePeer: method(obj({ peer: str({ min: 1, max: 300 }) }), nul()),
		/**
		 * Saves the NetBird management URL and the service-user token (validated; the token lives only in its own
		 * private file — never in an answer, a log or a ledger row) and checks it at once: answers the fresh NetBird part.
		 */
		netbirdConfigure: method(
			obj({ url: str({ min: 1, max: 300 }), token: str({ min: 10, max: 500 }) }),
			NetbirdStatus,
		),
		/** Forgets the NetBird configuration (the token with it); answers the fresh NetBird part (`unset`). */
		netbirdClear: method(obj({}), NetbirdStatus),
		/**
		 * Calls the Headscale API now (0.30 or newer) and answers the fresh Headscale part: `ready` (device count;
		 * whether device approval and HTTPS for Serve are on) or `unreachable` with a plain sentence naming the server —
		 * never a thrown fetch error; `unset` without a saved API key. The API key is never answered.
		 */
		headscaleCheck: method(obj({}), HeadscaleStatus),
		/** The Headscale network's devices (address, user, online, last seen, approved), when configured. */
		headscaleDevices: method(obj({}), arr(HeadscaleDevice, { max: 1000 })),
		/**
		 * One API round trip for the Headscale network: checks the server now and answers the fresh Headscale part
		 * together with the devices list (empty unless `ready`).
		 */
		headscaleSnapshot: method(obj({}), HeadscaleSnapshot),
		/**
		 * Mints a one-off Headscale join key (auth key, preapproved) described `Pi — <intendedFor>`, lasting `days`
		 * (1 to 90, 7 by default) for a device to join the Headscale network with. Recorded in the ledger: purpose
		 * `headscale-key`, channel `headscale`, origin the server URL's origin, `headscaleKey` the key's id — the PLAIN
		 * key and its command are answered here this once and kept nowhere.
		 */
		headscaleJoinKey: method(
			obj({ intendedFor: str({ min: 1, max: 300 }), days: opt(int({ min: 1, max: 90 })) }),
			HeadscaleKeyAnswer,
		),
		/** Removes one Headscale device: its id, or a name that matches exactly one device. */
		headscaleRemoveDevice: method(obj({ device: str({ min: 1, max: 300 }) }), nul()),
		/** Approves (`authorized: true`) or unapproves one Headscale device (by id, or a name matching exactly one). */
		headscaleAuthorizeDevice: method(obj({ device: str({ min: 1, max: 300 }), authorized: bool() }), nul()),
		/**
		 * Saves the Headscale admin API key for this Pi's Headscale server (the URL comes from the `tailscale` client's
		 * own prefs, which must say Headscale). The key lives only in its own private file — never answered, logged or
		 * kept in a ledger row — and is checked at once: answers the fresh Headscale part.
		 */
		headscaleConfigure: method(obj({ token: str({ min: 10, max: 500 }) }), HeadscaleStatus),
		/** Forgets the Headscale API key; answers the fresh Headscale part (`unset`). */
		headscaleClear: method(obj({}), HeadscaleStatus),
	},
	ticks: {
		// No rung: Admin's alone (people and agents alike). A Viewer or guest is given no tick of this kind, so the
		// thing is not theirs to see in a list (`#seesThing` asks for a tick of the kind) nor to read.
		read: {
			label: messages.message("tickRead"),
			gives: [
				"hostname",
				"tailnet",
				"url",
				"serveOn",
				"funnelOn",
				"funnelExpiresAt",
				"peers",
				"publicHost",
				"updatedAt",
				"lastError",
				"controlServer",
				"netbirdCheck",
				"netbirdPeers",
				"headscaleCheck",
				"headscaleDevices",
			],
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
				"tunnel",
				"tunnelStart",
				"tunnelStop",
				"tunnelRotate",
				"tunnelExtend",
				"tunnelLink",
				"tunnelRevoke",
				"tunnelSignIn",
				"tunnelInvite",
				"signInLink",
				"inviteNewLink",
				"revokeLink",
				"removeLink",
				"netbirdSetupKey",
				"netbirdRemovePeer",
				"netbirdConfigure",
				"netbirdClear",
				"netbirdSnapshot",
				"headscaleJoinKey",
				"headscaleRemoveDevice",
				"headscaleAuthorizeDevice",
				"headscaleConfigure",
				"headscaleClear",
				"headscaleSnapshot",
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
 * The owner's recovery remote (`remote.roam.sign-in-recovery`): native sign-in links for an EXISTING person's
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
		listPeople: method(obj({}), arr(PersonRow, { max: 1000 })),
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
