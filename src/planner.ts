// Merge a tre vie fra: base (ultimo stato concordato), locale e remoto.
// Ogni indice mappa percorso -> sha del blob git.

export type Index = Record<string, string>;

export interface Plan {
	/** File da scaricare dal remoto e scrivere in locale */
	pull: { path: string; sha: string }[];
	/** File da cancellare in locale (cancellati sul remoto) */
	deleteLocal: string[];
	/** File locali da caricare sul remoto */
	push: string[];
	/** File da cancellare sul remoto (cancellati in locale) */
	deleteRemote: string[];
	/** Modificati da entrambe le parti: vince il locale, il remoto va in una copia */
	conflicts: { path: string; remoteSha: string }[];
}

export function plan(base: Index, local: Index, remote: Index): Plan {
	const out: Plan = { pull: [], deleteLocal: [], push: [], deleteRemote: [], conflicts: [] };
	const paths = new Set<string>([...Object.keys(base), ...Object.keys(local), ...Object.keys(remote)]);
	for (const p of [...paths].sort()) {
		const b = base[p], l = local[p], r = remote[p];
		if (l === r) continue; // già allineati (o assenti ovunque)
		if (l === b) {
			// cambiato solo il remoto
			if (r === undefined) out.deleteLocal.push(p);
			else out.pull.push({ path: p, sha: r });
		} else if (r === b) {
			// cambiato solo il locale
			if (l === undefined) out.deleteRemote.push(p);
			else out.push.push(p);
		} else if (l === undefined) {
			// cancellato in locale ma modificato sul remoto: la modifica vince sulla cancellazione
			out.pull.push({ path: p, sha: r! });
		} else if (r === undefined) {
			// cancellato sul remoto ma modificato in locale: si tiene il locale
			out.push.push(p);
		} else {
			out.conflicts.push({ path: p, remoteSha: r });
		}
	}
	return out;
}

export function conflictPath(path: string, when: Date): string {
	const pad = (n: number) => String(n).padStart(2, "0");
	const stamp = `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())} ${pad(when.getHours())}${pad(when.getMinutes())}${pad(when.getSeconds())}`;
	const slash = path.lastIndexOf("/");
	const dir = slash >= 0 ? path.slice(0, slash + 1) : "";
	const name = slash >= 0 ? path.slice(slash + 1) : path;
	const dot = name.lastIndexOf(".");
	const stem = dot > 0 ? name.slice(0, dot) : name;
	const ext = dot > 0 ? name.slice(dot) : "";
	return `${dir}${stem} (conflitto ${stamp})${ext}`;
}
