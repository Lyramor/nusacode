/**
 * Reading a web page for the model: fetch it, turn HTML into Markdown, and hand it over in parts.
 *
 * No dependencies: the converter below is deliberately small. It drops what a reader skips
 * (scripts, styles, navigation, footers), prefers <main> or a lone <article>, and keeps headings,
 * lists, links, code blocks and tables, which is what documentation pages are made of.
 *
 * The page is text the model reads but did not write, so it is untrusted, like a transcript.
 * And because a page can redirect anywhere, every hop is checked: only http and https, and nothing
 * that resolves to this machine or the local network. Otherwise a hostile page could send the agent
 * to a router admin page or a cloud metadata address. The check runs inside the DNS lookup the
 * request itself uses, so a name can't resolve to a public address for the check and a private
 * one for the connection.
 */
import { lookup as dnsLookup, type LookupAddress, type LookupOptions } from "node:dns";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import type { Readable } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";

/** About 5,000 tokens: enough for most doc pages in one go, small enough not to flood the context. */
export const DEFAULT_CHARS = 20_000;
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const TIMEOUT_MS = 30_000;
const USER_AGENT = "Mozilla/5.0 (compatible; NusaCode; +https://github.com/RafiAkem/nusacode)";

export class FetchError extends Error {}

// ---------------------------------------------------------------------------------------------
// Addresses

function ipv4Private(ip: string): boolean {
  const [a, b] = ip.split(".").map(Number);
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) || // carrier-grade NAT
    (a === 169 && b === 254) || // link-local, where cloud metadata lives
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0 && ip.split(".")[2] === "0") ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224 // multicast and reserved
  );
}

/** The eight 16-bit groups of an IPv6 address, or null if it doesn't parse. */
function ipv6Groups(ip: string): number[] | null {
  let text = ip.toLowerCase().split("%")[0];
  // A trailing dotted quad (::ffff:127.0.0.1) is two groups written differently.
  const quad = text.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (quad) {
    const [a, b, c, d] = quad[1].split(".").map(Number);
    text = text.slice(0, -quad[1].length) + `${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 0) return null;
  const groups = [...head, ...Array(missing).fill("0"), ...tail].map((g) => parseInt(g, 16));
  return groups.length === 8 && groups.every((g) => g >= 0 && g <= 0xffff) ? groups : null;
}

/** True for loopback, private, link-local and other addresses that aren't the public internet. */
export function isPrivateAddress(ip: string): boolean {
  if (isIP(ip) === 4) return ipv4Private(ip);
  const g = ipv6Groups(ip);
  if (!g) return true; // Can't tell what it is, so don't connect to it.
  const v4 = (hi: number, lo: number) => `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
  if (g.slice(0, 6).every((x) => x === 0)) return true; // :: and ::1, and the old v4-compatible form
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) return ipv4Private(v4(g[6], g[7])); // ::ffff:a.b.c.d
  if (g[0] === 0x64 && g[1] === 0xff9b) return ipv4Private(v4(g[6], g[7])); // NAT64
  if (g[0] === 0x2002) return ipv4Private(v4(g[1], g[2])); // 6to4
  return (g[0] & 0xfe00) === 0xfc00 || (g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xff00) === 0xff00;
}

const LOCAL_REFUSAL =
  "web_fetch only reads the public internet, so addresses on this machine or the local network are refused.";

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

/** dns.lookup, but an answer with any private address is an error. Node calls it for every connection. */
function publicOnlyLookup(hostname: string, options: LookupOptions, callback: LookupCallback): void {
  dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err, "");
    const list = addresses as LookupAddress[];
    const local = list.find((entry) => isPrivateAddress(entry.address));
    if (local || list.length === 0) {
      return callback(Object.assign(new FetchError(`${hostname} resolves to ${local?.address ?? "nothing"}. ${LOCAL_REFUSAL}`), { code: "ENUSALOCAL" }), "");
    }
    if (options.all) callback(null, list);
    else callback(null, list[0].address, list[0].family);
  });
}

