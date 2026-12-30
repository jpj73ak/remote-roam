// The longer-lived sign-in link's page, served by our sign-in provider at `/_pi-roam/sign-in/remote.roam.link/` and run
// here in a DOM (happy-dom): the page's values arrive as `data-` attributes on `<main>` and its fixed script reads
// them from there. The script takes the token from the fragment (or the path after the route), tidies the address
// bar, posts the token to the provider (with the browser's kept sign-in token as a bearer header if one is there),
// and handles a sign-in, a link already used, a link refused while someone is signed in, and a failed answer. No
// real network: `fetch` is stubbed on each page's window.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, SIGN_IN_STORAGE } from "@earendil-works/pi-roam/v1";
import { testServer } from "@earendil-works/pi-roam/v1/testing";
import { Window } from "happy-dom";
import { messages } from "../messages.ts";
import { LONG_SIGN_IN_PATH } from "../signin.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const HOST = "pi.example.ts.net";
const TOKEN = `${"ann"}.test-token`;
const KEPT = "browser.test-token";

// The tests' own cache: a temp dir, so the real cache is never touched.
const CACHE_DIR = mkdtempSync(join(tmpdir(), "signin-page-test-cache-"));
const previousRemoteCache = process.env.REMOTE_ROAM_CACHE;
const previousTailscaleCache = process.env.TAILSCALE_ROAM_CACHE;
process.env.REMOTE_ROAM_CACHE = CACHE_DIR;
delete process.env.TAILSCALE_ROAM_CACHE;

let server: Awaited<ReturnType<typeof testServer>> | undefined;
let html = "";

before(async () => {
	server = await testServer({ plugins: [ROOT] }, context);
	const page = await fetch(`http://127.0.0.1:${server.port}${LONG_SIGN_IN_PATH}`);
	assert.equal(page.status, 200);
	html = await page.text();
});

after(async () => {
	if (server !== undefined) await server.close(context);
	if (previousRemoteCache === undefined) delete process.env.REMOTE_ROAM_CACHE;
	else process.env.REMOTE_ROAM_CACHE = previousRemoteCache;
	if (previousTailscaleCache === undefined) delete process.env.TAILSCALE_ROAM_CACHE;
	else process.env.TAILSCALE_ROAM_CACHE = previousTailscaleCache;
	rmSync(CACHE_DIR, { recursive: true, force: true });
});

/** What the page's stubbed `fetch` answers: an HTTP status with a JSON body, or a rejection. */
type Answer = { readonly status: number; readonly body?: unknown } | "reject";

type FetchCall = {
	readonly url: string;
	readonly method: string | undefined;
	readonly headers: Record<string, string> | undefined;
	readonly body: string | undefined;
};

type RunOptions = {
	/** The page's full address: its host and the token in the fragment or path. */
	readonly url: string;
	/** The sign-in token the browser already keeps, if any. */
	readonly kept?: string;
	readonly answer: Answer;
};

/** The page's DOM and the visible effects of running its script, taken before the window closes. */
type PageRun = {
	readonly data: { readonly at: string; readonly storage: string; readonly failed: string; readonly used: string };
	readonly host: string;
	readonly status: string;
	readonly stillHidden: boolean;
	readonly who: string;
	readonly whoChildren: number;
	readonly address: string;
	readonly replaceStates: readonly { readonly data: unknown; readonly unused: string; readonly url: unknown }[];
	readonly replaced: readonly string[];
	readonly calls: readonly FetchCall[];
	readonly stored: string | null;
};

/** Loads the served page in a fresh window, runs its inline script with fakes, and returns what it did. */
async function runPage(options: RunOptions): Promise<PageRun> {
	const window = new Window({
		url: options.url,
		settings: {
			disableJavaScriptEvaluation: true,
			disableJavaScriptFileLoading: true,
			disableCSSFileLoading: true,
		},
	});
	try {
		window.document.write(html);
		window.document.close();
		const main = window.document.getElementById("page");
		assert.ok(main !== null, "the page has its <main id=page>");
		const at = main.getAttribute("data-at") ?? "";
		const storage = main.getAttribute("data-storage") ?? "";
		const failed = main.getAttribute("data-failed") ?? "";
		const used = main.getAttribute("data-used") ?? "";
		// The served page carries its values as data- attributes, and the script reads them from there.
		assert.equal(at, LONG_SIGN_IN_PATH);
		assert.equal(storage, SIGN_IN_STORAGE);
		assert.equal(failed, messages("signInPageFailed"));
		assert.equal(used, messages("signInPageUsed"));

		window.localStorage.clear();
		if (options.kept !== undefined) window.localStorage.setItem(storage, options.kept);

		const replaceStates: { data: unknown; unused: string; url: unknown }[] = [];
		const replaceState = window.history.replaceState.bind(window.history);
		window.history.replaceState = (data: unknown, unused: string, url?: string | URL | null) => {
			replaceStates.push({ data, unused, url });
			replaceState(data, unused, url ?? undefined);
		};

		const replaced: string[] = [];
		window.location.replace = (url: string | URL) => {
			replaced.push(String(url));
		};

		const calls: FetchCall[] = [];
		const fakeFetch = async (
			input: unknown,
			init?: { method?: string; headers?: Record<string, string>; body?: string },
		) => {
			calls.push({ url: String(input), method: init?.method, headers: init?.headers, body: init?.body });
			if (options.answer === "reject") throw new Error("offline");
			const status = options.answer.status;
			const body = options.answer.body;
			return {
				ok: status >= 200 && status < 300,
				status,
				json: async () => body,
			};
		};
		window.fetch = fakeFetch as unknown as typeof window.fetch;

		const script = window.document.querySelector("script")?.textContent;
		assert.ok(script !== null && script !== undefined && script !== "", "the page has its inline script");
		window.eval(script);
		// Let the fetch promise chain settle.
		await new Promise((resolve) => setTimeout(resolve, 0));

		const status = window.document.getElementById("status");
		const still = window.document.getElementById("still");
		const who = window.document.getElementById("who");
		const address = window.document.getElementById("address");
		return {
			data: { at, storage, failed, used },
			host: window.location.host,
			status: status?.textContent ?? "",
			stillHidden: still !== null && still.getAttribute("hidden") !== null,
			who: who?.textContent ?? "",
			whoChildren: who?.children.length ?? 0,
			address: address?.textContent ?? "",
			replaceStates,
			replaced,
			calls,
			stored: window.localStorage.getItem(storage),
		};
	} finally {
		await window.happyDOM.close();
	}
}

