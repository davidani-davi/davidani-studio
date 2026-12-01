import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { capRefusal, dailyCap, pacificDay, recordRender, RENDER_USD, spendSummary } from './spend';

// Days far in the past so real local records never mix in; cleaned up after each test.
const JAN15 = Date.UTC(2001, 0, 15, 20); // noon Pacific
const JAN16 = Date.UTC(2001, 0, 16, 20);
const FEB01 = Date.UTC(2001, 1, 1, 20);
const dir = path.join(process.cwd(), '.data', 'spend');
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const d of ['2001-01-15', '2001-01-16', '2001-02-01']) await fs.rm(path.join(dir, d), { recursive: true, force: true });
});

describe('spend meter (fal bill, 2026-12-01)', () => {
  it('uses the Pacific calendar day, so the cap resets at midnight in Los Angeles', () => {
    expect(pacificDay(Date.UTC(2026, 11, 2, 7, 59))).toBe('2026-12-01'); // 11:59 PM PST
    expect(pacificDay(Date.UTC(2026, 11, 2, 8, 0))).toBe('2026-12-02');
  });
  it('counts renders per day and per month, with estimated dollars', async () => {
    vi.stubEnv('BLOB_READ_WRITE_TOKEN', '');
    await recordRender({ engine: 'gpt25', style: 'DT52085', view: 'front' }, JAN15);
    await recordRender({ engine: 'gpt25', style: 'DT52085', view: 'back' }, JAN15);
    await recordRender({ engine: 'nano', view: 'front' }, JAN16);
    await recordRender({ engine: 'gpt25', view: 'front' }, FEB01);
    const s = await spendSummary(JAN16);
    expect(s.day).toBe('2001-01-16');
    expect(s.today).toEqual({ renders: 1, usd: Math.round(RENDER_USD * 100) / 100 });
    expect(s.month.renders).toBe(3);
    expect(s.month.usd).toBeCloseTo(3 * RENDER_USD, 2);
    expect(s.cap).toBeNull(); expect(s.left).toBeNull();
  });
  it('the daily cap refuses once today has reached it, and only then', async () => {
    vi.stubEnv('BLOB_READ_WRITE_TOKEN', '');
    vi.stubEnv('FAL_DAILY_RENDER_CAP', '2');
    expect(dailyCap()).toBe(2);
    await recordRender({ engine: 'gpt25' }, JAN15);
    expect(await capRefusal(JAN15)).toBeNull();
    await recordRender({ engine: 'gpt25' }, JAN15);
    const refused = await capRefusal(JAN15);
    expect(refused).toMatchObject({ ok: false, capReached: true });
    expect(String(refused!.error)).toContain('Daily render limit reached (2 renders today)');
    // A new Pacific day starts at zero.
    expect(await capRefusal(JAN16)).toBeNull();
  });
  it('no cap when FAL_DAILY_RENDER_CAP is unset, zero or not a number', () => {
    for (const v of ['', '0', 'abc', '-3']) { vi.stubEnv('FAL_DAILY_RENDER_CAP', v); expect(dailyCap()).toBeNull(); }
  });
});
