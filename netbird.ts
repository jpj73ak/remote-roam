// The NetBird half of the plugin's interface to a self-hosted NetBird management server: the service-user
// configuration kept in one small private file of the plugin's cache, and a thin REST client for what the panel
// needs — listing peers, minting and revoking one-off setup keys, deleting a peer. The token lives only in that
// file (0600); a minted key's plain text is answered to its caller once and kept nowhere. Server code only: the
// access kind's control decides who reaches it.

import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { cacheRoot } from "./cache.ts";

/** Where this Pi's NetBird service-user token lives: one small file, private to the server's user. */
function configPath(): string {
	return join(cacheRoot(), "netbird.json");
}

/** The NetBird service-user configuration: the management server's URL and the PAT that speaks for the service user. */
export type NetbirdConfig = {
	readonly url: string;
	readonly token: string;
};

/** Reads the saved configuration; `undefined` when none is set (a missing file, or one with an empty side). */
export function readNetbirdConfig(): NetbirdConfig | undefined {
	let text = "";
	try {
		text = readFileSync(configPath(), "utf8");
	} catch {
		return undefined;
	}
	let json: unknown;
	try {
		json = JSON.parse(text);
	} catch {
		// A file we cannot read counts as no configuration; saving writes a fresh one over it.
		return undefined;
	}
	const row = typeof json === "object" && json !== null ? (json as Record<string, unknown>) : {};
	const url = typeof row.url === "string" ? row.url : "";
	const token = typeof row.token === "string" ? row.token : "";
	if (url === "" || token === "") return undefined;
	return { url, token };
}

/** Checks a configuration's shape; answers its origin. Plain `http` is allowed only on this machine's own
 *  addresses — that is how the tests stand a server in; a real management server is always `https`. */
function checked(config: NetbirdConfig): URL {
	let parsed: URL;
	try {
		parsed = new URL(config.url);
	} catch {
		throw new Error(
			"the NetBird management URL is not an address: use the server's full https URL, e.g. https://netbird.example.com",
		);
	}
	const own =
		parsed.hostname === "localhost" ||
		parsed.hostname === "127.0.0.1" ||
		parsed.hostname === "[::1]" ||
		parsed.hostname === "::1";
	if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && own)) {
		throw new Error("the NetBird management URL must be https (plain http is only for this machine's own addresses)");
	}
	if (typeof config.token !== "string" || config.token.length < 10 || config.token.length > 500) {
		throw new Error(
			"the NetBird service-user token does not look right: paste the personal access token (10 to 500 characters)",
		);
	}
	return parsed;
}

/** Saves the configuration (validated first), private to the server's user. */
export function writeNetbirdConfig(config: NetbirdConfig): void {
	checked(config);
	mkdirSync(dirname(configPath()), { recursive: true, mode: 0o700 });
	writeFileSync(configPath(), `${JSON.stringify(config, null, "\t")}\n`, { mode: 0o600 });
	try {
		chmodSync(configPath(), 0o600);
	} catch {
		// The file exists; its mode was ours to set on creation.
	}
}

/** Forgets the configuration (the token with it). A missing file is already forgotten. */
export function clearNetbirdConfig(): void {
	rmSync(configPath(), { force: true });
}

// --- The REST client -------------------------------------------------------
//
// The API's facts, verified against NetBird's own OpenAPI spec (shared/management/http/api/openapi.yml of the
// netbirdio/netbird repo) and the handlers that serve it: everything hangs off `https://<management-host>/api`,
// a service-user PAT rides in `Authorization: Bearer <token>`, and the calls this plugin needs are
//   GET    /api/peers           → the peers (`ip` is the NetBird IP; `connected`, `last_seen`, `user_id`, `groups`)
//   DELETE /api/peers/{id}      → a peer gone
//   GET    /api/setup-keys      → the keys (`expires`, `revoked`, `used_times`, `usage_limit`, `state`)
//   POST   /api/setup-keys      → a new key; this answer alone carries its plain `key`
//   PUT    /api/setup-keys/{id} → a key's `revoked` and its whole `auto_groups` (both required, groups replaced)

/** One peer of the NetBird network, as the panel reads it. */
export type NetbirdPeer = {
	readonly id: string;
	readonly name: string;
	/** The peer's NetBird IP. */
	readonly address: string;
	readonly connected: boolean;
	/** When the peer last reached management (ISO); `""` when NetBird has nothing to say. */
	readonly lastSeen: string;
	readonly user: string;
	readonly groups: string[];
};