it("a 200 answer posts the fragment token to the provider route, keeps the answered token and opens Pi", async () => {
	const run = await runPage({
		url: `https://${HOST}${LONG_SIGN_IN_PATH}#${TOKEN}`,
		answer: { status: 200, body: { token: "fresh.test-token", open: "/" } },
	});
	assert.equal(run.replaceStates.length, 1, "history.replaceState is called once");
	assert.equal(run.replaceStates[0]?.data, null);
	assert.equal(run.replaceStates[0]?.unused, "");
	assert.equal(run.replaceStates[0]?.url, LONG_SIGN_IN_PATH, "the address bar is cleaned to the provider route");
	assert.equal(run.calls.length, 1, "one POST, no real network");
	const call = run.calls[0]!;
	assert.equal(call.url, LONG_SIGN_IN_PATH);
	assert.equal(call.method, "POST");
	assert.equal(call.headers?.["content-type"], "application/json");
	assert.equal(call.headers?.authorization, undefined, "no kept token, no bearer header");
	assert.deepEqual(JSON.parse(call.body ?? "null"), { token: TOKEN });
	assert.equal(run.stored, "fresh.test-token", "the answered token is kept in localStorage");
	assert.deepEqual(run.replaced, ["/"], "location.replace opens Pi at the answered path");
	assert.equal(run.stillHidden, true);
});

it("the token falls back to the path after the provider route when the fragment is empty", async () => {
	const run = await runPage({
		url: `https://${HOST}${LONG_SIGN_IN_PATH}${TOKEN}`,
		answer: { status: 200, body: { open: "/" } },
	});
	assert.equal(run.calls.length, 1);
	assert.deepEqual(JSON.parse(run.calls[0]?.body ?? "null"), { token: TOKEN });
	assert.equal(run.replaceStates[0]?.url, LONG_SIGN_IN_PATH);
	assert.deepEqual(run.replaced, ["/"]);
	assert.equal(run.stored, null, "an answer without a token keeps none");
});

it("a sign-in token already kept in localStorage is sent as a bearer header", async () => {
	const run = await runPage({
		url: `https://${HOST}${LONG_SIGN_IN_PATH}#${TOKEN}`,
		kept: KEPT,
		answer: { status: 200, body: { open: "/" } },
	});
	assert.equal(run.calls.length, 1);
	const call = run.calls[0]!;
	assert.equal(call.headers?.["content-type"], "application/json");
	assert.equal(call.headers?.authorization, `Bearer ${KEPT}`);
	assert.deepEqual(JSON.parse(call.body ?? "null"), { token: TOKEN });
	assert.equal(run.stored, KEPT, "an answer without a new token leaves the kept one");
});

it("a 403 answer for a browser already signed in shows the still block, with the person and host as text", async () => {
	const signedIn = `${"Ann"} <b>guest</b>`;
	const run = await runPage({
		url: `https://${HOST}${LONG_SIGN_IN_PATH}#${TOKEN}`,
		answer: { status: 403, body: { signedIn } },
	});
	assert.equal(run.status, run.data.used, "the status line shows the page's used message");
	assert.equal(run.stillHidden, false, "the still block is revealed");
	assert.equal(run.who, signedIn);
	assert.equal(run.whoChildren, 0, "the name is filled as text, never as markup");
	assert.equal(run.address, HOST, "the address is location.host");
	assert.equal(run.stored, null);
	assert.deepEqual(run.replaced, [], "a refused sign-in opens nothing");
});

it("a used link shows the page's used line, and an undefined or failed answer its failed line", async () => {
	const used = await runPage({
		url: `https://${HOST}${LONG_SIGN_IN_PATH}#${TOKEN}`,
		answer: { status: 403, body: {} },
	});
	assert.equal(used.status, used.data.used);
	assert.equal(used.stillHidden, true);
	assert.equal(used.who, "");
	assert.equal(used.address, "");
	assert.deepEqual(used.replaced, []);
	assert.equal(used.stored, null);

	for (const answer of ["reject", { status: 500 }] as const) {
		const failed = await runPage({ url: `https://${HOST}${LONG_SIGN_IN_PATH}#${TOKEN}`, answer });
		assert.equal(failed.status, failed.data.failed, "a failed answer shows the page's failed message");
		assert.equal(failed.stillHidden, true);
		assert.deepEqual(failed.replaced, []);
		assert.equal(failed.stored, null);
	}
});
