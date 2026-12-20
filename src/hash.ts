// Calcola lo SHA di un blob git ("blob <len>\0" + contenuto), identico a quello di GitHub.

const enc = new TextEncoder();

export async function gitBlobSha(bytes: Uint8Array): Promise<string> {
	const header = enc.encode(`blob ${bytes.length}\0`);
	const all = new Uint8Array(header.length + bytes.length);
	all.set(header, 0);
	all.set(bytes, header.length);
	return sha1Hex(all);
}

export async function sha1Hex(data: Uint8Array): Promise<string> {
	const subtle = (globalThis as any).crypto?.subtle;
	if (subtle) {
		try {
			const buf = await subtle.digest("SHA-1", data);
			return toHex(new Uint8Array(buf));
		} catch {
			/* contesto non sicuro: si usa l'implementazione JS */
		}
	}
	return sha1Js(data);
}

function toHex(b: Uint8Array): string {
	let s = "";
	for (let i = 0; i < b.length; i++) s += b[i].toString(16).padStart(2, "0");
	return s;
}

export function sha1Js(msg: Uint8Array): string {
	const ml = msg.length;
	const withPad = ((ml + 9 + 63) >> 6) << 6;
	const p = new Uint8Array(withPad);
	p.set(msg);
	p[ml] = 0x80;
	const bitLen = ml * 8;
	const dv = new DataView(p.buffer);
	dv.setUint32(withPad - 4, bitLen >>> 0);
	dv.setUint32(withPad - 8, Math.floor(bitLen / 0x100000000));
	let h0 = 0x67452301, h1 = 0xefcdab89, h2 = 0x98badcfe, h3 = 0x10325476, h4 = 0xc3d2e1f0;
	const w = new Uint32Array(80);
	for (let off = 0; off < withPad; off += 64) {
		for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4);
		for (let i = 16; i < 80; i++) {
			const x = w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16];
			w[i] = (x << 1) | (x >>> 31);
		}
		let a = h0, b = h1, c = h2, d = h3, e = h4;
		for (let i = 0; i < 80; i++) {
			let f: number, k: number;
			if (i < 20) { f = (b & c) | (~b & d); k = 0x5a827999; }
			else if (i < 40) { f = b ^ c ^ d; k = 0x6ed9eba1; }
			else if (i < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8f1bbcdc; }
			else { f = b ^ c ^ d; k = 0xca62c1d6; }
			const t = (((a << 5) | (a >>> 27)) + f + e + k + w[i]) >>> 0;
			e = d; d = c; c = (b << 30) | (b >>> 2); b = a; a = t;
		}
		h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0; h4 = (h4 + e) >>> 0;
	}
	return [h0, h1, h2, h3, h4].map((v) => v.toString(16).padStart(8, "0")).join("");
}
