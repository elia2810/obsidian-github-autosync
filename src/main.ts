import {
	App, Modal, Notice, Platform, Plugin, PluginSettingTab, Setting, TAbstractFile, TFile,
	normalizePath, requestUrl,
} from "obsidian";
import { GitHubClient, GitHubError, HttpFn, RateLimitError } from "./github";
import { GuardError, LocalFS, LocalFile, SyncEngine, SyncResult, SyncState, emptyState } from "./engine";

interface Settings {
	token: string;
	owner: string;
	repo: string;
	branch: string;
	device: string;
	autoSync: boolean;
	debounceSec: number;
	minGapSec: number;
	pullSec: number;
	maxFileMB: number;
	exclude: string;
	notifyPulls: boolean;
}

const DEFAULTS: Settings = {
	token: "",
	owner: "",
	repo: "",
	branch: "main",
	device: Platform.isMobile ? "telefono" : "computer",
	autoSync: true,
	debounceSec: 5,
	minGapSec: 15,
	pullSec: 30,
	maxFileMB: 20,
	exclude: "",
	notifyPulls: false,
};

const MAX_WAIT_MS = 60_000; // anche se scrivi senza sosta, un sync parte almeno ogni minuto

const http: HttpFn = async (req) => {
	const res = await requestUrl({ url: req.url, method: req.method, headers: req.headers, body: req.body, throw: false });
	const headers: Record<string, string> = {};
	for (const [k, v] of Object.entries(res.headers ?? {})) headers[k.toLowerCase()] = String(v);
	let text = "";
	try {
		text = res.text ?? "";
	} catch {
		text = "";
	}
	return { status: res.status, headers, text };
};

class VaultFS implements LocalFS {
	constructor(private app: App) {}

	async list(): Promise<LocalFile[]> {
		return this.app.vault.getFiles().map((f) => ({ path: f.path, mtime: f.stat.mtime, size: f.stat.size }));
	}

	private file(path: string): TFile {
		const f = this.app.vault.getFileByPath(normalizePath(path));
		if (!f) throw new Error(`File non trovato: ${path}`);
		return f;
	}

	async read(path: string): Promise<Uint8Array> {
		return new Uint8Array(await this.app.vault.readBinary(this.file(path)));
	}

	async write(path: string, data: Uint8Array): Promise<LocalFile> {
		const p = normalizePath(path);
		const buf = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
		const existing = this.app.vault.getAbstractFileByPath(p);
		if (existing instanceof TFile) {
			await this.app.vault.modifyBinary(existing, buf);
		} else {
			if (existing) throw new Error(`Esiste già una cartella con il nome ${p}`);
			await this.ensureFolder(p);
			await this.app.vault.createBinary(p, buf);
		}
		const st = await this.app.vault.adapter.stat(p);
		return { path: p, mtime: st?.mtime ?? Date.now(), size: st?.size ?? data.byteLength };
	}

	private async ensureFolder(filePath: string) {
		const parts = filePath.split("/").slice(0, -1);
		let cur = "";
		for (const part of parts) {
			cur = cur ? `${cur}/${part}` : part;
			if (!this.app.vault.getAbstractFileByPath(cur)) {
				try {
					await this.app.vault.createFolder(cur);
				} catch {
					/* creata nel frattempo */
				}
			}
		}
	}

	async remove(path: string): Promise<void> {
		const f = this.app.vault.getAbstractFileByPath(normalizePath(path));
		if (f) await this.app.fileManager.trashFile(f);
	}
}

export default class GitHubAutoSync extends Plugin {
	settings: Settings = { ...DEFAULTS };
	state: SyncState = emptyState("");

	private timer: number | null = null;
	private dirtySince: number | null = null;
	private lastSyncStart = 0;
	private lastOk: Date | null = null;
	private syncing = false;
	private pending = false;
	private pausedUntil = 0;
	private lastError = "";
	logLines: string[] = [];
	private statusEl: HTMLElement | null = null;

