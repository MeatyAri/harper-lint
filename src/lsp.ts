/**
 * Minimal LSP client for `harper-ls --stdio`.
 *
 * Only implements what the prompt linter needs:
 *   - initialize / initialized handshake
 *   - textDocument/didOpen + didChange (full-text sync; harper reports change:1)
 *   - textDocument/publishDiagnostics stream
 *   - textDocument/codeAction (quickfix suggestions)
 *   - workspace/executeCommand (dictionary additions)
 *
 * harper-ls sends `workspace/configuration` requests to the client and blocks
 * until they are answered, so the reader loop must reply to server->client
 * requests, not just responses.
 */

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";

export interface Position {
	line: number;
	character: number;
}

export interface Range {
	start: Position;
	end: Position;
}

export interface Diagnostic {
	range: Range;
	message: string;
	severity?: number;
	source?: string;
	code?: string | number;
}

export interface TextEdit {
	range: Range;
	newText: string;
}

export interface CodeAction {
	title: string;
	kind?: string;
	edit?: { changes?: Record<string, TextEdit[]> };
	command?: { title: string; command: string; arguments?: unknown[] };
}

export interface HarperConfig {
	/** Binary to launch. Defaults to `harper-ls`. */
	binary: string;
	/** `American`, `British`, `Australian`, `Canadian`. */
	dialect: string;
	/** Rule overrides, e.g. `{ SentenceCapitalization: false }`. */
	linters: Record<string, boolean>;
	/** Path to the user dictionary file. */
	userDictPath?: string;
	/** Suggestion count harper attaches to each lint. */
	maxSuggestions?: number;
}

type PendingResolver = {
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
};

const CONTENT_LENGTH = "content-length";

export class HarperClient {
	private proc?: ChildProcessWithoutNullStreams;
	private buffer = Buffer.alloc(0);
	private nextId = 1;
	private pending = new Map<number, PendingResolver>();
	private version = 0;
	private ready?: Promise<void>;
	private disposed = false;

	/** Latest diagnostics keyed by document URI. */
	private diagnostics: Diagnostic[] = [];

	constructor(
		private config: HarperConfig,
		private uri: string,
		private onDiagnostics: (diagnostics: Diagnostic[]) => void,
		private onError: (message: string) => void,
	) {}

	/** Spawn harper-ls and complete the LSP handshake. Idempotent. */
	start(): Promise<void> {
		if (this.ready) return this.ready;
		this.ready = this.doStart().catch((error: unknown) => {
			this.ready = undefined;
			throw error;
		});
		return this.ready;
	}

	private async doStart(): Promise<void> {
		const proc = spawn(this.config.binary, ["--stdio"], {
			stdio: ["pipe", "pipe", "pipe"],
		});
		this.proc = proc;

		proc.on("error", (error: Error) => {
			this.onError(`harper-ls failed to start: ${error.message}`);
			this.shutdownProcess();
		});
		proc.on("exit", (code) => {
			if (!this.disposed && code !== 0) {
				this.onError(`harper-ls exited with code ${code}`);
			}
			this.rejectAllPending(new Error("harper-ls exited"));
		});
		// harper-ls logs tracing output on stderr; swallow it unless it is fatal.
		proc.stderr.on("data", () => {});
		proc.stdout.on("data", (chunk: Buffer) => this.onData(chunk));

		await this.request("initialize", {
			processId: process.pid,
			rootUri: null,
			capabilities: {
				workspace: { configuration: true },
				textDocument: {
					publishDiagnostics: {},
					codeAction: {
						codeActionLiteralSupport: {
							codeActionKind: { valueSet: ["quickfix"] },
						},
					},
				},
			},
			initializationOptions: this.settings(),
		});
		this.notify("initialized", {});
	}

	/** The `harper-ls` settings block, shared by initialize and configuration replies. */
	private settings(): Record<string, unknown> {
		const settings: Record<string, unknown> = {
			dialect: this.config.dialect,
			linters: this.config.linters,
			isolateEnglish: false,
			markdown: { IgnoreLinkTitle: false },
		};
		if (this.config.userDictPath) settings.userDictPath = this.config.userDictPath;
		if (this.config.maxSuggestions !== undefined) {
			settings.maxSuggestions = this.config.maxSuggestions;
		}
		return settings;
	}

	/** Open the virtual prompt document. Safe to call once per session. */
	async open(text: string): Promise<void> {
		await this.start();
		this.version = 1;
		this.notify("textDocument/didOpen", {
			textDocument: {
				uri: this.uri,
				languageId: "markdown",
				version: this.version,
				text,
			},
		});
	}

	/** Push new prompt text. harper-ls only supports full-document sync. */
	async change(text: string): Promise<void> {
		await this.start();
		this.version += 1;
		this.notify("textDocument/didChange", {
			textDocument: { uri: this.uri, version: this.version },
			contentChanges: [{ text }],
		});
	}

