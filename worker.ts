// The access thing as the session's agents act on it: the tools behind code mode, each resolving the one seeded
// access thing itself (no id to pass) and opening it with the tick its call needs.

import { defineFacet, arr, bool, int, nul, obj, opt, PI_WORKSPACE, str, ThingsList, union, type Ctx, type PiRoamPrincipal } from "@earendil-works/pi-roam/v1";
import { chord } from "@earendil-works/pi-roam/v1/worker";
import { answered, defineTool, getThingWith, thingTools } from "@earendil-works/pi-roam/v1/worker/harness";
import { ACCESS_KIND, AccessKind, Duration, LinkAnswer, type StatusData } from "./contract.ts";

/** The one seeded access thing's id, as Pi's list of the kind names it. */
async function seededThing(ctx: Ctx<PiRoamPrincipal>): Promise<string> {
	const things = await ctx.get(ThingsList, { workspace: PI_WORKSPACE, kind: ACCESS_KIND, from: "" });
	// The list is sent only while followed: one look, then let go.
	const listed = await things.list.watch(ctx);
	const row = listed.value.rows.find((candidate) => !candidate.hidden);
	await listed.stop();
	if (row === undefined) throw new Error("The Tailscale access thing is not in Pi (yet)");
	return row.thing;
}

/** The status, as a tool answers it: the peers as the lines a person reads. */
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
			const path = peer.online ? (peer.direct ? "direct WireGuard" : peer.relay === "" ? "relay" : `DERP relay ${peer.relay}`) : "offline";
			return `${peer.name} (${peer.os || "unknown OS"}, ${path})`;
		}),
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
	lastError: union([nul(), str()]),
});

import { int } from "@earendil-works/pi-roam/v1";

export default defineFacet((_host, self) => {
	thingTools(self, AccessKind, {
		description:
			"This Pi's Tailscale access: its MagicDNS address, Serve (tailnet) and Funnel (public, self-expiring), the " +
			"tailnet's peers with their path kinds, and login or invite links with scannable QR codes.",
		tools: () => [status(), serve(), funnel(), loginLink(), inviteLink()],
	});
});

/** tailscale__roam__access__status: asks tailscale again and answers the state. */
function status() {
	return defineTool({
		name: "status",
		description:
			"Reads this Pi's Tailscale access: asks `tailscale status` again, and answers the MagicDNS URL, whether Serve " +
			"and Funnel are on, when the funnel closes, and the tailnet's peers with their path kinds. Answers `{ ...status }`.",
		parameters: obj({}),
		structuredOutputSchema: STATUS_OUT,
		execute: async (_args, _api, context) =>
			answered(
				await chord(async (ctx) => {
					const thing = await seededThing(ctx);
					const ref = await getThingWith(AccessKind, thing, "read", ctx);
					return statusOut(await ref.refresh({}, ctx));
				}, context),
			),
	});
}

/** tailscale__roam__access__serve: serves Pi Roam on the tailnet, or stops. */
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

/** tailscale__roam__access__funnel: the guest funnel, with its dead-man's switch. */
function funnel() {
	return defineTool({
		name: "funnel",
		description:
			"Opens this Pi to the whole internet (outside the tailnet too) with `tailscale funnel --bg <port>`, closing " +
			"of itself after `duration` (`30m`, `2h`, `8h`; default `1h`, at most `30d`); `on: false` closes it now. A " +
			"timer and Pi Roam's shutdown both close it, so the port is never left public by accident. Answers `{ ...status }`.",
		parameters: obj({ on: opt(bool()), duration: opt(Duration) }),
		structuredOutputSchema: STATUS_OUT,
		execute: async ({ on, duration }, _api, context) =>
			answered(
				await chord(async (ctx) => {
					const thing = await seededThing(ctx);
					const ref = await getThingWith(AccessKind, thing, "control", ctx);
					return statusOut(
						on === false ? await ref.funnelStop!({}, ctx) : await ref.funnelStart!({ duration: duration ?? "1h" }, ctx),
					);
				}, context),
			),
	});
}

/** tailscale__roam__access__loginLink: a fresh owner link at the tailnet address, with its QR code. */
function loginLink() {
	return defineTool({
		name: "login-link",
		description:
			"Makes a fresh owner sign-in link (`pi-roam login --link`), rewritten to this Pi's " +
			"`https://<hostname>.ts.net` address, and answers it with a scannable QR code (`qr`, terminal blocks; " +
			"`svg`, markup). The link works once, for 10 minutes. Answers `{ url, hostname, qr, svg }`.",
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

/** tailscale__roam__access__inviteLink: an invite (or any localhost) link at the tailnet address, with its QR code. */
function inviteLink() {
	return defineTool({
		name: "invite-link",
		description:
			"Rewrites a multiplayer invite link (or any link made for `http://localhost:3000` or `127.0.0.1`) to this " +
			"Pi's `https://<hostname>.ts.net` address, keeping its path and hash, and answers it with a scannable QR " +
			"code. Answers `{ url, hostname, qr, svg }`.",
		parameters: obj({ url: str({ min: 1, max: 2000 }) }),
		structuredOutputSchema: LinkAnswer,
		execute: async ({ url }, _api, context) =>
			answered(
				await chord(async (ctx) => {
					const thing = await seededThing(ctx);
					const ref = await getThingWith(AccessKind, thing, "control", ctx);
					return await ref.inviteLink!({ url }, ctx);
				}, context),
			),
	});
}
