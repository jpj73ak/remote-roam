// The Headscale half of the plugin's interface to a self-hosted Headscale control server (0.30 or newer): the API
// key kept in one small private file of the plugin's cache, and a thin REST client for what the panel needs —
// device list, remove, approve/unapprove, and one-off join keys (preauth keys) minted and deleted. The key lives
// only in that file (0600); a minted join key's plain text is answered to its caller once and kept nowhere.
// Server code only: the access kind's control decides who reaches it.
//
// The API's facts, from Headscale 0.30's own source (hscontrol/api/v2: devices.go, keys.go, settings.go):
// everything hangs off `<server>/api/v2`; a bearer admin API key (`hskey-api-…`) has full access; errors are
// Tailscale's shape `{ message, status }`; `{tailnet}` is `-` (Headscale's one tailnet):
//   GET    /api/v2/tailnet/-/devices                 → { devices: [...] } (authorized, connectedToControl, …)
//   DELETE /api/v2/device/{id}                       → {} (a device gone)
//   POST   /api/v2/device/{id}/authorized            → null (body { authorized })
//   GET    /api/v2/tailnet/-/settings                → { devicesApprovalOn, httpsEnabled, … }
//   POST   /api/v2/tailnet/-/keys                    → a key; this answer alone carries its plain `key` (≤ 50-char description, ≤ 90 days)
//   DELETE /api/v2/tailnet/-/keys/{keyId}            → {} (the key revoked; devices that joined stay until removed)

import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { cacheRoot } from "./cache.ts";

/** Where this Pi's Headscale API key lives: one small file, private to the server's user. */
function configPath(): string {
	return join(cacheRoot(), "headscale.json");
}

/** The Headscale configuration: the control server's URL and the admin API key that speaks to it. */
export type HeadscaleConfig = {
	readonly url: string;
	readonly token: string;
};

/** Reads the saved configuration; `undefined` when none is set (a missing file, or one with an empty side). */
export function readHeadscaleConfig(): HeadscaleConfig | undefined {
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

/** Checks a configuration's shape; answers its parsed URL. Plain `http` is allowed only on this machine's own
 *  addresses — that is how the tests stand a server in; a real Headscale server is always `https`. */
function checked(config: HeadscaleConfig): URL {
	let parsed: URL;
	try {
		parsed = new URL(config.url);
	} catch {
		throw new Error(
			"the Headscale URL is not an address: it comes from the Pi's own tailscale client, e.g. https://headscale.example.com",
		);
	}
	const own =
		parsed.hostname === "localhost" ||
		parsed.hostname === "127.0.0.1" ||
		parsed.hostname === "[::1]" ||
		parsed.hostname === "::1";
	if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && own)) {
		throw new Error("the Headscale URL must be https (plain http is only for this machine's own addresses)");
	}
	if (typeof config.token !== "string" || config.token.length < 10 || config.token.length > 500) {
		throw new Error(
			"the Headscale API key does not look right: paste the key `headscale api keys create` printed (10 to 500 characters)",
		);
	}
	return parsed;
}

/** Saves the configuration (validated first), private to the server's user. */
export function writeHeadscaleConfig(config: HeadscaleConfig): void {
	checked(config);
	mkdirSync(dirname(configPath()), { recursive: true, mode: 0o700 });
	writeFileSync(configPath(), `${JSON.stringify(config, null, "\t")}\n`, { mode: 0o600 });
	try {
		chmodSync(configPath(), 0o600);
	} catch {
		// The file exists; its mode was ours to set on creation.
	}
}

/** Forgets the configuration (the API key with it). A missing file is already forgotten. */
export function clearHeadscaleConfig(): void {
	rmSync(configPath(), { force: true });
}

// --- The REST client -------------------------------------------------------

/** One device of the Headscale network, as the panel reads it. */
export type HeadscaleDevice = {
	readonly id: string;
	/** The device's MagicDNS name (its FQDN, no trailing dot). */
	readonly name: string;
	/** Its tailnet IP (the first address Headscale reports). */
	readonly address: string;
	readonly user: string;
	readonly online: boolean;
	/** When the device was last seen (ISO); `""` when Headscale has nothing to say. */
	readonly lastSeen: string;
	/** Whether the device is approved (always true unless device approval is on). */
	readonly authorized: boolean;
	readonly os: string;
};

/** The tailnet settings the plugin cares about. */
export type HeadscaleSettings = {
	readonly devicesApprovalOn: boolean;
	/** Whether the server has certificates for nodes configured (`dns.certificates`) — Serve's HTTPS. */
	readonly httpsEnabled: boolean;
};

/** A freshly minted join key: its id, when it dies, and its plain text — answered once here, kept nowhere. */
export type HeadscaleKeyMint = {
	readonly id: string;
	readonly plainKey: string;
	readonly expiresAt: number;
};

/** What a new join key is made of. */
export type HeadscaleCreateKeyOptions = {
	/** Headscale's key description (≤ 50 characters). */
	readonly description: string;
	readonly expiresInDays: number;
	readonly preauthorized: boolean;
};

