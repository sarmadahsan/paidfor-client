/**
 * The seller's own payout proof (x402-foundation/x402#4524): a `_x402-payto` DNS TXT record on the seller's domain,
 * `v=x402payto1; a=<address>[; d=<date>; s=<signature>]`, one record per address. A record on example.com covers
 * example.com and every subdomain. Whoever controls the domain's DNS publishes it, so a payTo swapped on a compromised
 * server or proxy does not appear in it, and a wallet the seller rotated to does.
 *
 * Advisory, like the index: this never throws. Outcomes use the extension's names:
 *   verified   the address is in the seller's proof
 *   mismatch   the seller publishes a proof and the address is not in it
 *   malformed  an x402payto1 record exists but can't be used; decide as if absent
 *   absent     no proof (shared hosting, an IP, or none published): says nothing about the seller
 *   unchecked  DNS could not be read in time; decide on other evidence
 * The optional wallet signature (`s=`) is not checked here: it never changes the outcome (the binding comes from
 * whoever controls DNS), so the result only says whether the matching record carries one.
 */

export type PayoutProofOutcome = "verified" | "mismatch" | "malformed" | "absent" | "unchecked";

export interface PayoutProofCheck {
  outcome: PayoutProofOutcome;
  /** The DNS names asked, `_x402-payto.` + the host and each parent below the registrable suffix. */
  names: string[];
  /** Every address the proof lists, lowercase (verified and mismatch). */
  proven?: string[];
  /** verified: whether the matching record carries a wallet signature (`s=`), which this client does not check. */
  signed?: boolean;
  /** unchecked: why. */
  note?: string;
  /**
   * The verifier's mode (x402-foundation/x402#4524, 6.2): this client keeps no record of the addresses a seller's proof
   * listed before, so it can't apply the hold on newly listed addresses and reports "none". A monitor that keeps that
   * history can.
   */
  history: "none";
}

export interface PayoutProofOptions {
  /** DNS-over-HTTPS JSON endpoint (Cloudflare and Google style `?name=&type=TXT`). Default Cloudflare. */
  dohUrl?: string;
  /** Lookup timeout per name. Default 2000 ms. */
  timeoutMs?: number;
  /** Used for the DNS-over-HTTPS requests. Default globalThis.fetch. */
  fetchImpl?: typeof globalThis.fetch;
  /**
   * Resolve TXT records yourself instead of DNS-over-HTTPS, e.g. with node:dns/promises: return each record's strings
   * joined, `[]` for a name with no TXT records, and throw when the name could not be read.
   */
  resolveTxt?: (name: string) => Promise<string[]>;
}

export const DEFAULT_DOH = "https://cloudflare-dns.com/dns-query";
/** A proof set is kept for min(record TTL, 24h), at least a minute. */
const MAX_SECONDS = 86_400;
const MIN_SECONDS = 60;
/** An address missing from a cached set is looked up again live, at most once a minute per host. */
const RECHECK_SECONDS = 60;

/**
 * Hosting platforms where unrelated customers share one parent domain: a record there says nothing about a customer's
 * subdomain (the extension's section 3.1). Same list as the reference verifier in x402-trust-guard.
 */
const SHARED_SUFFIXES = [
  "workers.dev", "pages.dev", "onrender.com", "vercel.app", "netlify.app", "fly.dev", "up.railway.app", "railway.app",
  "herokuapp.com", "github.io", "hf.space", "sslip.io", "nip.io", "run.app", "appspot.com", "amazonaws.com",
  "cloudfront.net", "azurewebsites.net", "duckdns.org", "ngrok.app", "ngrok-free.app", "replit.app", "repl.co",
  "deno.dev", "supabase.co", "firebaseapp.com", "web.app", "elestio.app", "base44.app",
];
const TWO_PART = ["co.uk", "org.uk", "com.au", "net.au", "co.jp", "com.br", "co.nz", "co.in", "com.mx"];
/**
 * Second-level labels country registries sell names under (example.co.za, example.com.tr). Without a public-suffix list,
 * a two-label name made of one of these and a two-letter country code is taken as a suffix and not asked.
 */
const REGISTRY_SLD = ["co", "com", "net", "org", "gov", "edu", "ac", "or", "ne", "go", "gob", "gv", "nic", "ltd", "plc"];
const isSuffix = (name: string): boolean => {
  if (TWO_PART.includes(name)) return true;
  const [sld, tld, ...rest] = name.split(".");
  return rest.length === 0 && tld?.length === 2 && REGISTRY_SLD.includes(sld ?? "");
};
const ADDRESS_RE = /^(0x[0-9a-fA-F]{40}|[1-9A-HJ-NP-Za-km-z]{32,44})$/;
const norm = (a: string): string => (a.startsWith("0x") || a.startsWith("0X") ? a.toLowerCase() : a);

/** The host and its parents a proof could sit on; empty for IPs, localhost and shared hosting. */
export function proofNames(host: string): string[] {
  const h = host.trim().toLowerCase().replace(/\.$/, "");
  if (!h.includes(".") || /^[0-9.]+$/.test(h) || h.includes(":") || h.startsWith("[")) return [];
  if (SHARED_SUFFIXES.some((s) => h === s || h.endsWith(`.${s}`))) return [];
  const labels = h.split(".");
  const out: string[] = [];
  for (let i = 0; i < labels.length - 1; i++) {
    const name = labels.slice(i).join(".");
    if (isSuffix(name)) break;
    out.push(name);
  }
  return out;
}

type ParsedRecord = { address: string; signed: boolean } | { malformed: true } | null;