	async onload() {
		const data = (await this.loadData()) ?? {};
		this.settings = { ...DEFAULTS, ...(data.settings ?? {}) };
		this.state = data.state ?? emptyState(this.repoKey());

		this.addSettingTab(new SettingsTab(this.app, this));
		this.addRibbonIcon("refresh-cw", "Sincronizza con GitHub", () => this.runSync("manuale"));
		if (!Platform.isMobile) this.statusEl = this.addStatusBarItem();
		this.setStatus("idle");

		this.addCommand({ id: "sync-now", name: "Sincronizza ora", callback: () => this.runSync("manuale") });
		this.addCommand({
			id: "sync-force",
			name: "Sincronizza ignorando le protezioni anti-cancellazione",
			callback: () => this.runSync("manuale", true),
		});
		this.addCommand({
			id: "toggle-auto",
			name: "Attiva/disattiva sync automatico",
			callback: async () => {
				this.settings.autoSync = !this.settings.autoSync;
				await this.persist();
				new Notice(`Sync automatico ${this.settings.autoSync ? "attivo" : "disattivato"}`);
			},
		});
		this.addCommand({ id: "show-log", name: "Mostra log del sync", callback: () => new LogModal(this.app, this.logLines).open() });

		this.app.workspace.onLayoutReady(() => {
			const onChange = (file: TAbstractFile, oldPath?: string) => {
				if (this.relevant(file.path) || (oldPath && this.relevant(oldPath))) this.markDirty();
			};
			this.registerEvent(this.app.vault.on("create", (f) => onChange(f)));
			this.registerEvent(this.app.vault.on("modify", (f) => onChange(f)));
			this.registerEvent(this.app.vault.on("delete", (f) => onChange(f)));
			this.registerEvent(this.app.vault.on("rename", (f, old) => onChange(f, old)));

			// Pull periodico: con l'ETag, se non è cambiato nulla GitHub risponde 304 e non consuma il limite.
			this.registerInterval(
				window.setInterval(() => {
					if (!this.settings.autoSync || this.syncing || Date.now() < this.pausedUntil) return;
					if (Date.now() - this.lastSyncStart >= this.settings.pullSec * 1000 - 500) this.runSync("pull");
				}, 5000),
			);

			// Su telefono: sync appena l'app torna in primo piano e prima che vada in background.
			this.registerDomEvent(document, "visibilitychange", () => {
				if (!this.settings.autoSync) return;
				if (document.visibilityState === "hidden" && this.dirtySince !== null) this.runSync("background");
				if (document.visibilityState === "visible" && Date.now() - this.lastSyncStart > 5000) this.runSync("riapertura");
			});

			if (this.settings.autoSync) window.setTimeout(() => this.runSync("avvio"), 1500);
		});
	}

	onunload() {
		if (this.timer !== null) window.clearTimeout(this.timer);
	}

	repoKey() {
		return `${this.settings.owner}/${this.settings.repo}@${this.settings.branch}`;
	}

	isConfigured() {
		return !!(this.settings.token && this.settings.owner && this.settings.repo && this.settings.branch);
	}

	excludedList(): string[] {
		return this.settings.exclude.split("\n").map((s) => s.trim()).filter(Boolean);
	}

	isExcluded(path: string): boolean {
		for (const rule of this.excludedList()) {
			if (rule.startsWith("*.")) {
				if (path.toLowerCase().endsWith(rule.slice(1).toLowerCase())) return true;
				continue;
			}
			const r = rule.replace(/^\/+|\/+$/g, "");
			if (path === r || path.startsWith(r + "/")) return true;
		}
		return false;
	}

	private relevant(path: string) {
		return !path.split("/").some((s) => s.startsWith(".")) && !this.isExcluded(path);
	}

	private markDirty() {
		if (this.dirtySince === null) this.dirtySince = Date.now();
		if (this.settings.autoSync) this.schedule();
	}

	private schedule() {
		const now = Date.now();
		let delay = this.settings.debounceSec * 1000;
		if (this.dirtySince !== null && now - this.dirtySince > MAX_WAIT_MS) delay = 0;
		delay = Math.max(delay, this.lastSyncStart + this.settings.minGapSec * 1000 - now, this.pausedUntil - now, 0);
		if (this.timer !== null) window.clearTimeout(this.timer);
		this.timer = window.setTimeout(() => {
			this.timer = null;
			this.runSync("modifica");
		}, delay);
	}

