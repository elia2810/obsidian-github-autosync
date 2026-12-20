// GitHub finto in memoria che emula gli endpoint della Git Data API usati dal plugin.
import { HttpFn, HttpRequest, HttpResponse, b64decode, b64encode } from "../src/github";
import { gitBlobSha } from "../src/hash";
import { LocalFS, LocalFile } from "../src/engine";

type Tree = Map<string, string>; // path -> blob sha

export class FakeGitHub {
	blobs = new Map<string, Uint8Array>();
	trees = new Map<string, Tree>();
	commits = new Map<string, { tree: string; parents: string[]; message: string }>();
	head: string | null = null;
	requests: string[] = [];
	beforePatch: (() => Promise<void>) | null = null;
	staleOnce: string | null = null;
	private n = 0;

	private id(prefix: string) {
		return (prefix + (++this.n).toString(16)).padEnd(40, "0");
	}

	headTree(): Tree {
		return this.head ? this.trees.get(this.commits.get(this.head)!.tree)! : new Map();
	}

	async files(): Promise<Record<string, string>> {
		const out: Record<string, string> = {};
		for (const [p, sha] of this.headTree()) out[p] = new TextDecoder().decode(this.blobs.get(sha)!);
		return out;
	}

	/** Commit diretto, come farebbe un altro dispositivo */
	async directCommit(files: Record<string, string | null>) {
		const t = new Map(this.headTree());
		for (const [p, c] of Object.entries(files)) {
			if (c === null) t.delete(p);
			else {
				const b = new TextEncoder().encode(c);
				const sha = await gitBlobSha(b);
				this.blobs.set(sha, b);
				t.set(p, sha);
			}
		}
		const tid = this.id("t");
		this.trees.set(tid, t);
		const cid = this.id("c");
		this.commits.set(cid, { tree: tid, parents: this.head ? [this.head] : [], message: "diretto" });
		this.head = cid;
	}

	private isAncestor(anc: string, of: string): boolean {
		const stack = [of];
		while (stack.length) {
			const c = stack.pop()!;
			if (c === anc) return true;
			stack.push(...(this.commits.get(c)?.parents ?? []));
		}
		return false;
	}

	http: HttpFn = async (req: HttpRequest): Promise<HttpResponse> => {
		const url = new URL(req.url);
		const path = url.pathname.replace(/^\/repos\/[^/]+\/[^/]+/, "");
		this.requests.push(`${req.method} ${path}`);
		const body = req.body ? JSON.parse(req.body) : null;
		const ok = (status: number, j: unknown, headers: Record<string, string> = {}) => ({
			status, headers, text: JSON.stringify(j),
		});
		if (req.headers.Authorization !== "Bearer tok") return ok(401, { message: "Bad credentials" });

		if (req.method === "GET" && path === "")
			return ok(200, { private: true, permissions: { push: true }, default_branch: "main", size: this.head ? 10 : 0 });

		if (req.method === "GET" && path === "/git/ref/heads/main") {
			if (!this.head) return ok(409, { message: "Git Repository is empty." });
			let sha = this.head;
			if (this.staleOnce) {
				sha = this.staleOnce;
				this.staleOnce = null;
			}
			const etag = `"${sha}"`;
			if (req.headers["If-None-Match"] === etag) return { status: 304, headers: {}, text: "" };
			return ok(200, { ref: "refs/heads/main", object: { sha, type: "commit" } }, { etag });
		}
		let m = path.match(/^\/git\/commits\/(\w+)$/);
		if (req.method === "GET" && m) return ok(200, { sha: m[1], tree: { sha: this.commits.get(m[1])!.tree } });
		m = path.match(/^\/git\/trees\/(\w+)$/);
		if (req.method === "GET" && m) {
			const t = this.trees.get(m[1])!;
			const entries: any[] = [];
			const dirs = new Set<string>();
			for (const [p, sha] of t) {
				entries.push({ path: p, mode: "100644", type: "blob", sha, size: this.blobs.get(sha)!.length });
				const parts = p.split("/");
				for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
			}
			for (const d of dirs) entries.push({ path: d, mode: "040000", type: "tree", sha: "x" });
			return ok(200, { sha: m[1], tree: entries, truncated: false });
		}
		m = path.match(/^\/git\/blobs\/(\w+)$/);
		if (req.method === "GET" && m) return ok(200, { content: b64encode(this.blobs.get(m[1])!).replace(/(.{60})/g, "$1\n"), encoding: "base64" });
		if (req.method === "POST" && path === "/git/blobs") {
			const b = b64decode(body.content);
			const sha = await gitBlobSha(b);
			this.blobs.set(sha, b);
			return ok(201, { sha });
		}
		if (req.method === "POST" && path === "/git/trees") {
			const t: Tree = new Map(body.base_tree ? this.trees.get(body.base_tree)! : []);
			for (const e of body.tree) {
				if ("content" in e) {
					const b = new TextEncoder().encode(e.content);
					const sha = await gitBlobSha(b);
					this.blobs.set(sha, b);
					t.set(e.path, sha);
				} else if (e.sha === null) {
					if (!t.has(e.path)) return ok(422, { message: "path not in base tree" });
					t.delete(e.path);
				} else {
					if (!this.blobs.has(e.sha)) return ok(422, { message: "bad sha" });
					t.set(e.path, e.sha);
				}
			}
			const tid = this.id("t");
			this.trees.set(tid, t);
			return ok(201, { sha: tid });
		}
		if (req.method === "POST" && path === "/git/commits") {
			const cid = this.id("c");
			this.commits.set(cid, { tree: body.tree, parents: body.parents, message: body.message });
			return ok(201, { sha: cid });
		}
		if (req.method === "PATCH" && path === "/git/refs/heads/main") {
			if (this.beforePatch) {
				const f = this.beforePatch;
				this.beforePatch = null;
				await f();
			}
			if (this.head && !this.isAncestor(this.head, body.sha)) return ok(422, { message: "Update is not a fast forward" });
			this.head = body.sha;
			return ok(200, { object: { sha: body.sha } });
		}
		if (req.method === "PUT" && path === "/contents/.gitkeep") {
			if (this.head) return ok(422, { message: "exists" });
			await this.directCommit({ ".gitkeep": "" });
			return ok(201, {});
		}
		return ok(404, { message: "Not Found " + path });
	};
}

export class FakeFS implements LocalFS {
	files = new Map<string, { data: Uint8Array; mtime: number }>();
	trashed: string[] = [];
	private clock = 1000;

	set(path: string, content: string | Uint8Array) {
		const data = typeof content === "string" ? new TextEncoder().encode(content) : content;
		this.files.set(path, { data, mtime: ++this.clock });
	}
	del(path: string) {
		this.files.delete(path);
	}
	text(): Record<string, string> {
		const out: Record<string, string> = {};
		for (const [p, f] of this.files) out[p] = new TextDecoder().decode(f.data);
		return out;
	}
	async list(): Promise<LocalFile[]> {
		return [...this.files].map(([path, f]) => ({ path, mtime: f.mtime, size: f.data.length }));
	}
	async read(path: string) {
		const f = this.files.get(path);
		if (!f) throw new Error("missing " + path);
		return f.data;
	}
	async write(path: string, data: Uint8Array): Promise<LocalFile> {
		this.set(path, data);
		const f = this.files.get(path)!;
		return { path, mtime: f.mtime, size: data.length };
	}
	async remove(path: string) {
		this.files.delete(path);
		this.trashed.push(path);
	}
}