/** One TXT record: an address, `{ malformed: true }` for an x402payto1 record that can't be used, or null (other TXT). */
export function parseProofRecord(text: string): ParsedRecord {
  const f: Record<string, string> = {};
  for (const part of text.split(";")) {
    const i = part.indexOf("=");
    if (i > 0) f[part.slice(0, i).trim().toLowerCase()] = part.slice(i + 1).trim();
  }
  if (f.v !== "x402payto1") return null;
  if (!f.a || !ADDRESS_RE.test(f.a)) return { malformed: true };
  return { address: f.a, signed: Boolean(f.s) };
}

/** One DNS-over-HTTPS TXT answer's `data`: the record's character strings, joined (signatures exceed 255 bytes). */
function joinTxt(data: string): string {
  const parts = [...data.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => (m[1] ?? "").replace(/\\(.)/g, "$1"));
  return parts.length ? parts.join("") : data;
}

interface Entry {
  proofs: Map<string, { signed: boolean }>;
  malformed: boolean;
  fetchedAt: number;
  until: number;
}

/** Per-client cache of sellers' DNS payout proofs. */
export class PayoutProofs {
  private readonly entries = new Map<string, Entry>();
  private readonly dohUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly resolveTxt?: (name: string) => Promise<string[]>;
  private readonly now: () => number;

  constructor(o: PayoutProofOptions & { now?: () => number } = {}) {
    this.dohUrl = o.dohUrl ?? DEFAULT_DOH;
    this.timeoutMs = o.timeoutMs ?? 2000;
    const f = o.fetchImpl ?? globalThis.fetch;
    this.fetchImpl = (...args) => f(...args);
    if (o.resolveTxt) this.resolveTxt = o.resolveTxt;
    this.now = o.now ?? Date.now;
  }

  private async query(name: string): Promise<{ texts: string[]; ttl: number }> {
    const owner = `_x402-payto.${name}`;
    if (this.resolveTxt) return { texts: await this.resolveTxt(owner), ttl: MAX_SECONDS };
    const res = await this.fetchImpl(`${this.dohUrl}?name=${encodeURIComponent(owner)}&type=TXT`, {
      headers: { accept: "application/dns-json" },
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) {
      res.body?.cancel().catch(() => undefined);
      throw new Error(`DNS-over-HTTPS returned HTTP ${res.status}`);
    }
    const j = (await res.json()) as { Status?: number; Answer?: { type: number; data: string; TTL?: number }[]; Authority?: { TTL?: number }[] };
    if (j.Status !== 0 && j.Status !== 3) throw new Error(`DNS lookup failed (status ${j.Status})`);
    const answers = j.Answer ?? [];
    // NXDOMAIN reached through a CNAME: the seller set up a delegation that points nowhere. Unchecked, not absent.
    if (j.Status === 3 && answers.some((a) => a.type === 5)) throw new Error("the _x402-payto CNAME points at a name that doesn't exist");
    const ttls = [...answers, ...(j.Authority ?? [])].map((a) => a.TTL).filter((t): t is number => typeof t === "number");
    return { texts: answers.filter((a) => a.type === 16).map((a) => joinTxt(String(a.data))), ttl: Math.min(MAX_SECONDS, ...ttls) };
  }

  private async load(host: string): Promise<Entry> {
    const proofs = new Map<string, { signed: boolean }>();
    let malformed = false;
    let ttl = MAX_SECONDS;
    for (const name of proofNames(host)) {
      const r = await this.query(name);
      ttl = Math.min(ttl, r.ttl);
      for (const text of r.texts) {
        const p = parseProofRecord(text);
        if (!p) continue;
        if ("malformed" in p) {
          malformed = true;
          continue;
        }
        const key = norm(p.address);
        proofs.set(key, { signed: p.signed || Boolean(proofs.get(key)?.signed) });
      }
    }
    const now = this.now();
    const entry: Entry = { proofs, malformed, fetchedAt: now, until: now + Math.max(MIN_SECONDS, Math.min(ttl, MAX_SECONDS)) * 1000 };
    this.entries.set(host.toLowerCase(), entry);
    return entry;
  }

  /** Is payTo in the payout proof the seller at `host` publishes? Never throws. */
  async check(host: string, payTo: string): Promise<PayoutProofCheck> {
    const names = proofNames(host).map((n) => `_x402-payto.${n}`);
    if (!names.length || !payTo) return { outcome: "absent", names, history: "none" };
    const want = norm(payTo);
    const result = (e: Entry): PayoutProofCheck => {
      if (!e.proofs.size) return { outcome: e.malformed ? "malformed" : "absent", names, history: "none" };
      const hit = e.proofs.get(want);
      if (hit) return { outcome: "verified", names, proven: [...e.proofs.keys()], signed: hit.signed, history: "none" };
      return { outcome: "mismatch", names, proven: [...e.proofs.keys()], history: "none" };
    };
    try {
      let entry = this.entries.get(host.toLowerCase());
      let fresh = false;
      if (!entry || this.now() >= entry.until) {
        entry = await this.load(host);
        fresh = true;
      }
      // An address missing from a cached set gets one live look before anything is decided: a seller that just
      // added it to DNS (a rotation done in the published order) passes, and a swap on the server still doesn't.
      if (!fresh && entry.proofs.size && !entry.proofs.has(want) && this.now() - entry.fetchedAt >= RECHECK_SECONDS * 1000) {
        entry = await this.load(host);
      }
      return result(entry);
    } catch (e) {
      const name = (e as { name?: string })?.name;
      const note = name === "TimeoutError" || name === "AbortError" ? `timeout after ${this.timeoutMs}ms` : `error: ${e instanceof Error ? e.message : String(e)}`;
      return { outcome: "unchecked", names, note, history: "none" };
    }
  }
}
