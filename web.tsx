// The access thing on the page: one panel for everything — this Pi's tailnet address and its ways in (Serve, the public
// funnel, the bridge, OpenTunnel, NetBird — and the tailnet's peers), the people here (who's who, adding a person), links
// and their QR codes, and the link ledger. Five tabs: Tailscale, OpenTunnel, NetBird, People, Links & QR (the last two
// kept mounted, so a made link or a half-filled form survives switching tabs). Configuration: one in Pi, on Settings.

import {
	Button,
	Card,
	Chip,
	CopyButton,
	Heading,
	KeyValue,
	Separator,
	Stack,
	Tabs,
	Text,
} from "@earendil-works/elanor-react";
import {
	AllPeople,
	BACKGROUND_CONTEXT,
	defineFacet,
	idOf,
	type PersonId,
	PI_WORKSPACE,
	Translations,
} from "@earendil-works/pi-roam/v1";
import {
	ErrorLine,
	LanIcon,
	type ThingViewProps,
	thingPage,
	useAction,
	useHeld,
	useMessages,
	useThing,
	useThings,
} from "@earendil-works/pi-roam/v1/web";
import { type SharePartProps, ShareParts } from "@earendil-works/pi-roam/v1/web/things";
import QRCode from "qrcode";
import { type CSSProperties, memo, type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import {
	AccessKind,
	AccessView,
	type BridgeStateData,
	type ControlServerData,
	type HeadscaleDeviceData,
	type HeadscaleKeyAnswerData,
	type HeadscaleStatusData,
	type InviteRole,
	type LedgerEntryData,
	type LinkData,
	type LinkId,
	type LinkVia,
	type NetbirdKeyAnswerData,
	type NetbirdPeerData,
	type NetbirdStatusData,
	type StatusData,
	type TunnelStateData,
	type WhoRowData,
} from "./contract.ts";
import { messages } from "./messages.ts";

/** What the view reads: the whole state. */
export const ACCESS_READ = [
	"hostname",
	"tailnet",
	"url",
	"serveOn",
	"funnelOn",
	"funnelExpiresAt",
	"peers",
	"publicHost",
	"updatedAt",
	"lastError",
] as const;

// --- The panel's own bits of design ----------------------------------------

const SURFACE: CSSProperties = {
	borderRadius: 10,
	border: "1px solid rgba(140, 140, 140, 0.28)",
	padding: "10px 12px",
};

const MONO: CSSProperties = { fontFamily: "ui-monospace, monospace", fontSize: "12.5px" };

const MUTED: CSSProperties = { opacity: 0.7, fontSize: "12.5px" };

const FIELD: CSSProperties = { ...SURFACE, ...MONO, minWidth: 0 };

function Row({
	gap = 10,
	between = false,
	style,
	role,
	"aria-label": ariaLabel,
	children,
}: {
	gap?: number;
	between?: boolean;
	style?: CSSProperties;
	role?: string;
	"aria-label"?: string;
	children: ReactNode;
}) {
	const group = {
		...(role === undefined ? {} : { role }),
		...(ariaLabel === undefined ? {} : { "aria-label": ariaLabel }),
	};
	return (
		<div
			{...group}
			style={{
				display: "flex",
				flexDirection: "row",
				alignItems: "center",
				flexWrap: "wrap",
				gap,
				width: between ? "100%" : undefined,
				justifyContent: between ? "space-between" : undefined,
				...style,
			}}
		>
			{children}
		</div>
	);
}

/** One block of the panel: its heading, a line saying what it is for, and its content — the same look throughout. */
function Section({
	part,
	title,
	hint,
	children,
}: {
	readonly part: string;
	readonly title: string;
	readonly hint?: string;
	readonly children: ReactNode;
}) {
	return (
		<section data-tailscale-part={part} style={{ display: "flex", flexDirection: "column", gap: 10 }}>
			<div>
				<Heading level={3} size={5}>
					{title}
				</Heading>
				{hint !== undefined && <Text style={MUTED}>{hint}</Text>}
			</div>
			{children}
		</section>
	);
}

/** A byte count as words (`1.2 MB`). */
function bytesOf(n: number): string {
	if (n >= 1e9) return `${(n / 1e9).toFixed(1)} GB`;
	if (n >= 1e6) return `${(n / 1e6).toFixed(1)} MB`;
	if (n >= 1e3) return `${Math.round(n / 1e3)} KB`;
	return `${n} B`;
}

/** A tab's state dot: green while its way in is up, amber for a problem, nothing while it is off. */
type TabState = "on" | "warn";
function TabDot({ state }: { readonly state: TabState | undefined }) {
	if (state === undefined) return null;
	const color =
		state === "warn"
			? "var(--elanor-color-semantic-warning, #c98a00)"
			: "var(--elanor-color-semantic-positive, #2e8b57)";
	return (
		<span
			aria-hidden="true"
			data-tab-dot={state}
			style={{ display: "inline-block", width: 8, height: 8, borderRadius: "50%", background: color, marginLeft: 6 }}
		/>
	);
}

/** A state chip: `on` reads positive (or cautionary for the funnel), `off` neutral. */
function StateChip({ on, label, caution = false }: { on: boolean; label: string; caution?: boolean }) {
	return (
		<Chip.Root variant="soft" semantic={on ? (caution ? "warning" : "positive") : "neutral"} data-chip={label}>
			<Chip.Label>{label}</Chip.Label>
		</Chip.Root>
	);
}

export default defineFacet((_host, self) => {
	thingPage(self, AccessKind, {
		title: messages.message("kindTitle"),
		icon: LanIcon,
		// One in Pi, shaping how this Pi is reached: on the Settings face, not in "+ New".
		configuration: true,
		views: [
			{ id: AccessView, title: messages.message("view"), area: "main", component: AccessScreen, read: ACCESS_READ },
		],
	});
	// The guest funnel, right in the Share dialog where a guest's link is made.
	self.contribute(ShareParts, [{ slot: "share", part: "guest-funnel", order: 100, component: GuestFunnelPart }]);
	self.contribute(Translations, messages.translations);
});

/** Guards an async loader against stale answers and after unmount: `const fresh = useFreshGuard(); ... const
 *  isFresh = fresh(); ... if (isFresh()) setX(...)` — only the newest call of that guard may set state. */
function useFreshGuard(): () => () => boolean {
	const alive = useRef(true);
	const seen = useRef(0);
	useEffect(() => {
		alive.current = true;
		return () => {
			alive.current = false;
		};
	}, []);
	return useCallback(() => {
		const id = ++seen.current;
		return () => alive.current && seen.current === id;
	}, []);
}

/** What the funnel part reads of the access thing. */
const FUNNEL_READ = ["funnelOn", "funnelExpiresAt"] as const;

/** The guest funnel atop a Share: its state, and buttons to open it for a guest's visit, or close it now. */
function GuestFunnelPart(_props: SharePartProps) {
	const { t } = useMessages(messages);
	const list = useThings(PI_WORKSPACE, { kind: AccessKind });
	const row = list.kind === "ready" ? list.rows.find((candidate) => !candidate.hidden) : undefined;
	const id = row === undefined ? undefined : idOf(AccessKind, row);
	const hold = useThing(AccessKind, PI_WORKSPACE, id, FUNNEL_READ);
	const held = hold.kind === "ready" ? hold.held : undefined;
	const control = held?.can.control;
	const action = useAction(held);
	const [duration, setDuration] = useState("1h");
	if (row === undefined || held === undefined || control === undefined) return null;
	const open = held.data.funnelOn === true;
	const closes = held.data.funnelExpiresAt ?? null;
	const closesAt =
		closes === null ? "" : new Date(closes).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
	return (
		<Stack gap="small" data-share-part="guest-funnel">
			<Heading level={3} size={5}>
				{t("funnelTitle")}
			</Heading>
			<Text>
				{t("funnelLine")}{" "}
				{open
					? closesAt === ""
						? t("funnelOpen")
						: `${t("funnelOpen")}, ${t("funnelUntil")} ${closesAt}`
					: t("funnelClosed")}
			</Text>
			<Stack gap="small" direction="row">
				<span style={MUTED}>{t("validFor")}</span>
				<DurationSelect value={duration} onChange={setDuration} label={t("validFor")} />
				<Button
					pending={action.pending}
					disabled={action.pending}
					onClick={() => void action.run((ctx) => control.funnelStart({ duration }, ctx))}
				>
					{t("funnelOn")}
				</Button>
				{open && (
					<Button
						pending={action.pending}
						disabled={action.pending}
						onClick={() => void action.run((ctx) => control.funnelStop({}, ctx))}
					>
						{t("funnelOff")}
					</Button>
				)}
			</Stack>
			<ErrorLine text={action.error} />
		</Stack>
	);
}

/** One tailnet peer: online dot, name, OS, its path as a chip, and its traffic. */
const PeerRow = memo(function PeerRow({ peer }: { readonly peer: StatusData["peers"][number] }) {
	const how = peer.online ? (peer.direct ? "direct" : peer.relay !== "" ? `relay ${peer.relay}` : "relay") : "offline";
	const seen = peer.online ? "" : peer.lastSeen === "" ? "" : ` · ${peer.lastSeen.slice(0, 10)}`;
	return (
		<Row gap={10} data-peer={peer.name} style={SURFACE}>
			<span
				aria-hidden
				style={{
					width: 8,
					height: 8,
					borderRadius: "50%",
					flex: "0 0 auto",
					background: peer.online ? "var(--elanor-color-semantic-positive, #2e9e5b)" : "rgba(140,140,140,0.55)",
				}}
			/>
			<strong style={{ fontSize: "13.5px" }}>{peer.name}</strong>
			<span style={MUTED}>{peer.os || "unknown"}</span>
			<Chip.Root variant="outline" semantic={how === "direct" ? "positive" : "neutral"} density="compact">
				<Chip.Label>{how}</Chip.Label>
			</Chip.Root>
			<span style={{ ...MUTED, marginLeft: "auto", ...MONO }}>
				↓{bytesOf(peer.rx)} · ↑{bytesOf(peer.tx)}
				{seen}
			</span>
		</Row>
	);
});

/** One NetBird peer: name, NetBird address, connected or offline, when last seen, its user — and Remove. */
const NetbirdPeerRow = memo(function NetbirdPeerRow({
	peer,
	armed,
	removing,
	onArm,
	onRemove,
}: {
	readonly peer: NetbirdPeerData;
	readonly armed: boolean;
	readonly removing: boolean;
	readonly onArm: (peer: NetbirdPeerData) => void;
	readonly onRemove: (peer: NetbirdPeerData) => void;
}) {
	const { t } = useMessages(messages);
	const seen =
		peer.lastSeen === ""
			? "—"
			: new Date(peer.lastSeen).toLocaleString([], {
					month: "short",
					day: "numeric",
					hour: "2-digit",
					minute: "2-digit",
				});
	return (
		<Row gap={8} data-netbird-peer={peer.id} style={SURFACE}>
			<span
				aria-hidden
				style={{
					width: 8,
					height: 8,
					borderRadius: "50%",
					flex: "0 0 auto",
					background: peer.connected ? "var(--elanor-color-semantic-positive, #2e9e5b)" : "rgba(140,140,140,0.55)",
				}}
			/>
			<strong style={{ fontSize: "13.5px" }}>{peer.name}</strong>
			<code style={MONO}>{peer.address}</code>
			<span style={MUTED}>{peer.connected ? t("netbirdConnected") : t("offline")}</span>
			<span style={MUTED}>{t("netbirdLastSeen").replace("{when}", seen)}</span>
			<span style={MUTED}>{peer.user}</span>
			<Button
				hierarchy="secondary"
				semantic="negative"
				pending={removing}
				disabled={removing}
				onClick={() => (armed ? onRemove(peer) : onArm(peer))}
			>
				{armed ? t("netbirdRemoveSure").replace("{name}", peer.name) : t("netbirdRemove")}
			</Button>
		</Row>
	);
});

/** A bounded cache of locally rendered QR SVGs by text (an origin's QR never changes). */
const QR_SVG_CACHE = new Map<string, string>();
const QR_SVG_CACHE_MAX = 16;

/** A QR code as SVG, made here for an address the server gave no code for. */
async function qrSvgOf(text: string): Promise<string> {
	const cached = QR_SVG_CACHE.get(text);
	if (cached !== undefined) return cached;
	const svg = await QRCode.toString(text, { type: "svg", margin: 1, width: 240 });
	if (QR_SVG_CACHE.size >= QR_SVG_CACHE_MAX) {
		const oldest = QR_SVG_CACHE.keys().next().value;
		if (oldest !== undefined) QR_SVG_CACHE.delete(oldest);
	}
	QR_SVG_CACHE.set(text, svg);
	return svg;
}

/** The NetBird door address as a QR code, made here (the server gives the door no code of its own). */
const NetbirdDoorQr = memo(function NetbirdDoorQr({ origin }: { readonly origin: string }) {
	const [svg, setSvg] = useState("");
	useEffect(() => {
		let live = true;
		void qrSvgOf(origin)
			.then((made) => {
				if (live) setSvg(made);
			})
			.catch(() => {
				if (live) setSvg("");
			});
		return () => {
			live = false;
		};
	}, [origin]);
	if (svg === "") return null;
	return (
		<span
			data-tailscale-netbird-door-qr
			style={{
				background: "#fff",
				padding: 10,
				borderRadius: 10,
				alignSelf: "flex-start",
				lineHeight: 0,
			}}
			// biome-ignore lint/security/noDangerouslySetInnerHtml: QR SVG is generated locally by the qrcode library from a server URL
			dangerouslySetInnerHTML={{ __html: svg }}
		/>
	);
});

/** A made link's display: its URL with a copy button, and the QR on white. */
const LinkShow = memo(function LinkShow({ answer }: { readonly answer: LinkData }) {
	return (
		<Stack gap="small" data-tailscale-qr>
			<Row gap={8} between>
				<code
					style={{
						...MONO,
						...SURFACE,
						padding: "6px 10px",
						flex: "1 1 240px",
						minWidth: 0,
						overflowWrap: "anywhere",
					}}
				>
					{answer.url}
				</code>
				<CopyButton value={answer.url} aria-label="Copy link" />
			</Row>
			<span
				data-tailscale-qr-svg
				style={{ background: "#fff", padding: 10, borderRadius: 10, alignSelf: "flex-start", lineHeight: 0 }}
				// biome-ignore lint/security/noDangerouslySetInnerHtml: QR SVG is generated locally by the qrcode library from a server URL
				dangerouslySetInnerHTML={{ __html: answer.svg }}
			/>
		</Stack>
	);
});

/** The word each ledger purpose, channel and state is shown with (the messages' keys). */
const PURPOSE_WORDS = {
	"owner-login": "ledgerOwnerLogin",
	invite: "ledgerInvite",
	recovery: "ledgerRecovery",
	bridge: "ledgerBridge",
	door: "ledgerDoor",
	"netbird-key": "netbirdLedgerKey",
	"headscale-key": "headscaleLedgerKey",
} as const;
const CHANNEL_WORDS = {
	tailnet: "ledgerChannelTailnet",
	funnel: "ledgerChannelFunnel",
	bridge: "ledgerChannelBridge",
	opentunnel: "ledgerChannelOpenTunnel",
	netbird: "netbirdLedgerChannel",
	headscale: "headscaleLedgerChannel",
} as const;
const STATE_WORDS = {
	live: "ledgerStateLive",
	expired: "ledgerStateExpired",
	replaced: "ledgerStateReplaced",
	revoked: "ledgerStateRevoked",
} as const;

/** Every time a door, bridge or link can be opened for: 10 minutes to 3 months (months are 30 days). */
const DURATION_CHOICES = [
	{ value: "10m", key: "duration10m", ms: 10 * 60_000 },
	{ value: "15m", key: "duration15m", ms: 15 * 60_000 },
	{ value: "30m", key: "duration30m", ms: 30 * 60_000 },
	{ value: "1h", key: "duration1h", ms: 60 * 60_000 },
	{ value: "2h", key: "duration2h", ms: 2 * 60 * 60_000 },
	{ value: "4h", key: "duration4h", ms: 4 * 60 * 60_000 },
	{ value: "8h", key: "duration8h", ms: 8 * 60 * 60_000 },
	{ value: "12h", key: "duration12h", ms: 12 * 60 * 60_000 },
	{ value: "16h", key: "duration16h", ms: 16 * 60 * 60_000 },
	{ value: "1d", key: "duration1d", ms: 24 * 60 * 60_000 },
	{ value: "2d", key: "duration2d", ms: 2 * 24 * 60 * 60_000 },
	{ value: "5d", key: "duration5d", ms: 5 * 24 * 60 * 60_000 },
	{ value: "7d", key: "duration7d", ms: 7 * 24 * 60 * 60_000 },
	{ value: "14d", key: "duration14d", ms: 14 * 24 * 60 * 60_000 },
	{ value: "30d", key: "duration30d", ms: 30 * 24 * 60 * 60_000 },
	{ value: "60d", key: "duration60d", ms: 60 * 24 * 60 * 60_000 },
	{ value: "90d", key: "duration90d", ms: 90 * 24 * 60 * 60_000 },
] as const;

/** One shared time picker for the funnel, bridge, OpenTunnel and sign-in links: the same look and choices everywhere. */
const DurationSelect = memo(function DurationSelect({
	value,
	onChange,
	label,
}: {
	readonly value: string;
	readonly onChange: (value: string) => void;
	readonly label: string;
}) {
	const { t } = useMessages(messages);
	return (
		<select
			value={value}
			onChange={(event) => onChange(event.target.value)}
			aria-label={label}
			data-duration-select
			style={{ ...SURFACE, minWidth: 0 }}
		>
			{DURATION_CHOICES.map((choice) => (
				<option key={choice.value} value={choice.value}>
					{t(choice.key)}
				</option>
			))}
		</select>
	);
});

/** When something in the ledger happened, short ("27 Dec, 22:10"). */
function whenOf(ms: number): string {
	return new Date(ms).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

/** One ledger row: who it is for (or Unnamed), what it is, the door it travels, when it was made, and where it stands. */
const LedgerRow = memo(function LedgerRow({
	entry,
	onRelabel,
	onRevoke,
	revoking = false,
	onRemove,
	removing = false,
}: {
	readonly entry: LedgerEntryData;
	readonly onRelabel?: (link: LinkId, intendedFor: string) => Promise<boolean>;
	readonly onRevoke?: (link: LinkId) => Promise<boolean>;
	readonly revoking?: boolean;
	readonly onRemove?: (link: LinkId) => Promise<boolean>;
	readonly removing?: boolean;
}) {
	const { t } = useMessages(messages);
	const [editing, setEditing] = useState(false);
	const [draft, setDraft] = useState(entry.intendedFor);
	const [saving, setSaving] = useState(false);
	const made = t("ledgerMade").replace("{when}", whenOf(entry.madeAt));
	const ends = entry.expiresAt === null ? "" : ` · ${t("ledgerEnds").replace("{when}", whenOf(entry.expiresAt))}`;
	// A door row with no owner-given name is the door itself (anyone holding its QR), not an unnamed link.
	const shownName =
		entry.intendedFor !== ""
			? entry.intendedFor
			: entry.purpose === "door"
				? t("ledgerDoorName")
				: t("ledgerUnnamed");
	// What a live row can be revoked here: an OpenTunnel link route (not the door's own address), a tailnet/funnel
	// sign-in link (recovery or owner login), the tailcat bridge, a NetBird setup key or a Headscale join key
	// (their keys die with it).
	const revocable =
		entry.channel === "opentunnel"
			? entry.purpose !== "door"
			: entry.purpose === "recovery" ||
				entry.purpose === "owner-login" ||
				entry.purpose === "bridge" ||
				entry.purpose === "netbird-key" ||
				entry.purpose === "headscale-key";
	const note =
		entry.state !== "live"
			? ""
			: entry.purpose === "door" && entry.channel === "opentunnel"
				? t("ledgerDoorNote")
				: entry.purpose === "invite" && entry.channel !== "opentunnel"
					? t("ledgerInviteNote")
					: entry.channel === "netbird"
						? t("netbirdLedgerNote")
						: entry.channel === "headscale"
							? t("headscaleLedgerNote")
							: "";
	const activity =
		entry.lastUsedAt === null || entry.uses === 0
			? ""
			: entry.uses === 1
				? t("ledgerUsedOnce").replace("{when}", whenOf(entry.lastUsedAt))
				: t("ledgerUsed").replace("{n}", String(entry.uses)).replace("{when}", whenOf(entry.lastUsedAt));
	const save = async () => {
		if (onRelabel === undefined) return;
		setSaving(true);
		const done = await onRelabel(entry.link, draft.trim());
		setSaving(false);
		if (done) setEditing(false);
	};
	return (
		<Row gap={8} data-ledger-link={entry.link} style={SURFACE}>
			{editing ? (
				<>
					<input
						value={draft}
						onChange={(event) => setDraft(event.target.value)}
						placeholder={t("inviteForPlaceholder")}
						aria-label={t("ledgerEdit")}
						style={{ ...FIELD, flex: "1 1 140px" }}
					/>
					<Button hierarchy="secondary" pending={saving} disabled={saving} onClick={() => void save()}>
						{t("ledgerSave")}
					</Button>
					<Button
						hierarchy="secondary"
						disabled={saving}
						onClick={() => {
							setDraft(entry.intendedFor);
							setEditing(false);
						}}
					>
						{t("ledgerCancel")}
					</Button>
				</>
			) : (
				<>
					<strong style={{ fontSize: "13.5px" }}>{shownName}</strong>
					{onRelabel !== undefined && (
						<Button
							hierarchy="secondary"
							aria-label={t("ledgerEdit")}
							onClick={() => {
								setDraft(entry.intendedFor);
								setEditing(true);
							}}
						>
							{t("ledgerEdit")}
						</Button>
					)}
				</>
			)}
			<Chip.Root variant="outline" density="compact">
				<Chip.Label>{t(PURPOSE_WORDS[entry.purpose])}</Chip.Label>
			</Chip.Root>
			<Chip.Root
				variant="outline"
				density="compact"
				semantic={entry.channel === "funnel" || entry.channel === "opentunnel" ? "warning" : "neutral"}
			>
				<Chip.Label>{t(CHANNEL_WORDS[entry.channel])}</Chip.Label>
			</Chip.Root>
			<span style={MUTED}>
				{made}
				{ends}
			</span>
			<Chip.Root variant="soft" density="compact" semantic={entry.state === "live" ? "positive" : "neutral"}>
				<Chip.Label>{t(STATE_WORDS[entry.state])}</Chip.Label>
			</Chip.Root>
			{entry.state === "live" && onRevoke !== undefined && revocable && (
				<Button
					hierarchy="secondary"
					semantic="negative"
					pending={revoking}
					disabled={revoking}
					title={
						entry.channel === "netbird"
							? t("netbirdLedgerNote")
							: entry.channel === "headscale"
								? t("headscaleLedgerNote")
								: undefined
					}
					onClick={() => void onRevoke(entry.link)}
				>
					{t("ledgerRevoke")}
				</Button>
			)}
			{entry.state !== "live" && onRemove !== undefined && (
				<Button
					hierarchy="secondary"
					pending={removing}
					disabled={removing}
					onClick={() => void onRemove(entry.link)}
				>
					{t("ledgerRemove")}
				</Button>
			)}
			{activity !== "" && (
				<span style={MUTED} data-ledger-activity={entry.uses}>
					{activity}
				</span>
			)}
			{note !== "" && <span style={MUTED}>{note}</span>}
		</Row>
	);
});

/** The ledger: live links first (named, then unnamed apart), then the History of expired, replaced and revoked ones. */
const LedgerSection = memo(function LedgerSection({
	ledger,
	onRelabel,
	onRevoke,
	revoking,
	onRemove,
	removing,
	onClearHistory,
	clearing = false,
}: {
	readonly ledger: readonly LedgerEntryData[] | undefined;
	readonly onRelabel?: (link: LinkId, intendedFor: string) => Promise<boolean>;
	readonly onRevoke?: (link: LinkId) => Promise<boolean>;
	readonly revoking?: LinkId;
	readonly onRemove?: (link: LinkId) => Promise<boolean>;
	readonly removing?: LinkId;
	readonly onClearHistory?: () => Promise<boolean>;
	readonly clearing?: boolean;
}) {
	const { t } = useMessages(messages);
	const [historyOpen, setHistoryOpen] = useState(false);
	const entries = ledger ?? [];
	const isNamed = (entry: LedgerEntryData) => entry.intendedFor !== "" || entry.purpose === "door";
	const live = entries.filter((entry) => entry.state === "live");
	const history = entries.filter((entry) => entry.state !== "live");
	const liveNamed = live.filter(isNamed);
	const liveUnnamed = live.filter((entry) => !isNamed(entry));
	const rowOf = (entry: LedgerEntryData, fromHistory: boolean) => (
		<LedgerRow
			key={entry.link}
			entry={entry}
			onRelabel={onRelabel}
			onRevoke={onRevoke}
			revoking={revoking === entry.link}
			onRemove={fromHistory ? onRemove : undefined}
			removing={removing === entry.link}
		/>
	);
	return (
		<Section part="ledger" title={t("ledgerTitle")} hint={t("ledgerLine")}>
			{ledger !== undefined && (
				<Stack gap="small">
					{entries.length === 0 ? (
						<Text style={MUTED}>{t("ledgerEmpty")}</Text>
					) : (
						<>
							{live.length === 0 ? (
								<Text style={MUTED}>{t("ledgerNoLive")}</Text>
							) : (
								<>
									{liveNamed.map((entry) => rowOf(entry, false))}
									{liveUnnamed.length > 0 && (
										<>
											<Row gap={8} between>
												<span style={{ fontSize: "12.5px", fontWeight: 600 }}>{t("ledgerUnnamed")}</span>
												<span style={MUTED}>{t("ledgerUnnamedHint")}</span>
											</Row>
											{liveUnnamed.map((entry) => rowOf(entry, false))}
										</>
									)}
								</>
							)}
							{history.length > 0 && (
								<>
									<Row gap={8} between>
										<Button
											hierarchy="secondary"
											aria-expanded={historyOpen}
											onClick={() => setHistoryOpen((open) => !open)}
										>
											{(historyOpen ? t("ledgerHideHistory") : t("ledgerShowHistory")).replace(
												"{count}",
												String(history.length),
											)}
										</Button>
										{historyOpen && onClearHistory !== undefined && (
											<Button
												hierarchy="secondary"
												semantic="negative"
												pending={clearing}
												disabled={clearing}
												onClick={() => void onClearHistory()}
											>
												{t("ledgerClearHistory")}
											</Button>
										)}
									</Row>
									{historyOpen && history.map((entry) => rowOf(entry, true))}
								</>
							)}
						</>
					)}
				</Stack>
			)}
		</Section>
	);
});

/** One person: their own name, the owner's word for who they are, and (owner only) remove. */
const WhoLine = memo(function WhoLine({
	row,
	onAlias,
	removable,
	busy,
	removing,
	onArm,
	onRemove,
}: {
	readonly row: WhoRowData;
	readonly onAlias: (person: PersonId, alias: string) => Promise<boolean>;
	readonly removable: boolean;
	readonly busy: boolean;
	readonly removing: boolean;
	readonly onArm: (row: WhoRowData) => void;
	readonly onRemove: (row: WhoRowData) => void;
}) {
	const { t } = useMessages(messages);
	const [draft, setDraft] = useState(row.alias);
	const [saving, setSaving] = useState(false);
	const changed = draft.trim() !== row.alias;
	const save = async () => {
		setSaving(true);
		await onAlias(row.person, draft.trim());
		setSaving(false);
	};
	return (
		<Row gap={8} data-who-person={row.person} style={SURFACE}>
			<strong style={{ fontSize: "13.5px", minWidth: 60 }}>{row.name}</strong>
			<input
				value={draft}
				onChange={(event) => setDraft(event.target.value)}
				placeholder={t("whoPlaceholder")}
				aria-label={`${t("whoTitle")}: ${row.name}`}
				style={{ ...FIELD, flex: "1 1 140px" }}
			/>
			<Button hierarchy="secondary" pending={saving} disabled={!changed || saving} onClick={() => void save()}>
				{t("whoSave")}
			</Button>
			{removable && (
				<Button
					semantic="negative"
					pending={busy && removing}
					disabled={busy}
					onClick={() => (removing ? onRemove(row) : onArm(row))}
				>
					{removing ? t("recoveryRemoveSure").replace("{name}", row.name) : t("recoveryRemove")}
				</Button>
			)}
		</Row>
	);
});

/**
 * The people of this Pi, one row each: who the owner says they are (an alias, saved per person) and removal.
 * Sign-in links and invites are made below, in Links & QR, where the door a link opens on is chosen. Admin's alone.
 */
const PeopleSection = memo(function PeopleSection({
	who,
	onAlias,
	onChanged,
}: {
	readonly who: readonly WhoRowData[] | undefined;
	readonly onAlias: (person: PersonId, alias: string) => Promise<boolean>;
	readonly onChanged: () => void;
}) {
	const { t } = useMessages(messages);
	// Removing a person is Pi Roam's own owner act: `AllPeople.removePerson` (its All-people page holds it the same way).
	const actsHold = useHeld(AllPeople, {}, []);
	const acts = actsHold.kind === "ready" ? actsHold.held.plain : undefined;
	const [removing, setRemoving] = useState<PersonId | undefined>(undefined);
	const [busy, setBusy] = useState<PersonId | undefined>(undefined);
	const [error, setError] = useState<string | null>(null);
	// Removing a person is Pi Roam's own owner act (`AllPeople.removePerson`): one commit takes their row, every
	// role row and group membership naming them, revokes the invite links they made, and the sign-in plugin's
	// removed-persons step ends their sign-ins and closes their links. Owners are never removable; the button
	// asks twice before it calls.
	const remove = useCallback(
		async (row: WhoRowData) => {
			if (acts === undefined) return;
			setError(null);
			setBusy(row.person);
			try {
				await acts.removePerson({ person: row.person }, BACKGROUND_CONTEXT);
				setRemoving(undefined);
				onChanged();
			} catch (cause) {
				setError(cause instanceof Error ? cause.message : String(cause));
				setRemoving(undefined);
			} finally {
				setBusy(undefined);
			}
		},
		[acts, onChanged],
	);
	const armRemove = useCallback((row: WhoRowData) => setRemoving(row.person), []);
	const rows = who ?? [];
	const chosen = rows.find((row) => row.person === removing);
	return (
		<Section part="people" title={t("whoTitle")} hint={t("whoLine")}>
			{rows.length === 0 ? (
				<Text style={MUTED}>{t("none")}</Text>
			) : (
				<Stack gap="small">
					{rows.map((row) => (
						<WhoLine
							key={row.person}
							row={row}
							onAlias={onAlias}
							removable={acts !== undefined && !row.owner}
							busy={busy === row.person}
							removing={removing === row.person}
							onArm={armRemove}
							onRemove={remove}
						/>
					))}
				</Stack>
			)}
			{chosen !== undefined && <Text style={MUTED}>{t("recoveryRemoveLine")}</Text>}
			<ErrorLine text={error ?? undefined} />
		</Section>
	);
});

/** The access panel (Remote Access): five tabs — Tailscale (the address, Ways in, the tailnet peers), OpenTunnel (its door line and door), NetBird (its line and section), People (who's who, adding a person, invites not yet joined), and Links & QR (the link builder and the link ledger). The last two panels stay mounted across tabs. */
function AccessScreen({ held }: ThingViewProps<typeof AccessKind, typeof ACCESS_READ>) {
	const { t } = useMessages(messages);
	const status = held.data as StatusData;
	const control = held.can.control;
	const action = useAction(held);
	const bridgeRead = useAction(held);
	const readBridge = bridgeRead.overlap;
	const controlRead = useAction(held);
	const readControlServer = controlRead.overlap;
	// The control server the `tailscale` client is joined to (Tailscale or a self-hosted Headscale), read fresh: it
	// lives in no stored row. Undefined until the read answers — the panel then behaves as plain Tailscale.
	const [controlSrv, setControlSrv] = useState<ControlServerData | undefined>(undefined);
	const isHeadscale = controlSrv?.server === "headscale";
	const freshControl = useFreshGuard();
	const reloadControl = useCallback(async () => {
		if (control === undefined) return;
		const isFresh = freshControl();
		const answer = await readControlServer((ctx) => control.controlServer({}, ctx));
		if (!isFresh()) return;
		if (answer.kind === "done") setControlSrv(answer.value);
	}, [control, readControlServer, freshControl]);
	useEffect(() => {
		if (control !== undefined) void reloadControl();
	}, [control, reloadControl]);
	const bridgeAction = useAction(held);
	const bridgeRun = bridgeAction.overlap;
	const tunnelRead = useAction(held);
	const readTunnel = tunnelRead.overlap;
	const tunnelAction = useAction(held);
	const tunnelRun = tunnelAction.overlap;
	const netbirdRead = useAction(held);
	const readNetbirdCheck = netbirdRead.overlap;
	const netbirdSaveAction = useAction(held);
	const netbirdSaveRun = netbirdSaveAction.run;
	const netbirdClearAction = useAction(held);
	const netbirdClearRun = netbirdClearAction.run;
	const netbirdPeersRead = useAction(held);
	const readNetbirdPeers = netbirdPeersRead.overlap;
	const netbirdRemoveAction = useAction(held);
	const netbirdRemoveRun = netbirdRemoveAction.overlap;
	const hsRead = useAction(held);
	const readHeadscaleCheck = hsRead.overlap;
	const hsDevicesRead = useAction(held);
	const readHeadscaleDevices = hsDevicesRead.overlap;
	const hsSaveAction = useAction(held);
	const hsSaveRun = hsSaveAction.run;
	const hsClearAction = useAction(held);
	const hsClearRun = hsClearAction.run;
	const hsJoinAction = useAction(held);
	const hsJoinRun = hsJoinAction.run;
	const hsActAction = useAction(held);
	const hsActRun = hsActAction.overlap;
	const revokeAction = useAction(held);
	const revokeRun = revokeAction.overlap;
	const [tab, setTab] = useState("tailscale");
	const [funnelDuration, setFunnelDuration] = useState("1h");
	const [bridge, setBridge] = useState<BridgeStateData | undefined>(undefined);
	const [bridgeFor, setBridgeFor] = useState("");
	const [bridgeDuration, setBridgeDuration] = useState("30m");
	const [bridgeError, setBridgeError] = useState<string | null>(null);
	const [tunnel, setTunnel] = useState<TunnelStateData | undefined>(undefined);
	const [tunnelFor, setTunnelFor] = useState("");
	const [tunnelDuration, setTunnelDuration] = useState("30m");
	const [tunnelExtendDuration, setTunnelExtendDuration] = useState("30m");
	const [tunnelError, setTunnelError] = useState<string | null>(null);
	const [revoking, setRevoking] = useState<LinkId | undefined>(undefined);
	// NetBird: the part lives in no stored row — `netbirdCheck` answers it fresh — so the panel keeps the last answer
	// itself. The token stays in its input alone, cleared the moment the save leaves; nothing else ever holds it.
	const [nb, setNb] = useState<NetbirdStatusData | undefined>(undefined);
	const [nbSettingUp, setNbSettingUp] = useState(false);
	const [nbUrl, setNbUrl] = useState("");
	const [nbToken, setNbToken] = useState("");
	const [nbForgetting, setNbForgetting] = useState(false);
	const [nbError, setNbError] = useState<string | null>(null);
	const [nbPeers, setNbPeers] = useState<readonly NetbirdPeerData[] | undefined>(undefined);
	const [nbArmed, setNbArmed] = useState<string | undefined>(undefined);
	const [nbRemoving, setNbRemoving] = useState<string | undefined>(undefined);
	// Headscale (0.30 or newer): the part lives in no stored row — `headscaleCheck` answers it fresh — so the panel
	// keeps the last answer itself, as with NetBird. The API key stays in its input alone, cleared the moment the
	// save leaves; nothing else ever holds it.
	const [hs, setHs] = useState<HeadscaleStatusData | undefined>(undefined);
	const [hsDevices, setHsDevices] = useState<readonly HeadscaleDeviceData[] | undefined>(undefined);
	const [hsSettingUp, setHsSettingUp] = useState(false);
	const [hsToken, setHsToken] = useState("");
	const [hsForgetting, setHsForgetting] = useState(false);
	const [hsError, setHsError] = useState<string | null>(null);
	const [hsArmed, setHsArmed] = useState<string | undefined>(undefined);
	const [hsBusy, setHsBusy] = useState<string | undefined>(undefined);
	const [hsJoinFor, setHsJoinFor] = useState("");
	const [hsJoinDays, setHsJoinDays] = useState(7);
	const [hsKey, setHsKey] = useState<{ readonly who: string; readonly data: HeadscaleKeyAnswerData } | undefined>(
		undefined,
	);
	const freshBridge = useFreshGuard();
	const freshTunnel = useFreshGuard();
	const freshNetbird = useFreshGuard();
	const freshNetbirdPeers = useFreshGuard();
	const freshHeadscale = useFreshGuard();
	const freshHeadscaleDevices = useFreshGuard();
	const reloadBridge = useCallback(async () => {
		if (control === undefined) return;
		const isFresh = freshBridge();
		const answer = await readBridge((ctx) => control.bridge({}, ctx));
		if (!isFresh()) return;
		if (answer.kind === "done") setBridge(answer.value);
	}, [control, readBridge, freshBridge]);
	useEffect(() => {
		if (control !== undefined) void reloadBridge();
	}, [control, reloadBridge]);
	const startBridgeNow = async (duration: string) => {
		if (control === undefined) return;
		setBridgeError(null);
		const named = bridgeFor.trim();
		const answer = await bridgeRun((ctx) =>
			control.bridgeStart({ duration, ...(named === "" ? {} : { intendedFor: named }) }, ctx),
		);
		if (answer.kind === "done") {
			setBridge(answer.value);
			setBridgeFor("");
		} else if (answer.kind === "failed") {
			setBridgeError(answer.error);
		}
	};
	const stopBridgeNow = async () => {
		if (control === undefined) return;
		setBridgeError(null);
		const answer = await bridgeRun((ctx) => control.bridgeStop({}, ctx));
		if (answer.kind === "done") setBridge(answer.value);
		else if (answer.kind === "failed") setBridgeError(answer.error);
	};
	const reloadTunnel = useCallback(async () => {
		if (control === undefined) return;
		const isFresh = freshTunnel();
		const answer = await readTunnel((ctx) => control.tunnel({}, ctx));
		if (!isFresh()) return;
		if (answer.kind === "done") setTunnel(answer.value);
	}, [control, readTunnel, freshTunnel]);
	useEffect(() => {
		if (control !== undefined) void reloadTunnel();
	}, [control, reloadTunnel]);
	const startTunnelNow = async (duration: string) => {
		if (control === undefined) return;
		setTunnelError(null);
		const named = tunnelFor.trim();
		const answer = await tunnelRun((ctx) =>
			control.tunnelStart({ duration, ...(named === "" ? {} : { intendedFor: named }) }, ctx),
		);
		if (answer.kind === "done") {
			setTunnel(answer.value);
			setTunnelFor("");
			void reloadTunnel();
		} else if (answer.kind === "failed") setTunnelError(answer.error);
	};
	const stopTunnelNow = async () => {
		if (control === undefined) return;
		setTunnelError(null);
		const answer = await tunnelRun((ctx) => control.tunnelStop({}, ctx));
		if (answer.kind === "done") {
			setTunnel(answer.value);
			void reloadTunnel();
		} else if (answer.kind === "failed") setTunnelError(answer.error);
	};
	const extendTunnelNow = async (duration: string) => {
		if (control === undefined) return;
		setTunnelError(null);
		const answer = await tunnelRun((ctx) => control.tunnelExtend({ duration }, ctx));
		if (answer.kind === "done") {
			setTunnel(answer.value);
		} else if (answer.kind === "failed") {
			setTunnelError(answer.error);
		}
	};
	const rotateTunnelNow = async () => {
		if (control === undefined) return;
		setTunnelError(null);
		const answer = await tunnelRun((ctx) => control.tunnelRotate({}, ctx));
		if (answer.kind === "done") {
			setTunnel(answer.value);
			void reloadTunnel();
		} else if (answer.kind === "failed") setTunnelError(answer.error);
	};
	const installTunnelNow = async () => {
		if (control === undefined) return;
		setTunnelError(null);
		const answer = await tunnelRun((ctx) => control.tunnelInstall({}, ctx));
		if (answer.kind === "done") setTunnel(answer.value);
		else if (answer.kind === "failed") setTunnelError(answer.error);
	};
	// NetBird: the part comes from its own check (`netbirdCheck` answers it fresh; the thing's stored state keeps
	// none of it), so the panel asks once on open, again on Test, and Save/Forget set it from their answers.
	const checkNetbirdNow = useCallback(async () => {
		if (control === undefined) return;
		const isFresh = freshNetbird();
		const answer = await readNetbirdCheck((ctx) => control.netbirdCheck({}, ctx));
		if (!isFresh()) return;
		if (answer.kind === "done") setNb(answer.value);
	}, [control, readNetbirdCheck, freshNetbird]);
	useEffect(() => {
		if (control !== undefined) void checkNetbirdNow();
	}, [control, checkNetbirdNow]);
	const saveNetbirdNow = async () => {
		if (control === undefined) return;
		setNbError(null);
		const answer = await netbirdSaveRun((ctx) =>
			control.netbirdConfigure({ url: nbUrl.trim(), token: nbToken }, ctx),
		);
		// The token leaves its input whatever happened — shown never again, kept nowhere beyond the save.
		setNbToken("");
		if (answer.kind === "done") {
			setNb(answer.value);
			setNbSettingUp(false);
		} else if (answer.kind === "failed") {
			setNbError(answer.error);
		}
	};
	const forgetNetbirdNow = async () => {
		if (control === undefined) return;
		setNbError(null);
		const answer = await netbirdClearRun((ctx) => control.netbirdClear({}, ctx));
		if (answer.kind === "done") {
			setNb(answer.value);
			setNbForgetting(false);
			setNbPeers(undefined);
			setNbArmed(undefined);
		} else if (answer.kind === "failed") {
			setNbError(answer.error);
		}
	};
	const nbState = nb?.state;
	const reloadNetbirdPeers = useCallback(async () => {
		if (control === undefined || nbState !== "ready") return;
		const isFresh = freshNetbirdPeers();
		const answer = await readNetbirdPeers((ctx) => control.netbirdPeers({}, ctx));
		if (!isFresh()) return;
		if (answer.kind === "done") setNbPeers(answer.value);
		else if (answer.kind === "failed") setNbError(answer.error);
	}, [control, readNetbirdPeers, nbState, freshNetbirdPeers]);
	useEffect(() => {
		if (nbState === "ready") void reloadNetbirdPeers();
	}, [nbState, reloadNetbirdPeers]);
	const removeNetbirdPeerNow = useCallback(
		async (peer: NetbirdPeerData) => {
			if (control === undefined) return;
			setNbRemoving(peer.id);
			const answer = await netbirdRemoveRun((ctx) => control.netbirdRemovePeer({ peer: peer.id }, ctx));
			setNbRemoving(undefined);
			if (answer.kind === "done") {
				setNbArmed(undefined);
				setNbPeers((rows) => rows?.filter((row) => row.id !== peer.id));
				void checkNetbirdNow();
				void reloadNetbirdPeers();
			} else if (answer.kind === "failed") {
				setNbError(answer.error);
			}
		},
		[control, netbirdRemoveRun, checkNetbirdNow, reloadNetbirdPeers],
	);
	const armNetbirdPeer = useCallback((peer: NetbirdPeerData) => setNbArmed(peer.id), []);
	// Headscale: the part comes from its own check (`headscaleCheck` answers it fresh; the thing's stored state
	// keeps none of it), so the panel asks once it knows this Pi is on Headscale, again on Test and on Refresh,
	// and Save/Forget set it from their answers.
	const checkHeadscaleNow = useCallback(async () => {
		if (control === undefined) return;
		const isFresh = freshHeadscale();
		const answer = await readHeadscaleCheck((ctx) => control.headscaleCheck({}, ctx));
		if (!isFresh()) return;
		if (answer.kind === "done") setHs(answer.value);
	}, [control, readHeadscaleCheck, freshHeadscale]);
	useEffect(() => {
		if (control !== undefined && isHeadscale) void checkHeadscaleNow();
	}, [control, isHeadscale, checkHeadscaleNow]);
	const saveHeadscaleNow = async () => {
		if (control === undefined) return;
		setHsError(null);
		const answer = await hsSaveRun((ctx) => control.headscaleConfigure({ token: hsToken }, ctx));
		// The key leaves its input whatever happened — shown never again, kept nowhere beyond the save.
		setHsToken("");
		if (answer.kind === "done") {
			setHs(answer.value);
			setHsSettingUp(false);
		} else if (answer.kind === "failed") {
			setHsError(answer.error);
		}
	};
	const forgetHeadscaleNow = async () => {
		if (control === undefined) return;
		setHsError(null);
		const answer = await hsClearRun((ctx) => control.headscaleClear({}, ctx));
		if (answer.kind === "done") {
			setHs(answer.value);
			setHsDevices(undefined);
			setHsForgetting(false);
			setHsKey(undefined);
		} else if (answer.kind === "failed") {
			setHsError(answer.error);
		}
	};
	const hsState = hs?.state;
	const reloadHeadscaleDevices = useCallback(async () => {
		if (control === undefined || hsState !== "ready") return;
		const isFresh = freshHeadscaleDevices();
		const answer = await readHeadscaleDevices((ctx) => control.headscaleDevices({}, ctx));
		if (!isFresh()) return;
		if (answer.kind === "done") setHsDevices(answer.value);
	}, [control, readHeadscaleDevices, hsState, freshHeadscaleDevices]);
	useEffect(() => {
		if (hsState === "ready") void reloadHeadscaleDevices();
	}, [hsState, reloadHeadscaleDevices]);
	const authorizeHeadscaleDeviceNow = async (device: HeadscaleDeviceData, authorized: boolean) => {
		if (control === undefined) return;
		setHsBusy(device.id);
		setHsError(null);
		const answer = await hsActRun((ctx) => control.headscaleAuthorizeDevice({ device: device.id, authorized }, ctx));
		setHsBusy(undefined);
		if (answer.kind === "done") {
			void checkHeadscaleNow();
			void reloadHeadscaleDevices();
		} else if (answer.kind === "failed") setHsError(answer.error);
	};
	const removeHeadscaleDeviceNow = async (device: HeadscaleDeviceData) => {
		if (control === undefined) return;
		setHsBusy(device.id);
		setHsError(null);
		const answer = await hsActRun((ctx) => control.headscaleRemoveDevice({ device: device.id }, ctx));
		setHsBusy(undefined);
		setHsArmed(undefined);
		if (answer.kind === "done") {
			void checkHeadscaleNow();
			void reloadHeadscaleDevices();
		} else if (answer.kind === "failed") setHsError(answer.error);
	};
	const makeHeadscaleKeyNow = async () => {
		if (control === undefined) return;
		setHsError(null);
		const named = hsJoinFor.trim();
		const answer = await hsJoinRun((ctx) => control.headscaleJoinKey({ intendedFor: named, days: hsJoinDays }, ctx));
		if (answer.kind === "done") {
			setHsKey({ who: named, data: answer.value });
			setHsJoinFor("");
		} else if (answer.kind === "failed") {
			setHsError(answer.error);
		}
	};
	// NetBird counts as set up once a check has saved a configuration: its section shows in its tab.
	const netbirdOn = nb !== undefined && nb.state !== "unset";
	// The NetBird state chip's words, from the last check's part.
	const netbirdChipOf = (part: NetbirdStatusData): string => {
		if (part.state === "ready") return t("netbirdChipReady").replace("{n}", String(part.peers));
		if (part.state === "unchecked") return t("netbirdChipUnchecked");
		if (part.state === "unreachable") return t("netbirdChipUnreachable");
		return t("netbirdChipUnset");
	};
	// The Headscale state chip's words, from the last check's part.
	const hsChipOf = (part: HeadscaleStatusData): string => {
		if (part.state === "ready") return t("headscaleChipReady").replace("{n}", String(part.devices));
		if (part.state === "unreachable") return t("headscaleChipUnreachable");
		return t("headscaleChipUnset");
	};
	// Revoke: one action for the door's own per-link addresses. `revokeLink` ends the link and answers its row as it
	// now stands; the door's state is re-read after, so the dead route leaves its list.
	const revokeAnyLink = useCallback(
		async (linkId: LinkId): Promise<boolean> => {
			if (control === undefined) return false;
			setRevoking(linkId);
			const answer = await revokeRun((ctx) => control.revokeLink({ link: linkId }, ctx));
			setRevoking(undefined);
			if (answer.kind !== "done") return false;
			void reloadTunnel();
			return true;
		},
		[control, revokeRun, reloadTunnel],
	);
	const known = status.hostname !== "";
	const closesAt =
		status.funnelExpiresAt === null
			? ""
			: new Date(status.funnelExpiresAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
	// Each tab's state, as its dot: Tailscale when the tailnet (Serve or the funnel) or the bridge is up;
	// OpenTunnel when the door is open (amber while it reports a problem); NetBird when its door is open (amber
	// while the door reports a problem or NetBird itself is unreachable).
	const tabStates: Record<"tailscale" | "opentunnel" | "netbird", TabState | undefined> = {
		tailscale: status.serveOn || status.funnelOn || bridge?.on === true ? "on" : undefined,
		opentunnel: tunnel?.on === true ? "on" : tunnel?.phase === "error" ? "warn" : undefined,
		netbird:
			nb?.door.open === true
				? "on"
				: nb !== undefined && (nb.door.error !== "" || nb.state === "unreachable")
					? "warn"
					: undefined,
	};
	const tabAria = (label: string, state: TabState | undefined) =>
		state === undefined ? undefined : `${label} — ${state === "warn" ? t("tabProblem") : t("tabUp")}`;
	return (
		<Card padded data-tailscale-panel>
			<Stack gap="medium">
				<Heading level={2} size={4}>
					{t("kindTitle")}
				</Heading>
				<Tabs.Root
					value={tab}
					onValueChange={(next) => {
						if (next !== null) setTab(next);
					}}
				>
					<Tabs.List aria-label={t("tabsLabel")}>
						<Tabs.Tab value="tailscale" aria-label={tabAria(t("tabTailscale"), tabStates.tailscale)}>
							{t("tabTailscale")}
							<TabDot state={tabStates.tailscale} />
						</Tabs.Tab>
						<Tabs.Tab value="opentunnel" aria-label={tabAria(t("tabOpenTunnel"), tabStates.opentunnel)}>
							{t("tabOpenTunnel")}
							<TabDot state={tabStates.opentunnel} />
						</Tabs.Tab>
						<Tabs.Tab value="netbird" aria-label={tabAria(t("tabNetBird"), tabStates.netbird)}>
							{t("tabNetBird")}
							<TabDot state={tabStates.netbird} />
						</Tabs.Tab>
						<Tabs.Tab value="people">{t("tabPeople")}</Tabs.Tab>
						<Tabs.Tab value="links">{t("tabLinks")}</Tabs.Tab>
						<Tabs.Indicator />
					</Tabs.List>
					<Tabs.Panel value="tailscale">
						<Stack gap="small">
							{!known && (
								<Text>
									{t("asking")}
									{status.lastError !== null ? ` — ${status.lastError}` : ""}
								</Text>
							)}
							{known && (
								<KeyValue.Grid>
									<KeyValue.Key>{t("url")}</KeyValue.Key>
									<KeyValue.Value>
										<Row gap={8}>
											<code style={MONO}>
												{status.url !== "" ? status.url : `https://${status.hostname}`}
											</code>
											{status.url !== "" && <CopyButton value={status.url} aria-label="Copy address" />}
											{status.url === "" && <span style={MUTED}>({t("serveOff")})</span>}
										</Row>
									</KeyValue.Value>
									<KeyValue.Key>{t("hostname")}</KeyValue.Key>
									<KeyValue.Value>
										<code style={MONO}>{status.hostname}</code>
									</KeyValue.Value>
									<KeyValue.Key>{t("tailnet")}</KeyValue.Key>
									<KeyValue.Value>
										<code style={MONO}>{status.tailnet}</code>
									</KeyValue.Value>
									{controlSrv !== undefined && (
										<>
											<KeyValue.Key>{t("controlServer")}</KeyValue.Key>
											<KeyValue.Value>
												<Row gap={8}>
													<span>
														{controlSrv.server === "headscale"
															? t("controlHeadscale")
															: t("controlTailscale")}
													</span>
													{controlSrv.url !== "" && <code style={MONO}>{controlSrv.url}</code>}
												</Row>
											</KeyValue.Value>
										</>
									)}
									{status.publicHost !== "" && (
										<>
											<KeyValue.Key>{t("publicHost")}</KeyValue.Key>
											<KeyValue.Value>
												<code style={MONO}>{status.publicHost}</code>
											</KeyValue.Value>
										</>
									)}
								</KeyValue.Grid>
							)}
							<Row gap={8} between>
								<Text style={MUTED}>
									{status.updatedAt > 0 ? `${t("updatedAt")}: ${agoOf(Date.now() - status.updatedAt)}` : ""}
								</Text>
								{control !== undefined && (
									<Button
										hierarchy="secondary"
										pending={action.pending}
										onClick={() => {
											void action.run((ctx) => control.refresh({}, ctx));
											void reloadControl();
											void reloadBridge();
											void reloadTunnel();
											void checkNetbirdNow();
											if (isHeadscale) void checkHeadscaleNow();
										}}
									>
										{t("refresh")}
									</Button>
								)}
							</Row>
							{known && status.lastError !== null && (
								<Text style={{ color: "var(--elanor-color-semantic-negative, #c0392b)" }}>
									{t("lastError")}: {status.lastError}
								</Text>
							)}
							{control !== undefined && (
								<Section part="ways-in" title={t("waysInTitle")} hint={t("waysInLine")}>
									<Row gap={8} style={SURFACE} data-way="tailnet">
										<StateChip
											on={status.serveOn}
											label={status.serveOn ? t("chipServeOn") : t("chipServeOff")}
										/>
										<span style={{ flex: "1 1 160px", fontSize: "13px" }}>
											<strong>{t("wayTailnet")}</strong>
											<span style={MUTED}> — {t("wayTailnetHint")}</span>
										</span>
										{status.serveOn ? (
											<Button
												hierarchy="secondary"
												pending={action.pending}
												onClick={() => void action.run((ctx) => control.serveStop({}, ctx))}
											>
												{t("serveOff")}
											</Button>
										) : (
											<Button
												hierarchy="secondary"
												pending={action.pending}
												onClick={() => void action.run((ctx) => control.serveStart({}, ctx))}
											>
												{t("serveOn")}
											</Button>
										)}
									</Row>
									{isHeadscale ? (
										<Row gap={8} style={SURFACE} data-way="funnel">
											<span style={{ flex: "1 1 160px", fontSize: "13px" }}>
												<strong>{t("wayFunnel")}</strong>
												<span style={MUTED}> — {t("funnelHeadscale")}</span>
											</span>
										</Row>
									) : (
										<Row gap={8} style={SURFACE} data-way="funnel">
											<StateChip
												on={status.funnelOn}
												caution
												label={status.funnelOn ? t("chipFunnelOn") : t("chipFunnelOff")}
											/>
											<span style={{ flex: "1 1 160px", fontSize: "13px" }}>
												<strong>{t("wayFunnel")}</strong>
												<span style={MUTED}>
													{" — "}
													{status.funnelOn
														? closesAt === ""
															? t("wayFunnelOpen")
															: t("wayFunnelOpenUntil").replace("{when}", closesAt)
														: t("wayFunnelHint")}
												</span>
											</span>
											{status.funnelOn ? (
												<Button
													hierarchy="secondary"
													pending={action.pending}
													onClick={() => void action.run((ctx) => control.funnelStop({}, ctx))}
												>
													{t("funnelOff")}
												</Button>
											) : (
												<Row gap={6}>
													<span style={MUTED}>{t("validFor")}</span>
													<DurationSelect
														value={funnelDuration}
														onChange={setFunnelDuration}
														label={t("validFor")}
													/>
													<Button
														hierarchy="secondary"
														pending={action.pending}
														onClick={() =>
															void action.run((ctx) =>
																control.funnelStart({ duration: funnelDuration }, ctx),
															)
														}
													>
														{t("funnelOn")}
													</Button>
												</Row>
											)}
										</Row>
									)}
									{bridge?.on === true ? (
										<>
											<Row gap={8} style={SURFACE} data-way="bridge">
												<StateChip on label={t("chipBridgeOn")} />
												<span style={{ flex: "1 1 160px", fontSize: "13px" }}>
													<strong>{t("wayBridge")}</strong>
													<span style={MUTED}>
														{" — "}
														{bridge.expiresAt === null
															? t("wayBridgeOpenNoTime")
															: t("wayBridgeOpen").replace(
																	"{when}",
																	new Date(bridge.expiresAt).toLocaleTimeString([], {
																		hour: "2-digit",
																		minute: "2-digit",
																	}),
																)}
													</span>
												</span>
												<Button
													hierarchy="secondary"
													pending={bridgeAction.pending}
													onClick={() => void stopBridgeNow()}
												>
													{t("bridgeStop")}
												</Button>
											</Row>
											<Stack gap="small" style={SURFACE} data-tailscale-bridge>
												<Row gap={8} between>
													<span style={MUTED}>{t("bridgeAddress")}</span>
													<CopyButton value={bridge.address} aria-label="Copy tailcat address" />
												</Row>
												<code style={{ ...MONO, overflowWrap: "anywhere" }}>{bridge.address}</code>
												<Row gap={8} between>
													<span style={MUTED}>{t("bridgeGuest")}</span>
													<CopyButton value={bridge.command} aria-label="Copy guest command" />
												</Row>
												<code style={{ ...MONO, overflowWrap: "anywhere" }}>{bridge.command}</code>
												<span
													data-tailscale-bridge-qr
													style={{
														background: "#fff",
														padding: 10,
														borderRadius: 10,
														alignSelf: "flex-start",
														lineHeight: 0,
													}}
													// biome-ignore lint/security/noDangerouslySetInnerHtml: QR SVG is generated locally by the qrcode library from a server URL
													dangerouslySetInnerHTML={{ __html: bridge.svg }}
												/>
												<span style={MUTED}>
													{bridge.intendedFor === ""
														? t("bridgeLog")
														: `${t("bridgeLog")} — ${bridge.intendedFor}`}
												</span>
												{bridge.log.length === 0 ? (
													<span style={MUTED}>{t("bridgeLogEmpty")}</span>
												) : (
													bridge.log.map((entry) => (
														<Row
															key={`${entry.at}-${entry.kind}-${entry.text}`}
															gap={6}
															data-bridge-log={entry.kind}
														>
															<span style={MUTED}>
																{new Date(entry.at).toLocaleTimeString([], {
																	hour: "2-digit",
																	minute: "2-digit",
																	second: "2-digit",
																})}
															</span>
															<Chip.Root variant="outline" density="compact">
																<Chip.Label>
																	{t(
																		entry.kind === "peer"
																			? "bridgeLogPeer"
																			: entry.kind === "conn"
																				? "bridgeLogConn"
																				: "bridgeLogOther",
																	)}
																</Chip.Label>
															</Chip.Root>
															<code style={{ ...MONO, overflowWrap: "anywhere" }}>{entry.text}</code>
														</Row>
													))
												)}
											</Stack>
										</>
									) : (
										<Row gap={8} style={SURFACE} data-way="bridge">
											<StateChip on={false} label={t("chipBridgeOff")} />
											<span style={{ flex: "1 1 150px", fontSize: "13px" }}>
												<strong>{t("wayBridge")}</strong>
												<span style={MUTED}> — {t("wayBridgeHint")}</span>
											</span>
											<input
												value={bridgeFor}
												onChange={(event) => setBridgeFor(event.target.value)}
												placeholder={t("inviteForPlaceholder")}
												aria-label={t("inviteFor")}
												style={{ ...FIELD, flex: "1 1 120px" }}
											/>
											<Row gap={6}>
												<span style={MUTED}>{t("validFor")}</span>
												<DurationSelect
													value={bridgeDuration}
													onChange={setBridgeDuration}
													label={t("validFor")}
												/>
												<Button
													hierarchy="secondary"
													pending={bridgeAction.pending}
													onClick={() => void startBridgeNow(bridgeDuration)}
												>
													{t("bridgeStart")}
												</Button>
											</Row>
										</Row>
									)}
									{(bridge?.error ?? bridgeError) !== null && (
										<Text style={{ color: "var(--elanor-color-semantic-negative, #c0392b)" }}>
											{bridge?.error ?? bridgeError}
										</Text>
									)}
									{isHeadscale && hs?.httpsEnabled !== true && (
										<Text style={MUTED}>{t("headscaleServeNote")}</Text>
									)}
								</Section>
							)}
							{isHeadscale && (
								<Section part="headscale" title={t("headscaleTitle")} hint={t("headscaleLine")}>
									<Row gap={8} style={SURFACE} data-way="headscale">
										<StateChip
											on={hs?.state === "ready"}
											caution={hs?.state === "unreachable"}
											label={hs === undefined ? t("headscaleChipPending") : hsChipOf(hs)}
										/>
										<span style={{ flex: "1 1 160px", fontSize: "13px" }}>
											<strong>{t("headscaleWay")}</strong>
											<span style={MUTED}> — {t("headscaleWayHint")}</span>
										</span>
										{hs === undefined || hs.state === "unset" ? (
											<Button
												hierarchy="secondary"
												disabled={hs === undefined || hsRead.pending}
												onClick={() => {
													setHsSettingUp(true);
													setHsForgetting(false);
												}}
											>
												{t("headscaleSetUp")}
											</Button>
										) : (
											<>
												<Button
													hierarchy="secondary"
													pending={hsRead.pending}
													disabled={hsRead.pending}
													onClick={() => void checkHeadscaleNow()}
												>
													{t("headscaleTest")}
												</Button>
												<Button
													hierarchy="secondary"
													semantic="negative"
													pending={hsClearAction.pending}
													disabled={hsClearAction.pending}
													onClick={() =>
														hsForgetting ? void forgetHeadscaleNow() : setHsForgetting(true)
													}
												>
													{hsForgetting ? t("headscaleForgetSure") : t("headscaleForget")}
												</Button>
											</>
										)}
									</Row>
									{hsSettingUp && (
										<Stack gap="small" style={SURFACE} data-tailscale-headscale-setup>
											<span style={MUTED}>
												{t("headscaleSetupServer").replace("{url}", controlSrv?.url ?? "")}
											</span>
											<input
												type="password"
												value={hsToken}
												onChange={(event) => setHsToken(event.target.value)}
												placeholder="hskey-api-..."
												aria-label={t("headscaleToken")}
												style={{ ...FIELD, boxSizing: "border-box", width: "100%" }}
											/>
											<span style={MUTED}>{t("headscaleTokenHint")}</span>
											<Row gap={8}>
												<Button
													hierarchy="secondary"
													pending={hsSaveAction.pending}
													disabled={hsSaveAction.pending || hsToken.length < 10}
													onClick={() => void saveHeadscaleNow()}
												>
													{t("headscaleSave")}
												</Button>
												<Button
													hierarchy="secondary"
													disabled={hsSaveAction.pending}
													onClick={() => {
														setHsSettingUp(false);
														setHsToken("");
														setHsError(null);
													}}
												>
													{t("headscaleCancel")}
												</Button>
											</Row>
										</Stack>
									)}
									{hsForgetting && <Text style={MUTED}>{t("headscaleForgetLine")}</Text>}
									{hsError !== null && (hs === undefined || hs.state === "unset") && (
										<Text style={{ color: "var(--elanor-color-semantic-negative, #c0392b)" }}>{hsError}</Text>
									)}
									{hs?.state === "unreachable" && hs.error !== "" && (
										<Text style={{ color: "var(--elanor-color-semantic-negative, #c0392b)" }}>
											{hs.error}
										</Text>
									)}
									{hs?.state === "ready" && (
										<>
											<Row gap={8} between>
												<Row gap={8}>
													<StateChip on label={hsChipOf(hs)} />
													<code style={MONO}>{hs.url}</code>
												</Row>
												<Button
													hierarchy="secondary"
													pending={hsRead.pending}
													disabled={hsRead.pending}
													onClick={() => void checkHeadscaleNow()}
												>
													{t("headscaleTest")}
												</Button>
											</Row>
											{hs.approvalOn && <Text style={MUTED}>{t("headscaleApprovalOn")}</Text>}
											{hs.httpsEnabled ? (
												<Text style={MUTED}>{t("headscaleHttpsOn")}</Text>
											) : (
												<Text style={MUTED}>{t("headscaleHttpsOff")}</Text>
											)}
											<Row gap={8} between>
												<span style={{ fontSize: "12.5px", fontWeight: 600 }}>
													{t("headscaleDevicesTitle")}
												</span>
												<span style={MUTED}>{hs.devices}</span>
											</Row>
											{hsDevices === undefined ? (
												<Text style={MUTED}>{t("headscaleDevicesPending")}</Text>
											) : hsDevices.length === 0 ? (
												<Text style={MUTED}>{t("headscaleDevicesEmpty")}</Text>
											) : (
												<Stack gap="small">
													{hsDevices.map((device) => (
														<Row
															key={device.id}
															gap={8}
															style={SURFACE}
															data-headscale-device={device.id}
														>
															<StateChip
																on={device.online && device.authorized}
																caution={!device.authorized}
																label={
																	!device.authorized
																		? t("headscaleWaiting")
																		: device.online
																			? t("headscaleOnline")
																			: t("offline")
																}
															/>
															<strong style={{ fontSize: "13.5px" }}>{device.name}</strong>
															<code style={MONO}>{device.address}</code>
															{device.user !== "" && <span style={MUTED}>{device.user}</span>}
															{device.lastSeen !== "" && (
																<span style={MUTED}>
																	{t("headscaleLastSeen").replace(
																		"{when}",
																		new Date(device.lastSeen).toLocaleString([], {
																			month: "short",
																			day: "numeric",
																			hour: "2-digit",
																			minute: "2-digit",
																		}),
																	)}
																</span>
															)}
															{hs.approvalOn &&
																(!device.authorized ? (
																	<Button
																		hierarchy="secondary"
																		pending={hsBusy === device.id}
																		disabled={hsBusy === device.id}
																		onClick={() => void authorizeHeadscaleDeviceNow(device, true)}
																	>
																		{t("headscaleApprove")}
																	</Button>
																) : (
																	<Button
																		hierarchy="secondary"
																		pending={hsBusy === device.id}
																		disabled={hsBusy === device.id}
																		onClick={() => void authorizeHeadscaleDeviceNow(device, false)}
																	>
																		{t("headscaleUnapprove")}
																	</Button>
																))}
															<Button
																hierarchy="secondary"
																semantic="negative"
																pending={hsBusy === device.id}
																disabled={hsBusy === device.id}
																onClick={() =>
																	hsArmed === device.id
																		? void removeHeadscaleDeviceNow(device)
																		: setHsArmed(device.id)
																}
															>
																{hsArmed === device.id
																	? t("headscaleRemoveSure").replace("{name}", device.name)
																	: t("headscaleRemove")}
															</Button>
														</Row>
													))}
												</Stack>
											)}
											{hsArmed !== undefined && hsDevices !== undefined && (
												<Text style={MUTED}>
													{t("headscaleRemoveLine").replace(
														"{name}",
														hsDevices.find((row) => row.id === hsArmed)?.name ?? "",
													)}
												</Text>
											)}
											<Stack gap="small" style={SURFACE} data-tailscale-headscale-join>
												<span style={{ fontSize: "12.5px", fontWeight: 600 }}>
													{t("headscaleJoinTitle")}
												</span>
												<span style={MUTED}>{t("headscaleJoinLine")}</span>
												<Row gap={8}>
													<input
														value={hsJoinFor}
														onChange={(event) => setHsJoinFor(event.target.value)}
														placeholder={t("headscaleJoinForPlaceholder")}
														aria-label={t("headscaleJoinFor")}
														style={{ ...FIELD, flex: "1 1 160px" }}
													/>
													<select
														value={String(hsJoinDays)}
														onChange={(event) => setHsJoinDays(Number(event.target.value))}
														aria-label={t("headscaleJoinDays")}
														style={{ ...SURFACE, minWidth: 0 }}
													>
														<option value="1">{t("headscaleDay1")}</option>
														<option value="7">{t("headscaleDay7")}</option>
														<option value="30">{t("headscaleDay30")}</option>
														<option value="90">{t("headscaleDay90")}</option>
													</select>
													<Button
														hierarchy="secondary"
														pending={hsJoinAction.pending}
														disabled={hsJoinAction.pending || hsJoinFor.trim() === ""}
														onClick={() => void makeHeadscaleKeyNow()}
													>
														{t("headscaleMake")}
													</Button>
													<span style={MUTED}>{t("headscaleJoinHint")}</span>
												</Row>
												{hsKey !== undefined && (
													<Stack gap="small" data-tailscale-headscale-key>
														<Text>{t("headscaleMadeFor").replace("{who}", hsKey.who)}</Text>
														<Row gap={8} between>
															<code
																style={{
																	...MONO,
																	...SURFACE,
																	padding: "6px 10px",
																	flex: "1 1 240px",
																	minWidth: 0,
																	overflowWrap: "anywhere",
																}}
															>
																{hsKey.data.key}
															</code>
															<CopyButton value={hsKey.data.key} aria-label={t("headscaleKeyCopy")} />
														</Row>
														<Row gap={8} between>
															<code
																style={{
																	...MONO,
																	...SURFACE,
																	padding: "6px 10px",
																	flex: "1 1 240px",
																	minWidth: 0,
																	overflowWrap: "anywhere",
																}}
															>
																{hsKey.data.command}
															</code>
															<CopyButton
																value={hsKey.data.command}
																aria-label={t("headscaleCopyCommand")}
															/>
														</Row>
														<Text>
															<strong>{t("headscaleKeyOnce")}</strong>
														</Text>
														<span style={MUTED}>
															{t("headscaleKeyExpires").replace("{when}", whenOf(hsKey.data.expiresAt))}
														</span>
														<span style={MUTED}>{t("headscaleKeyHint")}</span>
													</Stack>
												)}
											</Stack>
											{hsError !== null && (
												<Text style={{ color: "var(--elanor-color-semantic-negative, #c0392b)" }}>
													{hsError}
												</Text>
											)}
										</>
									)}
								</Section>
							)}
							<Separator />
							<Row between>
								<Heading level={3} size={5}>
									{t("peers")}
								</Heading>
								<span style={MUTED}>{status.peers.length}</span>
							</Row>
							{status.peers.length === 0 ? (
								<Text style={MUTED}>{t("none")}</Text>
							) : (
								<Stack gap="small">
									{status.peers.map((peer) => (
										<PeerRow key={peer.id} peer={peer} />
									))}
								</Stack>
							)}
							{known && <ErrorLine text={action.error} />}
						</Stack>
					</Tabs.Panel>
					<Tabs.Panel value="opentunnel">
						<Stack gap="small">
							{control !== undefined && (
								<>
									{tunnel?.on === true ? (
										<Row gap={8} style={SURFACE} data-way="tunnel">
											<StateChip on caution label={t("chipTunnelOn")} />
											<span style={{ flex: "1 1 160px", fontSize: "13px" }}>
												<strong>{t("wayTunnel")}</strong>
												<span style={MUTED}>
													{" — "}
													{tunnel.expiresAt === null
														? t("wayTunnelProvisioning")
														: t("wayTunnelOpen").replace(
																"{when}",
																new Date(tunnel.expiresAt).toLocaleTimeString([], {
																	hour: "2-digit",
																	minute: "2-digit",
																}),
															)}
												</span>
											</span>
											<Button
												hierarchy="secondary"
												pending={tunnelAction.pending}
												onClick={() => void rotateTunnelNow()}
											>
												{t("tunnelRotate")}
											</Button>
											<span style={MUTED}>{t("tunnelExtendFor")}</span>
											<DurationSelect
												value={tunnelExtendDuration}
												onChange={setTunnelExtendDuration}
												label={t("tunnelExtendFor")}
											/>
											<Button
												hierarchy="secondary"
												pending={tunnelAction.pending}
												onClick={() => void extendTunnelNow(tunnelExtendDuration)}
											>
												{t("tunnelExtend")}
											</Button>
											<Button
												hierarchy="secondary"
												pending={tunnelAction.pending}
												onClick={() => void stopTunnelNow()}
											>
												{t("tunnelStop")}
											</Button>
										</Row>
									) : (
										<Row gap={8} style={SURFACE} data-way="tunnel">
											<StateChip
												on={false}
												label={tunnel?.phase === "error" ? t("chipTunnelError") : t("chipTunnelOff")}
											/>
											<span style={{ flex: "1 1 150px", fontSize: "13px" }}>
												<strong>{t("wayTunnel")}</strong>
												<span style={MUTED}>
													{" — "}
													{tunnel?.phase === "provisioning"
														? t("wayTunnelProvisioning")
														: tunnel?.phase === "error"
															? `${t("wayTunnelError")}${tunnel.error === null ? "" : `: ${tunnel.error}`}`
															: t("wayTunnelHint")}
												</span>
											</span>
											{tunnel?.installed === false ? (
												<>
													<span style={MUTED}>{t("tunnelMissing")}</span>
													<Button
														hierarchy="secondary"
														pending={tunnelAction.pending}
														onClick={() => void installTunnelNow()}
													>
														{t("tunnelDownload")}
													</Button>
												</>
											) : (
												<>
													<input
														value={tunnelFor}
														onChange={(event) => setTunnelFor(event.target.value)}
														placeholder={t("inviteForPlaceholder")}
														aria-label={t("inviteFor")}
														style={{ ...FIELD, flex: "1 1 120px" }}
													/>
													<Row gap={6}>
														<span style={MUTED}>{t("validFor")}</span>
														<DurationSelect
															value={tunnelDuration}
															onChange={setTunnelDuration}
															label={t("validFor")}
														/>
														<Button
															hierarchy="secondary"
															pending={tunnelAction.pending}
															onClick={() => void startTunnelNow(tunnelDuration)}
														>
															{t("tunnelStart")}
														</Button>
													</Row>
												</>
											)}
										</Row>
									)}
									{(tunnel?.error ?? tunnelError) !== null && (tunnel?.error ?? tunnelError) !== "" && (
										<Text style={{ color: "var(--elanor-color-semantic-negative, #c0392b)" }}>
											{tunnel?.error ?? tunnelError}
										</Text>
									)}
									{tunnel?.on === true && (
										<>
											<Separator />
											<Section part="tunnel-door" title={t("tunnelBoxTitle")} hint={t("tunnelBoxLine")}>
												<Stack gap="small" style={SURFACE} data-tailscale-tunnel>
													<Row gap={8} between>
														<span style={MUTED}>{t("tunnelAddress")}</span>
														<CopyButton value={tunnel.url} aria-label="Copy OpenTunnel address" />
													</Row>
													<code style={{ ...MONO, overflowWrap: "anywhere" }}>{tunnel.url}</code>
													<span
														data-tailscale-tunnel-qr
														style={{
															background: "#fff",
															padding: 10,
															borderRadius: 10,
															alignSelf: "flex-start",
															lineHeight: 0,
														}}
														// biome-ignore lint/security/noDangerouslySetInnerHtml: QR SVG is generated locally by the qrcode library from a server URL
														dangerouslySetInnerHTML={{ __html: tunnel.svg }}
													/>
													<span style={MUTED}>{t("tunnelNote")}</span>
													<span style={MUTED}>{t("tunnelMakeInLinks")}</span>
													<span style={MUTED}>{t("tunnelLinks")}</span>
													<span style={MUTED}>{t("tunnelLinksNote")}</span>
													{tunnel.links.length === 0 ? (
														<span style={MUTED}>{t("tunnelLinksEmpty")}</span>
													) : (
														tunnel.links.map((link) => {
															const who =
																link.intendedFor === "" ? t("ledgerUnnamed") : link.intendedFor;
															return (
																<Row key={link.link} gap={8} data-tunnel-link={link.link} between>
																	<strong style={{ fontSize: "13px" }}>{who}</strong>
																	<span style={MUTED}>{t("tunnelLinkOwn")}</span>
																	<CopyButton
																		value={link.url}
																		aria-label={t("tunnelLinkCopy").replace("{who}", who)}
																	/>
																	<Button
																		hierarchy="secondary"
																		semantic="negative"
																		pending={revoking === link.link}
																		disabled={revoking === link.link}
																		onClick={() => void revokeAnyLink(link.link)}
																	>
																		{t("tunnelRevoke")}
																	</Button>
																</Row>
															);
														})
													)}
													<Row gap={8}>
														<span style={MUTED}>{t("tunnelVisits")}</span>
														{tunnel.connections > 0 && (
															<span style={MUTED}>
																{t("tunnelVisitIn").replace("{n}", String(tunnel.connections))}
															</span>
														)}
													</Row>
													{tunnel.visits.length === 0 ? (
														<span style={MUTED}>{t("tunnelVisitsEmpty")}</span>
													) : (
														tunnel.visits.map((visit) => (
															<code
																key={`${visit.at}-${visit.event}-${visit.peer}-${visit.door}-${visit.label}`}
																style={{ ...MONO, overflowWrap: "anywhere" }}
															>
																{new Date(visit.at).toLocaleTimeString([], {
																	hour: "2-digit",
																	minute: "2-digit",
																	second: "2-digit",
																})}{" "}
																{visit.door
																	? t("tunnelVisitDoor")
																	: visit.label === ""
																		? t("ledgerUnnamed")
																		: visit.label}{" "}
																· {visit.peer !== "" ? visit.peer : "—"} ·{" "}
																{visit.event === "open" ? t("tunnelVisitOpen") : t("tunnelVisitClose")}
															</code>
														))
													)}
												</Stack>
											</Section>
										</>
									)}
								</>
							)}
							{known && <ErrorLine text={action.error ?? revokeAction.error} />}
						</Stack>
					</Tabs.Panel>
					<Tabs.Panel value="netbird">
						<Stack gap="small">
							{control !== undefined && (
								<>
									<Row gap={8} style={SURFACE} data-way="netbird">
										<StateChip
											on={nb?.state === "ready"}
											caution={nb?.state === "unreachable"}
											label={nb === undefined ? t("netbirdChipPending") : netbirdChipOf(nb)}
										/>
										<span style={{ flex: "1 1 160px", fontSize: "13px" }}>
											<strong>{t("netbirdWay")}</strong>
											<span style={MUTED}> — {t("netbirdWayHint")}</span>
										</span>
										{nb === undefined || nb.state === "unset" ? (
											<Button
												hierarchy="secondary"
												disabled={nb === undefined || netbirdRead.pending}
												onClick={() => {
													setNbSettingUp(true);
													setNbForgetting(false);
												}}
											>
												{t("netbirdSetUp")}
											</Button>
										) : (
											<>
												<Button
													hierarchy="secondary"
													pending={netbirdRead.pending}
													disabled={netbirdRead.pending}
													onClick={() => void checkNetbirdNow()}
												>
													{t("netbirdTest")}
												</Button>
												<Button
													hierarchy="secondary"
													semantic="negative"
													pending={netbirdClearAction.pending}
													disabled={netbirdClearAction.pending}
													onClick={() => (nbForgetting ? void forgetNetbirdNow() : setNbForgetting(true))}
												>
													{nbForgetting ? t("netbirdForgetSure") : t("netbirdForget")}
												</Button>
											</>
										)}
									</Row>
									{nbSettingUp && (
										<Stack gap="small" style={SURFACE} data-tailscale-netbird-setup>
											<input
												value={nbUrl}
												onChange={(event) => setNbUrl(event.target.value)}
												placeholder={t("netbirdUrlPlaceholder")}
												aria-label={t("netbirdUrl")}
												style={{ ...FIELD, boxSizing: "border-box", width: "100%" }}
											/>
											<input
												type="password"
												value={nbToken}
												onChange={(event) => setNbToken(event.target.value)}
												placeholder="nbp_…"
												aria-label={t("netbirdToken")}
												style={{ ...FIELD, boxSizing: "border-box", width: "100%" }}
											/>
											<span style={MUTED}>{t("netbirdTokenHint")}</span>
											<Row gap={8}>
												<Button
													hierarchy="secondary"
													pending={netbirdSaveAction.pending}
													disabled={
														netbirdSaveAction.pending || nbUrl.trim() === "" || nbToken.length < 10
													}
													onClick={() => void saveNetbirdNow()}
												>
													{t("netbirdSave")}
												</Button>
												<Button
													hierarchy="secondary"
													disabled={netbirdSaveAction.pending}
													onClick={() => {
														setNbSettingUp(false);
														setNbUrl("");
														setNbToken("");
													}}
												>
													{t("netbirdCancel")}
												</Button>
											</Row>
										</Stack>
									)}
									{nbForgetting && <Text style={MUTED}>{t("netbirdForgetLine")}</Text>}
									{nbError !== null && (nb === undefined || nb.state === "unset") && (
										<Text style={{ color: "var(--elanor-color-semantic-negative, #c0392b)" }}>{nbError}</Text>
									)}
									{netbirdOn && nb !== undefined && (
										<>
											<Separator />
											<Section part="netbird" title={t("netbirdTitle")} hint={t("netbirdLine")}>
												<Row gap={8} between>
													<Row gap={8}>
														<StateChip
															on={nb.state === "ready"}
															caution={nb.state === "unreachable"}
															label={netbirdChipOf(nb)}
														/>
														<code style={MONO}>{nb.url}</code>
													</Row>
													<Button
														hierarchy="secondary"
														pending={netbirdRead.pending}
														disabled={netbirdRead.pending}
														onClick={() => void checkNetbirdNow()}
													>
														{t("netbirdTest")}
													</Button>
												</Row>
												{nb.state === "unreachable" && nb.error !== "" && (
													<Text style={{ color: "var(--elanor-color-semantic-negative, #c0392b)" }}>
														{nb.error}
													</Text>
												)}
												{nb.self !== null ? (
													<Text>
														{t("netbirdSelfOn")
															.replace("{name}", nb.self.name)
															.replace("{address}", nb.self.address)}
													</Text>
												) : (
													<Stack gap="small">
														<Text>{t("netbirdSelfOff")}</Text>
														<span style={MUTED}>{t("netbirdSelfOffHint")}</span>
													</Stack>
												)}
												{nb.door.open && (
													<Stack gap="small" style={SURFACE} data-tailscale-netbird-door>
														<Row gap={8} between>
															<span style={MUTED}>{t("netbirdDoorAddress")}</span>
															<CopyButton value={nb.door.origin} aria-label={t("netbirdDoorCopy")} />
														</Row>
														<code style={{ ...MONO, overflowWrap: "anywhere" }}>{nb.door.origin}</code>
														<NetbirdDoorQr origin={nb.door.origin} />
														<span style={MUTED}>{t("netbirdDoorLine")}</span>
														<Row gap={8} between>
															<span style={MUTED}>{t("netbirdDoorCert")}</span>
															<a
																href="/_remote-roam/netbird-ca.pem"
																download
																style={{ ...MUTED, color: "inherit", textDecoration: "underline" }}
															>
																{t("netbirdDoorCertDownload")}
															</a>
														</Row>
														<span style={MUTED}>{t("netbirdDoorCertHint")}</span>
														<span style={MUTED}>{t("netbirdDoorLog")}</span>
														{nb.door.visits.length === 0 ? (
															<span style={MUTED}>{t("netbirdDoorLogEmpty")}</span>
														) : (
															nb.door.visits.map((visit) => (
																<Row
																	key={`${visit.at}-${visit.event}-${visit.peer}`}
																	gap={6}
																	data-netbird-visit={visit.event}
																>
																	<span style={MUTED}>
																		{new Date(visit.at).toLocaleTimeString([], {
																			hour: "2-digit",
																			minute: "2-digit",
																			second: "2-digit",
																		})}
																	</span>
																	<Chip.Root variant="outline" density="compact">
																		<Chip.Label>
																			{t(
																				visit.event === "open"
																					? "netbirdDoorVisitOpen"
																					: "netbirdDoorVisitClose",
																			)}
																		</Chip.Label>
																	</Chip.Root>
																	<code style={{ ...MONO }}>{visit.peer}</code>
																</Row>
															))
														)}
													</Stack>
												)}
												{!nb.door.open && nb.self !== null && nb.door.error !== "" && (
													<Text style={{ color: "var(--elanor-color-semantic-negative, #c0392b)" }}>
														{t("netbirdDoorError").replace("{error}", nb.door.error)}
													</Text>
												)}
												<Row gap={8} between>
													<span style={{ fontSize: "12.5px", fontWeight: 600 }}>
														{t("netbirdPeersTitle")}
													</span>
													<span style={MUTED}>{nb.peers}</span>
												</Row>
												{nb.state !== "ready" ? (
													<Text style={MUTED}>{t("netbirdPeersNotReady")}</Text>
												) : nbPeers === undefined ? (
													<Text style={MUTED}>{t("netbirdPeersPending")}</Text>
												) : nbPeers.length === 0 ? (
													<Text style={MUTED}>{t("netbirdPeersEmpty")}</Text>
												) : (
													<Stack gap="small">
														{nbPeers.map((peer) => (
															<NetbirdPeerRow
																key={peer.id}
																peer={peer}
																armed={nbArmed === peer.id}
																removing={nbRemoving === peer.id}
																onArm={armNetbirdPeer}
																onRemove={removeNetbirdPeerNow}
															/>
														))}
													</Stack>
												)}
												{nbArmed !== undefined && nbPeers !== undefined && (
													<Text style={MUTED}>
														{t("netbirdRemoveLine").replace(
															"{name}",
															nbPeers.find((row) => row.id === nbArmed)?.name ?? "",
														)}
													</Text>
												)}
												{nbError !== null && (
													<Text style={{ color: "var(--elanor-color-semantic-negative, #c0392b)" }}>
														{nbError}
													</Text>
												)}
											</Section>
										</>
									)}
								</>
							)}
							{known && <ErrorLine text={action.error} />}
						</Stack>
					</Tabs.Panel>
					<Tabs.Panel value="people" keepMounted>
						<PeoplePanel held={held} />
					</Tabs.Panel>
					<Tabs.Panel value="links" keepMounted>
						<LinksPanel held={held} />
					</Tabs.Panel>
				</Tabs.Root>
			</Stack>
		</Card>
	);
}

/** The Links & QR tab: the link builder (where it opens, then what it is) and the link ledger. Its data and actions live on the access thing, whose hold this panel shares with the panel above (kept mounted, so a made link survives switching tabs). */
function LinksPanel({ held }: { readonly held: ThingViewProps<typeof AccessKind, typeof ACCESS_READ>["held"] }) {
	const { t } = useMessages(messages);
	const status = held.data as StatusData;
	const control = held.can.control;
	const link = useAction(held);
	const ledgerRead = useAction(held);
	// `overlap`: a reload while one is out (a mint's reload racing the first load) still runs; the newest wins.
	const readLedger = ledgerRead.overlap;
	const relabelAction = useAction(held);
	const relabelRun = relabelAction.run;
	const whoRead = useAction(held);
	const readWho = whoRead.overlap;
	const tunnelRead = useAction(held);
	const readTunnel = tunnelRead.overlap;
	const netbirdRead = useAction(held);
	const readNetbirdCheck = netbirdRead.overlap;
	const revokeAction = useAction(held);
	const revokeRun = revokeAction.overlap;
	const removeAction = useAction(held);
	const removeRun = removeAction.overlap;
	const [made, setMade] = useState<{ readonly caption: string; readonly data: LinkData } | undefined>(undefined);
	const [makeError, setMakeError] = useState<string | null>(null);
	const [viaChoice, setViaChoice] = useState<LinkVia | "netbird" | undefined>(undefined);
	const [kind, setKind] = useState<"signin" | "invite-new" | "invite-url" | "setup-key">("signin");
	const [signWho, setSignWho] = useState("");
	const [signDuration, setSignDuration] = useState<string>("10m");
	const [inviteUrl, setInviteUrl] = useState("");
	const [inviteFor, setInviteFor] = useState("");
	const [invitePerson, setInvitePerson] = useState("");
	const [inviteNewFor, setInviteNewFor] = useState("");
	const [inviteNewRole, setInviteNewRole] = useState<InviteRole>("participant");
	const [ledger, setLedger] = useState<readonly LedgerEntryData[] | undefined>(undefined);
	const [revoking, setRevoking] = useState<LinkId | undefined>(undefined);
	const [removing, setRemoving] = useState<LinkId | undefined>(undefined);
	const [clearing, setClearing] = useState(false);
	const [who, setWho] = useState<readonly WhoRowData[] | undefined>(undefined);
	const [tunnel, setTunnel] = useState<TunnelStateData | undefined>(undefined);
	const [nb, setNb] = useState<NetbirdStatusData | undefined>(undefined);
	const [nbKeyFor, setNbKeyFor] = useState("");
	const [nbKey, setNbKey] = useState<{ readonly who: string; readonly data: NetbirdKeyAnswerData } | undefined>(
		undefined,
	);
	const freshLedger = useFreshGuard();
	const freshWho = useFreshGuard();
	const freshTunnel = useFreshGuard();
	const freshNetbird = useFreshGuard();
	const reloadLedger = useCallback(async () => {
		if (control === undefined) return;
		const isFresh = freshLedger();
		const answer = await readLedger((ctx) => control.ledger({}, ctx));
		if (!isFresh()) return;
		if (answer.kind === "done") setLedger(answer.value);
	}, [control, readLedger, freshLedger]);
	useEffect(() => {
		if (control !== undefined) void reloadLedger();
	}, [control, reloadLedger]);
	const reloadWho = useCallback(async () => {
		if (control === undefined) return;
		const isFresh = freshWho();
		const answer = await readWho((ctx) => control.who({}, ctx));
		if (!isFresh()) return;
		if (answer.kind === "done") setWho(answer.value);
	}, [control, readWho, freshWho]);
	useEffect(() => {
		if (control !== undefined) void reloadWho();
	}, [control, reloadWho]);
	const reloadTunnel = useCallback(async () => {
		if (control === undefined) return;
		const isFresh = freshTunnel();
		const answer = await readTunnel((ctx) => control.tunnel({}, ctx));
		if (!isFresh()) return;
		if (answer.kind === "done") setTunnel(answer.value);
	}, [control, readTunnel, freshTunnel]);
	useEffect(() => {
		if (control !== undefined) void reloadTunnel();
	}, [control, reloadTunnel]);
	// NetBird: the part comes from its own check (`netbirdCheck` answers it fresh; the thing's stored state keeps
	// none of it), so the panel asks once on open, again on Test, and Save/Forget set it from their answers.
	const checkNetbirdNow = useCallback(async () => {
		if (control === undefined) return;
		const isFresh = freshNetbird();
		const answer = await readNetbirdCheck((ctx) => control.netbirdCheck({}, ctx));
		if (!isFresh()) return;
		if (answer.kind === "done") setNb(answer.value);
	}, [control, readNetbirdCheck, freshNetbird]);
	useEffect(() => {
		if (control !== undefined) void checkNetbirdNow();
	}, [control, checkNetbirdNow]);
	// Revoke: one action for the ledger's rows and the door's own list. `revokeLink` ends the link (an OpenTunnel route,
	// a tailnet recovery sign-in link, the bridge) and answers its row as it now stands.
	const revokeAnyLink = useCallback(
		async (linkId: LinkId): Promise<boolean> => {
			if (control === undefined) return false;
			setRevoking(linkId);
			const answer = await revokeRun((ctx) => control.revokeLink({ link: linkId }, ctx));
			setRevoking(undefined);
			if (answer.kind !== "done") return false;
			setLedger((rows) => rows?.map((row) => (row.link === linkId ? answer.value : row)));
			void reloadTunnel();
			return true;
		},
		[control, revokeRun, reloadTunnel],
	);
	// Remove: history rows (expired, replaced, revoked) leave the ledger one at a time or all at once; live rows are
	// refused by the server (revoke them first).
	const removeAnyLink = useCallback(
		async (linkId: LinkId): Promise<boolean> => {
			if (control === undefined) return false;
			setRemoving(linkId);
			const answer = await removeRun((ctx) => control.removeLink({ link: linkId }, ctx));
			setRemoving(undefined);
			if (answer.kind !== "done") return false;
			setLedger((rows) => rows?.filter((row) => row.link !== linkId));
			return true;
		},
		[control, removeRun],
	);
	const clearHistory = useCallback(async (): Promise<boolean> => {
		if (control === undefined) return false;
		const stale = (ledger ?? []).filter((row) => row.state !== "live").map((row) => row.link);
		setClearing(true);
		let ok = true;
		for (const linkId of stale) {
			const answer = await removeRun((ctx) => control.removeLink({ link: linkId }, ctx));
			if (answer.kind !== "done") {
				ok = false;
				break;
			}
			setLedger((rows) => rows?.filter((row) => row.link !== linkId));
		}
		setClearing(false);
		void reloadLedger();
		return ok;
	}, [control, ledger, removeRun, reloadLedger]);
	const saveLabel = useCallback(
		async (linkId: LinkId, intendedFor: string): Promise<boolean> => {
			if (control === undefined) return false;
			const answer = await relabelRun((ctx) => control.relabel({ link: linkId, intendedFor }, ctx));
			if (answer.kind !== "done") return false;
			setLedger((rows) => rows?.map((row) => (row.link === linkId ? answer.value : row)));
			return true;
		},
		[control, relabelRun],
	);
	if (control === undefined) return <Text style={MUTED}>{t("asking")}</Text>;
	const people = who ?? [];
	// Links & QR: one builder — where a link opens (its door), then what it is. The chosen door and kind are shown as
	// radio groups with their addresses, and the caption above the result names both.
	const tailnetOn = status.hostname !== "" && (status.serveOn || status.funnelOn);
	const tunnelOn = tunnel?.on === true;
	// NetBird counts as a door of its own once configured, and through its door once this Pi is a peer on the
	// network (nb.door): then sign-in links and invites open on the door's own address, not only setup keys.
	const netbirdOn = nb !== undefined && nb.state !== "unset";
	const netbirdDoorOpen = nb?.door.open === true;
	const netbirdDoorOrigin = nb?.door.origin ?? "";
	const viaIsNetbird = viaChoice === "netbird" && netbirdOn;
	const via: LinkVia = viaIsNetbird
		? "netbird"
		: viaChoice === "tailnet" && tailnetOn
			? "tailnet"
			: viaChoice === "opentunnel" && tunnelOn
				? "opentunnel"
				: tunnelOn
					? "opentunnel"
					: "tailnet";
	// A setup key still needs a check that reached NetBird; a link through the door needs the door open.
	const viaOn = viaIsNetbird
		? kind === "setup-key"
			? nb?.state === "ready"
			: netbirdDoorOpen
		: via === "opentunnel"
			? tunnelOn
			: tailnetOn;
	// The chosen sign-in time, and when the open OpenTunnel door closes sooner than it: the link ends with it.
	const signDurationMs = DURATION_CHOICES.find((choice) => choice.value === signDuration)?.ms ?? 0;
	const doorClosesAt = via === "opentunnel" && tunnel?.on === true ? (tunnel.expiresAt ?? null) : null;
	const signCappedAt = doorClosesAt !== null && doorClosesAt - Date.now() < signDurationMs ? doorClosesAt : null;
	const viaWord = (choice: LinkVia) =>
		choice === "opentunnel" ? t("viaOpenTunnel") : choice === "netbird" ? t("netbirdVia") : t("viaTailnet");
	const showMade = (what: string, who: string, data: LinkData) =>
		setMade({
			caption: t("madeFor").replace("{what}", what).replace("{who}", who).replace("{via}", viaWord(via)),
			data,
		});
	const makeSignIn = async () => {
		if (control === undefined) return;
		const picked = signWho === "" ? undefined : people.find((row) => String(row.person) === signWho);
		const who =
			picked === undefined
				? t("signInOwner")
				: picked.alias === ""
					? picked.name
					: `${picked.alias} (${picked.name})`;
		const answer = await link.run((ctx) =>
			control.signInLink(
				{
					via,
					...(signWho === "" ? {} : { person: signWho as PersonId }),
					...(signDuration === "10m" ? {} : { duration: signDuration }),
				},
				ctx,
			),
		);
		if (answer.kind === "done") {
			showMade(t("kindSignIn"), who, answer.value);
			void reloadLedger();
			void reloadTunnel();
		}
	};
	const makeInviteNew = async () => {
		if (control === undefined) return;
		const named = inviteNewFor.trim();
		const answer = await link.run((ctx) =>
			control.inviteNewLink({ via, intendedFor: named, role: inviteNewRole }, ctx),
		);
		if (answer.kind === "done") {
			showMade(t("kindInviteNew"), named, answer.value);
			setInviteNewFor("");
			void reloadLedger();
			void reloadTunnel();
		}
	};
	const makeInviteUrl = async () => {
		if (control === undefined) return;
		setMakeError(null);
		const named = inviteFor.trim();
		const body = {
			url: inviteUrl.trim(),
			...(named === "" ? {} : { intendedFor: named }),
			...(invitePerson === "" ? {} : { person: invitePerson as PersonId }),
		};
		const answer = await link.run((ctx) =>
			via === "opentunnel"
				? control.tunnelLink(body, ctx)
				: control.inviteLink(via === "netbird" ? { ...body, via: "netbird" as const } : body, ctx),
		);
		if (answer.kind === "done") {
			showMade(t("kindInviteUrl"), named === "" ? t("ledgerUnnamed") : named, answer.value);
			void reloadLedger();
			if (via === "opentunnel") void reloadTunnel();
		}
	};
	const makeNetbirdKey = async () => {
		if (control === undefined) return;
		const named = nbKeyFor.trim();
		const answer = await link.run((ctx) => control.netbirdSetupKey({ intendedFor: named }, ctx));
		if (answer.kind === "done") {
			// The plain key is shown here this once; it is kept nowhere — not in the ledger, not in any log.
			setNbKey({ who: named, data: answer.value });
			setNbKeyFor("");
			setMade(undefined);
			void reloadLedger();
		}
	};
	return (
		<Stack gap="medium" data-tailscale-links>
			<Section part="links" title={t("linksTitle")} hint={t("linksLine")}>
				{/* Where the link opens: its door, with the address spelled out. */}
				<span style={MUTED}>{t("viaTitle")}</span>
				<Row gap={14} style={SURFACE} role="radiogroup" aria-label={t("viaTitle")}>
					<label
						style={{
							display: "flex",
							gap: 6,
							alignItems: "center",
							fontSize: "13px",
							opacity: tailnetOn ? 1 : 0.6,
						}}
					>
						<input
							type="radio"
							name="remote-roam-via"
							checked={!viaIsNetbird && via === "tailnet"}
							disabled={!tailnetOn}
							onChange={() => {
								setViaChoice("tailnet");
								setMade(undefined);
								setNbKey(undefined);
								setKind((value) => (value === "setup-key" ? "signin" : value));
							}}
						/>
						<strong>{t("viaTailnet")}</strong>
						<span style={MUTED}>{tailnetOn ? `https://${status.hostname}` : t("viaTailnetOff")}</span>
					</label>
					<label
						style={{
							display: "flex",
							gap: 6,
							alignItems: "center",
							fontSize: "13px",
							opacity: tunnelOn ? 1 : 0.6,
						}}
					>
						<input
							type="radio"
							name="remote-roam-via"
							checked={!viaIsNetbird && via === "opentunnel"}
							disabled={!tunnelOn}
							onChange={() => {
								setViaChoice("opentunnel");
								setMade(undefined);
								setNbKey(undefined);
								setKind((value) => (value === "setup-key" ? "signin" : value));
							}}
						/>
						<strong>{t("viaOpenTunnel")}</strong>
						<span style={MUTED}>{tunnelOn && tunnel !== undefined ? tunnel.url : t("viaOpenTunnelOff")}</span>
					</label>
					<label
						style={{
							display: "flex",
							gap: 6,
							alignItems: "center",
							fontSize: "13px",
							opacity: netbirdOn ? 1 : 0.6,
						}}
					>
						<input
							type="radio"
							name="remote-roam-via"
							checked={viaIsNetbird}
							disabled={!netbirdOn}
							onChange={() => {
								setViaChoice("netbird");
								setMade(undefined);
								setNbKey(undefined);
								setMakeError(null);
								// With the door shut only a setup key can be made; with it open the kind stands.
								if (!netbirdDoorOpen) setKind("setup-key");
							}}
						/>
						<strong>{t("netbirdVia")}</strong>
						<span style={MUTED}>
							{!netbirdOn ? t("netbirdViaOff") : netbirdDoorOpen ? netbirdDoorOrigin : t("netbirdDoorClosed")}
						</span>
					</label>
				</Row>
				{/* What it is. On NetBird with its door shut, a setup key is the only thing to make; elsewhere, the only NetBird thing. */}
				<span style={MUTED}>{t("whatTitle")}</span>
				<Row gap={14} style={SURFACE} role="radiogroup" aria-label={t("whatTitle")}>
					{(
						[
							["signin", "kindSignIn", viaIsNetbird && !netbirdDoorOpen ? t("netbirdDoorClosed") : ""],
							["invite-new", "kindInviteNew", viaIsNetbird && !netbirdDoorOpen ? t("netbirdDoorClosed") : ""],
							["invite-url", "kindInviteUrl", viaIsNetbird && !netbirdDoorOpen ? t("netbirdDoorClosed") : ""],
							["setup-key", "netbirdKind", viaIsNetbird ? "" : t("netbirdKindOff")],
						] as const
					).map(([value, key, why]) => (
						<label
							key={value}
							style={{
								display: "flex",
								gap: 6,
								alignItems: "center",
								fontSize: "13px",
								opacity: why === "" ? 1 : 0.6,
							}}
						>
							<input
								type="radio"
								name="remote-roam-kind"
								checked={kind === value}
								disabled={why !== ""}
								onChange={() => {
									setKind(value);
									setMade(undefined);
									setNbKey(undefined);
									setMakeError(null);
								}}
							/>
							<strong>{t(key)}</strong>
							{why !== "" && <span style={MUTED}>{why}</span>}
						</label>
					))}
				</Row>
				{kind === "signin" && (
					<>
						<Row gap={8}>
							<select
								value={signWho}
								onChange={(event) => setSignWho(event.target.value)}
								aria-label={t("signInWho")}
								style={{ ...SURFACE, minWidth: 0, flex: "0 1 200px" }}
							>
								<option value="">{t("signInOwner")}</option>
								{people
									.filter((row) => !row.owner)
									.map((row) => (
										<option key={row.person} value={row.person}>
											{row.alias === "" ? row.name : `${row.alias} (${row.name})`}
										</option>
									))}
							</select>
							<span style={MUTED}>{t("validFor")}</span>
							<DurationSelect value={signDuration} onChange={setSignDuration} label={t("validFor")} />
							<Button
								hierarchy="secondary"
								pending={link.pending}
								disabled={!viaOn}
								onClick={() => void makeSignIn()}
							>
								{t("signInMake")}
							</Button>
							<span style={MUTED}>{t("signInHint")}</span>
						</Row>
						{signCappedAt !== null && (
							<span style={MUTED}>{t("signInDoorCap").replace("{when}", whenOf(signCappedAt))}</span>
						)}
					</>
				)}
				{kind === "invite-new" && (
					<Row gap={8}>
						<input
							value={inviteNewFor}
							onChange={(event) => setInviteNewFor(event.target.value)}
							placeholder={t("inviteNewFor")}
							aria-label={t("inviteNewFor")}
							style={{ ...FIELD, flex: "1 1 160px" }}
						/>
						<select
							value={inviteNewRole}
							onChange={(event) => setInviteNewRole(event.target.value as InviteRole)}
							aria-label={t("tunnelInviteRole")}
							style={{ ...SURFACE, minWidth: 0 }}
						>
							<option value="participant">{t("roleParticipant")}</option>
							<option value="viewer">{t("roleViewer")}</option>
							<option value="editor">{t("roleEditor")}</option>
							<option value="admin">{t("roleAdmin")}</option>
						</select>
						<Button
							hierarchy="secondary"
							pending={link.pending}
							disabled={inviteNewFor.trim() === "" || !viaOn}
							onClick={() => void makeInviteNew()}
						>
							{t("inviteNewMake")}
						</Button>
						<span style={MUTED}>{t("inviteNewHint")}</span>
					</Row>
				)}
				{kind === "invite-url" && (
					<>
						<Row gap={8}>
							<input
								value={inviteFor}
								onChange={(event) => setInviteFor(event.target.value)}
								placeholder={t("inviteForPlaceholder")}
								aria-label={t("inviteFor")}
								style={{ ...FIELD, flex: "1 1 150px" }}
							/>
							<select
								value={invitePerson}
								onChange={(event) => {
									const id = event.target.value;
									setInvitePerson(id);
									// Picking a person fills their name in, when nothing was typed yet.
									if (id !== "" && inviteFor.trim() === "") {
										const picked = people.find((row) => String(row.person) === id);
										if (picked !== undefined) setInviteFor(picked.name);
									}
								}}
								aria-label={t("inviteForPerson")}
								style={{ ...SURFACE, minWidth: 0, flex: "0 1 170px" }}
							>
								<option value="">{t("inviteForNew")}</option>
								{people.map((row) => (
									<option key={row.person} value={row.person}>
										{row.name}
									</option>
								))}
							</select>
						</Row>
						<Row gap={8}>
							<input
								value={inviteUrl}
								onChange={(event) => setInviteUrl(event.target.value)}
								placeholder={t("invitePlaceholder")}
								aria-label={t("invitePlaceholder")}
								style={{ ...FIELD, flex: "1 1 220px" }}
							/>
							<Button
								hierarchy="secondary"
								pending={link.pending}
								disabled={inviteUrl.trim() === "" || !viaOn}
								onClick={() => void makeInviteUrl()}
							>
								{t("inviteUrlMake")}
							</Button>
							<span style={MUTED}>{t("inviteUrlHint")}</span>
						</Row>
					</>
				)}
				{kind === "setup-key" && (
					<Row gap={8}>
						<input
							value={nbKeyFor}
							onChange={(event) => setNbKeyFor(event.target.value)}
							placeholder={t("netbirdForPlaceholder")}
							aria-label={t("netbirdFor")}
							style={{ ...FIELD, flex: "1 1 160px" }}
						/>
						<Button
							hierarchy="secondary"
							pending={link.pending}
							disabled={nbKeyFor.trim() === "" || !viaOn}
							onClick={() => void makeNetbirdKey()}
						>
							{t("netbirdMake")}
						</Button>
						<span style={MUTED}>{t("netbirdMakeHint")}</span>
					</Row>
				)}
				{made !== undefined && (
					<Stack gap="small" data-tailscale-made>
						<Text>{made.caption}</Text>
						<LinkShow answer={made.data} />
					</Stack>
				)}
				{nbKey !== undefined && (
					<Stack gap="small" data-tailscale-netbird-key>
						<Text>{t("netbirdMadeFor").replace("{who}", nbKey.who)}</Text>
						<Row gap={8} between>
							<code
								style={{
									...MONO,
									...SURFACE,
									padding: "6px 10px",
									flex: "1 1 240px",
									minWidth: 0,
									overflowWrap: "anywhere",
								}}
							>
								{nbKey.data.key}
							</code>
							<CopyButton value={nbKey.data.key} aria-label={t("netbirdKeyCopy")} />
						</Row>
						<Text>
							<strong>{t("netbirdKeyOnce")}</strong>
						</Text>
						<span style={MUTED}>{t("netbirdKeyExpires").replace("{when}", whenOf(nbKey.data.expiresAt))}</span>
						<span style={MUTED}>{t("netbirdKeyHint")}</span>
					</Stack>
				)}
				<ErrorLine text={makeError ?? undefined} />
			</Section>
			<Separator />
			<LedgerSection
				ledger={ledger}
				onRelabel={saveLabel}
				onRevoke={revokeAnyLink}
				revoking={revoking}
				onRemove={removeAnyLink}
				removing={removing}
				onClearHistory={clearHistory}
				clearing={clearing}
			/>
			<ErrorLine text={link.error ?? revokeAction.error ?? removeAction.error} />
		</Stack>
	);
}

/** The People tab: who's who, adding a person with an invite link, and the invites not yet joined. Its data and actions live on the access thing, whose hold this panel shares with the panel above (kept mounted, so a half-filled form survives switching tabs). */
function PeoplePanel({ held }: { readonly held: ThingViewProps<typeof AccessKind, typeof ACCESS_READ>["held"] }) {
	const { t } = useMessages(messages);
	const status = held.data as StatusData;
	const control = held.can.control;
	const link = useAction(held);
	const ledgerRead = useAction(held);
	// `overlap`: a reload while one is out (a mint's reload racing the first load) still runs; the newest wins.
	const readLedger = ledgerRead.overlap;
	const whoRead = useAction(held);
	const readWho = whoRead.overlap;
	const aliasAction = useAction(held);
	const aliasRun = aliasAction.run;
	const tunnelRead = useAction(held);
	const readTunnel = tunnelRead.overlap;
	const netbirdRead = useAction(held);
	const readNetbirdCheck = netbirdRead.overlap;
	const revokeAction = useAction(held);
	const revokeRun = revokeAction.overlap;
	const [who, setWho] = useState<readonly WhoRowData[] | undefined>(undefined);
	const [ledger, setLedger] = useState<readonly LedgerEntryData[] | undefined>(undefined);
	const [tunnel, setTunnel] = useState<TunnelStateData | undefined>(undefined);
	const [nb, setNb] = useState<NetbirdStatusData | undefined>(undefined);
	const [newName, setNewName] = useState("");
	const [newRole, setNewRole] = useState<InviteRole>("participant");
	const [viaChoice, setViaChoice] = useState<LinkVia | undefined>(undefined);
	const [made, setMade] = useState<{ readonly caption: string; readonly data: LinkData } | undefined>(undefined);
	const [revoking, setRevoking] = useState<LinkId | undefined>(undefined);
	const freshLedger = useFreshGuard();
	const freshWho = useFreshGuard();
	const freshTunnel = useFreshGuard();
	const freshNetbird = useFreshGuard();
	const reloadLedger = useCallback(async () => {
		if (control === undefined) return;
		const isFresh = freshLedger();
		const answer = await readLedger((ctx) => control.ledger({}, ctx));
		if (!isFresh()) return;
		if (answer.kind === "done") setLedger(answer.value);
	}, [control, readLedger, freshLedger]);
	useEffect(() => {
		if (control !== undefined) void reloadLedger();
	}, [control, reloadLedger]);
	const reloadWho = useCallback(async () => {
		if (control === undefined) return;
		const isFresh = freshWho();
		const answer = await readWho((ctx) => control.who({}, ctx));
		if (!isFresh()) return;
		if (answer.kind === "done") setWho(answer.value);
	}, [control, readWho, freshWho]);
	useEffect(() => {
		if (control !== undefined) void reloadWho();
	}, [control, reloadWho]);
	const reloadTunnel = useCallback(async () => {
		if (control === undefined) return;
		const isFresh = freshTunnel();
		const answer = await readTunnel((ctx) => control.tunnel({}, ctx));
		if (!isFresh()) return;
		if (answer.kind === "done") setTunnel(answer.value);
	}, [control, readTunnel, freshTunnel]);
	useEffect(() => {
		if (control !== undefined) void reloadTunnel();
	}, [control, reloadTunnel]);
	// NetBird: the part comes from its own check (`netbirdCheck` answers it fresh; the thing's stored state keeps
	// none of it), so the panel asks once on open, again on Test, and Save/Forget set it from their answers.
	const checkNetbirdNow = useCallback(async () => {
		if (control === undefined) return;
		const isFresh = freshNetbird();
		const answer = await readNetbirdCheck((ctx) => control.netbirdCheck({}, ctx));
		if (!isFresh()) return;
		if (answer.kind === "done") setNb(answer.value);
	}, [control, readNetbirdCheck, freshNetbird]);
	useEffect(() => {
		if (control !== undefined) void checkNetbirdNow();
	}, [control, checkNetbirdNow]);
	const saveAlias = useCallback(
		async (person: PersonId, alias: string): Promise<boolean> => {
			if (control === undefined) return false;
			const answer = await aliasRun((ctx) => control.aliasPerson({ person, alias }, ctx));
			if (answer.kind !== "done") return false;
			setWho((rows) => rows?.map((row) => (row.person === person ? answer.value : row)));
			return true;
		},
		[control, aliasRun],
	);
	const reloadPeople = useCallback(() => {
		void reloadWho();
		// Removing a person revokes their links: the ledger is re-read beside the people.
		void reloadLedger();
	}, [reloadWho, reloadLedger]);
	// Revoking a pending invite: only an OpenTunnel invite can be revoked here (a tailnet or NetBird invite is Pi
	// Roam's own and is revoked in its Share dialog); `revokeLink` ends the route and answers its row as it now stands.
	const revokePending = useCallback(
		async (linkId: LinkId): Promise<boolean> => {
			if (control === undefined) return false;
			setRevoking(linkId);
			const answer = await revokeRun((ctx) => control.revokeLink({ link: linkId }, ctx));
			setRevoking(undefined);
			if (answer.kind !== "done") return false;
			setLedger((rows) => rows?.map((row) => (row.link === linkId ? answer.value : row)));
			void reloadTunnel();
			return true;
		},
		[control, revokeRun, reloadTunnel],
	);
	if (control === undefined) return <Text style={MUTED}>{t("asking")}</Text>;
	// The doors an invite link can open on, as the Links builder reckons them: the tailnet while Serve (or the funnel)
	// is on, the open OpenTunnel door, and the NetBird door while it stands open — only what is actually available is
	// offered, and the choice falls back to a door that stands (OpenTunnel first, then the tailnet, then NetBird).
	const tailnetOn = status.hostname !== "" && (status.serveOn || status.funnelOn);
	const tunnelOn = tunnel?.on === true;
	const netbirdOn = nb !== undefined && nb.state !== "unset";
	const netbirdDoorOpen = nb?.door.open === true;
	const inviteDoors: readonly LinkVia[] = [
		...(tailnetOn ? (["tailnet"] as const) : []),
		...(tunnelOn ? (["opentunnel"] as const) : []),
		...(netbirdOn && netbirdDoorOpen ? (["netbird"] as const) : []),
	];
	const via: LinkVia =
		viaChoice !== undefined && inviteDoors.includes(viaChoice)
			? viaChoice
			: tunnelOn
				? "opentunnel"
				: tailnetOn
					? "tailnet"
					: "netbird";
	const viaOn = via === "netbird" ? netbirdOn && netbirdDoorOpen : via === "opentunnel" ? tunnelOn : tailnetOn;
	const viaWord = (choice: LinkVia) =>
		choice === "opentunnel" ? t("viaOpenTunnel") : choice === "netbird" ? t("netbirdVia") : t("viaTailnet");
	const doorAddress = (choice: LinkVia) =>
		choice === "opentunnel"
			? (tunnel?.url ?? "")
			: choice === "netbird"
				? (nb?.door.origin ?? "")
				: `https://${status.hostname}`;
	const makeInvite = async () => {
		const named = newName.trim();
		const answer = await link.run((ctx) => control.inviteNewLink({ via, intendedFor: named, role: newRole }, ctx));
		if (answer.kind === "done") {
			setMade({
				caption: t("madeFor")
					.replace("{what}", t("kindInviteNew"))
					.replace("{who}", named)
					.replace("{via}", viaWord(via)),
				data: answer.value,
			});
			setNewName("");
			void reloadLedger();
			void reloadTunnel();
		}
	};
	const pending = (ledger ?? []).filter(
		(entry) =>
			entry.state === "live" && entry.purpose === "invite" && entry.person === null && entry.intendedFor !== "",
	);
	return (
		<Stack gap="medium" data-tailscale-people>
			<PeopleSection who={who} onAlias={saveAlias} onChanged={reloadPeople} />
			<Separator />
			<Section part="add-person" title={t("addPersonTitle")} hint={t("addPersonLine")}>
				{inviteDoors.length > 1 && (
					<Row gap={14} style={SURFACE} role="radiogroup" aria-label={t("viaTitle")}>
						{inviteDoors.map((door) => (
							<label key={door} style={{ display: "flex", gap: 6, alignItems: "center", fontSize: "13px" }}>
								<input
									type="radio"
									name="remote-roam-add-via"
									checked={via === door}
									onChange={() => {
										setViaChoice(door);
										setMade(undefined);
									}}
								/>
								<strong>{viaWord(door)}</strong>
								<span style={MUTED}>{doorAddress(door)}</span>
							</label>
						))}
					</Row>
				)}
				{inviteDoors.length === 1 && (
					<Row gap={8} style={SURFACE}>
						<span style={MUTED}>{t("viaTitle")}</span>
						<strong style={{ fontSize: "13px" }}>{viaWord(via)}</strong>
						<code style={MONO}>{doorAddress(via)}</code>
					</Row>
				)}
				{inviteDoors.length === 0 && <Text style={MUTED}>{t("addPersonNoDoor")}</Text>}
				<Row gap={8}>
					<input
						value={newName}
						onChange={(event) => setNewName(event.target.value)}
						placeholder={t("inviteNewFor")}
						aria-label={t("inviteNewFor")}
						style={{ ...FIELD, flex: "1 1 160px" }}
					/>
					<select
						value={newRole}
						onChange={(event) => setNewRole(event.target.value as InviteRole)}
						aria-label={t("tunnelInviteRole")}
						style={{ ...SURFACE, minWidth: 0 }}
					>
						<option value="participant">{t("roleParticipant")}</option>
						<option value="viewer">{t("roleViewer")}</option>
						<option value="editor">{t("roleEditor")}</option>
						<option value="admin">{t("roleAdmin")}</option>
					</select>
					<Button
						hierarchy="secondary"
						pending={link.pending}
						disabled={newName.trim() === "" || !viaOn}
						onClick={() => void makeInvite()}
					>
						{t("addPersonMake")}
					</Button>
					<span style={MUTED}>{t("addPersonHint")}</span>
				</Row>
				{made !== undefined && (
					<Stack gap="small" data-tailscale-made>
						<Text>{made.caption}</Text>
						<LinkShow answer={made.data} />
					</Stack>
				)}
			</Section>
			<Separator />
			<Section part="pending-invites" title={t("pendingTitle")} hint={t("pendingLine")}>
				{pending.length === 0 ? (
					<Text style={MUTED}>{t("none")}</Text>
				) : (
					<Stack gap="small">
						{pending.map((entry) => (
							<Row key={entry.link} gap={8} style={SURFACE} data-pending-invite={entry.link}>
								<strong style={{ fontSize: "13.5px" }}>{entry.intendedFor}</strong>
								<span style={MUTED}>{t("ledgerMade").replace("{when}", whenOf(entry.madeAt))}</span>
								{entry.channel === "opentunnel" ? (
									<Button
										hierarchy="secondary"
										semantic="negative"
										pending={revoking === entry.link}
										disabled={revoking === entry.link}
										onClick={() => void revokePending(entry.link)}
									>
										{t("pendingRevoke")}
									</Button>
								) : (
									// A tailnet or NetBird invite is Pi Roam's own invite: only its Share dialog ends it here.
									<span style={MUTED}>{t("ledgerInviteNote")}</span>
								)}
							</Row>
						))}
					</Stack>
				)}
			</Section>
			<ErrorLine text={link.error ?? revokeAction.error} />
		</Stack>
	);
}

/** How long ago the snapshot was taken, as words. */
function agoOf(ms: number): string {
	if (ms <= 0) return "";
	const minutes = Math.round(ms / 60_000);
	if (minutes < 1) return "just now";
	if (minutes < 60) return `${minutes} min ago`;
	const hours = Math.round(minutes / 60);
	if (hours < 48) return `${hours} h ago`;
	return `${Math.round(hours / 24)} d ago`;
}
