import { GitHubClient, RefMovedError, TreeEntry } from "./github";
import { gitBlobSha } from "./hash";
import { Index, conflictPath, plan } from "./planner";

export interface LocalFile {
	path: string;
	mtime: number;
	size: number;
}

/** Accesso ai file locali (in Obsidian: il vault; nei test: un finto filesystem). */
export interface LocalFS {
	list(): Promise<LocalFile[]>;
	read(path: string): Promise<Uint8Array>;
	write(path: string, data: Uint8Array): Promise<LocalFile>;
	remove(path: string): Promise<void>;
}

export interface SyncState {
	/** owner/repo@branch a cui si riferisce lo stato */
	key: string;
	lastCommit: string | null;
	lastTree: string | null;
	etag: string | null;
	/** ultimo stato concordato fra locale e remoto */
	base: Index;
	/** commit già visti, per riconoscere letture "vecchie" dalla cache di GitHub */
	recent: string[];
	/** cache degli hash locali: percorso -> mtime, size, sha */
	cache: Record<string, { m: number; s: number; h: string }>;
}

export function emptyState(key: string): SyncState {
	return { key, lastCommit: null, lastTree: null, etag: null, base: {}, recent: [], cache: {} };
}

export interface EngineOptions {
	device: string;
	maxFileBytes: number;
	isExcluded: (path: string) => boolean;
	log: (msg: string) => void;
	/** pausa fra upload di file binari, per non superare i limiti secondari di GitHub */
	sleep?: (ms: number) => Promise<void>;
	now?: () => Date;
}

export interface SyncResult {
	pulled: number;
	pushed: number;
	deletedLocal: number;
	deletedRemote: number;
	conflicts: string[];
	skippedLarge: string[];
	commit: string | null;
	nothingToDo: boolean;
}

export class GuardError extends Error {}

