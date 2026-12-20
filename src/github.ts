// Client minimale per la Git Data API di GitHub. Nessun git locale necessario.

export interface HttpRequest {
	url: string;
	method: string;
	headers: Record<string, string>;
	body?: string;
}
export interface HttpResponse {
	status: number;
	headers: Record<string, string>; // chiavi in minuscolo
	text: string;
}
export type HttpFn = (req: HttpRequest) => Promise<HttpResponse>;

export interface RemoteEntry {
	sha: string;
	size: number;
}

export class GitHubError extends Error {
	constructor(message: string, public status = 0) {
		super(message);
	}
}
export class RateLimitError extends GitHubError {
	constructor(public resetAt: number) {
		super(`Limite di richieste GitHub raggiunto, riprovo alle ${new Date(resetAt).toLocaleTimeString()}`, 403);
	}
}
/** L'aggiornamento del branch è stato rifiutato perché qualcun altro ha appena fatto push. */
export class RefMovedError extends GitHubError {}

export type RefResult =
	| { kind: "ok"; sha: string; etag: string | null }
	| { kind: "notModified" }
	| { kind: "empty" };

export class GitHubClient {
	private base: string;
	private refPath: string;

	constructor(
		private http: HttpFn,
		private token: string,
		owner: string,
		repo: string,
		private branch: string,
	) {
		this.base = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
		this.refPath = "heads/" + branch.split("/").map(encodeURIComponent).join("/");
	}

	private async call(method: string, path: string, body?: unknown, extra: Record<string, string> = {}): Promise<HttpResponse> {
		const headers: Record<string, string> = {
			Authorization: `Bearer ${this.token}`,
			Accept: "application/vnd.github+json",
			"X-GitHub-Api-Version": "2022-11-28",
			...extra,
		};
		if (body !== undefined) headers["Content-Type"] = "application/json";
		const res = await this.http({
			url: this.base + path,
			method,
			headers,
			body: body === undefined ? undefined : JSON.stringify(body),
		});
		if (res.status === 401) throw new GitHubError("Token non valido o scaduto (401)", 401);
		if (res.status === 403 || res.status === 429) {
			const h = res.headers;
			if (h["retry-after"]) throw new RateLimitError(Date.now() + (parseInt(h["retry-after"], 10) || 60) * 1000);
			if (h["x-ratelimit-remaining"] === "0") {
				const reset = parseInt(h["x-ratelimit-reset"] ?? "0", 10) * 1000;
				throw new RateLimitError(Math.max(reset, Date.now() + 60_000));
			}
			if (/secondary rate limit/i.test(res.text)) throw new RateLimitError(Date.now() + 120_000);
			throw new GitHubError("Accesso negato (403): il token deve avere il permesso Contents: Read and write su questo repo", 403);
		}
		return res;
	}

	private static json(res: HttpResponse): any {
		try {
			return JSON.parse(res.text);
		} catch {
			throw new GitHubError(`Risposta non valida da GitHub (${res.status})`, res.status);
		}
	}

	private fail(res: HttpResponse, what: string): never {
		let msg = "";
		try {
			msg = JSON.parse(res.text).message ?? "";
		} catch {
			/* niente */
		}
		throw new GitHubError(`${what}: HTTP ${res.status}${msg ? " – " + msg : ""}`, res.status);
	}

	async getRepo(): Promise<{ private: boolean; canPush: boolean; defaultBranch: string; empty: boolean }> {
		const res = await this.call("GET", "");
		if (res.status === 404) throw new GitHubError("Repo non trovato, oppure il token non ha accesso a questo repo", 404);
		if (res.status !== 200) this.fail(res, "Lettura repo");
		const j = GitHubClient.json(res);
		return { private: !!j.private, canPush: !!j.permissions?.push, defaultBranch: j.default_branch, empty: j.size === 0 };
	}

