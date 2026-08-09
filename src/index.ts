/**
 * harper-lint — live spelling/grammar checking for pi prompts.
 *
 * Wraps the interactive editor so every keystroke is streamed to a long-lived
 * `harper-ls` process over LSP. Diagnostics render in a widget below the editor;
 * quickfixes are applied through ctrl+q (pick) and ctrl+shift+i (fix all).
 *
 * Config (optional), merged user -> project:
 *   ~/.pi/agent/harper-lint.json
 *   <project>/.pi/harper-lint.json
 *
 *   {
 *     "binary": "harper-ls",
 *     "dialect": "American",
 *     "debounceMs": 300,
 *     "maxWidgetLines": 3,
 *     "minLength": 4,
 *     "enabled": true,
 *     "linters": { "SentenceCapitalization": false }
 *   }
 *
 * `LongSentences` is off by default: prompts often carry code blocks and info
 * dumps, where sentence length is noise.
 */

import { CONFIG_DIR_NAME, CustomEditor, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { type CodeAction, type Diagnostic, HarperClient, type TextEdit } from "./lsp.ts";

interface Settings {
	binary: string;
	dialect: string;
	debounceMs: number;
	maxWidgetLines: number;
	/** Skip linting prompts shorter than this many characters. */
	minLength: number;
	enabled: boolean;
	linters: Record<string, boolean>;
	userDictPath?: string;
	maxSuggestions?: number;
}

const DEFAULTS: Settings = {
	binary: "harper-ls",
	dialect: "American",
	debounceMs: 300,
	maxWidgetLines: 3,
	minLength: 4,
	enabled: true,
	// Prompts are not prose-only: code blocks and info dumps trip LongSentences
	// constantly, and sentence length says nothing about a prompt's quality.
	linters: { LongSentences: false },
};

const WIDGET_KEY = "harper-lint";
const STATUS_KEY = "harper-lint";

/** Prompts that are commands or shell escapes are not prose. */
function isProse(text: string): boolean {
	const trimmed = text.trimStart();
	if (trimmed === "") return false;
	return !trimmed.startsWith("/") && !trimmed.startsWith("!");
}

function loadSettings(cwd: string, projectTrusted: boolean): Settings {
	const paths = [join(homedir(), CONFIG_DIR_NAME, "agent", "harper-lint.json")];
	if (projectTrusted) paths.push(join(cwd, CONFIG_DIR_NAME, "harper-lint.json"));

	let settings: Settings = { ...DEFAULTS };
	for (const path of paths) {
		try {
			const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<Settings>;
			settings = {
				...settings,
				...parsed,
				linters: { ...settings.linters, ...(parsed.linters ?? {}) },
			};
		} catch {
			// Missing or malformed config falls back to defaults.
		}
	}
	return settings;
}

/** Apply LSP text edits to a string. Positions are UTF-16 offsets, same as JS. */
function applyEdits(text: string, edits: TextEdit[]): string {
	const lines = text.split("\n");
	// Offsets shift as edits are applied, so work back-to-front.
	const sorted = [...edits].sort((a, b) =>
		b.range.start.line - a.range.start.line ||
		b.range.start.character - a.range.start.character);

	for (const edit of sorted) {
		const { start, end } = edit.range;
		if (start.line >= lines.length || end.line >= lines.length) continue;
		const head = (lines[start.line] ?? "").slice(0, start.character);
		const tail = (lines[end.line] ?? "").slice(end.character);
		lines.splice(start.line, end.line - start.line + 1, head + edit.newText + tail);
	}
	return lines.join("\n");
}

function rangesOverlap(a: Diagnostic, b: Diagnostic): boolean {
	const after = a.range.start.line > b.range.end.line ||
		(a.range.start.line === b.range.end.line && a.range.start.character >= b.range.end.character);
	const before = a.range.end.line < b.range.start.line ||
		(a.range.end.line === b.range.start.line && a.range.end.character <= b.range.start.character);
	return !(after || before);
}

/** Raw text a diagnostic covers. */
function matchedText(text: string, diagnostic: Diagnostic): string {
	const lines = text.split("\n");
	const { start, end } = diagnostic.range;
	if (start.line !== end.line) return (lines[start.line] ?? "").slice(start.character);
	return (lines[start.line] ?? "").slice(start.character, end.character);
}

/** Text covered by a diagnostic, whitespace made visible for display. */
function excerpt(text: string, diagnostic: Diagnostic): string {
	return matchedText(text, diagnostic).replace(/\s+/g, "·").trim();
}

function sortDiagnostics(diagnostics: Diagnostic[]): Diagnostic[] {
	return [...diagnostics].sort((a, b) =>
		a.range.start.line - b.range.start.line ||
		a.range.start.character - b.range.start.character);
}

function editsOf(action: CodeAction): TextEdit[] | undefined {
	const changes = action.edit?.changes;
	if (!changes) return undefined;
	const edits = Object.values(changes)[0];
	return edits?.length ? edits : undefined;
}

/**
 * Rank the quickfixes harper offers for one diagnostic, best first.
 *
 * harper merges overlapping lints, so a misspelling at the start of a sentence
 * yields both a capitalization fix (`teh` -> `Teh`) and the real correction
 * (`teh` -> `the`). Fixes that only change case are demoted: they are correct
 * only when the word itself is already spelled right, in which case they are
 * the sole option anyway. Duplicate suggestions are collapsed.
 */
function rankFixes(actions: CodeAction[], matched: string): CodeAction[] {
	const seen = new Set<string>();
	const usable: CodeAction[] = [];
	for (const action of actions) {
		if (action.kind !== "quickfix") continue;
		const edits = editsOf(action);
		// Keep non-edit actions ("Ignore", dictionary additions) without deduping them.
		if (!edits) {
			usable.push(action);
			continue;
		}
		const key = edits.map((edit) => `${edit.range.start.character}:${edit.newText}`).join("|");
		if (seen.has(key)) continue;
		seen.add(key);
		usable.push(action);
	}

	const caseOnly = (action: CodeAction): boolean => {
		const edits = editsOf(action);
		if (!edits || edits.length !== 1) return false;
		const replacement = edits[0]!.newText;
		return replacement !== matched && replacement.toLowerCase() === matched.toLowerCase();
	};
	const score = (action: CodeAction): number =>
		editsOf(action) ? (caseOnly(action) ? 1 : 0) : 2;

	return usable.sort((a, b) => score(a) - score(b));
}

/** Best automatic fix for a diagnostic, or undefined when harper offers none. */
function primaryFix(actions: CodeAction[], matched: string): TextEdit[] | undefined {
	for (const action of rankFixes(actions, matched)) {
		const edits = editsOf(action);
		if (edits) return edits;
	}
	return undefined;
}

export default function (pi: ExtensionAPI) {
	let settings: Settings = { ...DEFAULTS };
	let client: HarperClient | undefined;
	let diagnostics: Diagnostic[] = [];
	let lintedText = "";
	let debounceTimer: ReturnType<typeof setTimeout> | undefined;
	let uiCtx: ExtensionContext | undefined;
	let started = false;

	const uri = pathToFileURL(join(tmpdir(), `pi-harper-${process.pid}`, "prompt.md")).href;

	const clearTimer = () => {
		if (debounceTimer) clearTimeout(debounceTimer);
		debounceTimer = undefined;
	};

	function renderWidget(): void {
		const ctx = uiCtx;
		if (!ctx?.hasUI) return;

		if (!settings.enabled || diagnostics.length === 0) {
			ctx.ui.setWidget(WIDGET_KEY, undefined);
			ctx.ui.setStatus(STATUS_KEY, undefined);
			return;
		}

		const theme = ctx.ui.theme;
		const sorted = sortDiagnostics(diagnostics);
		const shown = sorted.slice(0, Math.max(1, settings.maxWidgetLines));
		const lines = shown.map((diagnostic) => {
			const word = excerpt(lintedText, diagnostic);
			const label = word ? theme.fg("accent", word) : theme.fg("accent", "text");
			return `${theme.fg("warning", "~")} ${label} ${theme.fg("dim", diagnostic.message)}`;
		});

		const hidden = sorted.length - shown.length;
		if (hidden > 0) lines.push(theme.fg("dim", `  +${hidden} more`));
		lines.push(theme.fg("dim", "  ctrl+q fix · ctrl+shift+i fix all"));

		ctx.ui.setWidget(WIDGET_KEY, lines, { placement: "belowEditor" });
		ctx.ui.setStatus(STATUS_KEY, `harper: ${sorted.length}`);
	}

	function resetDiagnostics(): void {
		diagnostics = [];
		renderWidget();
	}

	function ensureClient(): HarperClient {
		if (client) return client;
		client = new HarperClient(
			{
				binary: settings.binary,
				dialect: settings.dialect,
				linters: settings.linters,
				userDictPath: settings.userDictPath,
				maxSuggestions: settings.maxSuggestions,
			},
			uri,
			(next) => {
				diagnostics = next;
				renderWidget();
			},
			(message) => {
				settings.enabled = false;
				resetDiagnostics();
				uiCtx?.ui.notify(`harper-lint disabled: ${message}`, "error");
			},
		);
		return client;
	}

	/** Send current editor text to harper, debounced. */
	function scheduleLint(text: string): void {
		clearTimer();
		if (!settings.enabled) return;

		if (!isProse(text) || text.trim().length < settings.minLength) {
			lintedText = text;
			resetDiagnostics();
			return;
		}

		debounceTimer = setTimeout(() => {
			debounceTimer = undefined;
			const harper = ensureClient();
			const document = `${text}\n`;
			const push = started ? harper.change(document) : harper.open(document);
			started = true;
			lintedText = text;
			push.catch((error: unknown) => {
				uiCtx?.ui.notify(
					`harper-lint: ${error instanceof Error ? error.message : String(error)}`,
					"error",
				);
			});
		}, settings.debounceMs);
	}

	/**
	 * Editor that mirrors its content to harper after every input event.
	 *
	 * pi copies `onChange`/`onSubmit` from its default editor onto custom
	 * editors, so hooking `onChange` here would be overwritten. Overriding
	 * `handleInput` keeps pi's own wiring intact.
	 */
	class HarperEditor extends CustomEditor {
		handleInput(data: string): void {
			super.handleInput(data);
			scheduleLint(this.getText());
		}
	}

	/** Replace editor text with the linted result and re-check it. */
	function applyToEditor(ctx: ExtensionContext, text: string): void {
		ctx.ui.setEditorText(text);
		lintedText = text;
		scheduleLint(text);
	}

	async function fixOne(ctx: ExtensionContext): Promise<void> {
		if (!settings.enabled) {
			ctx.ui.notify("harper-lint is off (/harper to enable)", "warning");
			return;
		}
		const sorted = sortDiagnostics(diagnostics);
		if (sorted.length === 0) {
			ctx.ui.notify("harper-lint: nothing to fix", "info");
			return;
		}

		const harper = ensureClient();
		let target = sorted[0]!;
		if (sorted.length > 1) {
			const labels = sorted.map((d, i) => `${i + 1}. ${excerpt(lintedText, d)} — ${d.message}`);
			const picked = await ctx.ui.select("Harper issues", labels);
			if (!picked) return;
			const index = labels.indexOf(picked);
			if (index < 0) return;
			target = sorted[index]!;
		}

		const actions = rankFixes(
			await harper.codeActions(target),
			matchedText(lintedText, target),
		);
		if (actions.length === 0) {
			ctx.ui.notify("harper-lint: no suggestions", "info");
			return;
		}

		const titles = actions.map((action, i) => `${i + 1}. ${action.title}`);
		const chosenTitle = await ctx.ui.select(excerpt(lintedText, target) || "Fix", titles);
		if (!chosenTitle) return;
		const action = actions[titles.indexOf(chosenTitle)];
		if (!action) return;

		const edits = action.edit?.changes ? Object.values(action.edit.changes)[0] : undefined;
		if (edits?.length) {
			applyToEditor(ctx, applyEdits(ctx.ui.getEditorText(), edits));
			return;
		}
		if (action.command) {
			await harper.executeCommand(action.command.command, action.command.arguments ?? []);
			// Dictionary changes only take effect on the next document push.
			scheduleLint(ctx.ui.getEditorText());
		}
	}

	async function fixAll(ctx: ExtensionContext): Promise<void> {
		if (!settings.enabled) {
			ctx.ui.notify("harper-lint is off (/harper to enable)", "warning");
			return;
		}
		const sorted = sortDiagnostics(diagnostics);
		if (sorted.length === 0) {
			ctx.ui.notify("harper-lint: nothing to fix", "info");
			return;
		}

		const harper = ensureClient();
		const collected: TextEdit[] = [];
		const applied: Diagnostic[] = [];

		for (const diagnostic of sorted) {
			// Overlapping fixes would corrupt each other's offsets.
			if (applied.some((other) => rangesOverlap(diagnostic, other))) continue;
			const edits = primaryFix(
				await harper.codeActions(diagnostic),
				matchedText(lintedText, diagnostic),
			);
			if (!edits) continue;
			collected.push(...edits);
			applied.push(diagnostic);
		}

		if (collected.length === 0) {
			ctx.ui.notify("harper-lint: no auto-fixable issues", "info");
			return;
		}

		applyToEditor(ctx, applyEdits(ctx.ui.getEditorText(), collected));
		ctx.ui.notify(`harper-lint: applied ${applied.length} fix(es)`, "info");
	}

	pi.on("session_start", (_event, ctx) => {
		uiCtx = ctx;
		if (ctx.mode !== "tui") return;

		settings = loadSettings(ctx.cwd, ctx.isProjectTrusted());
		started = false;
		diagnostics = [];
		lintedText = "";

		ctx.ui.setEditorComponent((tui, theme, keybindings) => new HarperEditor(tui, theme, keybindings));
	});

	pi.on("session_shutdown", () => {
		clearTimer();
		client?.dispose();
		client = undefined;
		started = false;
		diagnostics = [];
		if (uiCtx?.hasUI) {
			uiCtx.ui.setWidget(WIDGET_KEY, undefined);
			uiCtx.ui.setStatus(STATUS_KEY, undefined);
		}
		uiCtx = undefined;
	});

	// Clear stale diagnostics once the prompt is submitted.
	pi.on("before_agent_start", () => {
		clearTimer();
		lintedText = "";
		resetDiagnostics();
	});

	pi.registerShortcut("ctrl+q", {
		description: "Harper: fix a spelling/grammar issue",
		handler: async (ctx) => {
			await fixOne(ctx);
		},
	});

	pi.registerShortcut("ctrl+shift+i", {
		description: "Harper: fix all spelling/grammar issues",
		handler: async (ctx) => {
			await fixAll(ctx);
		},
	});

	pi.registerCommand("harper", {
		description: "Toggle harper spelling/grammar checking",
		handler: async (args, ctx) => {
			const arg = args.trim().toLowerCase();
			settings.enabled = arg === "on" ? true : arg === "off" ? false : !settings.enabled;

			if (!settings.enabled) {
				clearTimer();
				resetDiagnostics();
				ctx.ui.notify("harper-lint: off", "info");
				return;
			}
			ctx.ui.notify("harper-lint: on", "info");
			scheduleLint(ctx.ui.getEditorText());
		},
	});

	// Fixing is only exposed as shortcuts, never as a slash command: typing a
	// command replaces the prompt text the diagnostics were computed from, so a
	// command handler has nothing left to correct.
}

/** Internal helpers exposed for tests only. Not part of the extension contract. */
export const __test = {
	applyEdits,
	rangesOverlap,
	primaryFix,
	rankFixes,
	matchedText,
	excerpt,
	sortDiagnostics,
	isProse,
};
