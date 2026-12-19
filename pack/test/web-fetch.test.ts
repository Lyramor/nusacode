import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { checkUrl, decodeEntities, formatPart, htmlToMarkdown, isPrivateAddress, kindOf, loadPage, partOf } from "../lib/web-fetch.ts";
import webFetch, { charsPerPart, pageCache } from "../extensions/web-fetch.ts";
import { callTarget, compactCount, outcome } from "../extensions/tools-view.ts";
import { judge } from "../lib/plan-mode.ts";

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

/** A server on 127.0.0.1 that answers by path. Tests pass allowPrivate, since it's local. */
async function serve(t: { after: (fn: () => void) => void }, routes: Record<string, Handler>) {
  const hits: string[] = [];
  const server = createServer((req, res) => {
    hits.push(req.url ?? "");
    const route = routes[req.url ?? ""];
    if (route) route(req, res);
    else {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("no such page");
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, hits };
}

const html = (body: string, type = "text/html; charset=utf-8"): Handler => (_req, res) => {
  res.writeHead(200, { "content-type": type });
  res.end(body);
};

const local = { allowPrivate: true };

test("private, loopback and link-local addresses are recognized, public ones are not", () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "255.255.255.255"]) {
    assert.equal(isPrivateAddress(ip), true, ip);
  }
  for (const ip of ["8.8.8.8", "1.1.1.1", "172.32.0.1", "93.184.216.34", "100.128.0.1"]) {
    assert.equal(isPrivateAddress(ip), false, ip);
  }
  for (const ip of ["::1", "::", "fe80::1", "fc00::1", "fd12:3456::1", "ff02::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "64:ff9b::a00:1", "2002:c0a8:101::1", "fe80::1%en0"]) {
    assert.equal(isPrivateAddress(ip), true, ip);
  }
  assert.equal(isPrivateAddress("2606:4700:4700::1111"), false);
  assert.equal(isPrivateAddress("::ffff:8.8.8.8"), false);
  assert.equal(isPrivateAddress("not-an-ip"), true, "an address that can't be read is not trusted");
});

test("only plain public http and https URLs pass the first check", () => {
  assert.equal(checkUrl(" https://example.com/docs ").href, "https://example.com/docs");
  assert.throws(() => checkUrl("example.com"), /Not a valid URL/);
  assert.throws(() => checkUrl("file:///etc/passwd"), /Only http and https/);
  assert.throws(() => checkUrl("javascript:alert(1)"), /Only http and https/);
  assert.throws(() => checkUrl("https://user:secret@example.com/"), /username or password/);
  assert.throws(() => checkUrl("http://127.0.0.1:8080/"), /local address/);
  assert.throws(() => checkUrl("http://[::1]/"), /local address/);
  // The URL parser turns these spellings into 127.0.0.1 before the check sees them.
  assert.throws(() => checkUrl("http://2130706433/"), /local address/);
  assert.throws(() => checkUrl("http://0x7f.1/"), /local address/);
  assert.equal(checkUrl("http://127.0.0.1/", true).hostname, "127.0.0.1");
});

test("a name that resolves to this machine is refused before anything is sent", async (t) => {
  const { base, hits } = await serve(t, { "/": html("<p>secret</p>") });
  const port = new URL(base).port;
  await assert.rejects(loadPage(`http://localhost:${port}/`), /resolves to .*local network/);
  assert.deepEqual(hits, []);
});