	async getRef(etag: string | null): Promise<RefResult> {
		const extra: Record<string, string> = { "Cache-Control": "no-cache" };
		if (etag) extra["If-None-Match"] = etag;
		const res = await this.call("GET", `/git/ref/${this.refPath}`, undefined, extra);
		if (res.status === 304) return { kind: "notModified" };
		if (res.status === 409) return { kind: "empty" };
		if (res.status === 404) {
			const repo = await this.getRepo();
			if (repo.empty) return { kind: "empty" };
			throw new GitHubError(`Il branch "${this.branch}" non esiste nel repo (il branch principale è "${repo.defaultBranch}")`, 404);
		}
		if (res.status !== 200) this.fail(res, "Lettura branch");
		const j = GitHubClient.json(res);
		if (Array.isArray(j)) throw new GitHubError(`Il branch "${this.branch}" non esiste`, 404);
		return { kind: "ok", sha: j.object.sha, etag: res.headers["etag"] ?? null };
	}

	async getCommitTree(commitSha: string): Promise<string> {
		const res = await this.call("GET", `/git/commits/${commitSha}`);
		if (res.status !== 200) this.fail(res, "Lettura commit");
		return GitHubClient.json(res).tree.sha;
	}

	async getTree(treeSha: string): Promise<Map<string, RemoteEntry>> {
		const res = await this.call("GET", `/git/trees/${treeSha}?recursive=1`);
		if (res.status !== 200) this.fail(res, "Lettura albero file");
		const j = GitHubClient.json(res);
		if (j.truncated) throw new GitHubError("Il repo ha troppi file per l'API di GitHub (albero troncato)");
		const out = new Map<string, RemoteEntry>();
		for (const e of j.tree as any[]) {
			if (e.type === "blob" && e.mode !== "120000") out.set(e.path, { sha: e.sha, size: e.size ?? 0 });
		}
		return out;
	}

	async getBlob(sha: string): Promise<Uint8Array> {
		const res = await this.call("GET", `/git/blobs/${sha}`);
		if (res.status !== 200) this.fail(res, "Download file");
		const j = GitHubClient.json(res);
		if (j.encoding === "base64") return b64decode(j.content);
		return new TextEncoder().encode(j.content);
	}

	async createBlob(bytes: Uint8Array): Promise<string> {
		const res = await this.call("POST", "/git/blobs", { content: b64encode(bytes), encoding: "base64" });
		if (res.status !== 201) this.fail(res, "Upload file");
		return GitHubClient.json(res).sha;
	}

	async createTree(baseTree: string | null, entries: TreeEntry[]): Promise<string> {
		const body: any = { tree: entries };
		if (baseTree) body.base_tree = baseTree;
		const res = await this.call("POST", "/git/trees", body);
		if (res.status !== 201) this.fail(res, "Creazione albero");
		return GitHubClient.json(res).sha;
	}

	async createCommit(message: string, tree: string, parents: string[]): Promise<string> {
		const res = await this.call("POST", "/git/commits", { message, tree, parents });
		if (res.status !== 201) this.fail(res, "Creazione commit");
		return GitHubClient.json(res).sha;
	}

	async updateRef(sha: string): Promise<void> {
		const res = await this.call("PATCH", `/git/refs/${this.refPath}`, { sha, force: false });
		if (res.status === 422 || res.status === 409) throw new RefMovedError("Il branch è stato aggiornato da un altro dispositivo", res.status);
		if (res.status !== 200) this.fail(res, "Aggiornamento branch");
	}

	/** Crea il primo commit in un repo vuoto (la Git Data API non funziona su repo vuoti). */
	async initEmptyRepo(): Promise<void> {
		const res = await this.call("PUT", "/contents/.gitkeep", {
			message: "Inizializzazione sync Obsidian",
			content: "",
			branch: this.branch,
		});
		if (res.status !== 201 && res.status !== 200 && res.status !== 422) this.fail(res, "Inizializzazione repo");
	}
}

export type TreeEntry =
	| { path: string; mode: "100644"; type: "blob"; sha: string | null }
	| { path: string; mode: "100644"; type: "blob"; content: string };

export function b64encode(bytes: Uint8Array): string {
	let bin = "";
	const chunk = 0x8000;
	for (let i = 0; i < bytes.length; i += chunk) {
		bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk) as unknown as number[]);
	}
	return btoa(bin);
}

export function b64decode(s: string): Uint8Array {
	const bin = atob(s.replace(/\s/g, ""));
	const out = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
	return out;
}
