// The access thing's legacy seed name: before 0.2.5 it was seeded "Tailscale access". A seed's name sticks once the
// thing is made, so on load (a restart) the plugin puts that exact old name right to "Remote Access" — and never
// touches any other name, one the owner gave the thing included.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, PI_WORKSPACE, type ThingId, ThingsList } from "@earendil-works/pi-roam/v1";
import { owner, testServer, thingsStore } from "@earendil-works/pi-roam/v1/testing";
import { ACCESS_KIND } from "../contract.ts";

// The tests' own cache: a temp dir, so the real cache is never touched.
const CACHE_DIR = mkdtempSync(join(tmpdir(), "remote-roam-test-cache-"));
const previousRemoteCache = process.env.REMOTE_ROAM_CACHE;
const previousTailscaleCache = process.env.TAILSCALE_ROAM_CACHE;
process.env.REMOTE_ROAM_CACHE = CACHE_DIR;
delete process.env.TAILSCALE_ROAM_CACHE;
after(() => {
	if (previousRemoteCache === undefined) delete process.env.REMOTE_ROAM_CACHE;
	else process.env.REMOTE_ROAM_CACHE = previousRemoteCache;
	if (previousTailscaleCache === undefined) delete process.env.TAILSCALE_ROAM_CACHE;
	else process.env.TAILSCALE_ROAM_CACHE = previousTailscaleCache;
	rmSync(CACHE_DIR, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

it("the old seed name 'Tailscale access' becomes 'Remote Access' on load; a name the owner gave stays as it is", async () => {
	let server = await testServer({ plugins: [fileURLToPath(new URL("../", import.meta.url))] }, context);
	try {
		const principal = await owner(server, context);
		const client = await server.client(principal, context);
		const list = await client.get(ThingsList, { workspace: PI_WORKSPACE, kind: ACCESS_KIND, from: "" }, context);
		const watching = await list.list.watch(context);
		watching.start(async () => {});
		let thing: ThingId | undefined;
		for (let i = 0; i < 100 && thing === undefined; i++) {
			const rows = (watching.value as { rows: { thing: ThingId; hidden: boolean }[] }).rows;
			thing = rows.find((candidate) => !candidate.hidden)?.thing;
			if (thing === undefined) await sleep(50);
		}
		await watching.stop();
		assert.notEqual(thing, undefined, "the seeded access thing is in Pi");
		const id = thing!;

		let store = await thingsStore(server.host, context);
		assert.equal((await store.thing(id, context))?.name, "Remote Access", "the seed name is the new one");

		// The old seed name, as it stands on a Pi made before 0.2.5: put right on the next load.
		await store.rename({ thing: id, name: "Tailscale access" }, context);
		assert.equal((await store.thing(id, context))?.name, "Tailscale access");
		server = await server.restart(context);
		store = await thingsStore(server.host, context);
		let now = "";
		for (let i = 0; i < 100 && now !== "Remote Access"; i++) {
			now = (await store.thing(id, context))?.name ?? "";
			if (now !== "Remote Access") await sleep(50);
		}
		assert.equal(now, "Remote Access");

		// A name the owner gave it is never touched.
		await store.rename({ thing: id, name: "My Doors" }, context);
		server = await server.restart(context);
		store = await thingsStore(server.host, context);
		await sleep(300);
		assert.equal((await store.thing(id, context))?.name, "My Doors");
	} finally {
		await server.close(context);
	}
});