/** The client a panel drives: plain data in, plain-English errors out. */
export type HeadscaleApi = {
	settings(): Promise<HeadscaleSettings>;
	devices(): Promise<HeadscaleDevice[]>;
	removeDevice(id: string): Promise<void>;
	authorizeDevice(id: string, authorized: boolean): Promise<void>;
	createKey(options: HeadscaleCreateKeyOptions): Promise<HeadscaleKeyMint>;
	deleteKey(id: string): Promise<void>;
};

function text(value: unknown): string {
	return typeof value === "string" ? value : typeof value === "number" && Number.isFinite(value) ? String(value) : "";
}

/** Clips an untrusted string to its contract's maximum length. */
function clip(value: string, max: number): string {
	return value.length > max ? value.slice(0, max) : value;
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

/** The client for one Headscale server. Every problem names that server in plain words. */
export function headscaleApi(config: HeadscaleConfig): HeadscaleApi {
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

	/** One request to the Headscale API. Never a raw fetch error; a 401/403 names the API key, not the stack. */
	async function request(path: string, init: { method?: string; body?: unknown } = {}): Promise<Answer> {
		let response: Response;
		try {
			response = await fetch(`${origin}/api/v2${path}`, {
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
			throw new Error(`Headscale at ${place} is not reachable: ${unreachable(error)}`);
		}
		if (response.status === 401 || response.status === 403) {
			throw new Error(
				`Headscale at ${place} refused the API key (HTTP ${response.status}): make one with \`headscale api keys create --user <you>\` and save it again`,
			);
		}
		let raw = "";
		try {
			raw = await response.text();
		} catch (error) {
			throw new Error(`Headscale at ${place} is not reachable: ${unreachable(error)}`);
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
		if (answer.status === 404 && said === "") {
			return new Error(
				`Headscale at ${place} answered HTTP 404: device and key management needs Headscale 0.30 or newer at this address`,
			);
		}
		return new Error(
			`Headscale at ${place} answered HTTP ${answer.status}${said === "" ? "" : `: ${said.slice(0, 200)}`}`,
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
			throw new Error(`Headscale at ${place} answered something that is not JSON we understand`);
		}
		return body as Record<string, unknown>;
	}

	return {
		settings: async () => {
			const row = fields(await call("/tailnet/-/settings"));
			return {
				devicesApprovalOn: row.devicesApprovalOn === true,
				httpsEnabled: row.httpsEnabled === true,
			};
		},

		devices: async () => {
			const row = fields(await call("/tailnet/-/devices"));
			return rows(row.devices)
				.slice(0, 1000)
				.map((device) => {
					const addresses = Array.isArray(device.addresses)
						? device.addresses.filter((one): one is string => typeof one === "string" && one !== "")
						: [];
					return {
						id: clip(text(device.id) || text(device.nodeId), 100),
						name: clip(text(device.name) || text(device.hostname), 300),
						address: clip(addresses.find((one) => one.includes(".")) ?? addresses[0] ?? "", 100),
						user: clip(text(device.user), 200),
						online: device.connectedToControl === true,
						lastSeen: clip(text(device.lastSeen), 80),
						authorized: device.authorized === true,
						os: clip(text(device.os), 100),
					};
				});
		},

		// Removing a device that is already gone is not an error: the caller wants it gone, and it is.
		removeDevice: async (id) => {
			const answer = await request(`/device/${encodeURIComponent(id)}`, { method: "DELETE" });
			if (answer.status === 404) return;
			if (!answer.ok) throw notFine(answer);
		},

		authorizeDevice: async (id, authorized) => {
			await call(`/device/${encodeURIComponent(id)}/authorized`, {
				method: "POST",
				body: { authorized },
			});
		},

		createKey: async (options) => {
			const description = options.description.trim();
			if (description === "") throw new Error("a Headscale key needs a description (its key list shows it)");
			if (description.length > 50) throw new Error("a Headscale key description is at most 50 characters");
			if (!Number.isInteger(options.expiresInDays) || options.expiresInDays < 1 || options.expiresInDays > 90) {
				throw new Error("a Headscale join key lasts 1 to 90 days: pick a number of days in that range");
			}
			const row = fields(
				await call("/tailnet/-/keys", {
					method: "POST",
					body: {
						capabilities: {
							devices: {
								create: {
									reusable: false,
									ephemeral: false,
									preauthorized: options.preauthorized,
									tags: [],
								},
							},
						},
						expirySeconds: options.expiresInDays * 86_400,
						description,
					},
				}),
			);
			const plainKey = text(row.key); // the API answers the plain key here, and here alone
			if (plainKey === "") {
				throw new Error(`Headscale at ${place} minted the key but did not answer its plain text`);
			}
			const stamped = when(row.expires);
			const id = text(row.id);
			if (id === "") {
				throw new Error(`Headscale at ${place} minted the key but did not answer its id`);
			}
			return {
				id,
				plainKey,
				expiresAt: stamped !== 0 ? stamped : Date.now() + options.expiresInDays * 86_400_000,
			};
		},

		// Deleting a key that is already gone is not an error: the caller wants it dead, and it is.
		deleteKey: async (id) => {
			const answer = await request(`/tailnet/-/keys/${encodeURIComponent(id)}`, { method: "DELETE" });
			if (answer.status === 404) return;
			if (!answer.ok) throw notFine(answer);
		},
	};
}
