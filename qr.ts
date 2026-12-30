// The QR codes the panel and the tools show: a link's or address's QR as terminal block characters and as SVG
// markup, with a small bounded cache keyed by URL (a URL's QR never changes).

import QRCode from "qrcode";

/** A bounded cache of QR renderings by URL (a URL's QR never changes). */
const QR_CACHE = new Map<string, { readonly qr: string; readonly svg: string }>();
const QR_CACHE_MAX = 16;

/** A link's QR code, as terminal text and as SVG markup. */
export async function qrOf(url: string): Promise<{ readonly qr: string; readonly svg: string }> {
	const cached = QR_CACHE.get(url);
	if (cached !== undefined) return cached;
	const svg = await QRCode.toString(url, { type: "svg", margin: 1, width: 240 });
	const made = { qr: qrBlocks(url), svg };
	if (QR_CACHE.size >= QR_CACHE_MAX) {
		const oldest = QR_CACHE.keys().next().value;
		if (oldest !== undefined) QR_CACHE.delete(oldest);
	}
	QR_CACHE.set(url, made);
	return made;
}

/** A QR code as block characters (no ANSI colors, so any terminal and transcript render it). */
function qrBlocks(url: string): string {
	const qr = QRCode.create(url, { errorCorrectionLevel: "M" });
	const size = qr.modules.size;
	const lines: string[] = [];
	for (let row = 0; row < size; row++) {
		let line = "";
		for (let col = 0; col < size; col++) {
			line += qr.modules.get(row, col) !== 0 ? "\u2588\u2588" : "\u3000";
		}
		lines.push(line);
	}
	return lines.join("\n");
}
