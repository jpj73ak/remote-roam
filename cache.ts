// The plugin's cache root: one place for every corner of its on-disk state (the NetBird config, the door
// certificate, OpenTunnel's state, the tailcat binary, the funnel marker), so a rename never splits the state
// between two directories and an existing install keeps its live files where they are.

import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * The plugin's cache root: `$REMOTE_ROAM_CACHE` when set (tests), else `$TAILSCALE_ROAM_CACHE` when set (kept for
 * compatibility with existing test suites), else `~/.cache/pi-remote-roam` when that directory exists or the old
 * `~/.cache/pi-tailscale-roam` does not — and otherwise the old directory, which holds live state on an install
 * made before the rename, so the renamed plugin keeps working there without moving any files.
 */
export function cacheRoot(): string {
	const current = process.env.REMOTE_ROAM_CACHE;
	if (current !== undefined && current !== "") return current;
	const previous = process.env.TAILSCALE_ROAM_CACHE;
	if (previous !== undefined && previous !== "") return previous;
	const fresh = join(homedir(), ".cache", "pi-remote-roam");
	const old = join(homedir(), ".cache", "pi-tailscale-roam");
	return existsSync(fresh) || !existsSync(old) ? fresh : old;
}

/** Directories already made private (0700) by this process. */
const privateDirs = new Set<string>();

/** Creates `dir` (and its parents) private to the server's user (0700); a directory already ours is chmodded once. */
export function ensurePrivateDir(dir: string): void {
	if (privateDirs.has(dir) && existsSync(dir)) return;
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	try {
		chmodSync(dir, 0o700);
	} catch {
		// Not ours to chmod (a mount point, say).
	}
	privateDirs.add(dir);
}
