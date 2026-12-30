// The access thing as the session's agents act on it: the tools behind code mode, each resolving the one seeded
// access thing itself (no id to pass) and opening it with the tick its call needs.

import {
	arr,
	bool,
	type Ctx,
	defineFacet,
	type IdOf,
	idOf,
	int,
	nul,
	num,
	obj,
	opt,
	PersonId,
	PI_WORKSPACE,
	type PiRoamPrincipal,
	str,
	ThingsList,
	union,
} from "@earendil-works/pi-roam/v1";
import { chord } from "@earendil-works/pi-roam/v1/worker";
import { answered, defineTool, getThingWith, thingTools } from "@earendil-works/pi-roam/v1/worker/harness";
import {
	ACCESS_KIND,
	AccessKind,
	BridgeState,
	ControlServer,
	Duration,
	HeadscaleDevice,
	HeadscaleStatusFields,
	InviteRole,
	LedgerEntry,
	LinkAnswer,
	LinkId,
	LinkVia,
	NetbirdPeer,
	type NetbirdStatusData,
	NetbirdStatusFields,
	type StatusData,
	TunnelState,
	WhoRow,
} from "./contract.ts";

/** The one seeded access thing's id, as Pi's list of the kind names it. */
async function seededThing(ctx: Ctx<PiRoamPrincipal>): Promise<IdOf<typeof AccessKind>> {
	const things = await ctx.get(ThingsList, { workspace: PI_WORKSPACE, kind: ACCESS_KIND, from: "" });
	// The list is sent only while followed: one look, then let go.
	const listed = await things.list.watch(ctx);
	const row = listed.value.rows.find((candidate) => !candidate.hidden);
	await listed.stop();
	const id = row === undefined ? undefined : idOf(AccessKind, row);
	if (id === undefined) throw new Error("The Remote access thing is not in Pi (yet)");
	return id;
}

/** The NetBird part of a status answer, as a tool answers it (never absent: unset is a state too). */
function netbirdOut(status: StatusData): NetbirdStatusData {
	return (
		status.netbird ?? {
			state: "unset",
			url: "",
			error: "",
			peers: 0,
			self: null,
			door: { open: false, origin: "", error: "", visits: [] },
		}
	);
}

/** The status, as a tool answers it: the peers as the lines a person reads, and NetBird's last known check. */
function statusOut(status: StatusData) {
	return {
		url: status.url,
		hostname: status.hostname,
		tailnet: status.tailnet,
		serveOn: status.serveOn,
		funnelOn: status.funnelOn,
		funnelExpiresAt: status.funnelExpiresAt,
		publicHost: status.publicHost,
		peers: status.peers.map((peer) => {
			const path = peer.online
				? peer.direct
					? "direct WireGuard"
					: peer.relay === ""
						? "relay"
						: `DERP relay ${peer.relay}`
				: "offline";
			return `${peer.name} (${peer.os || "unknown OS"}, ${path})`;
		}),
		netbird: netbirdOut(status),
		...(status.control === undefined ? {} : { control: status.control }),
		lastError: status.lastError,
	};
}

const STATUS_OUT = obj({
	url: str(),
	hostname: str(),
	tailnet: str(),
	serveOn: bool(),
	funnelOn: bool(),
	funnelExpiresAt: union([nul(), int()]),
	publicHost: str(),
	peers: arr(str()),
	netbird: obj(NetbirdStatusFields),
	/** The control server the `tailscale` client is joined to (`tailscale` or `headscale`) and its URL. */
	control: opt(ControlServer),
	lastError: union([nul(), str()]),
});

/** The Headscale tool's answer: the state part, the devices themselves under `list`, and a minted join key when one was made. */
const HEADSCALE_OUT = obj({
	...HeadscaleStatusFields,
	/** The devices themselves, when Headscale is configured and reachable. */
	list: arr(HeadscaleDevice, { max: 1000 }),
	/** A minted join key's plain text and its command — this answer alone, never kept anywhere. */
	key: opt(str()),
	command: opt(str()),
	/** The minted key's description (`Pi — <who>`), its ledger row, and when it dies. */
	label: opt(str()),
	link: opt(LinkId),
	expiresAt: opt(int()),
});

/** The NetBird tool's answer: the state part, the peers themselves under `list`, and a minted key when one was made. */
const NETBIRD_OUT = obj({
	...NetbirdStatusFields,
	/** The peers themselves, when NetBird is configured and reachable. */
	list: arr(NetbirdPeer, { max: 1000 }),
	/** A minted setup key's plain text — this answer alone, never kept anywhere. */
	key: opt(str()),
	/** The minted key's name (`Pi — <who>`), and its ledger row, when one was made. */
	label: opt(str()),
	link: opt(LinkId),
	expiresAt: opt(int()),
});