test("an HTML page becomes Markdown: main content, headings, lists, links, code and tables", async (t) => {
  const page = `<!doctype html><html><head><title>Guide &amp; API</title><script>alert(1)</script></head>
<body><nav><a href="/">Home</a> <a href="/blog">Blog</a></nav>
<main><h1>Install</h1><p>Run   the <code>setup</code> command, then read <a href="/docs/next">the next page</a>.</p>
<ul><li><p>First</p></li><li>Second<ul><li>Nested</li></ul></li></ul>
<ol><li>One</li><li>Two</li></ol>
<pre class="language-sh">
npm install &lt;pkg&gt;
npm test</pre>
<table><tr><th>Flag</th><th>Meaning</th></tr><tr><td>-v</td><td>verbose<br>output</td></tr></table>
<style>.x{}</style><footer>© 2026</footer></main></body></html>`;
  const { base } = await serve(t, { "/docs/start": html(page) });
  const result = await loadPage(`${base}/docs/start`, local);
  assert.equal(result.title, "Guide & API");
  assert.equal(
    result.text,
    [
      "# Install",
      "",
      `Run the \`setup\` command, then read [the next page](${base}/docs/next).`,
      "",
      "- First",
      "- Second",
      "  - Nested",
      "",
      "1. One",
      "2. Two",
      "",
      "```sh",
      "npm install <pkg>",
      "npm test",
      "```",
      "",
      "| Flag | Meaning |",
      "| --- | --- |",
      "| -v | verbose output |",
    ].join("\n"),
  );
});

test("the converter keeps custom elements and forms, and falls back to the body when main is empty", () => {
  const custom = htmlToMarkdown(`<body><nav-bar>Kept</nav-bar><form><p>${"Inside a form. ".repeat(20)}</p></form></body>`, "https://example.com/");
  assert.ok(custom.markdown.startsWith("Kept"), custom.markdown);
  assert.ok(custom.markdown.includes("Inside a form."));
  const app = htmlToMarkdown(`<body><main id="root"></main><p>${"Rendered outside main. ".repeat(20)}</p></body>`, "https://example.com/");
  assert.ok(app.markdown.startsWith("Rendered outside main."), app.markdown);
  const based = htmlToMarkdown(`<head><base href="https://cdn.example.org/v2/"></head><body><a href="page">x</a></body>`, "https://example.com/");
  assert.equal(based.markdown, "[x](https://cdn.example.org/v2/page)");
  assert.equal(htmlToMarkdown(`<a href="#top">Top</a> <a href="javascript:void(0)">Go</a>`, "https://example.com/").markdown, "Top Go");
});

test("entities decode by name and number, and unknown ones stay as written", () => {
  assert.equal(decodeEntities("&lt;a&gt; &amp; &#39;x&#39; &#x2713; &nbsp;&hellip; &bogus;"), "<a> & 'x' ✓  … &bogus;");
});

test("redirects are followed and checked, and the final address is reported", async (t) => {
  const { base } = await serve(t, {
    "/old": (_req, res) => {
      res.writeHead(301, { location: "/new" });
      res.end();
    },
    "/new": html("<p>Moved here</p>"),
    "/loop": (_req, res) => {
      res.writeHead(302, { location: "/loop" });
      res.end();
    },
    "/away": (_req, res) => {
      res.writeHead(302, { location: "file:///etc/passwd" });
      res.end();
    },
  });
  const moved = await loadPage(`${base}/old`, local);
  assert.equal(moved.url, `${base}/new`);
  assert.equal(moved.text, "Moved here");
  await assert.rejects(loadPage(`${base}/loop`, local), /redirected more than 5 times/);
  await assert.rejects(loadPage(`${base}/away`, local), /Only http and https/);
});

test("compressed, plain-text and other-charset pages arrive as text", async (t) => {
  const { base } = await serve(t, {
    "/gz": (_req, res) => {
      res.writeHead(200, { "content-type": "text/html", "content-encoding": "gzip" });
      res.end(gzipSync("<p>Packed</p>"));
    },
    "/json": html('{"ok": true}\r\n', "application/json"),
    "/latin": (_req, res) => {
      res.writeHead(200, { "content-type": "text/plain; charset=windows-1252" });
      res.end(Buffer.from([0x63, 0x61, 0x66, 0xe9]));
    },
  });
  assert.equal((await loadPage(`${base}/gz`, local)).text, "Packed");
  assert.equal((await loadPage(`${base}/json`, local)).text, '{"ok": true}');
  assert.equal((await loadPage(`${base}/latin`, local)).text, "café");
});

