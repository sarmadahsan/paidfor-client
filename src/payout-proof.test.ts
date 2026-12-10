import { describe, expect, it } from "vitest";
import { PayoutProofs, parseProofRecord, proofNames } from "./payout-proof.js";

const A = `0x${"a".repeat(40)}`;
const B = `0x${"b".repeat(40)}`;

/** A DNS-over-HTTPS JSON endpoint answering from a table of owner name -> TXT records. */
function doh(table: Record<string, string[]>, calls: string[] = [], ttl = 300) {
  return (async (input: string | URL | Request) => {
    const name = new URL(String(input)).searchParams.get("name") ?? "";
    calls.push(name);
    const recs = table[name];
    const body = recs ? { Status: 0, Answer: recs.map((r) => ({ type: 16, TTL: ttl, data: `"${r}"` })) } : { Status: 3, Authority: [{ TTL: 900 }] };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/dns-json" } });
  }) as typeof globalThis.fetch;
}

describe("proofNames", () => {
  it("is the host and each parent below the registrable suffix", () => {
    expect(proofNames("api.seller.example.com")).toEqual(["api.seller.example.com", "seller.example.com", "example.com"]);
    expect(proofNames("shop.example.co.uk")).toEqual(["shop.example.co.uk", "example.co.uk"]);
    expect(proofNames("shop.example.co.za")).toEqual(["shop.example.co.za", "example.co.za"]);
    expect(proofNames("api.example.com.tr")).toEqual(["api.example.com.tr", "example.com.tr"]);
    expect(proofNames("example.io")).toEqual(["example.io"]);
  });
  it("is empty for IPs, localhost and shared hosting, where a parent record proves nothing about a customer", () => {
    expect(proofNames("127.0.0.1")).toEqual([]);
    expect(proofNames("localhost")).toEqual([]);
    expect(proofNames("my-app.vercel.app")).toEqual([]);
    expect(proofNames("x.workers.dev")).toEqual([]);
  });
});

describe("parseProofRecord", () => {
  it("reads v=x402payto1 records and leaves other TXT alone", () => {
    expect(parseProofRecord(`v=x402payto1; a=${A}`)).toEqual({ address: A, signed: false });
    expect(parseProofRecord(`V=x402payto1;A=${A};d=2026-11-04;s=0xabc`)).toEqual({ address: A, signed: true });
    expect(parseProofRecord("v=spf1 -all")).toBeNull();
    expect(parseProofRecord("v=x402payto1; a=not-an-address")).toEqual({ malformed: true });
  });
});

describe("PayoutProofs.check", () => {
  it("verified when the proof lists the address (any case), mismatch when it lists others", async () => {
    const p = new PayoutProofs({ fetchImpl: doh({ "_x402-payto.example.com": [`v=x402payto1; a=${A.toUpperCase().replace("0X", "0x")}`] }) });
    expect(await p.check("api.example.com", A)).toMatchObject({ outcome: "verified", proven: [A], signed: false });
    expect(await p.check("api.example.com", B)).toMatchObject({ outcome: "mismatch", proven: [A] });
  });

  it("a record on a parent domain covers the subdomain, and records on several names add up", async () => {
    const p = new PayoutProofs({ fetchImpl: doh({ "_x402-payto.example.com": [`v=x402payto1; a=${A}`], "_x402-payto.api.example.com": [`v=x402payto1; a=${B}`] }) });
    const r = await p.check("api.example.com", B);
    expect(r.outcome).toBe("verified");
    expect(r.proven?.sort()).toEqual([A, B]);
    expect(r.names).toEqual(["_x402-payto.api.example.com", "_x402-payto.example.com"]);
  });

  it("absent with no proof, and for hosts a proof can't cover; malformed when the only record is unusable", async () => {
    const calls: string[] = [];
    const p = new PayoutProofs({ fetchImpl: doh({ "_x402-payto.bad.example": ["v=x402payto1; a=nope"] }, calls) });
    expect((await p.check("none.example", A)).outcome).toBe("absent");
    expect((await p.check("127.0.0.1", A)).outcome).toBe("absent");
    expect((await p.check("x.vercel.app", A)).outcome).toBe("absent");
    expect((await p.check("bad.example", A)).outcome).toBe("malformed");
    expect(calls).not.toContain("_x402-payto.vercel.app");
  });

  it("unchecked, never mismatch, when DNS can't be read; never throws", async () => {
    const failing = (async () => new Response("no", { status: 502 })) as typeof globalThis.fetch;
    expect(await new PayoutProofs({ fetchImpl: failing }).check("api.example.com", A)).toMatchObject({ outcome: "unchecked", note: expect.stringContaining("502") });
    const throwing = (async () => {
      throw new Error("offline");
    }) as typeof globalThis.fetch;
    expect(await new PayoutProofs({ fetchImpl: throwing }).check("api.example.com", A)).toMatchObject({ outcome: "unchecked", note: "error: offline" });
    const cnameToNowhere = (async () => new Response(JSON.stringify({ Status: 3, Answer: [{ type: 5, TTL: 60, data: "gone.example." }] }))) as typeof globalThis.fetch;
    expect((await new PayoutProofs({ fetchImpl: cnameToNowhere }).check("api.example.com", A)).outcome).toBe("unchecked");
  });

  it("caches by TTL, and looks again live (at most once a minute) for an address missing from the cached set", async () => {
    const calls: string[] = [];
    const table: Record<string, string[]> = { "_x402-payto.example.com": [`v=x402payto1; a=${A}`] };
    let now = 1_000_000;
    const p = new PayoutProofs({ fetchImpl: doh(table, calls, 3600), now: () => now });
    await p.check("example.com", A);
    await p.check("example.com", A);
    expect(calls).toHaveLength(1); // cached
    // The seller adds B (a rotation done in the published order): a minute later B passes on a live look.
    table["_x402-payto.example.com"] = [`v=x402payto1; a=${A}`, `v=x402payto1; a=${B}`];
    expect((await p.check("example.com", B)).outcome).toBe("mismatch"); // inside the minute: no new lookup
    expect(calls).toHaveLength(1);
    now += 61_000;
    expect((await p.check("example.com", B)).outcome).toBe("verified");
    expect(calls).toHaveLength(2);
  });

  it("can use another resolver instead of DNS-over-HTTPS", async () => {
    const p = new PayoutProofs({ resolveTxt: async (name) => (name === "_x402-payto.example.com" ? [`v=x402payto1; a=${A}`] : []) });
    expect((await p.check("api.example.com", A)).outcome).toBe("verified");
  });
});