export default defineFacet((_host, self) => {
	thingTools(self, AccessKind, {
		description:
			"This Pi's ways in: its MagicDNS address, Serve (tailnet), Funnel (public, self-expiring), the tailcat " +
			"bridge (one person, ephemeral address), the OpenTunnel door (public HTTPS via opentunnel.xyz, no Tailscale " +
			"needed, with per-link addresses), its NetBird network (self-hosted WireGuard, with one-off setup keys), " +
			"the tailnet's peers with their path kinds, a self-hosted Headscale network (devices, join keys, approval), " +
			"login or invite links with scannable QR codes, who's who, and the link ledger (who each link was made for, " +
			"and the door it was made to travel).",
		tools: () => [
			status(),
			serve(),
			funnel(),
			loginLink(),
			inviteLink(),
			ledger(),
			relabel(),
			who(),
			aliasPerson(),
			bridge(),
			openTunnel(),
			openTunnelLink(),
			openTunnelRevoke(),
			openTunnelSignIn(),
			openTunnelInvite(),
			signInLink(),
			inviteNew(),
			revokeLink(),
			removeLink(),
			netbird(),
			headscale(),
		],
	});
});

/** remote__roam__access__status: asks tailscale again and answers the state. */
function status() {
	return defineTool({
		name: "status",
		description:
			"Reads this Pi's remote access: asks `tailscale status` again, and answers the MagicDNS URL, whether Serve " +
			"and Funnel are on, when the funnel closes, the tailnet's peers with their path kinds, and which control " +
			"server the client is joined to (`control`: Tailscale or a self-hosted Headscale). Answers `{ ...status }`.",
		parameters: obj({}),
		structuredOutputSchema: STATUS_OUT,
		execute: async (_args, _api, context) =>
			answered(
				await chord(async (ctx) => {
					const thing = await seededThing(ctx);
					const ref = await getThingWith(AccessKind, thing, "control", ctx);
					return statusOut(await ref.refresh({}, ctx));
				}, context),
			),
	});
}

/** remote__roam__access__serve: serves Pi Roam on the tailnet, or stops. */
function serve() {
	return defineTool({
		name: "serve",
		description:
			"Serves Pi Roam on this machine's Tailscale MagicDNS HTTPS address (within the tailnet only), or stops " +
			"serving. `on` true (default): `tailscale serve --bg <port>`; false: `tailscale serve reset`, which also " +
			"ends the funnel. Answers `{ ...status }`.",
		parameters: obj({ on: opt(bool()) }),
		structuredOutputSchema: STATUS_OUT,
		execute: async ({ on }, _api, context) =>
			answered(
				await chord(async (ctx) => {
					const thing = await seededThing(ctx);
					const ref = await getThingWith(AccessKind, thing, "control", ctx);
					return statusOut(await (on === false ? ref.serveStop!({}, ctx) : ref.serveStart!({}, ctx)));
				}, context),
			),
	});
}

/** remote__roam__access__funnel: the guest funnel, with its dead-man's switch. */
function funnel() {
	return defineTool({
		name: "funnel",
		description:
			"Opens this Pi to the whole internet (outside the tailnet too) with `tailscale funnel --bg <port>`, closing " +
			"of itself after `duration` (e.g. `15m`, `2h`, `8h`, `1d`, `7d`, `90d`; default `1h`, at most `90d`); `on: false` closes it now. A " +
			"timer and Pi Roam's shutdown both close it, so the port is never left public by accident. Funnel is " +
			"Tailscale's hosted service: refused when the Pi's client is joined to Headscale. Answers `{ ...status }`.",
		parameters: obj({ on: opt(bool()), duration: opt(Duration) }),
		structuredOutputSchema: STATUS_OUT,
		execute: async ({ on, duration }, _api, context) =>
			answered(
				await chord(async (ctx) => {
					const thing = await seededThing(ctx);
					const ref = await getThingWith(AccessKind, thing, "control", ctx);
					return statusOut(
						on === false
							? await ref.funnelStop!({}, ctx)
							: await ref.funnelStart!({ duration: duration ?? "1h" }, ctx),
					);
				}, context),
			),
	});
}