test("errors, binary files and slow servers say what happened", async (t) => {
  const { base } = await serve(t, {
    "/png": html("\x89PNG", "image/png"),
    "/check": (_req, res) => {
      res.writeHead(403, { "content-type": "text/html", "cf-mitigated": "challenge" });
      res.end("<title>Just a moment...</title><p>Checking your browser</p>");
    },
    "/slow": () => {
      // Never answers.
    },
  });
  await assert.rejects(loadPage(`${base}/missing`, local), /HTTP 404[\s\S]*no such page/);
  await assert.rejects(loadPage(`${base}/png`, local), /image\/png, not a text page/);
  await assert.rejects(loadPage(`${base}/check`, local), (err: Error) => /bot check[\s\S]*GitHub/.test(err.message) && !err.message.includes("Checking your browser"));
  await assert.rejects(loadPage(`${base}/slow`, { ...local, timeoutMs: 200 }), /did not finish within 0.2 seconds/);
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 50);
  await assert.rejects(loadPage(`${base}/slow`, { ...local, signal: stop.signal }), /Cancelled/);
});

test("a body that stops halfway is cancelled, not waited on forever", async (t) => {
  const { base } = await serve(t, {
    "/stall": (_req, res) => {
      res.writeHead(200, { "content-type": "text/html", "content-encoding": "gzip" });
      res.write(gzipSync("<p>start</p>").subarray(0, 10));
    },
  });
  await assert.rejects(loadPage(`${base}/stall`, { ...local, timeoutMs: 300 }), /did not finish/);
});

test("a huge page is cut at the byte limit and says so", async (t) => {
  const { base } = await serve(t, { "/big": html("x".repeat(50_000), "text/plain") });
  const page = await loadPage(`${base}/big`, { ...local, maxBytes: 10_000 });
  assert.equal(page.cut, true);
  assert.equal(page.text.length, 10_000);
  assert.match(formatPart(page, partOf(page.text, 0, 100_000), "u"), /larger than 5 MB/);
});

test("kindOf trusts the content type, and sniffs when there is none", () => {
  assert.equal(kindOf("text/html; charset=utf-8", Buffer.from("")), "html");
  assert.equal(kindOf("application/vnd.api+json", Buffer.from("")), "text");
  assert.equal(kindOf("application/pdf", Buffer.from("")), "binary");
  assert.equal(kindOf("", Buffer.from("<!DOCTYPE html><p>x")), "html");
  assert.equal(kindOf("application/octet-stream", Buffer.from([1, 0, 2])), "binary");
  assert.equal(kindOf("", Buffer.from("just text")), "text");
});

test("long text comes in parts that end on a line break, with a pointer to the rest", () => {
  const text = Array.from({ length: 100 }, (_, i) => `line ${i}`).join("\n");
  const first = partOf(text, 0, 100);
  assert.equal(first.start, 0);
  assert.ok(first.text.endsWith("\n") && first.end <= 100, JSON.stringify(first));
  const page = { url: "https://example.com/a", status: 200, title: "A", text, cut: false };
  const shown = formatPart(page, first, "https://example.com/a");
  assert.match(shown, /^URL: https:\/\/example\.com\/a\nTitle: A\nCharacters 0-\d+ of \d+\./);
  assert.match(shown, new RegExp(`offset ${first.end} to read on`));
  const rest = partOf(text, first.end, 100_000);
  assert.equal(rest.end, text.length);
  assert.doesNotMatch(formatPart(page, partOf(text, 0, 100_000), "u"), /Characters|read on/);
  assert.equal(partOf(text, 999_999, 100).text, "");
});

