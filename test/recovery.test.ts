// End-to-end on a real test server: the owner's recovery remote mints Pi Roam's native one-time device sign-in
// link for an EXISTING person's row, a non-owner cannot even hold the remote, and the minted link redeems over
// HTTP into a session for that same person (no new person row anywhere).

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { owner, person, testServer } from "@earendil-works/pi-roam/v1/testing";
import { SignInRecovery } from "../contract.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));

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

it("the owner mints a recovery sign-in link for an existing person, and a non-owner cannot hold the remote", async () => {
	const server = await testServer({ plugins: [ROOT] }, context);
	try {
		const ownerPrincipal = await owner(server, context);
		const ownerClient = await server.client(ownerPrincipal, context);
		const recovery = await ownerClient.get(SignInRecovery, {}, context);

		const guestPerson = await person(server, { name: "Recovery Guest" }, context);
		const guestClient = await server.client(guestPerson, context);

		// A non-owner's hold never becomes ready: the remote's admission is owner-only.
		const denied = guestClient.hold(SignInRecovery, {}, context);
		await assert.rejects(denied.listPeople({}, context));
		denied.release();

		// The owner lists the Pi's people and mints a link for the guest's EXISTING row.
		// The picker lists the people with root roles (the owner); makeLink works for any existing person id.
		const people = (await recovery.listPeople({}, context)) as { person: string; name: string }[];
		assert.ok(
			people.some((row) => row.person === ownerPrincipal.person),
			"the owner is listed",
		);
		// The test Pi has no configured public address, so the owner's own origin is the one the link opens at.
		const origin = `http://127.0.0.1:${server.port}`;
		const made = (await recovery.makeLink({ person: guestPerson.person, origin }, context)) as {
			url: string;
			expiresAt: number;
			qr: string;
			svg: string;
		};
		const token = made.url.split("#")[1] ?? "";
		assert.ok(token.startsWith(`${guestPerson.person}.`), "the link's token belongs to the existing person row");
		assert.ok(made.expiresAt > Date.now(), "the link is dated in the future");
		assert.ok(made.svg.includes("<svg"), "the answer carries the QR code's SVG");

		// The minted link redeems through Pi Roam's own route: a session for that same person row.
		const redeem = await fetch(made.url.split("#")[0], {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ token }),
		});
		assert.equal(redeem.status, 200);
		const body = (await redeem.json()) as { token?: string; open?: string };
		assert.equal(typeof body.token, "string", "redeeming signs the browser in");
		assert.equal(body.open, "/");

		recovery.release();
	} finally {
		await server.close(context);
	}
});

it("makeLink refuses an origin this Pi does not answer on", async () => {
	const server = await testServer({ plugins: [ROOT] }, context);
	try {
		const ownerPrincipal = await owner(server, context);
		const ownerClient = await server.client(ownerPrincipal, context);
		const recovery = await ownerClient.get(SignInRecovery, {}, context);
		const guestPerson = await person(server, { name: "Second Guest" }, context);
		// A scheme that is no page address is refused outright; with no public address configured there is
		// nothing else to check against, so the scheme check is what the test Pi can prove.
		await assert.rejects(
			recovery.makeLink({ person: guestPerson.person, origin: "ftp://phishing.example.net" }, context),
		);
		recovery.release();
	} finally {
		await server.close(context);
	}
});

it("a refused origin leaves an existing recovery link redeemable", async () => {
	const server = await testServer({ plugins: [ROOT] }, context);
	try {
		const ownerPrincipal = await owner(server, context);
		const ownerClient = await server.client(ownerPrincipal, context);
		const recovery = await ownerClient.get(SignInRecovery, {}, context);
		const guestPerson = await person(server, { name: "Third Guest" }, context);
		const origin = `http://127.0.0.1:${server.port}`;
		const made = (await recovery.makeLink({ person: guestPerson.person, origin }, context)) as { url: string };
		const token = made.url.split("#")[1] ?? "";
		// A bad origin is refused BEFORE minting, so the link already made stays in place and redeemable.
		await assert.rejects(
			recovery.makeLink({ person: guestPerson.person, origin: "ftp://phishing.example.net" }, context),
			/invalid link origin/,
		);
		const redeem = await fetch(made.url.split("#")[0], {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ token }),
		});
		assert.equal(redeem.status, 200, "the earlier link still signs the person in");
		recovery.release();
	} finally {
		await server.close(context);
	}
});
