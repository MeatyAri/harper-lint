/**
 * End-to-end check of the fix-all pipeline against a live harper-ls,
 * driving the real helpers exported from index.ts.
 */
import { HarperClient } from "./src/lsp.ts";
import { __test } from "./src/index.ts";

const { applyEdits, rangesOverlap, primaryFix, matchedText, sortDiagnostics } = __test;

const uri = "file:///tmp/pi-harper-test2/prompt.md";
let last: any[] = [];
const client = new HarperClient(
  { binary: "harper-ls", dialect: "American", linters: {} },
  uri, (d) => { last = d; }, (m) => console.log("ERR", m));
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

const cases = [
  "i dont think its a apple. teh  dog\n",
  "please  fix teh speling of recieve and seperate\n",
  "i cant beleive its not butter\n",
  "multi line test\nsecond line has teh issue\nand i dont know\n",
  "The the dog needto go\n",
  "hello\n",
];

let opened = false;
let failures = 0;
for (const text of cases) {
  if (!opened) { await client.open(text); opened = true; } else { await client.change(text); }
  await wait(2000);

  const sorted = sortDiagnostics(last);
  const collected: any[] = [];
  const applied: any[] = [];
  for (const d of sorted) {
    if (applied.some((o) => rangesOverlap(d, o))) continue;
    const edits = primaryFix(await client.codeActions(d), matchedText(text, d));
    if (!edits) continue;
    collected.push(...edits);
    applied.push(d);
  }
  const fixed = applyEdits(text, collected);
  console.log("IN :", JSON.stringify(text));
  console.log("OUT:", JSON.stringify(fixed), `(${applied.length}/${sorted.length})`);

  // Re-lint the output: a good fix pass should reduce the issue count.
  await client.change(fixed);
  await wait(1500);
  const remaining = last.length;
  console.log("     re-lint:", remaining, "remaining", remaining > sorted.length ? "  <-- REGRESSION" : "");
  if (remaining > sorted.length) failures++;
  console.log();
}
client.dispose();
await wait(200);
console.log(failures === 0 ? "OK" : `${failures} regression(s)`);
process.exit(failures === 0 ? 0 : 1);
