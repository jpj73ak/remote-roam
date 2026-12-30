// Headscale (Phase 1): the plugin reads which control server the Pi's `tailscale` client is joined to (`tailscale
// debug prefs`'s ControlURL) — Tailscale's own, or a self-hosted Headscale. On Headscale Funnel (Tailscale's hosted
// service) is refused and never invoked; a fake `tailscale` on PATH stands in for the real client so the test does
// not touch the machine's tailnet.

import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { type KindServer, kindServer } from "@earendil-works/pi-roam/v1/testing";
import { AccessKind } from "../contract.ts";
import accessServer from "../server.ts";
import { classifyControl } from "../tailscale.ts";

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

const savedPath = process.env.PATH;
let dir: string | undefined;
let k: KindServer<typeof AccessKind> | undefined;

afterEach(async () => {
	process.env.PATH = savedPath;
	if (k !== undefined) {
		await k.close();
		k = undefined;
	}
	if (dir !== undefined) {
		rmSync(dir, { recursive: true, force: true });
		dir = undefined;
	}
});

/** Puts a fake `tailscale` first on PATH: it records every call's arguments in `calls.log`, answers `debug prefs`
 *  with the ControlURL held in `control.txt`, a minimal running `status --json`, and an empty `serve status`. */
function installFake(controlUrl: string): { readonly log: string; readonly controlFile: string } {
	dir = mkdtempSync(join(tmpdir(), "fake-tailscale-"));
	const bin = join(dir, "bin");
	mkdirSync(bin, { recursive: true });
	const log = join(dir, "calls.log");
	const controlFile = join(dir, "control.txt");
	writeFileSync(controlFile, controlUrl);
	writeFileSync(
		join(bin, "tailscale"),
		`#!/bin/sh
printf '%s\\n' "$*" >> "${log}"
case "$1" in
  debug)
    case "$2" in
      prefs) printf '{"ControlURL":"%s"}\\n' "$(cat "${controlFile}")" ;;
    esac ;;
  status) printf '{"BackendState":"Running","Self":{"DNSName":"pi.hs.example."},"CurrentTailnet":{"MagicDNSSuffix":"hs.example"},"Peer":{}}\\n' ;;
  serve) printf '{}\\n' ;;
esac
exit 0
`,
	);
	chmodSync(join(bin, "tailscale"), 0o755);
	process.env.PATH = `${bin}:${savedPath ?? ""}`;
	return { log, controlFile };
}

it("classifyControl: blank and tailscale.com control URLs are Tailscale; anything else is Headscale", () => {
	assert.deepEqual(classifyControl(""), { server: "tailscale", url: "https://controlplane.tailscale.com" });
	assert.deepEqual(classifyControl("  "), { server: "tailscale", url: "https://controlplane.tailscale.com" });
	assert.deepEqual(classifyControl("https://controlplane.tailscale.com"), {
		server: "tailscale",
		url: "https://controlplane.tailscale.com",
	});
	assert.deepEqual(classifyControl("https://login.tailscale.com/"), {
		server: "tailscale",
		url: "https://login.tailscale.com",
	});
	assert.deepEqual(classifyControl("https://headscale.example"), {
		server: "headscale",
		url: "https://headscale.example",
	});
	assert.deepEqual(classifyControl("https://hs.example:8443/some/path"), {
		server: "headscale",
		url: "https://hs.example:8443",
	});
	assert.deepEqual(classifyControl("not a url"), { server: "headscale", url: "not a url" });
});

it("on a Headscale-joined Pi: controlServer answers Headscale, status carries it, and Funnel is refused without running", async () => {
	const { log, controlFile } = installFake("https://headscale.example");
	k = await kindServer({ name: "remote.roam", root: ROOT, server: accessServer }, AccessKind, context);
	const access = await k.thingIn(k.pi);
	assert.notEqual(access, undefined);
	const owner = await k.person("Owner");
	await k.role(k.pi, access!, { kind: "person", person: owner.person }, "admin");
	await k.holding(owner, k.pi, access!, async (ref, ctx) => {
		const info = await ref.controlServer!({}, ctx);
		assert.deepEqual(info, { server: "headscale", url: "https://headscale.example" });

		const status = await ref.refresh!({}, ctx);
		assert.equal(status.hostname, "pi.hs.example");
		assert.equal(status.control?.server, "headscale");
		assert.equal(status.control?.url, "https://headscale.example");

		await assert.rejects(ref.funnelStart!({ duration: "1h" }, ctx), /Funnel runs on Tailscale's hosted service/);
		// The refusal came before any `tailscale funnel` call.
		const calls = readFileSync(log, "utf8");
		assert.ok(calls.includes("debug prefs"), "the control server was read");
		assert.ok(!calls.split("\n").some((line) => line.startsWith("funnel")), "no funnel command was run");

		// Switch the client's control server back to Tailscale: the same answer changes at once.
		writeFileSync(controlFile, "https://controlplane.tailscale.com");
		assert.deepEqual(await ref.controlServer!({}, ctx), {
			server: "tailscale",
			url: "https://controlplane.tailscale.com",
		});
	});
});