/** remote__roam__access__loginLink: a fresh owner link at the tailnet address, with its QR code. */
function loginLink() {
	return defineTool({
		name: "login-link",
		description:
			"Makes a fresh owner sign-in link at this Pi's tailnet address (`https://<hostname>`), and answers it with " +
			"a scannable QR code (`qr`, terminal blocks; `svg`, markup). The link works once, for 10 minutes, and " +
			"replaces the owner's previous unused one. (For the OpenTunnel door's address, or another person, use " +
			"`signin-link`.) Answers `{ url, hostname, qr, svg }`.",
		parameters: obj({}),
		structuredOutputSchema: LinkAnswer,
		execute: async (_args, _api, context) =>
			answered(
				await chord(async (ctx) => {
					const thing = await seededThing(ctx);
					const ref = await getThingWith(AccessKind, thing, "control", ctx);
					return await ref.loginLink!({}, ctx);
				}, context),
			),
	});
}

/** remote__roam__access__inviteLink: an invite (or any localhost) link at the tailnet address, with its QR code. */
function inviteLink() {
	return defineTool({
		name: "invite-link",
		description:
			"Rewrites a multiplayer invite link (or any link made for `http://localhost:3000` or `127.0.0.1`) to this " +
			"Pi's `https://<hostname>.ts.net` address, keeping its path and hash, and answers it with a scannable QR " +
			'code. Records it in the link ledger: `intendedFor` is who it is for (a name, e.g. "Real Name (Member)"; left ' +
			"out, it is kept as an unnamed link) and `person` binds it to someone already in this Pi (their name stands " +
			"in for an empty `intendedFor`). Answers `{ url, hostname, qr, svg }`.",
		parameters: obj({
			url: str({ min: 1, max: 2000 }),
			intendedFor: opt(str({ min: 1, max: 300 })),
			person: opt(PersonId),
		}),
		structuredOutputSchema: LinkAnswer,
		execute: async ({ url, intendedFor, person }, _api, context) =>
			answered(
				await chord(async (ctx) => {
					const thing = await seededThing(ctx);
					const ref = await getThingWith(AccessKind, thing, "control", ctx);
					return await ref.inviteLink!(
						{
							url,
							...(intendedFor === undefined ? {} : { intendedFor }),
							...(person === undefined ? {} : { person }),
						},
						ctx,
					);
				}, context),
			),
	});
}

/** remote__roam__access__ledger: the link ledger, newest first. */
function ledger() {
	return defineTool({
		name: "ledger",
		description:
			"Lists the link ledger, newest first: every login, invite or recovery link and QR made here — its purpose, " +
			'who it was made for (`intendedFor`, the owner\'s name for them; `""` when unnamed, and the `person` it is ' +
			"bound to), the door it was made to travel (`channel`: tailnet, funnel, bridge or opentunnel), the origin " +
			"it opens at (for an OpenTunnel link, the tunnel's own host — never its random route), when it was made " +
			"(`madeAt`), when it stops working of itself (`expiresAt`), and where it stands (`state`: live, expired, " +
			"replaced by a newer link of its kind, or revoked). Answers the entries as a list.",
		parameters: obj({}),
		structuredOutputSchema: arr(LedgerEntry),
		execute: async (_args, _api, context) =>
			answered(
				await chord(async (ctx) => {
					const thing = await seededThing(ctx);
					const ref = await getThingWith(AccessKind, thing, "control", ctx);
					return await ref.ledger!({}, ctx);
				}, context),
			),
	});
}

/** remote__roam__access__relabel-link: puts the owner's words for who a link is for on a ledger row. */
function relabel() {
	return defineTool({
		name: "relabel-link",
		description:
			"Puts the owner's words for who a link is for on one ledger row (`link` from `ledger`): the claim is the " +
			'owner\'s to change as they learn who they were speaking to (e.g. a link made for "Member" becomes ' +
			'"Real Name (Member)"; `""` sets it back to unnamed). The person the link is bound to never changes. Answers ' +
			"the row as it now stands.",
		parameters: obj({ link: LinkId, intendedFor: str({ max: 300 }) }),
		structuredOutputSchema: LedgerEntry,
		execute: async ({ link, intendedFor }, _api, context) =>
			answered(
				await chord(async (ctx) => {
					const thing = await seededThing(ctx);
					const ref = await getThingWith(AccessKind, thing, "control", ctx);
					return await ref.relabel!({ link, intendedFor }, ctx);
				}, context),
			),
	});
}

/** remote__roam__access__who: Who's who — the people here and the owner's words for who they really are. */
function who() {
	return defineTool({
		name: "who",
		description:
			"Lists Who's who: every person of this Pi with their own `name` and the owner's `alias` for who they " +
			'really are ("Member" → "Real Name"; `""` while none), by name.',
		parameters: obj({}),
		structuredOutputSchema: arr(WhoRow),
		execute: async (_args, _api, context) =>
			answered(
				await chord(async (ctx) => {
					const thing = await seededThing(ctx);
					const ref = await getThingWith(AccessKind, thing, "control", ctx);
					return await ref.who!({}, ctx);
				}, context),
			),
	});
}