	/** Quickfix actions harper offers for a diagnostic's range. */
	async codeActions(diagnostic: Diagnostic): Promise<CodeAction[]> {
		await this.start();
		const result = await this.request("textDocument/codeAction", {
			textDocument: { uri: this.uri },
			range: diagnostic.range,
			context: { diagnostics: [diagnostic] },
		});
		return Array.isArray(result) ? (result as CodeAction[]) : [];
	}

	/** Run a harper command such as `HarperAddToUserDict`. */
	async executeCommand(command: string, args: unknown[]): Promise<void> {
		await this.start();
		await this.request("workspace/executeCommand", { command, arguments: args });
	}

	getDiagnostics(): Diagnostic[] {
		return this.diagnostics;
	}

	dispose(): void {
		this.disposed = true;
		this.rejectAllPending(new Error("harper client disposed"));
		this.shutdownProcess();
		this.ready = undefined;
		this.diagnostics = [];
	}

	private shutdownProcess(): void {
		const proc = this.proc;
		this.proc = undefined;
		if (!proc) return;
		proc.stdout.removeAllListeners();
		proc.stderr.removeAllListeners();
		try {
			proc.kill();
		} catch {
			// process already gone
		}
	}

	private rejectAllPending(error: Error): void {
		for (const { reject } of this.pending.values()) reject(error);
		this.pending.clear();
	}

	// --- wire protocol ---------------------------------------------------

	private send(message: Record<string, unknown>): void {
		const proc = this.proc;
		if (!proc || proc.killed) return;
		const body = Buffer.from(JSON.stringify(message), "utf8");
		proc.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
		proc.stdin.write(body);
	}

	private notify(method: string, params: unknown): void {
		this.send({ jsonrpc: "2.0", method, params });
	}

	private request(method: string, params: unknown): Promise<unknown> {
		const id = this.nextId++;
		const promise = new Promise<unknown>((resolve, reject) => {
			this.pending.set(id, { resolve, reject });
		});
		this.send({ jsonrpc: "2.0", id, method, params });
		return promise;
	}

	private onData(chunk: Buffer): void {
		this.buffer = Buffer.concat([this.buffer, chunk]);
		// Frames are `Content-Length: N\r\n\r\n<N bytes of JSON>`.
		for (;;) {
			const headerEnd = this.buffer.indexOf("\r\n\r\n");
			if (headerEnd === -1) return;
			const header = this.buffer.subarray(0, headerEnd).toString("utf8");
			let length = -1;
			for (const line of header.split("\r\n")) {
				const sep = line.indexOf(":");
				if (sep === -1) continue;
				if (line.slice(0, sep).trim().toLowerCase() === CONTENT_LENGTH) {
					length = Number.parseInt(line.slice(sep + 1).trim(), 10);
				}
			}
			if (length < 0) {
				// Unparseable frame; drop the header and resync.
				this.buffer = this.buffer.subarray(headerEnd + 4);
				continue;
			}
			const bodyStart = headerEnd + 4;
			if (this.buffer.length < bodyStart + length) return;
			const body = this.buffer.subarray(bodyStart, bodyStart + length).toString("utf8");
			this.buffer = this.buffer.subarray(bodyStart + length);
			try {
				this.handleMessage(JSON.parse(body));
			} catch {
				// Ignore malformed payloads rather than killing the session.
			}
		}
	}

	private handleMessage(message: Record<string, any>): void {
		// Response to one of our requests.
		if (message.id !== undefined && message.method === undefined) {
			const pending = this.pending.get(message.id);
			if (!pending) return;
			this.pending.delete(message.id);
			if (message.error) {
				pending.reject(new Error(message.error.message ?? "harper-ls error"));
			} else {
				pending.resolve(message.result);
			}
			return;
		}

		// Server -> client request. harper-ls blocks until these are answered.
		if (message.id !== undefined && message.method !== undefined) {
			if (message.method === "workspace/configuration") {
				const items: unknown[] = message.params?.items ?? [];
				const settings = this.settings();
				this.send({
					jsonrpc: "2.0",
					id: message.id,
					result: items.map(() => ({ "harper-ls": settings })),
				});
				return;
			}
			// Everything else (registerCapability, workDoneProgress/create) gets a no-op ack.
			this.send({ jsonrpc: "2.0", id: message.id, result: null });
			return;
		}

		// Notifications.
		if (message.method === "textDocument/publishDiagnostics") {
			if (message.params?.uri !== this.uri) return;
			this.diagnostics = (message.params.diagnostics ?? []) as Diagnostic[];
			this.onDiagnostics(this.diagnostics);
		}
	}
}