/** One setup key, as the panel reads it. */
export type NetbirdSetupKey = {
	readonly id: string;
	readonly name: string;
	readonly revoked: boolean;
	/** When the key dies of itself (epoch ms); `0` when NetBird has nothing to say. */
	readonly expiresAt: number;
	readonly usedTimes: number;
	readonly usageLimit: number;
};

/** A freshly minted key: its id, when it dies, and its plain text — answered once here, kept nowhere, never logged. */
export type NetbirdSetupKeyMint = {
	readonly id: string;
	readonly plainKey: string;
	readonly expiresAt: number;
};

/** What a new key is made of: a name, days to live, and — a one-off key being single-use — a use count of 0 or 1. */
export type NetbirdCreateKeyOptions = {
	readonly name: string;
	readonly expiresInDays: number;
	readonly usageLimit: number;
	readonly autoGroups?: string[];
};

/** The client a panel drives: plain data in, plain-English errors out. */
export type NetbirdApi = {
	test(): Promise<{ url: string; peers: number }>;
	peers(): Promise<NetbirdPeer[]>;
	setupKeys(): Promise<NetbirdSetupKey[]>;
	createSetupKey(options: NetbirdCreateKeyOptions): Promise<NetbirdSetupKeyMint>;
	revokeSetupKey(id: string): Promise<void>;
	removePeer(id: string): Promise<void>;
};

function text(value: unknown): string {
	return typeof value === "string" ? value : typeof value === "number" && Number.isFinite(value) ? String(value) : "";
}

/** Clips an untrusted string to its contract's maximum length. */
function clip(value: string, max: number): string {
	return value.length > max ? value.slice(0, max) : value;
}

function count(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : 0;
}

/** A date-time field as epoch ms; `0` when the field is missing or not a date. */
function when(value: unknown): number {
	const stamp = Date.parse(text(value));
	return Number.isFinite(stamp) ? stamp : 0;
}

/** An array field as rows; anything but an array reads as none. */
function rows(value: unknown): Record<string, unknown>[] {
	return Array.isArray(value)
		? value.filter((row): row is Record<string, unknown> => typeof row === "object" && row !== null)
		: [];
}

/** An array field as strings; anything but an array reads as none. */
function words(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((one): one is string => typeof one === "string") : [];
}