/** remote__roam__access__alias-person: puts the owner's words for who a person really is. */
function aliasPerson() {
	return defineTool({
		name: "alias-person",
		description:
			'Puts the owner\'s words for who `person` really is: "Member is Real Name". Sets `alias` (`""` clears it). ' +
			"The person's own name in Pi never changes. Answers the row: `{ person, name, alias }`.",
		parameters: obj({ person: PersonId, alias: str({ max: 200 }) }),
		structuredOutputSchema: WhoRow,
		execute: async ({ person, alias }, _api, context) =>
			answered(
				await chord(async (ctx) => {
					const thing = await seededThing(ctx);
					const ref = await getThingWith(AccessKind, thing, "control", ctx);
					return await ref.aliasPerson!({ person, alias }, ctx);
				}, context),
			),
	});
}

/** remote__roam__access__tailcat-bridge: the tailcat bridge — this Pi's port behind one ephemeral address. */
function bridge() {
	return defineTool({
		name: "tailcat-bridge",
		description:
			"The tailcat bridge: this Pi's own port shared behind one tailcat address — no account, no public door (an " +
			"encrypted, hole-punched path for one person; nothing is publicly exposed). `on: true` starts it for " +
			"`duration` (e.g. `15m`, `2h`, `8h`, `1d`, `7d`, `90d`; default `1h`, at most `90d`) — a fresh ephemeral address each run, closing of itself and " +
			"dying with Pi Roam's shutdown, recorded in the ledger (`intendedFor`: who it is for). `on: false` stops it " +
			"now. Without `on`: reads its state. Answers the state: `{ on, address, expiresAt, command, qr, svg, log, " +
			"error }` — `command` is what the guest runs (`tailcat forward --open-browser <address> 0:<port>`).",
		parameters: obj({ on: opt(bool()), duration: opt(Duration), intendedFor: opt(str({ min: 1, max: 300 })) }),
		structuredOutputSchema: BridgeState,
		execute: async ({ on, duration, intendedFor }, _api, context) =>
			answered(
				await chord(async (ctx) => {
					const thing = await seededThing(ctx);
					const ref = await getThingWith(AccessKind, thing, "control", ctx);
					if (on === false) return await ref.bridgeStop!({}, ctx);
					if (on === true) {
						return await ref.bridgeStart!(
							{ duration: duration ?? "1h", ...(intendedFor === undefined ? {} : { intendedFor }) },
							ctx,
						);
					}
					return await ref.bridge!({}, ctx);
				}, context),
			),
	});
}

/** remote__roam__access__opentunnel: the OpenTunnel door — state, start, stop, rotate, download the binary. */
function openTunnel() {
	return defineTool({
		name: "opentunnel",
		description:
			"The OpenTunnel door: this Pi on a public HTTPS address through opentunnel.xyz's blind TLS relay — no " +
			"Tailscale needed, no guest software; anyone with the URL reaches Pi Roam's sign-in. Without options: reads " +
			"its state (`on`, `phase`: off/provisioning/on/error, `hostname`, `url`, `expiresAt`, `qr`, `svg`, `links` " +
			"each with its own address, `visits` the access log, `connections`, `installed`, `error`). `on: true` opens " +
			"it for `duration` (e.g. `15m`, `2h`, `8h`, `1d`, `7d`, `90d`; default `1h`, at most `90d`) on a fresh random door address (until its time, dead " +
			"with Pi Roam's shutdown; recorded in the ledger as a `door` row, `intendedFor`: who it is for). `on: false` " +
			"closes it now (every address dies, its links revoked). `rotate: true` puts the door on a fresh address (the " +
			"old one dies, its ledger row revoked). `extend: true` adds `duration` to the open door's remaining time " +
			"(its address and links keep; the closing time moves out, at most 90 days ahead; the ledger rows follow). " +
			"`install: true` downloads the checksum-verified `opentunnel` " +
			"binary into this plugin's cache when it is missing.",
		parameters: obj({
			on: opt(bool()),
			rotate: opt(bool()),
			extend: opt(bool()),
			install: opt(bool()),
			duration: opt(Duration),
			intendedFor: opt(str({ min: 1, max: 300 })),
		}),
		structuredOutputSchema: TunnelState,
		execute: async ({ on, rotate, extend, install, duration, intendedFor }, _api, context) =>
			answered(
				await chord(async (ctx) => {
					const thing = await seededThing(ctx);
					const ref = await getThingWith(AccessKind, thing, "control", ctx);
					if (install === true) return await ref.tunnelInstall!({}, ctx);
					if (rotate === true) return await ref.tunnelRotate!({}, ctx);
					if (extend === true) return await ref.tunnelExtend!({ duration: duration ?? "1h" }, ctx);
					if (on === false) return await ref.tunnelStop!({}, ctx);
					if (on === true) {
						return await ref.tunnelStart!(
							{ duration: duration ?? "1h", ...(intendedFor === undefined ? {} : { intendedFor }) },
							ctx,
						);
					}
					return await ref.tunnel!({}, ctx);
				}, context),
			),
	});
}