	log(msg: string) {
		const t = new Date().toLocaleTimeString();
		this.logLines.push(`${t}  ${msg}`);
		if (this.logLines.length > 300) this.logLines.splice(0, this.logLines.length - 300);
	}

	private setStatus(kind: "idle" | "sync" | "ok" | "error" | "off") {
		if (!this.statusEl) return;
		const time = this.lastOk ? this.lastOk.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
		const text = {
			idle: "GitHub –",
			sync: "GitHub ⟳",
			ok: `GitHub ✓ ${time}`,
			error: "GitHub ⚠",
			off: "GitHub (spento)",
		}[kind];
		this.statusEl.setText(text);
		this.statusEl.setAttr("title", kind === "error" ? this.lastError : "Sync con GitHub");
	}

	async persist() {
		await this.saveData({ settings: this.settings, state: this.state });
	}

	async runSync(reason: string, force = false): Promise<void> {
		const manual = reason === "manuale";
		if (!this.isConfigured()) {
			if (manual) new Notice("GitHub AutoSync: completa token, utente, repo e branch nelle impostazioni");
			return;
		}
		if (this.syncing) {
			this.pending = true;
			return;
		}
		if (!manual && Date.now() < this.pausedUntil) return;
		if (this.timer !== null) {
			window.clearTimeout(this.timer);
			this.timer = null;
		}

		this.syncing = true;
		this.pending = false;
		this.lastSyncStart = Date.now();
		const dirtyAtStart = this.dirtySince;
		this.dirtySince = null;
		this.setStatus("sync");

		const key = this.repoKey();
		if (this.state.key !== key) {
			this.log(`Nuovo repo/branch (${key}): primo sync in modalità unione`);
			this.state = emptyState(key);
		}

		const s = this.settings;
		const gh = new GitHubClient(http, s.token.trim(), s.owner.trim(), s.repo.trim(), s.branch.trim());
		const engine = new SyncEngine(gh, new VaultFS(this.app), {
			device: s.device || "dispositivo",
			maxFileBytes: s.maxFileMB * 1024 * 1024,
			isExcluded: (p) => this.isExcluded(p),
			log: (m) => this.log(m),
			sleep: (ms) => new Promise((r) => window.setTimeout(r, ms)),
		});

		try {
			const res = await engine.sync(this.state, force);
			await this.persist();
			this.lastOk = new Date();
			this.lastError = "";
			this.setStatus("ok");
			this.report(res, manual);
		} catch (e) {
			if (this.dirtySince === null) this.dirtySince = dirtyAtStart ?? Date.now();
			await this.persist().catch(() => {});
			this.handleError(e, manual);
		} finally {
			this.syncing = false;
			if (this.pending || this.dirtySince !== null) {
				if (this.settings.autoSync && Date.now() >= this.pausedUntil) this.schedule();
			}
		}
	}

	private report(r: SyncResult, manual: boolean) {
		if (!r.nothingToDo) {
			this.log(`Sync ok: ↑${r.pushed} ↓${r.pulled} ✕${r.deletedLocal + r.deletedRemote}${r.commit ? " commit " + r.commit.slice(0, 7) : ""}`);
		}
		if (r.conflicts.length) {
			new Notice(
				`GitHub AutoSync: ${r.conflicts.length} conflitto/i. Ho tenuto la tua versione e salvato quella remota come copia "(conflitto …)":\n${r.conflicts.slice(0, 5).join("\n")}`,
				15000,
			);
		}
		if (r.skippedLarge.length && manual) {
			new Notice(`Saltati ${r.skippedLarge.length} file oltre ${this.settings.maxFileMB} MB`, 8000);
		}
		if (manual) {
			new Notice(r.nothingToDo ? "GitHub: già tutto sincronizzato" : `GitHub: ↑${r.pushed} ↓${r.pulled} file`);
		} else if (this.settings.notifyPulls && r.pulled + r.deletedLocal > 0) {
			new Notice(`GitHub: ricevuti ${r.pulled + r.deletedLocal} aggiornamenti`);
		}
	}