/** The client for one management server. Every problem names that server in plain words. */
export function netbirdApi(config: NetbirdConfig): NetbirdApi {
	const origin = checked(config).origin;
	const place = config.url; // as saved, so every problem names the person's own server

	type Answer = { status: number; ok: boolean; body: unknown };

	/** Why a connection failed, in one short line: the socket's own words, or a timeout. */
	function unreachable(error: unknown): string {
		if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
			return "the request timed out";
		}
		const cause = (error as { cause?: unknown }).cause;
		if (cause instanceof Error) {
			const code = (cause as NodeJS.ErrnoException).code;
			return code !== undefined ? `${code}: ${cause.message}` : cause.message;
		}
		return error instanceof Error ? error.message : "the connection failed";
	}

	/** One request to the management API. Never a raw fetch error; a 401/403 names the token, not the stack. */
	async function request(path: string, init: { method?: string; body?: unknown } = {}): Promise<Answer> {
		let response: Response;
		try {
			response = await fetch(`${origin}/api${path}`, {
				method: init.method ?? "GET",
				headers: {
					Authorization: `Bearer ${config.token}`,
					Accept: "application/json",
					...(init.body === undefined ? {} : { "content-type": "application/json" }),
				},
				body: init.body === undefined ? undefined : JSON.stringify(init.body),
				signal: AbortSignal.timeout(10_000),
			});
		} catch (error) {
			throw new Error(`NetBird management at ${place} is not reachable: ${unreachable(error)}`);
		}
		if (response.status === 401 || response.status === 403) {
			throw new Error(
				`NetBird management at ${place} refused the token: check the service-user token (HTTP ${response.status})`,
			);
		}
		let raw = "";
		try {
			raw = await response.text();
		} catch (error) {
			throw new Error(`NetBird management at ${place} is not reachable: ${unreachable(error)}`);
		}
		let body: unknown;
		if (raw !== "") {
			try {
				body = JSON.parse(raw);
			} catch {
				body = undefined; // a non-JSON answer is complained about by its status alone
			}
		}
		return { status: response.status, ok: response.ok, body };
	}

	/** The short complaint for an answer the API did not call fine. */
	function notFine(answer: Answer): Error {
		const row =
			typeof answer.body === "object" && answer.body !== null ? (answer.body as Record<string, unknown>) : {};
		const said = text(row.message).trim();
		return new Error(
			`NetBird management at ${place} answered HTTP ${answer.status}${said === "" ? "" : `: ${said.slice(0, 160)}`}`,
		);
	}

	/** One request that must go fine; answers its JSON. */
	async function call(path: string, init?: { method?: string; body?: unknown }): Promise<unknown> {
		const answer = await request(path, init);
		if (!answer.ok) throw notFine(answer);
		return answer.body;
	}

	/** An answer's one object; refuses anything else with the server named in the words. */
	function fields(body: unknown): Record<string, unknown> {
		if (typeof body !== "object" || body === null || Array.isArray(body)) {
			throw new Error(`NetBird management at ${place} answered something that is not JSON we understand`);
		}
		return body as Record<string, unknown>;
	}

	return {
		test: async () => ({ url: config.url, peers: rows(await call("/peers")).length }),

		peers: async () =>
			rows(await call("/peers"))
				.slice(0, 1000)
				.map((row) => ({
					id: clip(text(row.id), 200),
					name: clip(text(row.name) || text(row.hostname), 300),
					address: clip(text(row.ip), 100),
					connected: row.connected === true,
					lastSeen: clip(text(row.last_seen), 80),
					user: clip(text(row.user_id), 200),
					groups: rows(row.groups)
						.map((group) => text(group.name) || text(group.id))
						.filter((name) => name !== "")
						.slice(0, 50)
						.map((name) => clip(name, 200)),
				})),

		setupKeys: async () =>
			rows(await call("/setup-keys")).map((row) => ({
				id: text(row.id),
				name: text(row.name),
				revoked: row.revoked === true || text(row.state) === "revoked",
				expiresAt: when(row.expires),
				usedTimes: count(row.used_times),
				usageLimit: count(row.usage_limit),
			})),

		createSetupKey: async (options) => {
			const name = options.name.trim();
			if (name === "") throw new Error("a setup key needs a name (the name NetBird's key list shows)");
			if (!Number.isInteger(options.expiresInDays) || options.expiresInDays < 1 || options.expiresInDays > 365) {
				throw new Error("a setup key lasts 1 to 365 days: pick a number of days in that range");
			}
			if (!Number.isInteger(options.usageLimit) || options.usageLimit < 0 || options.usageLimit > 1) {
				throw new Error("this key is one-off — a single use; a key for more uses needs a reusable one");
			}
			const row = fields(
				await call("/setup-keys", {
					method: "POST",
					body: {
						name,
						type: "one-off",
						expires_in: options.expiresInDays * 86_400,
						usage_limit: options.usageLimit,
						auto_groups: options.autoGroups ?? [],
					},
				}),
			);
			const plainKey = text(row.key); // the API answers the plain key here, and here alone
			if (plainKey === "") {
				throw new Error(`NetBird management at ${place} minted the key but did not answer its plain text`);
			}
			const id = text(row.id);
			if (id === "") {
				throw new Error(`NetBird management at ${place} minted the key but did not answer its id`);
			}
			const stamped = when(row.expires);
			return { id, plainKey, expiresAt: stamped !== 0 ? stamped : Date.now() + options.expiresInDays * 86_400_000 };
		},

		// Revoking a key that is already revoked, or already gone, is not an error: the caller wants the key dead,
		// and it is. (The update call takes the key's whole group list, so the key is read first and its own groups
		// handed back unchanged — revoking must not quietly re-group the peers the key once enrolled.)
		revokeSetupKey: async (id) => {
			const key = encodeURIComponent(id);
			const found = await request(`/setup-keys/${key}`);
			if (found.status === 404) return;
			if (!found.ok) throw notFine(found);
			const row = fields(found.body);
			if (row.revoked === true || text(row.state) === "revoked") return;
			const saved = await request(`/setup-keys/${key}`, {
				method: "PUT",
				body: { revoked: true, auto_groups: words(row.auto_groups) },
			});
			if (saved.status === 404) return;
			if (!saved.ok) throw notFine(saved);
			if (fields(saved.body).revoked !== true) {
				throw new Error(`NetBird management at ${place} did not confirm the setup key ${id} revoked`);
			}
		},

		removePeer: async (id) => {
			const answer = await request(`/peers/${encodeURIComponent(id)}`, { method: "DELETE" });
			// Removing a peer that is already gone is not an error: the caller wants it gone, and it is.
			if (answer.status === 404) return;
			if (!answer.ok) throw notFine(answer);
		},
	};
}