/** remote__roam__access__opentunnel-link: a link on its own OpenTunnel address, with its QR code. */
function openTunnelLink() {
	return defineTool({
		name: "opentunnel-link",
		description:
			"Puts a link on its own OpenTunnel address, while the door is open: the link's path rewritten onto a fresh " +
			"random route (`https://<route>.<hostname>/…`), answered with a scannable QR code (`qr`, `svg`), and " +
			"recorded in the ledger as `invite` on the `opentunnel` door: `intendedFor` is who it is for and `person` " +
			"binds it to someone already in this Pi (their name stands in for an empty `intendedFor`). The ledger keeps " +
			"the tunnel's host, never the random route. The link dies with the door and can be revoked on its own " +
			"(`opentunnel-revoke`). Answers `{ url, hostname, qr, svg }`.",
		parameters: obj({
			url: str({ min: 1, max: 2000 }),
			intendedFor: opt(str({ min: 1, max: 300 })),
			person: opt(PersonId),
		}),
		structuredOutputSchema: LinkAnswer,
		execute: async ({ url, intendedFor, person }, _api, context) =>
			answered(
				await chord(async (ctx) => {
					const thing = await seededThing(ctx);
					const ref = await getThingWith(AccessKind, thing, "control", ctx);
					return await ref.tunnelLink!(
						{
							url,
							...(intendedFor === undefined ? {} : { intendedFor }),
							...(person === undefined ? {} : { person }),
						},
						ctx,
					);
				}, context),
			),
	});
}

/** remote__roam__access__opentunnel-revoke: revokes one per-link OpenTunnel address now. */
function openTunnelRevoke() {
	return defineTool({
		name: "opentunnel-revoke",
		description:
			"Revokes one per-link OpenTunnel address now (`link` from the ledger): its route stops working at once and " +
			"its ledger row reads `revoked`. Not for the door's own address (rotate the door or stop OpenTunnel " +
			"instead). Answers the door's state (`{ ...tunnel }`).",
		parameters: obj({ link: LinkId }),
		structuredOutputSchema: TunnelState,
		execute: async ({ link }, _api, context) =>
			answered(
				await chord(async (ctx) => {
					const thing = await seededThing(ctx);
					const ref = await getThingWith(AccessKind, thing, "control", ctx);
					return await ref.tunnelRevoke!({ link }, ctx);
				}, context),
			),
	});
}

/** remote__roam__access__opentunnel-signin: a one-time sign-in link at the open OpenTunnel door's address. */
function openTunnelSignIn() {
	return defineTool({
		name: "opentunnel-signin",
		description:
			"A one-time sign-in link at the open OpenTunnel door's own address, for `person` (the owner by " +
			"default), lasting `duration` (10 minutes by default; e.g. `15m`, `2h`, `1d`, `30d`, `90d`, at most `90d`; " +
			"never past " +
			"the door's closing time): the door only shows Pi Roam's signed-out page until a browser is signed in " +
			"there — opening this link on a device signs that browser in as them through the door. Minted through " +
			"Pi Roam's own device links (10 minutes) or the plugin's own longer-lived links, recorded in the ledger — " +
			"`owner-login` for the owner, `recovery` for another person, channel `opentunnel`, origin the tunnel's " +
			"host (never its random route) — and answered with a scannable QR code. Answers `{ url, hostname, qr, svg }`.",
		parameters: obj({ person: opt(PersonId), duration: opt(Duration) }),
		structuredOutputSchema: LinkAnswer,
		execute: async ({ person, duration }, _api, context) =>
			answered(
				await chord(async (ctx) => {
					const thing = await seededThing(ctx);
					const ref = await getThingWith(AccessKind, thing, "control", ctx);
					return await ref.tunnelSignIn!(
						{
							...(person === undefined ? {} : { person }),
							...(duration === undefined ? {} : { duration }),
						},
						ctx,
					);
				}, context),
			),
	});
}

