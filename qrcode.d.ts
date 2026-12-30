// The vendored `qrcode` package ships no types (a CJS module; no npm here to fetch `@types/qrcode`).
declare module "qrcode" {
	/** `module.exports`: the server-side renderer's functions (default import). */
	const QRCode: {
		/** Renders `text` as a QR code of the named type; `terminal` (blocks) and `svg` are the ones the plugin uses. */
		toString(
			text: string,
			options?: { type?: "terminal" | "svg" | "utf8"; small?: boolean; margin?: number; width?: number },
		): Promise<string>;
		/** Builds `text`'s QR code modules (used for the terminal block rendering). */
		create(
			text: string,
			options?: { errorCorrectionLevel?: "L" | "M" | "Q" | "H" },
		): {
			readonly modules: {
				readonly size: number;
				get(row: number, col: number): number;
			};
		};
	};
	export default QRCode;
}