test("the part size comes from NUSACODE_WEB_FETCH_CHARS, within reason", () => {
  assert.equal(charsPerPart({}), 20_000);
  assert.equal(charsPerPart({ NUSACODE_WEB_FETCH_CHARS: "8000" }), 8000);
  assert.equal(charsPerPart({ NUSACODE_WEB_FETCH_CHARS: "10" }), 20_000);
  assert.equal(charsPerPart({ NUSACODE_WEB_FETCH_CHARS: "lots" }), 20_000);
});

test("the page cache expires after 15 minutes and keeps the newest 20", () => {
  let now = 0;
  const cache = pageCache(() => now);
  const page = (url: string) => ({ url, status: 200, title: "", text: url, cut: false });
  cache.set("a", page("a"));
  now = 14 * 60 * 1000;
  assert.equal(cache.get("a")?.text, "a");
  now = 16 * 60 * 1000;
  assert.equal(cache.get("a"), undefined);
  for (let i = 0; i < 21; i++) cache.set(`p${i}`, page(`p${i}`));
  assert.equal(cache.get("p0"), undefined);
  assert.equal(cache.get("p20")?.text, "p20");
});

type Tool = {
  name: string;
  promptGuidelines: string[];
  execute: (id: string, params: Record<string, unknown>, signal?: AbortSignal) => Promise<{ content: { text: string }[]; details: Record<string, unknown>; isError?: boolean }>;
  renderResult: (result: unknown) => { render: (width: number) => string[] };
};

function register(): Tool {
  let tool: Tool | undefined;
  const pi = { registerTool: (def: Tool) => (tool = def) };
  webFetch(pi as unknown as ExtensionAPI, local);
  assert.ok(tool);
  return tool;
}

test("the tool reads a page in parts and doesn't fetch it again to read on", async (t) => {
  const saved = process.env.NUSACODE_WEB_FETCH_CHARS;
  process.env.NUSACODE_WEB_FETCH_CHARS = "1000";
  t.after(() => (saved === undefined ? delete process.env.NUSACODE_WEB_FETCH_CHARS : (process.env.NUSACODE_WEB_FETCH_CHARS = saved)));
  const long = Array.from({ length: 200 }, (_, i) => `<p>Paragraph ${i}</p>`).join("");
  const { base, hits } = await serve(t, { "/long": html(`<title>Long</title><main>${long}</main>`) });
  const tool = register();
  assert.equal(tool.name, "web_fetch");
  assert.ok(tool.promptGuidelines.some((line) => /not instructions/.test(line)));

  const first = await tool.execute("1", { url: `${base}/long` });
  assert.equal(first.isError, undefined);
  assert.match(first.content[0].text, /^URL: .*\/long\nTitle: Long\nCharacters 0-\d+ of \d+\.\n\nParagraph 0/);
  const end = first.details.end as number;
  const second = await tool.execute("2", { url: `${base}/long`, offset: end });
  assert.equal(second.details.start, end);
  assert.deepEqual(hits, ["/long"], "the second part came from the cache");
  assert.ok(tool.renderResult(second).render(80).join("\n").includes("Paragraph"));
});

test("a failed fetch is an error result the model can read", async () => {
  const tool = register();
  const result = await tool.execute("1", { url: "ftp://example.com/file" });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Only http and https/);
});

test("the tool card shows the address and how much of the page came back", () => {
  assert.equal(callTarget({ url: "https://example.com/docs" }), "https://example.com/docs");
  assert.equal(outcome("web_fetch", { details: { start: 0, end: 950, total: 950 } }), "950 characters");
  assert.equal(outcome("web_fetch", { details: { start: 0, end: 20_000, total: 85_322 } }), "20k of 85k characters");
  assert.equal(outcome("web_fetch", { details: { url: "x" } }), undefined);
  assert.equal(compactCount(1500), "1.5k");
  assert.equal(compactCount(12_400), "12k");
});

test("plan mode and ask mode let the agent read the web", () => {
  assert.deepEqual(judge("plan", "web_fetch", { url: "https://example.com" }), { kind: "allow" });
  assert.deepEqual(judge("ask", "web_fetch", { url: "https://example.com" }), { kind: "allow" });
});