	private handleError(e: unknown, manual: boolean) {
		const msg = e instanceof Error ? e.message : String(e);
		this.log(`Errore: ${msg}`);
		this.setStatus("error");
		if (e instanceof RateLimitError) {
			this.pausedUntil = e.resetAt;
			new Notice(`GitHub AutoSync: ${msg}`, 10000);
		} else if (e instanceof GuardError) {
			this.pausedUntil = Date.now() + 10 * 60_000;
			new Notice(
				`GitHub AutoSync: ${msg}.\nControlla e, se è tutto voluto, lancia il comando "Sincronizza ignorando le protezioni anti-cancellazione".`,
				0,
			);
		} else {
			const offline = !(e instanceof GitHubError) && /network|timeout|ERR_|failed to fetch|internet/i.test(msg);
			if (offline) {
				this.pausedUntil = Date.now() + 30_000;
				if (manual) new Notice("GitHub AutoSync: sei offline, riprovo più tardi");
			} else if (manual || msg !== this.lastError) {
				new Notice(`GitHub AutoSync: ${msg}`, 10000);
			}
			if (e instanceof GitHubError && (e.status === 401 || e.status === 403 || e.status === 404)) {
				this.pausedUntil = Date.now() + 5 * 60_000;
			}
		}
		this.lastError = msg;
	}

	async testConnection() {
		const s = this.settings;
		try {
			const gh = new GitHubClient(http, s.token.trim(), s.owner.trim(), s.repo.trim(), s.branch.trim());
			const repo = await gh.getRepo();
			const lines = [
				"Connessione OK",
				repo.private ? "Repo privato ✓" : "⚠ Il repo è PUBBLICO: le tue note sono visibili a tutti",
				repo.canPush ? "Permesso di scrittura ✓" : "⚠ Il token non può scrivere: serve Contents: Read and write",
				repo.empty ? "Repo vuoto: verrà inizializzato al primo sync" : `Branch principale: ${repo.defaultBranch}`,
			];
			new Notice(lines.join("\n"), 10000);
		} catch (e) {
			new Notice(`Test fallito: ${e instanceof Error ? e.message : e}`, 10000);
		}
	}

	resetState() {
		this.state = emptyState(this.repoKey());
		this.pausedUntil = 0;
	}
}

class LogModal extends Modal {
	constructor(app: App, private lines: string[]) {
		super(app);
	}
	onOpen() {
		this.titleEl.setText("Log GitHub AutoSync");
		this.contentEl.createEl("pre", {
			text: this.lines.slice(-150).join("\n") || "(vuoto)",
			cls: "github-autosync-log",
		});
	}
	onClose() {
		this.contentEl.empty();
	}
}

class SettingsTab extends PluginSettingTab {
	constructor(app: App, private plugin: GitHubAutoSync) {
		super(app, plugin);
	}

