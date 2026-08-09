# harper-lint

Live spelling and grammar checking for your [pi](https://github.com/badlogic/pi-mono) prompts, powered by [Harper](https://writewithharper.com/).

Your prompt gets linted as you type. Issues show up in a widget under the editor, and one keypress fixes them.

![harper-lint fixing a prompt](docs/demo.png)

```
────────────────────────────────────────────────────────
i dont think its a apple
────────────────────────────────────────────────────────
 ~ i     The first-person singular subject pronoun must be capitalized.
 ~ dont  Did you mean to spell `dont` this way?
 ~ its   Use `it's` (short for `it has` or `it is`) here, not the possessive `its`.
   +1 more
   ctrl+q fix · ctrl+shift+i fix all
```

`ctrl+shift+i` turns that into `I don't think it's an apple`.

Everything runs locally. Harper is a Rust grammar checker with no network calls and no LLM, so linting costs nothing and adds no latency to your actual prompts.

## Install

Requires [`harper-ls`](https://writewithharper.com/docs/integrations/language-server) on your `PATH`:

```bash
# Arch
sudo pacman -S harper

# macOS
brew install harper

# or from source
cargo install harper-ls --locked
```

Then drop the extension somewhere pi looks:

```bash
git clone https://github.com/MeatyAri/harper-lint.git ~/.pi/agent/extensions/harper-lint
```

Restart pi, or `/reload`. To try it without installing:

```bash
pi -e /path/to/harper-lint/src/index.ts
```

## Keys

| Key | Does |
| --- | --- |
| `ctrl+q` | Pick an issue, pick a fix, apply it |
| `ctrl+shift+i` | Fix everything it can |
| `/harper [on\|off]` | Toggle checking |

Fix-all sometimes needs a second press: correcting a word can reveal a new issue on the result (`teh dog` → `the dog` → now wants `The dog`).

## Config

Optional. `~/.pi/agent/harper-lint.json`, or `<project>/.pi/harper-lint.json` for project overrides (trusted projects only).

```json
{
  "binary": "harper-ls",
  "dialect": "American",
  "debounceMs": 300,
  "maxWidgetLines": 3,
  "minLength": 4,
  "enabled": true,
  "linters": { "SentenceCapitalization": false }
}
```

| Key | Default | Meaning |
| --- | --- | --- |
| `binary` | `harper-ls` | Language server executable |
| `dialect` | `American` | `American`, `British`, `Australian`, `Canadian` |
| `debounceMs` | `300` | Idle time before re-linting |
| `maxWidgetLines` | `3` | Issues shown before collapsing to "+N more" |
| `minLength` | `4` | Skip prompts shorter than this |
| `enabled` | `true` | Start with checking on |
| `linters` | `{"LongSentences": false}` | Per-rule toggles, e.g. `{"SentenceCapitalization": false}` |
| `userDictPath` | — | Custom dictionary file |

Prompts starting with `/` or `!` are skipped — those are commands, not prose.

Harper's `LongSentences` rule is off by default. Prompts routinely contain code blocks and info dumps, where sentence length means nothing. Re-enable it with `{"linters": {"LongSentences": true}}`.

## How it works

pi's extension API has no "editor changed" event, so the extension subclasses `CustomEditor` and overrides `handleInput`. Overriding rather than replacing `onChange` matters: pi copies its own `onChange`/`onSubmit` onto custom editors, so a handler assigned there gets clobbered.

Text is pushed to a long-lived `harper-ls` over LSP (`textDocument/didChange`, full-document sync — that's all harper advertises), and diagnostics stream back via `publishDiagnostics`. Fixes come from `textDocument/codeAction`, whose edits carry line/character ranges that map straight onto editor lines.

Two things the hand-rolled client in `src/lsp.ts` exists to handle:

**harper-ls blocks on `workspace/configuration`.** It sends requests *to* the client during startup and waits. A client that only reads responses hangs forever. Answering also silences its `Settings must contain a "harper-ls" key` error.

**Suggestion ranking.** Harper merges overlapping lints, so `teh` at the start of a sentence offers both `Teh` (capitalize) and `the` (fix the typo). Naively taking the first suggestion capitalizes the misspelling. Case-only fixes get demoted so real corrections win, and duplicates are collapsed.

Fix-all applies edits back-to-front so earlier edits don't shift later offsets, and skips overlapping ranges that would corrupt each other.

## Tests

`test-fixall.ts` drives the real helpers against a live `harper-ls` and re-lints each result to check the fix pass actually reduced the issue count.

```bash
bun run test-fixall.ts
```

## License

MIT
