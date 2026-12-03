// Reads a company's own website during sign-up and suggests its name, logo,
// a short description, and its LinkedIn and X accounts.
//
// Only what is actually on the site is returned. Social accounts come from links
// on the page; nothing is guessed from the company name. Every field is a
// suggestion the person confirms or changes on the next screen.
//
// The fetch is the risky part: a user-supplied URL fetched by our server.
// Guards: http/https on the default ports only, every resolved address must be
// public (checked at connect time, so a DNS change between check and connect
// can't slip through), at most 4 redirects each re-checked, 8 seconds overall,
// and the page body is cut at 1.5 MB.

import http from "http";
import https from "https";
import dns from "dns";
import net from "net";
import OpenAI from "openai";
import { parseSocialHandle } from "@shared/signup";

const MAX_BYTES = 1_500_000;
const MAX_LOGO_BYTES = 2_000_000;
const TIMEOUT_MS = 8000;
const MAX_REDIRECTS = 4;

export class EnrichError extends Error {
  constructor(public readonly code: "INVALID_URL" | "UNREACHABLE" | "NOT_HTML") {
    super(code);
    this.name = "EnrichError";
  }
}

export interface EnrichResult {
  website: string;
  name: string | null;
  description: string | null;
  logo: { buffer: Buffer; contentType: string; ext: string } | null;
  linkedin: string | null;
  x: string | null;
}

// ---------------------------------------------------------------------------
// Address checks

function isPrivateIPv4(ip: string): boolean {
  const p = ip.split(".").map(Number);
  if (p.length !== 4 || p.some((n) => Number.isNaN(n))) return true;
  const [a, b] = p;
  return (
    a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19))
  );
}

export function isPrivateAddress(ip: string): boolean {
  if (net.isIPv4(ip)) return isPrivateIPv4(ip);
  if (!net.isIPv6(ip)) return true;
  const v = ip.toLowerCase();
  if (v === "::" || v === "::1") return true;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(v);
  if (mapped) return isPrivateIPv4(mapped[1]);
  return /^(fc|fd|fe8|fe9|fea|feb|ff)/.test(v);
}

// dns.lookup wrapper used by http(s).request: refuses private addresses at the
// moment the socket connects.
const safeLookup: net.LookupFunction = (hostname, options, callback) => {
  dns.lookup(hostname, { ...(options as dns.LookupOptions), all: true }, (err, addresses) => {
    if (err) return (callback as any)(err);
    const list = addresses as dns.LookupAddress[];
    if (!list.length || list.some((a) => isPrivateAddress(a.address))) {
      return (callback as any)(Object.assign(new Error("Blocked address"), { code: "EBLOCKED" }));
    }
    if ((options as dns.LookupOptions)?.all) return (callback as any)(null, list);
    (callback as any)(null, list[0].address, list[0].family);
  });
};

/** A website as typed ("company.sa", "https://www.company.sa/ar") → a URL we may fetch, or null. */
export function normalizeWebsite(raw: unknown): URL | null {
  if (typeof raw !== "string") return null;
  let s = raw.trim();
  if (!s || s.length > 300) return null;
  if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
  let u: URL;
  try { u = new URL(s); } catch { return null; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  if (u.username || u.password) return null;
  if (u.port && u.port !== "80" && u.port !== "443") return null;
  const host = u.hostname.toLowerCase();
  if (!host.includes(".") || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return null;
  if (net.isIP(host.replace(/^\[|\]$/g, ""))) return null; // a bare IP is never a company website
  return u;
}

// ---------------------------------------------------------------------------
// Fetching

interface Fetched { url: URL; status: number; contentType: string; body: Buffer }

function getOnce(url: URL, maxBytes: number, deadline: number): Promise<Fetched & { location?: string }> {
  return new Promise((resolve, reject) => {
    const lib = url.protocol === "https:" ? https : http;
    const req = lib.request(url, {
      method: "GET",
      lookup: safeLookup,
      headers: {
        "user-agent": "Mozilla/5.0 (compatible; BidBot/1.0; +https://bidapp.sa)",
        accept: "text/html,application/xhtml+xml,image/*;q=0.8,*/*;q=0.5",
        "accept-language": "ar,en;q=0.8",
      },
      timeout: Math.max(500, deadline - Date.now()),
    }, (res) => {
      const status = res.statusCode || 0;
      if (status >= 300 && status < 400 && res.headers.location) {
        res.resume();
        return resolve({ url, status, contentType: "", body: Buffer.alloc(0), location: res.headers.location });
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (c: Buffer) => {
        size += c.length;
        if (size > maxBytes) { chunks.push(c.subarray(0, Math.max(0, maxBytes - (size - c.length)))); res.destroy(); return; }
        chunks.push(c);
      });
      const done = () => resolve({ url, status, contentType: String(res.headers["content-type"] || ""), body: Buffer.concat(chunks) });
      res.on("end", done);
      res.on("close", done);
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end();
  });
}

async function safeGet(start: URL, maxBytes: number, deadline: number): Promise<Fetched> {
  let url = start;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (Date.now() > deadline) throw new EnrichError("UNREACHABLE");
    const res = await getOnce(url, maxBytes, deadline);
    if (!res.location) return res;
    const next = normalizeWebsite(new URL(res.location, url).toString());
    if (!next) throw new EnrichError("UNREACHABLE");
    url = next;
  }
  throw new EnrichError("UNREACHABLE");
}

// ---------------------------------------------------------------------------
// Reading the page

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));
}

