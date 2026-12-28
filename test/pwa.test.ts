// The PWA's `kind: "bytes"` routes honor the host's ranged-read contract: `read(offset, length)` cuts from `offset`,
// and walking it to a short read terminates at the declared `size`. A route that answers the whole body whatever the
// offset streams forever — the browser assembles the worker script and grows its buffer until it dies (issue #1:
// Chrome's `WorkerClassicScriptLoader` crashed in a `StringBuilder` at ~2.5 GiB). This test walks the loop itself.
import assert from "node:assert/strict";
import { it } from "node:test";
import { iconRoute, swRoute } from "../server.ts";

type BytesAnswer = {
	kind: "bytes";
	mime: string;
	size?: number;
	read: (offset: number, length: number) => Promise<Uint8Array>;
};

/** The walk, typed against the route's own answer. */
async function walkBytes(route: { handler: () => Promise<BytesAnswer> }, limit: number) {
	const answer = await route.handler();
	assert.equal(answer.kind, "bytes");
	assert.equal(typeof answer.size, "number", "a ranged read needs its size declared");
	let at = 0;
	const body: number[] = [];
	for (;;) {
		const chunk = await answer.read(at, 64 * 1024);
		if (chunk.length === 0) break;
		body.push(...chunk);
		at += chunk.length;
		if (at > limit) throw new Error(`read never ended: ${at} bytes and still going (the #1 bug)`);
	}
	return { at, body, answer };
}

it("the worker script's route streams exactly its size, then ends", async () => {
	const { at, body, answer } = await walkBytes(swRoute(), 10_000_000);
	assert.equal(at, answer.size, "the walked body must be the declared size");
	assert.equal(answer.mime, "text/javascript");
	// The whole body assembles to the script, once — no repetition.
	const text = new TextDecoder().decode(new Uint8Array(body));
	assert.equal(text.length, answer.size);
	assert.ok(text.startsWith("// pi-tailscale-roam: the app shell's worker"));
	// A mid-body ranged read cuts from its offset, not the whole body again.
	const mid = await answer.read(Math.floor(answer.size / 2), 8);
	const whole = new TextDecoder().decode(new Uint8Array(body));
	assert.equal(
		new TextDecoder().decode(mid),
		whole.slice(Math.floor(answer.size / 2), Math.floor(answer.size / 2) + 8),
	);
});

it("each icon route streams exactly its size, then ends", async () => {
	for (const size of [192, 512]) {
		const { at, body, answer } = await walkBytes(iconRoute(size), 5_000_000);
		assert.equal(at, answer.size);
		assert.equal(answer.mime, "image/png");
		assert.ok(new Uint8Array(body).length > 0);
	}
});