const MAX_TREE_PAYLOAD = 2_000_000; // byte di testo inline per singola richiesta
const textDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export class SyncEngine {
	constructor(
		private gh: GitHubClient,
		private fs: LocalFS,
		private opts: EngineOptions,
	) {}

	/** Esegue una sincronizzazione completa. Riprova da capo se un altro dispositivo fa push nel frattempo. */
	async sync(state: SyncState, force = false): Promise<SyncResult> {
		for (let attempt = 0; ; attempt++) {
			try {
				return await this.syncOnce(state, force);
			} catch (e) {
				if (e instanceof RefMovedError && attempt < 3) {
					this.opts.log("Il branch è cambiato durante il sync, riprovo");
					continue;
				}
				throw e;
			}
		}
	}

	private filterPath(path: string): boolean {
		if (path.split("/").some((seg) => seg.startsWith("."))) return false;
		return !this.opts.isExcluded(path);
	}

	private async syncOnce(state: SyncState, force: boolean): Promise<SyncResult> {
		const { log } = this.opts;
		const now = this.opts.now ?? (() => new Date());
		const result: SyncResult = {
			pulled: 0, pushed: 0, deletedLocal: 0, deletedRemote: 0,
			conflicts: [], skippedLarge: [], commit: null, nothingToDo: false,
		};

		// 1. Stato del remoto
		let ref = await this.gh.getRef(state.lastCommit ? state.etag : null);
		if (ref.kind === "empty") {
			log("Repo vuoto: creo il primo commit");
			await this.gh.initEmptyRepo();
			ref = await this.gh.getRef(null);
			if (ref.kind !== "ok") throw new Error("Impossibile inizializzare il repo");
		}

		let headSha: string;
		let treeSha: string;
		let remote: Index;

		const unchanged =
			ref.kind === "notModified" ||
			(ref.kind === "ok" && (ref.sha === state.lastCommit || state.recent.includes(ref.sha)));
		if (unchanged && state.lastCommit && state.lastTree) {
			if (ref.kind === "ok" && ref.sha !== state.lastCommit) log("Lettura in cache di un commit vecchio, la ignoro");
			headSha = state.lastCommit;
			treeSha = state.lastTree;
			remote = {};
			for (const [path, sha] of Object.entries(state.base)) if (this.filterPath(path)) remote[path] = sha;
		} else {
			if (ref.kind !== "ok") {
				ref = await this.gh.getRef(null);
				if (ref.kind !== "ok") throw new Error("Branch non leggibile");
			}
			headSha = ref.sha;
			treeSha = await this.gh.getCommitTree(headSha);
			const tree = await this.gh.getTree(treeSha);
			remote = {};
			for (const [path, e] of tree) {
				if (!this.filterPath(path)) continue;
				if (e.size > this.opts.maxFileBytes) {
					result.skippedLarge.push(path);
					continue;
				}
				remote[path] = e.sha;
			}
			if (ref.etag) state.etag = ref.etag;
		}

		// 2. Stato locale (con cache degli hash per non rileggere tutto ogni volta)
		const files = await this.fs.list();
		const local: Index = {};
		const newCache: SyncState["cache"] = {};
		for (const f of files) {
			if (!this.filterPath(f.path)) continue;
			if (f.size > this.opts.maxFileBytes) {
				result.skippedLarge.push(f.path);
				continue;
			}
			const c = state.cache[f.path];
			let h: string;
			if (c && c.m === f.mtime && c.s === f.size) h = c.h;
			else h = await gitBlobSha(await this.fs.read(f.path));
			local[f.path] = h;
			newCache[f.path] = { m: f.mtime, s: f.size, h };
		}
		state.cache = newCache;

		// 3. Piano. I file saltati perché troppo grandi non vengono toccati da nessuna delle due parti.
		const base: Index = {};
		for (const [path, sha] of Object.entries(state.base)) if (this.filterPath(path)) base[path] = sha;
		for (const path of result.skippedLarge) {
			delete base[path];
			delete local[path];
			delete remote[path];
		}
		const p = plan(base, local, remote);
		const baseSize = Object.keys(base).length;

		if (!force) {
			if (baseSize >= 5 && Object.keys(local).length === 0)
				throw new GuardError("Il vault risulta vuoto ma prima conteneva file: sync bloccato per sicurezza");
			if (baseSize >= 5 && Object.keys(remote).length === 0)
				throw new GuardError("Il repo risulta vuoto ma prima conteneva file: sync bloccato per sicurezza");
			const limit = Math.max(10, Math.ceil(baseSize * 0.3));
			if (p.deleteLocal.length > limit)
				throw new GuardError(`Il sync cancellerebbe ${p.deleteLocal.length} file dal dispositivo: bloccato per sicurezza`);
			if (p.deleteRemote.length > limit)
				throw new GuardError(`Il sync cancellerebbe ${p.deleteRemote.length} file su GitHub: bloccato per sicurezza`);
		}

		const finalIndex: Index = { ...remote };

		// 4. Remoto -> locale
		for (const { path, sha } of p.pull) {
			const data = await this.gh.getBlob(sha);
			const st = await this.fs.write(path, data);
			state.cache[path] = { m: st.mtime, s: st.size, h: sha };
			result.pulled++;
			log(`↓ ${path}`);
		}
		for (const path of p.deleteLocal) {
			await this.fs.remove(path);
			delete state.cache[path];
			result.deletedLocal++;
			log(`✕ locale ${path}`);
		}

		// 5. Locale -> remoto
		const entries: TreeEntry[] = [];
		const pushPaths = [...p.push];
		for (const c of p.conflicts) {
			const cp = conflictPath(c.path, now());
			const data = await this.gh.getBlob(c.remoteSha);
			const st = await this.fs.write(cp, data);
			state.cache[cp] = { m: st.mtime, s: st.size, h: c.remoteSha };
			entries.push({ path: cp, mode: "100644", type: "blob", sha: c.remoteSha });
			finalIndex[cp] = c.remoteSha;
			pushPaths.push(c.path);
			result.conflicts.push(c.path);
			log(`⚠ conflitto su ${c.path}: la versione remota è in "${cp}"`);
		}
		for (const path of p.deleteRemote) {
			entries.push({ path, mode: "100644", type: "blob", sha: null });
			delete finalIndex[path];
			result.deletedRemote++;
			log(`✕ remoto ${path}`);
		}

		const chunks: TreeEntry[][] = [entries];
		let payload = 0;
		let blobUploads = 0;
		for (const path of pushPaths) {
			const data = await this.fs.read(path);
			const sha = await gitBlobSha(data);
			let entry: TreeEntry;
			let text: string | null = null;
			try {
				text = textDecoder.decode(data);
			} catch {
				text = null;
			}
			if (text !== null) {
				entry = { path, mode: "100644", type: "blob", content: text };
				payload += data.length;
			} else {
				if (blobUploads >= 20 && this.opts.sleep) await this.opts.sleep(800);
				const blobSha = await this.gh.createBlob(data);
				blobUploads++;
				entry = { path, mode: "100644", type: "blob", sha: blobSha };
			}
			if (payload > MAX_TREE_PAYLOAD && chunks[chunks.length - 1].length > 0) {
				chunks.push([]);
				payload = text !== null ? data.length : 0;
			}
			chunks[chunks.length - 1].push(entry);
			finalIndex[path] = sha;
			state.cache[path] = { ...(state.cache[path] ?? { m: 0, s: data.length }), h: sha };
			result.pushed++;
			log(`↑ ${path}`);
		}

		let newHead = headSha;
		let newTree = treeSha;
		const changedRemote = chunks.some((c) => c.length > 0);
		if (changedRemote) {
			for (const chunk of chunks) {
				if (chunk.length === 0) continue;
				newTree = await this.gh.createTree(newTree, chunk);
			}
			const changed = [...result.conflicts, ...pushPaths, ...p.deleteRemote];
			const uniq = [...new Set(changed)];
			const title = `${this.opts.device}: ${uniq.length === 1 ? uniq[0] : uniq.length + " file"}`;
			const body = uniq.length > 1 ? "\n\n" + uniq.slice(0, 30).join("\n") + (uniq.length > 30 ? "\n…" : "") : "";
			newHead = await this.gh.createCommit(title + body, newTree, [headSha]);
			await this.gh.updateRef(newHead); // può lanciare RefMovedError -> si riparte da capo
			state.etag = null;
			result.commit = newHead;
		}

		// 6. Nuovo stato concordato
		state.base = finalIndex;
		const prev = state.lastCommit;
		state.lastCommit = newHead;
		state.lastTree = newTree;
		const recent = new Set([...(prev ? [prev] : []), headSha, ...state.recent]);
		recent.delete(newHead);
		state.recent = [...recent].slice(0, 30);

		result.skippedLarge = [...new Set(result.skippedLarge)];
		result.nothingToDo =
			result.pulled + result.pushed + result.deletedLocal + result.deletedRemote + result.conflicts.length === 0;
		return result;
	}
}

