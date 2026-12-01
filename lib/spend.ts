// Model Studio spend meter and daily render cap (fal bill, 2026-12-01).
//
// One tiny blob per paid render, named spend/<Pacific date>/<ms>-<engine>.json. A day or a month
// is counted from list() pathnames alone: no shared counter, so no read-modify-write races and no
// stale public-blob reads (an overwritten public blob reads stale for up to 60 s).
// Local-file fallback keeps `next dev` and the tests working without a blob token.
//
// Dollars are an ESTIMATE: renders × RENDER_USD. The render count is exact; fal's own request
// history (GET /v1/models/requests/by-endpoint) is the source of truth for the bill.
import fs from "node:fs/promises";
import path from "node:path";
import { list, put } from "@vercel/blob";

/** Estimated fal price of one 2K render. fal's list prices (2026-10-30): GPT Image 2.5 high ≈ $0.078 output
 *  + ≈ $0.0105 per input image, and a Simple render sends 2-4 images. One figure for every engine. */
export const RENDER_USD = 0.11;
const PREFIX = "spend/";
const LOCAL_DIR = process.env.VERCEL ? path.join("/tmp", "spend") : path.join(process.cwd(), ".data", "spend");

export interface SpendPeriod { renders: number; usd: number }
export interface SpendSummary { day: string; today: SpendPeriod; month: SpendPeriod; cap: number | null; left: number | null }

/** Pacific calendar day, "YYYY-MM-DD": the cap resets at midnight in Los Angeles. */
export function pacificDay(ms = Date.now()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit" }).format(ms);
}

/** FAL_DAILY_RENDER_CAP: renders allowed per Pacific day; unset, 0 or not a number = no cap. */
export function dailyCap(): number | null {
  const n = Math.floor(Number(process.env.FAL_DAILY_RENDER_CAP));
  return Number.isFinite(n) && n > 0 ? n : null;
}

function canUseBlob(): boolean {
  return Boolean(process.env.BLOB_READ_WRITE_TOKEN);
}

function engineSlug(engine: string): string {
  return String(engine || "render").toLowerCase().replace(/[^a-z0-9]+/g, "").slice(0, 16) || "render";
}

/** Count one paid render. Never throws: a meter outage must not fail or block a render that already ran. */
export async function recordRender(o: { engine: string; style?: string; view?: string }, now = Date.now()): Promise<void> {
  const day = pacificDay(now);
  const name = `${now}-${engineSlug(o.engine)}.json`;
  const payload = JSON.stringify({ at: now, engine: o.engine, style: o.style || "", view: o.view || "", usd: RENDER_USD });
  try {
    if (!canUseBlob()) {
      await fs.mkdir(path.join(LOCAL_DIR, day), { recursive: true });
      await fs.writeFile(path.join(LOCAL_DIR, day, `${name.slice(0, -5)}-${Math.random().toString(36).slice(2, 8)}.json`), payload);
      return;
    }
    await put(`${PREFIX}${day}/${name}`, payload, { access: "public", addRandomSuffix: true, contentType: "application/json" });
  } catch (err: any) {
    console.warn("[spend] could not record a render:", String(err?.message || err));
  }
}

async function countLocal(prefix: string): Promise<number> {
  // prefix is "<day>" or "<YYYY-MM>-": match day folders by name.
  let days: string[] = [];
  try { days = (await fs.readdir(LOCAL_DIR)).filter((d) => d.startsWith(prefix)); } catch { return 0; }
  let n = 0;
  for (const d of days) {
    try { n += (await fs.readdir(path.join(LOCAL_DIR, d))).filter((f) => f.endsWith(".json")).length; } catch {}
  }
  return n;
}

async function countBlob(prefix: string): Promise<number> {
  let n = 0;
  let cursor: string | undefined;
  do {
    const page = await list({ prefix: `${PREFIX}${prefix}`, limit: 1000, cursor });
    n += page.blobs.length;
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor);
  return n;
}

function period(renders: number): SpendPeriod {
  return { renders, usd: Math.round(renders * RENDER_USD * 100) / 100 };
}

export async function spendSummary(now = Date.now()): Promise<SpendSummary> {
  const day = pacificDay(now);
  const count = canUseBlob() ? countBlob : countLocal;
  // "2026-12-" matches every day folder of December and nothing else.
  const [today, month] = await Promise.all([count(day), count(`${day.slice(0, 7)}-`)]);
  const cap = dailyCap();
  return { day, today: period(today), month: period(month), cap, left: cap == null ? null : Math.max(0, cap - today) };
}

/** The 429 body when today's cap is used up, else null. A meter outage never blocks rendering. */
export async function capRefusal(now = Date.now()): Promise<Record<string, unknown> | null> {
  const cap = dailyCap();
  if (cap == null) return null;
  let spend: SpendSummary;
  try { spend = await spendSummary(now); } catch (err: any) {
    console.warn("[spend] cap check skipped, meter unavailable:", String(err?.message || err));
    return null;
  }
  if (spend.today.renders < cap) return null;
  return { ok: false, capReached: true, spend,
    error: `Daily render limit reached (${cap} renders today). It resets at midnight Pacific time.` };
}