/** remote__roam__access__opentunnel-invite: a NEW person's one-use invite on its own OpenTunnel route. */
function openTunnelInvite() {
	return defineTool({
		name: "opentunnel-invite",
		description:
			"Invites a NEW person (not in this Pi yet) through the open OpenTunnel door: Pi Roam's own one-use invite " +
			"link to this Pi, with `role` at this Pi (`viewer`, `participant` default, `editor` or `admin` — admin " +
			'reaches private places too), made for `intendedFor` (who it is for, e.g. "Guest": the invite\'s note and ' +
			"the ledger's name), put on a fresh random OpenTunnel route and expiring when the door closes. Whoever opens " +
			"it gives their name, joins with the role and is signed in at that address. Recorded in the ledger as " +
			"`invite` on the `opentunnel` door (origin the tunnel's host only, never the route). Answers " +
			"`{ url, hostname, qr, svg }`.",
		parameters: obj({ intendedFor: str({ min: 1, max: 300 }), role: opt(InviteRole) }),
		structuredOutputSchema: LinkAnswer,
		execute: async ({ intendedFor, role }, _api, context) =>
			answered(
				await chord(async (ctx) => {
					const thing = await seededThing(ctx);
					const ref = await getThingWith(AccessKind, thing, "control", ctx);
					return await ref.tunnelInvite!({ intendedFor, ...(role === undefined ? {} : { role }) }, ctx);
				}, context),
			),
	});
}

/** remote__roam__access__signin-link: a one-time sign-in link at the tailnet or the open OpenTunnel door. */
function signInLink() {
	return defineTool({
		name: "signin-link",
		description:
			"Makes a one-time sign-in link at the door `via`: `tailnet` (this Pi's `https://<hostname>` " +
			"address), `opentunnel` (the open OpenTunnel door's own address) or `netbird` (the open NetBird door's " +
			"own address), for `person` (the owner by default), lasting `duration` (10 minutes by default; e.g. `15m`, " +
			"`2h`, `1d`, `30d`, `90d`, at most `90d`; " +
			"10 minutes by default, and at the open OpenTunnel door never past the door's closing time). Opening it " +
			"on a device signs that browser in as them there. Recorded in the ledger — `owner-login` for the owner, " +
			"`recovery` for another person, on that door's channel (for OpenTunnel the tunnel's host only, never its " +
			"route). Answers `{ url, hostname, qr, svg }`.",
		parameters: obj({ via: LinkVia, person: opt(PersonId), duration: opt(Duration) }),
		structuredOutputSchema: LinkAnswer,
		execute: async ({ via, person, duration }, _api, context) =>
			answered(
				await chord(async (ctx) => {
					const thing = await seededThing(ctx);
					const ref = await getThingWith(AccessKind, thing, "control", ctx);
					return await ref.signInLink!(
						{
							via,
							...(person === undefined ? {} : { person }),
							...(duration === undefined ? {} : { duration }),
						},
						ctx,
					);
				}, context),
			),
	});
}

/** remote__roam__access__invite-new: a NEW person's invite at the tailnet or the open OpenTunnel door. */
function inviteNew() {
	return defineTool({
		name: "invite-new",
		description:
			"Invites a NEW person at the door `via` (`tailnet` or `opentunnel`): Pi Roam's own one-use invite link to " +
			"this Pi — `role` at this Pi (`viewer`, `participant` default, `editor` or `admin`; Admin reaches private " +
			"places too) — made for `intendedFor` (who it is for, e.g. \"Guest\": the invite's note and the ledger's " +
			"name). On OpenTunnel it goes on a fresh random door route and expires when the door closes; on the tailnet " +
			"it opens at `https://<hostname>` and lasts 7 days. Whoever opens it gives their name, joins with the role " +
			"and is signed in there. Recorded in the ledger as `invite` on that door (for OpenTunnel the tunnel's host " +
			"only, never the route). Answers `{ url, hostname, qr, svg }`.",
		parameters: obj({ via: LinkVia, intendedFor: str({ min: 1, max: 300 }), role: opt(InviteRole) }),
		structuredOutputSchema: LinkAnswer,
		execute: async ({ via, intendedFor, role }, _api, context) =>
			answered(
				await chord(async (ctx) => {
					const thing = await seededThing(ctx);
					const ref = await getThingWith(AccessKind, thing, "control", ctx);
					return await ref.inviteNewLink!({ via, intendedFor, ...(role === undefined ? {} : { role }) }, ctx);
				}, context),
			),
	});
}

