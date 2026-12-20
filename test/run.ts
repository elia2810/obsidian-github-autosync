import { FakeFS, FakeGitHub } from "./fake";
import { GitHubClient } from "../src/github";
import { GuardError, SyncEngine, SyncState, emptyState } from "../src/engine";
import { gitBlobSha, sha1Js } from "../src/hash";
import { plan } from "../src/planner";

let failures = 0;
function check(cond: boolean, msg: string) {
	if (cond) console.log("  ✓ " + msg);
	else {
		failures++;
		console.log("  ✗ " + msg);
	}
}
const eq = (a: unknown, b: unknown) => JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b));
function sortKeys(o: any): any {
	if (o && typeof o === "object" && !Array.isArray(o)) return Object.fromEntries(Object.keys(o).sort().map((k) => [k, sortKeys(o[k])]));
	return o;
}

class Device {
	fs = new FakeFS();
	state: SyncState = emptyState("k");
	constructor(public gh: FakeGitHub, public name: string, public exclude: string[] = []) {}
	engine(maxBytes = 1e9) {
		const client = new GitHubClient(this.gh.http, "tok", "me", "note", "main");
		return new SyncEngine(client, this.fs, {
			device: this.name,
			maxFileBytes: maxBytes,
			isExcluded: (p) => this.exclude.some((e) => p === e || p.startsWith(e + "/")),
			log: () => {},
			now: () => new Date(2026, 11, 20, 17, 30, 0),
		});
	}
	sync(force = false, maxBytes?: number) {
		return this.engine(maxBytes).sync(this.state, force);
	}
}

