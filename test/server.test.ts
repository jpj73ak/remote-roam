// The access kind on the server: the seeded thing is there; it is Admin's alone (a Viewer, Participant or Editor has
// no tick of the kind — it is neither listed for them nor read), and an Admin's refresh answers the state (the
// `tailscale` calls run against this machine's CLI; a machine without one fails the refresh's method into
// `lastError`, which is the state the kind keeps on such a machine).
import assert from "node:assert/strict";
import { afterEach, beforeEach, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, until } from "@earendil-works/pi-roam/v1";
import { type KindServer, kindServer, within } from "@earendil-works/pi-roam/v1/testing";
import { AccessKind, LinksKind, PeopleKind } from "../contract.ts";
import accessServer from "../server.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

let k: KindServer<typeof AccessKind>;
beforeEach(async () => {
	k = await kindServer({ name: "remote.roam", root: ROOT, server: accessServer }, AccessKind, context);
});
afterEach(() => k.close());

it("seeds the one access thing, and only an Admin sees or reads it: a Viewer, Participant or Editor gets no tick", async () => {
	const access = await k.thingIn(k.pi);
	assert.notEqual(access, undefined);
	// The state names this Pi's addresses and every device on the tailnet: no role below Admin gets a tick of the kind,
	// so the thing is not listed for them (`#seesThing` asks for one) and nothing of it can be held or read.
	for (const role of ["viewer", "participant", "editor"] as const) {
		const guest = await k.person(`Guest ${role}`);
		await k.role(k.pi, access, { kind: "person", person: guest.person }, role);
		// No tick of the kind: nothing of the thing can be held (and a list, which asks for a tick, leaves it out).
		await assert.rejects(async () => {
			await k.holding(guest, k.pi, access, async () => {});
		}, /nothing given here/);
	}
	const admin = await k.person("Admin");
	await k.role(k.pi, access, { kind: "person", person: admin.person }, "admin");
	const ticks = await k.granted(admin, k.pi, access);
	assert.ok(ticks.includes("read"), "an Admin reads the state");
	assert.ok(ticks.includes("control"), "an Admin controls it");
	await k.holding(admin, k.pi, access, async (ref, ctx) => {
		// The seeded row starts empty: the hostname is answered once something refreshes it.
		await until(ref.hostname!, (hostname) => typeof hostname === "string", within("the hostname", ctx));
	});
});

it("seeds the Links & QR and People things in Pi, and only an Admin gets a tick of their kinds", async () => {
	// Seeding happens as each kind registers, when the server starts: poll the things store until both seeded
	// things are in Pi (the workspace root), each under its seeded name.
	const seeded = async () => {
		const places = await k.things.placesIn(k.pi, context);
		return {
			links: places.find((place) => place.kind === LinksKind.name),
			people: places.find((place) => place.kind === PeopleKind.name),
		};
	};
	let found = await seeded();
	for (let attempt = 0; (found.links === undefined || found.people === undefined) && attempt < 200; attempt += 1) {
		await new Promise((resolve) => setTimeout(resolve, 25));
		found = await seeded();
	}
	assert.notEqual(found.links, undefined, "the seeded Links & QR thing is in Pi");
	assert.equal(found.links?.name, "Links & QR");
	assert.notEqual(found.people, undefined, "the seeded People thing is in Pi");
	assert.equal(found.people?.name, "People");
	// Like the access thing: no rung below Admin — a Viewer, Participant or Editor is given no tick of either kind,
	// so neither thing can be held by them.
	for (const place of [found.links!, found.people!]) {
		for (const role of ["viewer", "participant", "editor"] as const) {
			const guest = await k.person(`Guest ${role} at ${place.name}`);
			await k.role(k.pi, place.thing, { kind: "person", person: guest.person }, role);
			// No tick of the kind: nothing of the thing can be held (a `granted` ask is itself refused, as with access).
			await assert.rejects(async () => {
				await k.holding(guest, k.pi, place.thing, async () => {});
			}, /nothing given here/);
		}
	}
});

it("an Admin's refresh answers the whole state and stores it", async () => {
	const owner = await k.person("Owner");
	const access = await k.thingIn(k.pi);
	await k.role(k.pi, access, { kind: "person", person: owner.person }, "admin");
	await k.holding(owner, k.pi, access, async (ref, ctx) => {
		const status = await ref.refresh!({}, ctx);
		assert.equal(typeof status.hostname, "string");
		assert.equal(typeof status.updatedAt, "number");
		await until(ref.updatedAt!, (at) => at === status.updatedAt, within("the updatedAt", ctx));
	});
});