/** remote__roam__access__revoke-link: revokes a live link by its ledger row. */
function revokeLink() {
	return defineTool({
		name: "revoke-link",
		description:
			"Revokes a live link by its ledger row (`link` from `ledger`): an OpenTunnel link route (its route dies at " +
			"once), a tailnet/funnel recovery sign-in link (the person's unused device link is forgotten), a tailcat " +
			"bridge row (the bridge stops), or a NetBird setup key (revoked in NetBird when its configuration is saved, " +
			"otherwise marked revoked here so the row can be cleared); a sign-in link for the owner included. Answers " +
			"the row as it now stands (`revoked`). Not the open door's own address (rotate or stop the door with " +
			"`opentunnel`) and not a Share invite (revoke it in Share).",
		parameters: obj({ link: LinkId }),
		structuredOutputSchema: LedgerEntry,
		execute: async ({ link }, _api, context) =>
			answered(
				await chord(async (ctx) => {
					const thing = await seededThing(ctx);
					const ref = await getThingWith(AccessKind, thing, "control", ctx);
					return await ref.revokeLink!({ link }, ctx);
				}, context),
			),
	});
}

/** remote__roam__access__netbird: the NetBird network — its state and peers, configure or clear, setup keys. */
function netbird() {
	return defineTool({
		name: "netbird",
		description:
			"This Pi's NetBird network (self-hosted WireGuard). Without options: checks the management server now " +
			"and answers the state (`state`: `unset`, `unchecked`, `unreachable` or `ready`; `url` the management " +
			"server; `error` a plain sentence when the last check failed; `peers` the count; `self` this machine's own " +
			"peer when found; `door` the NetBird door: `open` while this Pi answers on its own NetBird address at " +
			"`origin` (`https://<NetBird IP>:<port>` — the address people reach this Pi on over the mesh), `error` a plain " +
			"sentence when the door could not open) with the peers themselves under `list` when configured. " +
			"`configure: {url, token}` saves " +
			"the management URL and the service-user token (the token is never answered, logged or kept beyond its own " +
			"private file) and checks it at once. `clear: true` forgets the configuration. `setup-key: true` mints a " +
			"one-off setup key for `for` (who it is for, e.g. Guest) lasting `days` (1 to 365, 7 by default — one day " +
			"is NetBird's own floor): the answer carries the PLAIN key once, under `key` with its `label`, its ledger " +
			"row `link` and its `expiresAt` — hand it to the joining device's `netbird up --setup-key <key>`; it is " +
			"kept nowhere after. `remove-peer` takes a peer's id or a name that matches exactly one peer. Answers " +
			"`{ state, url, error, peers, self, door, list }`.",
		parameters: obj({
			configure: opt(obj({ url: str({ min: 1, max: 300 }), token: str({ min: 10, max: 500 }) })),
			clear: opt(bool()),
			"setup-key": opt(bool()),
			for: opt(str()),
			days: opt(num()),
			"remove-peer": opt(str({ min: 1, max: 300 })),
		}),
		structuredOutputSchema: NETBIRD_OUT,
		execute: async (
			{ configure, clear, "setup-key": setupKey, for: forWho, days, "remove-peer": removePeer },
			_api,
			context,
		) =>
			answered(
				await chord(async (ctx) => {
					const thing = await seededThing(ctx);
					const ref = await getThingWith(AccessKind, thing, "control", ctx);
					// The tool's read: the fresh state part, and the peers themselves when one is configured.
					const read = async () => {
						const part = await ref.netbirdCheck!({}, ctx);
						const list = part.state === "ready" ? await ref.netbirdPeers!({}, ctx) : [];
						return { ...part, list };
					};
					if (clear === true) return { ...(await ref.netbirdClear!({}, ctx)), list: [] };
					if (configure !== undefined) {
						const part = await ref.netbirdConfigure!(configure, ctx);
						const list = part.state === "ready" ? await ref.netbirdPeers!({}, ctx) : [];
						return { ...part, list };
					}
					if (setupKey === true) {
						const named = (forWho ?? "").trim();
						if (named === "") throw new Error("Say who the setup key is for: use `for` (e.g. Guest).");
						// 1 to 365 days, 7 by default — one day is NetBird's own floor.
						const lived = Math.min(365, Math.max(1, Math.round(days ?? 7)));
						const minted = await ref.netbirdSetupKey!({ intendedFor: named, days: lived }, ctx);
						return {
							...(await read()),
							key: minted.key,
							label: minted.label,
							link: minted.link,
							expiresAt: minted.expiresAt,
						};
					}
					if (removePeer !== undefined) {
						await ref.netbirdRemovePeer!({ peer: removePeer }, ctx);
						return await read();
					}
					return await read();
				}, context),
			),
	});
}

