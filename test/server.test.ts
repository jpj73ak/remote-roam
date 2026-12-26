// The access kind on the server: the seeded thing is there, a Viewer reads it, and an Admin's refresh answers the
// state (the `tailscale` calls run against this machine's CLI; a machine without one fails the refresh's method into
// `lastError`, which is the state the kind keeps on such a machine).
import assert from "node:assert/strict";
import { afterEach, beforeEach, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, until } from "@earendil-works/pi-roam/v1";
import { type KindServer, kindServer, within } from "@earendil-works/pi-roam/v1/testing";
import { AccessKind } from "../contract.ts";
import accessServer from "../server.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

let k: KindServer<typeof AccessKind>;
beforeEach(async () => {
	k = await kindServer({ name: "tailscale.roam", root: ROOT, server: accessServer }, AccessKind, context);
});
afterEach(() => k.close());

it("seeds the one access thing, and a Viewer reads its state", async () => {
	const ann = await k.person("Ann");
	const access = await k.thingIn(k.pi);
	assert.notEqual(access, undefined);
	await k.role(k.pi, access, { kind: "person", person: ann.person }, "viewer");
	await k.holding(ann, k.pi, access, async (ref, ctx) => {
		assert.equal(ref.control, undefined);
		// The seeded row starts empty: the hostname is answered once something refreshes it.
		await until(ref.hostname!, (hostname) => typeof hostname === "string", within("the hostname", ctx));
	});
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