	display(): void {
		const { containerEl } = this;
		const p = this.plugin;
		const s = p.settings;
		containerEl.empty();

		const save = async () => {
			await p.persist();
		};
		const num = (setting: Setting, key: "debounceSec" | "minGapSec" | "pullSec" | "maxFileMB", min: number) =>
			setting.addText((t) => {
				t.inputEl.type = "number";
				t.setValue(String(s[key])).onChange(async (v) => {
					const n = Number(v);
					if (Number.isFinite(n) && n >= min) {
						s[key] = n;
						await save();
					}
				});
			});

		new Setting(containerEl).setName("Repository").setHeading();

		new Setting(containerEl)
			.setName("Token GitHub")
			.setDesc("Fine-grained token con accesso solo a questo repo e permesso Contents: Read and write. Resta su questo dispositivo, non viene sincronizzato.")
			.addText((t) => {
				t.inputEl.type = "password";
				t.setPlaceholder("github_pat_…").setValue(s.token).onChange(async (v) => {
					s.token = v.trim();
					await save();
				});
			});
		new Setting(containerEl).setName("Utente GitHub").setDesc("Il proprietario del repo").addText((t) =>
			t.setPlaceholder("tuo-utente").setValue(s.owner).onChange(async (v) => {
				s.owner = v.trim();
				await save();
			}),
		);
		new Setting(containerEl).setName("Nome repo").addText((t) =>
			t.setPlaceholder("note").setValue(s.repo).onChange(async (v) => {
				s.repo = v.trim();
				await save();
			}),
		);
		new Setting(containerEl).setName("Branch").addText((t) =>
			t.setValue(s.branch).onChange(async (v) => {
				s.branch = v.trim() || "main";
				await save();
			}),
		);
		new Setting(containerEl)
			.setName("Nome dispositivo")
			.setDesc("Compare nei messaggi dei commit")
			.addText((t) =>
				t.setValue(s.device).onChange(async (v) => {
					s.device = v.trim();
					await save();
				}),
			);
		new Setting(containerEl)
			.setName("Prova connessione")
			.setDesc("Controlla token, repo, visibilità e permessi")
			.addButton((b) => b.setButtonText("Prova").onClick(() => p.testConnection()))
			.addButton((b) => b.setButtonText("Sincronizza ora").setCta().onClick(() => p.runSync("manuale")));

		new Setting(containerEl).setName("Sincronizzazione automatica").setHeading();

		new Setting(containerEl).setName("Sync automatico").addToggle((t) =>
			t.setValue(s.autoSync).onChange(async (v) => {
				s.autoSync = v;
				await save();
			}),
		);
		num(
			new Setting(containerEl)
				.setName("Attesa dopo l'ultima modifica (secondi)")
				.setDesc("Il push parte quando smetti di scrivere per questo tempo. Se scrivi senza sosta, parte comunque ogni minuto."),
			"debounceSec",
			1,
		);
		num(
			new Setting(containerEl)
				.setName("Intervallo minimo fra due sync (secondi)")
				.setDesc("Protegge dai limiti di GitHub sulle scritture (circa 500 all'ora). Sotto i 10 secondi rischi blocchi temporanei."),
			"minGapSec",
			3,
		);
		num(
			new Setting(containerEl)
				.setName("Controlla modifiche dagli altri dispositivi ogni (secondi)")
				.setDesc("Se non è cambiato nulla, il controllo non consuma il limite di GitHub."),
			"pullSec",
			10,
		);
		new Setting(containerEl).setName("Avvisa quando arrivano modifiche").addToggle((t) =>
			t.setValue(s.notifyPulls).onChange(async (v) => {
				s.notifyPulls = v;
				await save();
			}),
		);

		new Setting(containerEl).setName("File").setHeading();

		num(new Setting(containerEl).setName("Dimensione massima file (MB)").setDesc("I file più grandi vengono ignorati da entrambe le parti"), "maxFileMB", 1);
		new Setting(containerEl)
			.setName("Escludi")
			.setDesc("Una regola per riga: una cartella (es. Allegati/Video) o un'estensione (es. *.mp4). Le cartelle che iniziano con il punto, come .obsidian, sono sempre escluse.")
			.addTextArea((t) => {
				t.inputEl.rows = 4;
				t.setValue(s.exclude).onChange(async (v) => {
					s.exclude = v;
					await save();
				});
			});

		new Setting(containerEl).setName("Manutenzione").setHeading();
		new Setting(containerEl)
			.setName("Azzera lo stato del sync")
			.setDesc("Il prossimo sync unirà vault e repo da zero: nessun file viene cancellato, le differenze diventano copie \"(conflitto …)\".")
			.addButton((b) =>
				b.setButtonText("Azzera").setWarning().onClick(async () => {
					p.resetState();
					await p.persist();
					new Notice("Stato azzerato");
				}),
			);
		new Setting(containerEl).setName("Log").addButton((b) =>
			b.setButtonText("Mostra log").onClick(() => new LogModal(p.app, p.logLines).open()),
		);
	}
}