/** Checks a URL before any connection: scheme, credentials, and an address written out literally (which skips DNS). */
export function checkUrl(raw: string, allowPrivate = false): URL {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new FetchError(`Not a valid URL: ${raw}. Give the full address, starting with https://.`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new FetchError(`Only http and https URLs can be fetched, not ${url.protocol.replace(/:$/, "")}.`);
  }
  if (url.username || url.password) throw new FetchError("URLs with a username or password in them are not fetched.");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (!allowPrivate && isIP(host) && isPrivateAddress(host)) throw new FetchError(`${host} is a local address. ${LOCAL_REFUSAL}`);
  return url;
}

// ---------------------------------------------------------------------------------------------
// Fetching

export type RawPage = {
  url: string;
  status: number;
  statusText: string;
  contentType: string;
  body: Buffer;
  cut: boolean;
  /** The answer is a bot check (Cloudflare's, for one), not the page. */
  challenge: boolean;
};

export type FetchOptions = {
  signal?: AbortSignal;
  /** Only for tests, which serve pages from 127.0.0.1. */
  allowPrivate?: boolean;
  maxBytes?: number;
  timeoutMs?: number;
};

function decompressed(res: IncomingMessage): Readable {
  const encoding = String(res.headers["content-encoding"] ?? "").trim().toLowerCase();
  if (encoding === "gzip" || encoding === "x-gzip") return res.pipe(createGunzip());
  if (encoding === "deflate") return res.pipe(createInflate());
  if (encoding === "br") return res.pipe(createBrotliDecompress());
  return res;
}

function once(url: URL, options: FetchOptions, signal: AbortSignal): Promise<{ res: IncomingMessage }> {
  return new Promise((resolve, reject) => {
    const send = url.protocol === "https:" ? httpsRequest : httpRequest;
    const req = send(url, {
      method: "GET",
      signal,
      headers: {
        "user-agent": USER_AGENT,
        accept: "text/html,application/xhtml+xml,text/plain,text/markdown,application/json;q=0.9,*/*;q=0.5",
        "accept-encoding": "gzip, deflate, br",
      },
      ...(options.allowPrivate ? {} : { lookup: publicOnlyLookup as never }),
    });
    req.on("response", (res) => resolve({ res }));
    req.on("error", reject);
    req.end();
  });
}

function readBody(res: IncomingMessage, maxBytes: number, signal: AbortSignal): Promise<{ body: Buffer; cut: boolean }> {
  return new Promise((resolve, reject) => {
    const stream = decompressed(res);
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = (cut: boolean) => {
      if (done) return;
      done = true;
      resolve({ body: Buffer.concat(chunks).subarray(0, maxBytes), cut });
    };
    stream.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      size += chunk.length;
      // Stop reading, keep what arrived: the start of a huge page is still worth having.
      if (size >= maxBytes) {
        finish(true);
        res.destroy();
      }
    });
    stream.on("end", () => finish(false));
    const fail = (err: unknown) => {
      if (done) return;
      done = true;
      reject(err);
    };
    stream.on("error", fail);
    res.on("error", fail);
    // A cancel or the timeout mid-body: a decompressing stream never ends on its own then.
    signal.addEventListener("abort", () => {
      fail(signal.reason);
      res.destroy();
    }, { once: true });
  });
}

function explain(err: unknown, url: URL, signal: AbortSignal | undefined, timeoutMs: number): Error {
  if (err instanceof FetchError) return err;
  if (signal?.aborted) return new FetchError("Cancelled.");
  const code = (err as NodeJS.ErrnoException)?.code;
  if (code === "ENUSALOCAL") return new FetchError((err as Error).message);
  if ((err as Error)?.name === "TimeoutError" || (err as Error)?.name === "AbortError") {
    return new FetchError(`${url.host} did not finish within ${timeoutMs / 1000} seconds.`);
  }
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return new FetchError(`${url.hostname} could not be found. Check the address.`);
  if (code === "ECONNREFUSED") return new FetchError(`${url.host} refused the connection.`);
  if (code?.startsWith("ERR_TLS") || code?.includes("CERT")) return new FetchError(`${url.host} has a certificate problem (${code}).`);
  return new FetchError(`Could not fetch ${url.href}: ${(err as Error)?.message ?? String(err)}`);
}

