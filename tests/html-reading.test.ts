import assert from "node:assert/strict";
import test from "node:test";
import { readablePage } from "../apps/service/src/web-page.ts";
import { parseSearchPage } from "../apps/service/src/web-search.ts";
import { attribute, parseHtml, select, text } from "../apps/service/src/html.ts";

// Expected values were recorded from the previous cheerio-based reader on the same generated pages.
test("readable page text keeps main, article and body precedence without scripts, styles, frames or forms", () => {
  const cases: Array<[string, { title: string; text: string }]> = [
    ["<html><head><title> Generated Title </title><style>.x{}</style></head><body><nav>Nav</nav><main>Main <b>text</b><script>bad()</script></main><main>Second</main></body></html>",
      { title: "Generated Title", text: "Main textSecond" }],
    ["<html><head><title>T</title></head><body><article>Art &amp; more<noscript>ns</noscript></article><form>f</form></body></html>", { title: "T", text: "Art & more" }],
    ["<title>Bodyless</title><p>First paragraph<p>Second &lt;tag&gt;<iframe>x</iframe>", { title: "Bodyless", text: "First paragraphSecond <tag>" }],
    ["<!doctype html><html><head><title>Head</title><meta charset=utf-8></head><div>Plain body text</div></html>", { title: "Head", text: "Plain body text" }],
    ["<html><body><table><tr><td>a</td></tr></table>Tail&nbsp;text&#x41;</body></html>", { title: "", text: "aTail textA".replace(/\s+/g, " ") }],
    ["<body><svg><title>svg title</title></svg>Text</body><title>Late</title>", { title: "svg titleLate", text: "svg titleTextLate" }],
    ["", { title: "", text: "" }],
    ["just text", { title: "", text: "just text" }],
  ];
  for (const [html, expected] of cases) assert.deepEqual(readablePage(html), expected, html);
});

test("table cells, nested tables and heading ids read the same way for price documents", () => {
  const html = "<h2 id=gen-model>Gen</h2><h3> Standard </h3><table><thead><tr><th>Model</th><th>Input</th></tr></thead><tr><td>gen-1</td><td>$1.00 <br>per&nbsp;M</td></tr></table>" +
    "<table><tbody><tr><td>x<table><tr><td>nested</td></tr></table></td></tr></tbody></table>";
  const document = parseHtml(html);
  assert.deepEqual(select("h2,h3", document).map((element) => [element.name, attribute(element, "id") ?? null, text(element).trim()]), [["h2", "gen-model", "Gen"], ["h3", null, "Standard"]]);
  assert.deepEqual(select("table", document).map((table) => select("tr", table).map((row) => select("th,td", row).map((cell) => text(cell).replace(/\s+/g, " ").trim()))),
    [[["Model", "Input"], ["gen-1", "$1.00 per M"]], [["xnested", "nested"], ["nested"]], [["nested"]]]);
});

test("keyless search results keep their redirect target, title and own snippet", () => {
  const html = `<div class="result results_links"><h2><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.invalid%2Fa">Generated <b>A</b></a></h2>
    <a class="result__snippet">Snippet &amp; A</a></div><div class="result"><a class="result__a" href="https://example.invalid/b">B</a></div>
    <a class="result__a" href="http://example.invalid/insecure">C</a>`;
  assert.deepEqual(parseSearchPage(html, 5).results, [
    { title: "Generated A", url: "https://example.invalid/a", snippet: "Snippet & A" },
    { title: "B", url: "https://example.invalid/b", snippet: "" },
  ]);
  assert.throws(() => parseSearchPage("<html><body>Generated challenge</body></html>", 5), { code: "web_search_blocked" });
  assert.deepEqual(parseSearchPage(`<div class="no-results">None</div>`, 5).results, []);
});