/** remote__roam__access__headscale: the self-hosted Headscale control server (0.30 or newer). */
function headscale() {
	return defineTool({
		name: "headscale",
		description:
			"This Pi's Headscale network (a self-hosted control server, Headscale 0.30 or newer) when the Pi's " +
			"`tailscale` client is joined to one. Without options: checks the Headscale API now and answers the state " +
			"(`state`: `unset`, `unreachable` or `ready`; `url` the server; `error` a plain sentence when the last check " +
			"failed; `devices` the count; `approvalOn`: device approval is on; `httpsEnabled`: Headscale has " +
			"certificates for Serve) with the devices themselves under `list` when configured. `configure: {token}` " +
			"saves the admin API key (the URL comes from the Pi's tailscale client; the key is never answered, logged " +
			"or kept beyond its own private file) and checks it at once — make the key on the server with " +
			"`headscale api keys create --user <you>`. `clear: true` forgets it. `join-key: true` mints a one-off, " +
			"preapproved auth key described `Pi — <who>` for `for` lasting `days` (1 to 90, 7 by default): the answer " +
			"carries the PLAIN key once, under `key`, with its `command` (`tailscale up --login-server <url> --authkey " +
			"<key>`), `label`, ledger row `link` and `expiresAt` — it is kept nowhere after. `remove-device` takes a " +
			"device's id or a name that matches exactly one device; `authorize: {device, authorized}` approves or " +
			"unapproves one. Answers `{ state, url, error, devices, approvalOn, httpsEnabled, list }`.",
		parameters: obj({
			configure: opt(obj({ token: str({ min: 10, max: 500 }) })),
			clear: opt(bool()),
			"join-key": opt(bool()),
			for: opt(str()),
			days: opt(num()),
			"remove-device": opt(str({ min: 1, max: 300 })),
			authorize: opt(obj({ device: str({ min: 1, max: 300 }), authorized: bool() })),
		}),
		structuredOutputSchema: HEADSCALE_OUT,
		execute: async (
			{ configure, clear, "join-key": joinKey, for: forWho, days, "remove-device": removeDevice, authorize },
			_api,
			context,
		) =>
			answered(
				await chord(async (ctx) => {
					const thing = await seededThing(ctx);
					const ref = await getThingWith(AccessKind, thing, "control", ctx);
					const read = async () => {
						const part = await ref.headscaleCheck!({}, ctx);
						const list = part.state === "ready" ? await ref.headscaleDevices!({}, ctx) : [];
						return { ...part, list };
					};
					if (clear === true) return { ...(await ref.headscaleClear!({}, ctx)), list: [] };
					if (configure !== undefined) {
						const part = await ref.headscaleConfigure!(configure, ctx);
						const list = part.state === "ready" ? await ref.headscaleDevices!({}, ctx) : [];
						return { ...part, list };
					}
					if (joinKey === true) {
						const named = (forWho ?? "").trim();
						if (named === "") throw new Error("Say who the join key is for: use `for` (e.g. Guest).");
						// 1 to 90 days, 7 by default — Headscale's own range.
						const lived = Math.min(90, Math.max(1, Math.round(days ?? 7)));
						const minted = await ref.headscaleJoinKey!({ intendedFor: named, days: lived }, ctx);
						return {
							...(await read()),
							key: minted.key,
							command: minted.command,
							label: minted.label,
							link: minted.link,
							expiresAt: minted.expiresAt,
						};
					}
					if (removeDevice !== undefined) {
						await ref.headscaleRemoveDevice!({ device: removeDevice }, ctx);
						return await read();
					}
					if (authorize !== undefined) {
						await ref.headscaleAuthorizeDevice!(authorize, ctx);
						return await read();
					}
					return await read();
				}, context),
			),
	});
}

/** remote__roam__access__remove-link: takes a non-live ledger row out of the ledger (clears history). */
function removeLink() {
	return defineTool({
		name: "remove-link",
		description:
			"Takes one row out of the ledger (`link` from `ledger`) when it is no longer live — `expired`, `replaced` " +
			"or `revoked` — so old links do not pile up. A live row is refused: revoke it first (`revoke-link`). " +
			"Answers null.",
		parameters: obj({ link: LinkId }),
		structuredOutputSchema: nul(),
		execute: async ({ link }, _api, context) =>
			answered(
				await chord(async (ctx) => {
					const thing = await seededThing(ctx);
					const ref = await getThingWith(AccessKind, thing, "control", ctx);
					return await ref.removeLink!({ link }, ctx);
				}, context),
			),
	});
}