/** GETs a URL, following up to five redirects, each one checked like the first. */
export async function fetchRaw(raw: string, options: FetchOptions = {}): Promise<RawPage> {
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  let url = checkUrl(raw, options.allowPrivate);
  for (let hop = 0; ; hop++) {
    let res: IncomingMessage;
    try {
      ({ res } = await once(url, options, signal));
    } catch (err) {
      throw explain(err, url, options.signal, timeoutMs);
    }
    const status = res.statusCode ?? 0;
    const location = res.headers.location;
    if (status >= 300 && status < 400 && location) {
      res.resume();
      if (hop >= MAX_REDIRECTS) throw new FetchError(`${raw} redirected more than ${MAX_REDIRECTS} times.`);
      url = checkUrl(new URL(location, url).href, options.allowPrivate);
      continue;
    }
    try {
      const { body, cut } = await readBody(res, options.maxBytes ?? MAX_BYTES, signal);
      return {
        url: url.href,
        status,
        statusText: res.statusMessage ?? "",
        contentType: String(res.headers["content-type"] ?? ""),
        body,
        cut,
        challenge: res.headers["cf-mitigated"] === "challenge",
      };
    } catch (err) {
      throw explain(err, url, options.signal, timeoutMs);
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Bytes to text

export type Kind = "html" | "text" | "binary";

export function kindOf(contentType: string, body: Buffer): Kind {
  const type = contentType.split(";")[0].trim().toLowerCase();
  if (type === "text/html" || type === "application/xhtml+xml") return "html";
  if (type.startsWith("text/") || /json|xml|javascript|yaml|toml|markdown/.test(type)) return "text";
  if (type && type !== "application/octet-stream") return "binary";
  // No useful type: a NUL byte means binary, and anything that opens like HTML is HTML.
  const head = body.subarray(0, 1024);
  if (head.includes(0)) return "binary";
  return /^\s*(<!doctype html|<html|<head|<body)/i.test(head.toString("latin1")) ? "html" : "text";
}

/** Decodes with the charset the server or the page names; UTF-8 when neither does or it's unknown. */
export function decode(body: Buffer, contentType: string): string {
  let charset = contentType.match(/charset\s*=\s*["']?([\w.:-]+)/i)?.[1];
  if (!charset) {
    const head = body.subarray(0, 2048).toString("latin1");
    charset = head.match(/<meta[^>]+charset\s*=\s*["']?([\w.:-]+)/i)?.[1];
  }
  try {
    return new TextDecoder(charset ?? "utf-8").decode(body);
  } catch {
    return new TextDecoder("utf-8").decode(body);
  }
}

// ---------------------------------------------------------------------------------------------
// HTML to Markdown

const NAMED: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", copy: "©", reg: "®", trade: "™",
  hellip: "…", mdash: "—", ndash: "–", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", bull: "•",
  middot: "·", times: "×", divide: "÷", laquo: "«", raquo: "»", larr: "←", rarr: "→", uarr: "↑",
  darr: "↓", deg: "°", plusmn: "±", para: "¶", sect: "§", euro: "€", pound: "£", yen: "¥", cent: "¢",
  check: "✓", zwj: "", zwnj: "", shy: "",
};

export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
    if (name[0] === "#") {
      const code = name[1] === "x" || name[1] === "X" ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    }
    return NAMED[name.toLowerCase()] ?? whole;
  });
}

/** The end of a tag name, so `<nav` doesn't also match `<nav-bar>`. */
const END = String.raw`(?=[\s/>])`;
/** Elements whose content is never page text, removed whole before reading. They don't nest. */
const RAW = ["script", "style", "noscript", "template", "title", "textarea", "svg", "iframe", "object", "canvas"];
/**
 * Elements a reader skips, with everything inside. Navigation and footers are most of a docs page's
 * noise. These can nest, so they are skipped while reading, counting depth. Not <form>: some sites
 * (ASP.NET WebForms) wrap the whole page in one.
 */
const SKIPPED = new Set(["head", "nav", "footer", "aside", "button", "select", "dialog"]);
/** The same, marked by role instead: site header, sidebar, footer, search box. */
const SKIPPED_ROLES = /^(?:navigation|banner|contentinfo|complementary|search)$/i;
/** Elements that never have a closing tag, so they can't start a skip that waits for one. */
const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr", "param"]);
const BLOCK_2 = new Set(["p", "blockquote", "figure", "details", "dl", "table", "address"]);
const BLOCK_1 = new Set(["div", "section", "article", "main", "header", "dt", "dd", "summary", "figcaption", "tbody", "thead"]);

function attr(attrs: string, name: string): string | undefined {
  const match = attrs.match(new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i"));
  return match ? decodeEntities(match[1] ?? match[2] ?? match[3] ?? "") : undefined;
}

/** Hidden from people, so not worth the model's tokens either. */
function hidden(attrs: string): boolean {
  return /(?:^|\s)hidden(?=\s|=|\/|$)/i.test(attrs) || attr(attrs, "aria-hidden") === "true" || SKIPPED_ROLES.test(attr(attrs, "role") ?? "");
}

/** What is inside <body>, also when the page leaves out </body> (HTML allows it). */
function bodyOf(html: string): string {
  const open = html.match(new RegExp(`<body${END}[^>]*>`, "i"));
  if (!open || open.index === undefined) return html;
  const rest = html.slice(open.index + open[0].length);
  const close = rest.toLowerCase().lastIndexOf("</body");
  return close >= 0 ? rest.slice(0, close) : rest;
}

/** The part of the page worth reading: <main>, a single <article>, or the body. */
function contentRegion(html: string): string {
  const main = html.match(new RegExp(`<main${END}[^>]*>([\\s\\S]*)<\\/main\\s*>`, "i"));
  if (main) return main[1];
  if (html.match(new RegExp(`<article${END}`, "gi"))?.length === 1) {
    const article = html.match(new RegExp(`<article${END}[^>]*>([\\s\\S]*)<\\/article\\s*>`, "i"));
    if (article) return article[1];
  }
  return bodyOf(html);
}

type List = { ordered: boolean; count: number };

/**
 * Markdown is written into `out`, which is moved into `done` once it grows: the checks below look at
 * the end of `out`, and on a multi-megabyte page they'd otherwise rescan everything every time.
 */
function convert(html: string, base: URL): string {
  const done: string[] = [];
  let out = "";
  let pre = 0;
  let fence = -1; // where a code block's language goes, right after its opening ```
  let freshPre = false;
  let cell = 0;
  let rowCells = 0;
  let headerRow = false;
  let skip: { name: string; depth: number } | null = null;
  const lists: List[] = [];
  const links: { href: string; start: number }[] = [];
  const atStart = () => out === "" && done.length === 0;

  /** Ends the current line and leaves `count` line breaks, or a space inside a table cell. */
  const breakLines = (count: number) => {
    // Right after a list marker, so `<li><p>text` stays on the marker's line.
    if (/(?:^|\n) *(?:-|\d+\.) $/.test(out.slice(-16))) return;
    if (cell > 0) {
      if (!out.endsWith(" ")) out += " ";
      return;
    }
    // Inside a list, paragraphs don't get blank lines between them: the list stays tight.
    if (lists.length > 0) count = Math.min(count, 1);
    out = out.replace(/[ \t]+$/, "");
    if (atStart()) return;
    const tail = out.slice(-count);
    const have = tail.length - tail.replace(/\n+$/, "").length;
    if (have < count) out += "\n".repeat(count - have);
  };

  const text = (raw: string) => {
    if (raw === "") return;
    const decoded = decodeEntities(raw);
    if (pre > 0) {
      // Like a browser, ignore the line break that directly follows <pre>.
      out += freshPre ? decoded.replace(/^\r?\n/, "") : decoded;
      freshPre = false;
      return;
    }
    let collapsed = decoded.replace(/\s+/g, " ");
    if (atStart() || out.endsWith("\n") || out.endsWith(" ") || out.endsWith("[")) collapsed = collapsed.replace(/^ /, "");
    out += collapsed;
  };

  const TAG = /<(\/?)([a-zA-Z][\w-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
  let last = 0;
  for (let match = TAG.exec(html); match; match = TAG.exec(html)) {
    if (!skip) text(html.slice(last, match.index));
    last = TAG.lastIndex;
    const closing = match[1] === "/";
    const name = match[2].toLowerCase();
    const attrs = match[3];
    const selfClosing = attrs.trimEnd().endsWith("/") || VOID.has(name);

    if (skip) {
      if (name === skip.name && !selfClosing) skip.depth += closing ? -1 : 1;
      // A <head> left open ends where the body starts.
      if (skip.depth === 0 || (skip.name === "head" && name === "body")) skip = null;
      continue;
    }
    if (!closing && !selfClosing && (SKIPPED.has(name) || hidden(attrs))) {
      skip = { name, depth: 1 };
      continue;
    }
    if (out.length > 8192 && links.length === 0) {
      done.push(out.slice(0, -256));
      out = out.slice(-256);
      fence = -1;
    }

    if (pre > 0 && name !== "pre" && name !== "code" && name !== "br") continue; // highlighting spans
    if (/^h[1-6]$/.test(name)) {
      breakLines(2);
      if (!closing) out += `${"#".repeat(Number(name[1]))} `;
    } else if (name === "pre") {
      if (!closing) {
        breakLines(2);
        out += "```";
        fence = out.length;
        out += "\n";
        const lang = attr(attrs, "class")?.match(/(?:language|lang)-([\w+#-]+)/)?.[1];
        if (lang) out = out.slice(0, fence) + lang + out.slice(fence);
        pre++;
        freshPre = true;
      } else if (pre > 0) {
        pre--;
        if (!out.endsWith("\n")) out += "\n";
        out += "```";
        breakLines(2);
      }
    } else if (name === "code") {
      if (pre > 0) {
        // The language usually sits on the <code> inside <pre>, once the fence has none yet.
        const lang = !closing ? attr(attrs, "class")?.match(/(?:language|lang)-([\w+#-]+)/)?.[1] : undefined;
        if (lang && fence >= 0 && out.length === fence + 1) out = out.slice(0, fence) + lang + out.slice(fence);
      } else {
        out += "`";
      }
    } else if (name === "br") {
      out += pre === 0 && cell > 0 ? " " : "\n";
    } else if (name === "hr") {
      breakLines(2);
      out += "---";
      breakLines(2);
    } else if (name === "ul" || name === "ol") {
      if (!closing) {
        breakLines(lists.length === 0 ? 2 : 1);
        lists.push({ ordered: name === "ol", count: 0 });
      } else {
        lists.pop();
        breakLines(lists.length === 0 ? 2 : 1);
      }
    } else if (name === "li") {
      breakLines(1);
      if (!closing) {
        const list = lists[lists.length - 1] ?? { ordered: false, count: 0 };
        list.count++;
        out += `${"  ".repeat(Math.max(0, lists.length - 1))}${list.ordered ? `${list.count}.` : "-"} `;
      }
    } else if (name === "a") {
      if (!closing) {
        const href = attr(attrs, "href");
        let resolved: string | undefined;
        try {
          resolved = href && !href.startsWith("#") && !/^javascript:/i.test(href) ? new URL(href, base).href : undefined;
        } catch {
          resolved = undefined;
        }
        if (resolved) {
          links.push({ href: resolved, start: out.length });
          out += "[";
        }
      } else {
        const link = links.pop();
        if (link) {
          const inner = out.slice(link.start + 1).trim();
          out = out.slice(0, link.start) + (inner ? `[${inner}](${link.href})` : "");
        }
      }
    } else if (name === "tr") {
      if (!closing) {
        cell = 0;
        breakLines(1);
        out += "|";
        rowCells = 0;
        headerRow = false;
      } else if (headerRow) {
        out += `\n|${" --- |".repeat(rowCells)}`;
      }
    } else if (name === "td" || name === "th") {
      if (!closing) {
        cell++;
        rowCells++;
        if (name === "th") headerRow = true;
        out += " ";
      } else {
        cell = Math.max(0, cell - 1);
        out = `${out.trimEnd()} |`;
      }
    } else if (name === "table") {
      cell = 0;
      breakLines(2);
    } else if (BLOCK_2.has(name)) {
      breakLines(2);
    } else if (BLOCK_1.has(name)) {
      breakLines(1);
    }
  }
  if (!skip) text(html.slice(last));
  done.push(out);
  return done
    .join("")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** The page's title and its readable content as Markdown. */
export function htmlToMarkdown(html: string, pageUrl: string): { title: string; markdown: string } {
  // Comments, then <!doctype> and <?xml ?>: none of it is text.
  let doc = html.replace(/<!--[\s\S]*?-->/g, "").replace(/<![^>]*>|<\?[^>]*>/g, "");
  const title = decodeEntities(doc.match(new RegExp(`<title${END}[^>]*>([\\s\\S]*?)<\\/title\\s*>`, "i"))?.[1] ?? "").replace(/\s+/g, " ").trim();
  let base: URL;
  try {
    base = new URL(attr(doc.match(new RegExp(`<base${END}([^>]*)>`, "i"))?.[1] ?? "", "href") ?? pageUrl, pageUrl);
  } catch {
    base = new URL(pageUrl);
  }
  for (const tag of RAW) doc = doc.replace(new RegExp(`<${tag}${END}[\\s\\S]*?<\\/${tag}\\s*>`, "gi"), " ");
  const region = convert(contentRegion(doc), base);
  if (region.length >= 200) return { title, markdown: region };
  // A nearly empty <main> (an app that fills it in with script) says less than the whole body.
  const body = convert(bodyOf(doc), base);
  return { title, markdown: body.length > region.length ? body : region };
}

// ---------------------------------------------------------------------------------------------
// Pages and parts

export type Page = { url: string; status: number; title: string; text: string; cut: boolean };

/** Fetches a URL and returns it as text, or throws a FetchError that says what went wrong. */
export async function loadPage(raw: string, options: FetchOptions = {}): Promise<Page> {
  const page = await fetchRaw(raw, options);
  const kind = kindOf(page.contentType, page.body);
  if (page.challenge) {
    // Getting past these isn't ours to try. Docs usually live in a repository too, which isn't behind one.
    throw new FetchError(
      `${page.url} answered with a bot check instead of the page, so it can't be read here. ` +
        "If it is documentation, look for its source on GitHub (raw.githubusercontent.com serves the files as text).",
    );
  }
  if (page.status >= 400) {
    const detail = kind === "binary" ? "" : `\n\n${htmlOrText(page, kind).text.slice(0, 1500)}`;
    throw new FetchError(`${page.url} answered HTTP ${page.status} ${page.statusText}.${detail}`.trim());
  }
  if (kind === "binary") {
    const type = page.contentType.split(";")[0] || "binary data";
    throw new FetchError(`${page.url} is ${type}, not a text page. web_fetch reads HTML and text only.`);
  }
  return { url: page.url, status: page.status, cut: page.cut, ...htmlOrText(page, kind) };
}

function htmlOrText(page: RawPage, kind: Kind): { title: string; text: string } {
  const decoded = decode(page.body, page.contentType);
  if (kind !== "html") return { title: "", text: decoded.replace(/\r\n/g, "\n").trim() };
  const { title, markdown } = htmlToMarkdown(decoded, page.url);
  return { title, text: markdown };
}

export type Part = { text: string; start: number; end: number; total: number };

/** `limit` characters from `offset`, ending at a line break when there is one near the end. */
export function partOf(text: string, offset: number, limit: number): Part {
  const total = text.length;
  const start = Math.min(Math.max(0, Math.floor(offset)), total);
  let end = Math.min(total, start + Math.max(1, limit));
  if (end < total) {
    const lineEnd = text.lastIndexOf("\n", end);
    if (lineEnd > start + limit * 0.8) end = lineEnd + 1;
  }
  return { text: text.slice(start, end), start, end, total };
}

/** What the model reads: where the text came from, the part, and how to get the rest. */
export function formatPart(page: Page, part: Part, requested: string): string {
  const lines = [`URL: ${page.url}`];
  if (page.title) lines.push(`Title: ${page.title}`);
  const whole = part.start === 0 && part.end === part.total;
  if (!whole) lines.push(`Characters ${part.start}-${part.end} of ${part.total}.`);
  lines.push("", part.text || "(The page has no readable text. It may be built by JavaScript in the browser.)");
  if (part.end < part.total) lines.push("", `[More below: call web_fetch with url "${requested}" and offset ${part.end} to read on.]`);
  if (page.cut) lines.push("", `[The page is larger than ${MAX_BYTES / 1024 / 1024} MB. Only the start was read.]`);
  return lines.join("\n");
}