async function main() {
	console.log("hash");
	const known = await gitBlobSha(new TextEncoder().encode("hello world\n"));
	check(known === "3b18e512dba79e4c8300dd08aeb37f8e728b8dad", "sha blob git corretto (subtle)");
	check(sha1Js(new TextEncoder().encode("abc")) === "a9993e364706816aba3e25717850c26c9cd0d89d", "sha1 JS di riserva corretto");
	const big = new Uint8Array(200_003).map((_, i) => (i * 31) % 251);
	const { createHash } = await import("node:crypto");
	check(sha1Js(big) === createHash("sha1").update(big).digest("hex"), "sha1 JS su 200 KB coincide con Node");

	console.log("planner");
	const pl = plan({ a: "1", b: "1", c: "1", d: "1", e: "1" }, { a: "1", b: "2", d: "2", e: "3", f: "9" }, { a: "2", b: "1", c: "1", e: "4" });
	check(eq(pl.pull, [{ path: "a", sha: "2" }]), "pull solo remoto cambiato");
	check(eq(pl.push.sort(), ["b", "d", "f"]), "push locale cambiato / remoto cancellato ma locale modificato / nuovo");
	check(eq(pl.deleteRemote, ["c"]), "cancellazione locale propagata");
	check(eq(pl.conflicts, [{ path: "e", remoteSha: "4" }]), "conflitto rilevato");

	const gh = new FakeGitHub();
	const A = new Device(gh, "mac");
	const B = new Device(gh, "telefono");

	console.log("primo sync su repo vuoto");
	A.fs.set("Note/uno.md", "# Uno\n");
	A.fs.set("due.md", "due");
	A.fs.set(".obsidian/app.json", "{}");
	A.fs.set("img.png", new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x00, 0x80]));
	let r = await A.sync();
	check(r.pushed === 3, `A carica 3 file (caricati ${r.pushed})`);
	const remote1 = await gh.files();
	check(!(".obsidian/app.json" in remote1), ".obsidian escluso");
	check(remote1["Note/uno.md"] === "# Uno\n", "contenuto testo corretto sul remoto");

	console.log("secondo dispositivo vuoto");
	r = await B.sync();
	check(r.pulled === 3, "B scarica 3 file");
	check(eq([...B.fs.files.get("img.png")!.data], [0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x00, 0x80]), "file binario identico");

	console.log("sync senza modifiche");
	gh.requests = [];
	r = await A.sync();
	check(r.nothingToDo && gh.requests.length === 1, `nessuna modifica = 1 sola richiesta (${gh.requests.length})`);
	gh.requests = [];
	r = await B.sync();
	check(gh.requests.length === 1, `anche su B: 1 richiesta (${gh.requests.length})`);

	console.log("modifica e propagazione");
	A.fs.set("due.md", "due modificato");
	A.fs.set("Note/tre.md", "tre");
	gh.requests = [];
	r = await A.sync();
	check(r.pushed === 2, "A carica 2 file");
	check(gh.requests.filter((x) => !x.startsWith("GET")).length === 3, `push testo = 3 scritture (albero, commit, ref): ${gh.requests.join(", ")}`);
	r = await B.sync();
	check(B.fs.text()["due.md"] === "due modificato" && B.fs.text()["Note/tre.md"] === "tre", "B riceve le modifiche");

	console.log("conflitto");
	A.fs.set("due.md", "versione A");
	B.fs.set("due.md", "versione B");
	await A.sync();
	r = await B.sync();
	check(r.conflicts.length === 1, "B rileva il conflitto");
	check(B.fs.text()["due.md"] === "versione B", "B tiene la sua versione");
	const cp = "due (conflitto 2026-12-20 173000).md";
	check(B.fs.text()[cp] === "versione A", "versione di A salvata come copia");
	await A.sync();
	const aNoDot = A.fs.text();
	delete aNoDot[".obsidian/app.json"];
	check(eq(aNoDot, B.fs.text()), "A e B convergono");
	const remoteFiles = await gh.files();
	delete remoteFiles[".gitkeep"];
	check(eq(remoteFiles, aNoDot), "il remoto coincide");

	console.log("cancellazione e rinomina");
	A.fs.del(cp);
	A.fs.set("Note/tre-rinominato.md", "tre");
	A.fs.del("Note/tre.md");
	await A.sync();
	r = await B.sync();
	check(!(cp in B.fs.text()) && B.fs.trashed.includes(cp), "copia di conflitto cancellata su B (nel cestino)");
	check("Note/tre-rinominato.md" in B.fs.text() && !("Note/tre.md" in B.fs.text()), "rinomina propagata");

	console.log("cancellato da una parte, modificato dall'altra");
	A.fs.del("due.md");
	B.fs.set("due.md", "B ci tiene");
	await A.sync();
	await B.sync();
	await A.sync();
	check(A.fs.text()["due.md"] === "B ci tiene", "la modifica vince sulla cancellazione");

	console.log("push concorrente durante il sync");
	B.fs.set("da-B.md", "b");
	gh.beforePatch = async () => {
		await gh.directCommit({ "da-altro.md": "altro" });
	};
	r = await B.sync();
	const rf = await gh.files();
	check(rf["da-B.md"] === "b" && rf["da-altro.md"] === "altro", "ref spostato: riprova e unisce entrambe le modifiche");
	check(B.fs.text()["da-altro.md"] === "altro", "B ha anche il file dell'altro dispositivo");

	console.log("lettura vecchia dalla cache di GitHub");
	await A.sync();
	A.fs.set("fresco.md", "nuovo");
	await A.sync();
	const prevHead = [...gh.commits.keys()].find((c) => gh.commits.get(gh.head!)!.parents.includes(c))!;
	gh.staleOnce = prevHead;
	r = await A.sync();
	check(A.fs.text()["fresco.md"] === "nuovo" && r.nothingToDo, "un ref vecchio non annulla le modifiche appena caricate");

	console.log("protezione cancellazioni di massa");
	for (let i = 0; i < 30; i++) A.fs.set(`massa/${i}.md`, `n${i}`);
	await A.sync();
	await B.sync();
	for (let i = 0; i < 25; i++) B.fs.del(`massa/${i}.md`);
	let blocked = false;
	try {
		await B.sync();
	} catch (e) {
		blocked = e instanceof GuardError;
	}
	check(blocked, "25 cancellazioni bloccate");
	check(Object.keys(await gh.files()).filter((p) => p.startsWith("massa/")).length === 30, "remoto intatto");
	r = await B.sync(true);
	check(r.deletedRemote === 25, "con forzatura passa");
	await A.sync(true);
	check(Object.keys(A.fs.text()).filter((p) => p.startsWith("massa/")).length === 5, "A allineato");

	console.log("vault vuoto per errore");
	const C = new Device(gh, "nuovo");
	await C.sync();
	const n = C.fs.files.size;
	C.fs.files.clear();
	blocked = false;
	try {
		await C.sync();
	} catch (e) {
		blocked = e instanceof GuardError;
	}
	check(n > 5 && blocked, "vault svuotato: sync bloccato invece di cancellare tutto su GitHub");

	console.log("esclusioni e file grandi");
	const D = new Device(gh, "d", ["Privato"]);
	D.fs.set("Privato/segreto.md", "x");
	D.fs.set("grande.bin", new Uint8Array(3000).fill(0xff));
	await D.sync(false, 2000);
	const rf2 = await gh.files();
	check(!("Privato/segreto.md" in rf2) && !("grande.bin" in rf2), "cartella esclusa e file oltre il limite non caricati");
	D.fs.set("grande.bin", new Uint8Array(3001).fill(0xff));
	await D.sync(false, 2000);
	check(!("grande.bin" in (await gh.files())), "file grande ancora ignorato dopo modifica");

	console.log("unione iniziale con contenuti diversi da entrambe le parti");
	const gh2 = new FakeGitHub();
	await gh2.directCommit({ "comune.md": "remoto", "solo-remoto.md": "r" });
	const E = new Device(gh2, "e");
	E.fs.set("comune.md", "locale");
	E.fs.set("solo-locale.md", "l");
	r = await E.sync();
	const t = E.fs.text();
	check(t["comune.md"] === "locale" && t["solo-remoto.md"] === "r" && t["solo-locale.md"] === "l", "unione senza perdite");
	check(Object.values(t).includes("remoto"), "versione remota diversa conservata come copia");

	console.log("token errato");
	const bad = new SyncEngine(new GitHubClient(gh.http, "sbagliato", "me", "note", "main"), new FakeFS(), {
		device: "x", maxFileBytes: 1e9, isExcluded: () => false, log: () => {},
	});
	let msg = "";
	try {
		await bad.sync(emptyState("k"));
	} catch (e) {
		msg = (e as Error).message;
	}
	check(/401/.test(msg), "errore chiaro con token sbagliato: " + msg);

	console.log(failures ? `\n${failures} TEST FALLITI` : "\nTutti i test passati");
	process.exit(failures ? 1 : 0);
}

main().catch((e) => {
	console.error(e);
	process.exit(1);
});