function attr(tag: string, name: string): string | null {
  const m = new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(tag);
  return m ? decodeEntities((m[2] ?? m[3] ?? m[4] ?? "").trim()) : null;
}

function metaContent(html: string, keys: string[]): string | null {
  for (const tag of html.match(/<meta\b[^>]*>/gi) || []) {
    const key = (attr(tag, "property") || attr(tag, "name") || "").toLowerCase();
    if (keys.includes(key)) {
      const c = attr(tag, "content");
      if (c) return c;
    }
  }
  return null;
}

function cleanTitle(title: string): string {
  // "Al Ufuq Contracting | Home" → "Al Ufuq Contracting"
  const first = title.split(/\s[|–—·:-]\s|\s\|\s?|\|/)[0].trim();
  return (first || title).slice(0, 120);
}

function pageText(html: string): string {
  return decodeEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " "),
  ).replace(/\s+/g, " ").trim().slice(0, 4000);
}

/** Pure: what a page's HTML says about the company. Exported for tests. */
export function readCompanyPage(html: string, pageUrl: URL) {
  const titleTag = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1];
  const siteName = metaContent(html, ["og:site_name", "application-name"]);
  const ogTitle = metaContent(html, ["og:title"]);
  const rawName = siteName || (titleTag ? decodeEntities(titleTag.trim()) : null) || ogTitle;
  const name = rawName ? cleanTitle(rawName) : null;
  const description = metaContent(html, ["og:description", "description", "twitter:description"]);

  // Logo candidates, best first: a touch icon (square, sharp), an icon of at
  // least 96px, the social share image, then small icons and the plain
  // favicon. A 16-32px favicon looks blank in the logo square, so it only
  // wins when nothing bigger exists.
  const icons: { href: string; size: number; touch: boolean }[] = [];
  for (const tag of html.match(/<link\b[^>]*>/gi) || []) {
    const rel = (attr(tag, "rel") || "").toLowerCase();
    const href = attr(tag, "href");
    if (!href || !/icon/.test(rel) || /\.svg(\?|$)/i.test(href)) continue;
    const size = Number((attr(tag, "sizes") || "").split("x")[0]) || 0;
    icons.push({ href, size, touch: rel.includes("apple-touch-icon") });
  }
  icons.sort((a, b) => Number(b.touch) - Number(a.touch) || b.size - a.size);
  const big = icons.filter((i) => i.touch || i.size >= 96);
  const small = icons.filter((i) => !(i.touch || i.size >= 96));
  const logoCandidates = [
    ...big.map((i) => i.href),
    metaContent(html, ["og:image", "twitter:image"]),
    ...small.map((i) => i.href),
    "/favicon.ico",
  ].filter((h): h is string => !!h).map((h) => { try { return new URL(h, pageUrl).toString(); } catch { return null; } })
    .filter((h): h is string => !!h);

  // Social accounts: only links that are on the page.
  let linkedin: string | null = null;
  let x: string | null = null;
  for (const m of html.matchAll(/href\s*=\s*["']([^"']+)["']/gi)) {
    const href = decodeEntities(m[1]);
    if (!linkedin && /linkedin\.com\/(company|showcase)\//i.test(href)) linkedin = parseSocialHandle("linkedin", href);
    if (!x && /(^|\/\/|\.)(x|twitter)\.com\//i.test(href)) x = parseSocialHandle("x", href);
    if (linkedin && x) break;
  }

  return { name, description: description ? description.slice(0, 600) : null, logoCandidates: Array.from(new Set(logoCandidates)), linkedin, x, text: pageText(html) };
}

// ---------------------------------------------------------------------------
// AI description

const AI_MODEL = process.env.SIGNUP_OPENAI_MODEL || "gpt-4.1-mini";

/**
 * A short company description in the given language, or null when AI is not
 * available. Never invents facts: it may only use the source text it is given.
 */
export async function writeDescription(input: {
  name: string;
  source?: string | null;
  current?: string | null;
  language: "ar" | "en";
}): Promise<string | null> {
  if (!process.env.OPENAI_API_KEY) return null;
  const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY, timeout: 10_000, maxRetries: 0 });
  const lang = input.language === "ar" ? "Arabic (Modern Standard, plain, professional)" : "English";
  const facts = [
    input.source ? `Text from the company's website:\n${input.source.slice(0, 3500)}` : null,
    input.current ? `Their current description:\n${input.current.slice(0, 800)}` : null,
  ].filter(Boolean).join("\n\n");
  try {
    const res = await openai.chat.completions.create({
      model: AI_MODEL,
      temperature: 0.4,
      max_tokens: 200,
      messages: [
        {
          role: "system",
          content:
            `You write the short "about" line for a company's profile on Bid, a Saudi tendering platform. ` +
            `Write in ${lang}. One or two sentences, at most 220 characters. Say what the company does. ` +
            `Use ONLY facts in the material given. Never invent years, numbers, cities, clients or certifications. ` +
            `If the material says little, write a short, general line about the company's field based on its name. ` +
            `No marketing superlatives, no emojis, no quotes, no "·" or "…". Reply with the description only.`,
        },
        { role: "user", content: `Company name: ${input.name}\n\n${facts || "(no other material)"}` },
      ],
    });
    const out = res.choices[0]?.message?.content?.trim().replace(/^["'«]|["'»]$/g, "");
    return out ? out.slice(0, 300) : null;
  } catch (err) {
    console.error("[enrich] description failed:", (err as Error).message);
    return null;
  }
}

// ---------------------------------------------------------------------------

const LOGO_TYPES: Record<string, string> = {
  "image/png": "png", "image/jpeg": "jpg", "image/jpg": "jpg", "image/webp": "webp", "image/gif": "gif",
  "image/x-icon": "ico", "image/vnd.microsoft.icon": "ico", "image/svg+xml": "svg",
};

async function fetchLogo(candidates: string[], deadline: number): Promise<EnrichResult["logo"]> {
  for (const c of candidates.slice(0, 4)) {
    const u = normalizeWebsite(c);
    if (!u || Date.now() > deadline) continue;
    try {
      const res = await safeGet(u, MAX_LOGO_BYTES, deadline);
      const type = res.contentType.split(";")[0].trim().toLowerCase();
      const ext = LOGO_TYPES[type];
      // SVG can carry script; only raster images are stored.
      if (res.status === 200 && ext && ext !== "svg" && res.body.length > 200) {
        return { buffer: res.body, contentType: type, ext };
      }
    } catch { /* try the next candidate */ }
  }
  return null;
}

/** Reads the website. Throws EnrichError when it can't be read at all. */
export async function enrichFromWebsite(raw: unknown, language: "ar" | "en"): Promise<EnrichResult> {
  const url = normalizeWebsite(raw);
  if (!url) throw new EnrichError("INVALID_URL");
  const deadline = Date.now() + TIMEOUT_MS;

  let page: Fetched;
  try {
    page = await safeGet(url, MAX_BYTES, deadline);
  } catch (err) {
    if (err instanceof EnrichError) throw err;
    throw new EnrichError("UNREACHABLE");
  }
  if (page.status >= 400 || page.status === 0) throw new EnrichError("UNREACHABLE");
  if (!/html|xml/i.test(page.contentType)) throw new EnrichError("NOT_HTML");

  const html = page.body.toString("utf8");
  const read = readCompanyPage(html, page.url);
  const [logo, aiDescription] = await Promise.all([
    fetchLogo(read.logoCandidates, deadline + 3000),
    read.name ? writeDescription({ name: read.name, source: [read.description, read.text].filter(Boolean).join("\n"), language }) : Promise.resolve(null),
  ]);

  return {
    website: `${page.url.protocol}//${page.url.host}`,
    name: read.name,
    description: aiDescription || read.description,
    logo,
    linkedin: read.linkedin,
    x: read.x,
  };
}
