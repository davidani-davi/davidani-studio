import { describe, expect, it } from "vitest";
import {
  DEFAULT_EXPECTED_SECONDS,
  DOUBLE_START_MS,
  dropAbandonedRuns,
  dropStrandedRuns,
  isDoubleStart,
  landRun,
  stageAfterLanding,
  stageAfterRefresh,
  isStrandedRun,
  filterRuns,
  garmentNameFromPrompt,
  intakeShots,
  runPipeline,
  runSide,
  runSubtitle,
  runTitle,
  runVerdict,
  slotClock,
  wantsSecondLook,
  type RunFacts,
} from "./run-pipeline";
import type { BackgroundSnapReport } from "./background-snap";

const CLEAN_SNAP: BackgroundSnapReport = {
  applied: true,
  coverage: 0.7,
  sampled: { r: 0xed, g: 0xee, b: 0xee },
};
const SNAPPED: BackgroundSnapReport = {
  applied: true,
  coverage: 0.68,
  sampled: { r: 0xdf, g: 0xe2, b: 0xe9 },
};
const DECLINED: BackgroundSnapReport = {
  applied: false,
  coverage: 0,
  sampled: null,
  skipReason: "border not neutral",
};

function run(over: Partial<RunFacts> = {}): RunFacts {
  return {
    id: "a503",
    imageUrls: ["one.jpg", "two.jpg"],
    viewLabels: ["Front · Variant 1", "Front · Variant 2"],
    routingCanvas: {
      path: "/product-shots/canvas-outerwear-front.png",
      isFallback: false,
      category: "outerwear",
    },
    backgroundSnaps: [CLEAN_SNAP, CLEAN_SNAP],
    ...over,
  };
}

function step(facts: RunFacts, key: string) {
  const found = runPipeline(facts).find((s) => s.key === key);
  if (!found) throw new Error(`no ${key} step`);
  return found;
}

describe("garment name recovery", () => {
  // The operator never names a run. The analyzer does, in the prompt it builds.
  it("reads the garment out of the prompt the analyzer wrote", () => {
    const prompt =
      "Catalog garment-swap edit. Replace the garment currently shown in the primary " +
      "studio photograph with a different garment: a cream ribbed cotton fitted tank top. " +
      "The replacement garment has these visible properties (match exactly): ...";
    expect(garmentNameFromPrompt(prompt)).toBe("A cream ribbed cotton fitted tank top");
  });

  it("returns null rather than a fragment when the prompt is not one of ours", () => {
    expect(garmentNameFromPrompt("make it pretty")).toBeNull();
    expect(garmentNameFromPrompt("")).toBeNull();
    expect(garmentNameFromPrompt(undefined)).toBeNull();
  });

  it("does not swallow a whole paragraph when the sentence has no full stop", () => {
    const runaway = `with a different garment: ${"x".repeat(400)}.`;
    expect(garmentNameFromPrompt(runaway)).toBeNull();
  });

  it("prefers a typed style name over the analyzer's phrasing", () => {
    expect(
      runTitle(run({ styleName: "Rodeo bomber", prompt: "with a different garment: a jacket." }))
    ).toBe("Rodeo bomber");
  });

  it("falls back to something printable rather than an empty card", () => {
    expect(runTitle(run({ prompt: undefined }))).toBe("Product shot");
    expect(runTitle(run({ prompt: undefined, batch: true }))).toBe("Batch run");
  });

  it("says a style number is missing rather than leaving the line blank", () => {
    expect(runSubtitle(run({ styleNumber: "  dwts67099 " }))).toBe("DWTS67099");
    expect(runSubtitle(run({ styleNumber: undefined }))).toBe("No style number");
  });
});

describe("side", () => {
  it("reads one side from the variant labels", () => {
    expect(runSide(run())).toBe("Front");
    expect(runSide(run({ viewLabels: ["Back · Variant 1", "Back · Variant 2"] }))).toBe("Back");
  });

  it("calls a contract run what it is rather than picking one half", () => {
    expect(runSide(run({ viewLabels: ["Front", "Back"] }))).toBe("Front + back");
  });

  it("returns null for runs that never recorded a side", () => {
    expect(runSide(run({ viewLabels: [] }))).toBeNull();
    expect(runSide(run({ viewLabels: undefined }))).toBeNull();
    expect(runSide(run({ viewLabels: ["Slot 1", "Slot 2"] }))).toBeNull();
  });
});

describe("the four-step strip", () => {
  it("is always four steps in pipeline order, so cards line up as a column", () => {
    expect(runPipeline(run()).map((s) => s.key)).toEqual([
      "intake",
      "side",
      "canvas",
      "backdrop",
    ]);
    // Even when nothing was recorded at all.
    expect(
      runPipeline({ id: "x", imageUrls: [] }).map((s) => s.key)
    ).toEqual(["intake", "side", "canvas", "backdrop"]);
  });

  it("warns on a canvas that was chosen from the photo alone", () => {
    const s = step(
      run({
        routingCanvas: {
          path: "/product-shots/studio-backdrop-empty.png",
          isFallback: true,
          category: "top",
          fallbackReason: "category-inferred",
        },
      }),
      "canvas"
    );
    expect(s.tone).toBe("warn");
    expect(s.detail).toMatch(/style number/i);
  });

  // A category with no flat lay yet is not a mistake — nothing to warn about.
  it("does not warn when the sweep is simply all there is for that category", () => {
    const s = step(
      run({
        routingCanvas: {
          path: "/product-shots/studio-backdrop-empty.png",
          isFallback: true,
          category: "pants",
          fallbackReason: "no-canvas",
        },
      }),
      "canvas"
    );
    expect(s.tone).toBe("muted");
    expect(s.label).toBe("Empty sweep");
  });

  it("names an approved canvas without its path or extension", () => {
    expect(step(run(), "canvas").label).toBe("outerwear-front");
  });

  it("says an uploaded canvas outranked routing", () => {
    const s = step(run({ routingCanvas: null }), "canvas");
    expect(s.label).toBe("Own canvas");
    expect(s.tone).toBe("muted");
  });

  // Two variants of one prompt routinely disagree.
  it("reports the worse of the two variants, not the first", () => {
    expect(step(run({ backgroundSnaps: [CLEAN_SNAP, DECLINED] }), "backdrop").tone).toBe("warn");
    expect(step(run({ backgroundSnaps: [DECLINED, CLEAN_SNAP] }), "backdrop").tone).toBe("warn");
    expect(step(run({ backgroundSnaps: [CLEAN_SNAP, SNAPPED] }), "backdrop").label).toBe("Snapped");
  });

  it("distinguishes not measured from measured and fine", () => {
    expect(step(run({ backgroundSnaps: undefined }), "backdrop").label).toBe("Not measured");
    expect(step(run({ backgroundSnaps: [null, null] }), "backdrop").label).toBe("Not measured");
    expect(step(run(), "backdrop").label).toBe("Clean");
  });
});

describe("verdict", () => {
  it("reports a kept variant by slot", () => {
    expect(runVerdict(run({ abTest: { selectedImage: "left" } }))).toEqual({
      tone: "kept",
      label: "Kept · V1",
    });
    expect(runVerdict(run({ abTest: { selectedImage: "right" } })).label).toBe("Kept · V2");
  });

  it("does not treat 'no preference' as a keep", () => {
    expect(runVerdict(run({ abTest: { selectedImage: "no_preference" } })).tone).toBe("clean");
  });

  it("flags an inferred canvas even when the backdrop came out fine", () => {
    const facts = run({
      routingCanvas: {
        path: "/product-shots/studio-backdrop-empty.png",
        isFallback: true,
        category: "top",
        fallbackReason: "category-inferred",
      },
      backgroundSnaps: [CLEAN_SNAP, CLEAN_SNAP],
    });
    expect(wantsSecondLook(facts)).toBe(true);
    expect(runVerdict(facts).tone).toBe("check");
  });

  it("flags a declined backdrop even when the canvas was approved", () => {
    expect(wantsSecondLook(run({ backgroundSnaps: [CLEAN_SNAP, DECLINED] }))).toBe(true);
  });

  // A keep is the operator's own judgement and outranks the machine's.
  it("lets a keep outrank the check flag", () => {
    const facts = run({
      abTest: { selectedImage: "right" },
      backgroundSnaps: [DECLINED, DECLINED],
    });
    expect(runVerdict(facts).tone).toBe("kept");
    // The underlying flag is still true — the ledger filter still finds it.
    expect(wantsSecondLook(facts)).toBe(true);
  });

  it("says a run in flight is in flight, whatever it stores", () => {
    expect(runVerdict(run(), { running: true }).tone).toBe("running");
  });

  // The run knows. `opts.running` used to be the only signal, and it was fed
  // "is this the selected run and is the studio busy" — so the last FINISHED
  // run wore Painting while a different one was actually painting.
  it("reads in-flight off the run rather than off what is selected", () => {
    const inFlight = run({ imageUrls: [], pending: { variants: 2, startedAt: 1 } });
    expect(runVerdict(inFlight).tone).toBe("running");
    // ...and a finished run stays finished even while the studio is busy.
    expect(runVerdict(run({ abTest: { selectedImage: "left" } })).tone).toBe("kept");
  });

  it("does not flag a run that has not produced anything yet", () => {
    const inFlight = run({
      imageUrls: [],
      backgroundSnaps: undefined,
      routingCanvas: {
        path: "/product-shots/studio-backdrop-empty.png",
        isFallback: true,
        category: "top",
        fallbackReason: "category-inferred",
      },
      pending: { variants: 2, startedAt: 1 },
    });
    expect(wantsSecondLook(inFlight)).toBe(false);
    expect(filterRuns([inFlight], "check")).toHaveLength(0);
  });

  it("calls a measured, approved, unpicked run clean", () => {
    expect(runVerdict(run()).tone).toBe("clean");
  });

  // "Not measured" is not "fine", but it is not a failure either — a run that
  // finalize never reported on must not fill the Check filter with noise.
  it("does not flag a run the backdrop pass never reported on", () => {
    expect(wantsSecondLook(run({ backgroundSnaps: undefined }))).toBe(false);
  });
});

describe("ledger filter", () => {
  const kept = run({ id: "kept", abTest: { selectedImage: "left" } });
  const check = run({ id: "check", backgroundSnaps: [DECLINED, DECLINED] });
  const clean = run({ id: "clean" });
  const all = [kept, check, clean];

  it("passes everything through on all", () => {
    expect(filterRuns(all, "all")).toHaveLength(3);
  });

  it("finds kept runs", () => {
    expect(filterRuns(all, "kept").map((r) => r.id)).toEqual(["kept"]);
  });

  it("finds runs worth a second look, including ones already kept", () => {
    const keptButFlagged = run({
      id: "both",
      abTest: { selectedImage: "left" },
      backgroundSnaps: [DECLINED, DECLINED],
    });
    expect(filterRuns([...all, keptButFlagged], "check").map((r) => r.id)).toEqual([
      "check",
      "both",
    ]);
  });

  it("does not mutate or reorder the input", () => {
    const copy = [...all];
    filterRuns(all, "check");
    expect(all).toEqual(copy);
  });
});

describe("slot clock", () => {
  it("gives every slot the run clock when the variants started together", () => {
    const facts = run({
      imageUrls: [],
      pending: { variants: 2, startedAt: 1000, expectedSeconds: 120 },
    });
    expect(slotClock(facts, 0)).toEqual({ startedAt: 1000, expectedSeconds: 120 });
    expect(slotClock(facts, 1)).toEqual({ startedAt: 1000, expectedSeconds: 120 });
  });

  // The bug this exists for: a contract run chains the back behind the front,
  // so read off the run clock the back showed the front's wait as its own and
  // said "longer than usual" before its call had been issued.
  it("counts a restamped slot from its own start", () => {
    const facts = run({
      imageUrls: ["front.jpg"],
      pending: {
        variants: 2,
        startedAt: 1000,
        expectedSeconds: 240,
        slots: [null, { startedAt: 130_000, expectedSeconds: 120 }],
      },
    });
    expect(slotClock(facts, 0).startedAt).toBe(1000);
    expect(slotClock(facts, 1)).toEqual({ startedAt: 130_000, expectedSeconds: 120 });
  });

  it("falls back to the run expectation for a slot that only restamped its start", () => {
    const facts = run({
      imageUrls: [],
      pending: { variants: 2, startedAt: 1000, expectedSeconds: 90, slots: [{ startedAt: 5000 }] },
    });
    expect(slotClock(facts, 0)).toEqual({ startedAt: 5000, expectedSeconds: 90 });
  });

  it("does not divide by an absent expectation", () => {
    const facts = run({ imageUrls: [], pending: { variants: 1, startedAt: 1000 } });
    expect(slotClock(facts, 0).expectedSeconds).toBe(DEFAULT_EXPECTED_SECONDS);
    expect(slotClock(run(), 0).expectedSeconds).toBe(DEFAULT_EXPECTED_SECONDS);
  });
});

describe("stranded runs", () => {
  // The bug this exists for: a placeholder restored from storage after a
  // reload sat "painting" for 42 hours, because the request that would have
  // cleared it died with the previous page.
  it("sweeps a pending run whose clock is hours past any expectation", () => {
    const facts = run({
      imageUrls: [],
      pending: { variants: 2, startedAt: 0, expectedSeconds: 110 },
    });
    expect(isStrandedRun(facts, 42 * 3600 * 1000)).toBe(true);
  });

  it("leaves a run that is merely slow alone", () => {
    const facts = run({
      imageUrls: [],
      pending: { variants: 2, startedAt: 0, expectedSeconds: 110 },
    });
    // Twice the expectation is "longer than usual", not dead.
    expect(isStrandedRun(facts, 220_000)).toBe(false);
  });

  it("never sweeps inside ten minutes, however fast the model claims to be", () => {
    const facts = run({ imageUrls: [], pending: { variants: 1, startedAt: 0, expectedSeconds: 20 } });
    expect(isStrandedRun(facts, 9 * 60 * 1000)).toBe(false);
    expect(isStrandedRun(facts, 11 * 60 * 1000)).toBe(true);
  });

  it("judges a chained back slot by its own restamped start", () => {
    const facts = run({
      imageUrls: ["front.jpg"],
      pending: {
        variants: 2,
        startedAt: 0,
        expectedSeconds: 110,
        slots: [null, { startedAt: 600_000, expectedSeconds: 110 }],
      },
    });
    expect(isStrandedRun(facts, 700_000)).toBe(false);
  });

  it("ignores finished runs", () => {
    expect(isStrandedRun(run(), Number.MAX_SAFE_INTEGER)).toBe(false);
  });

  it("returns the same array when there is nothing to drop, so state does not churn", () => {
    const runs = [run({ id: "a" }), run({ id: "b" })];
    expect(dropStrandedRuns(runs, Number.MAX_SAFE_INTEGER)).toBe(runs);
    const dead = run({ id: "dead", imageUrls: [], pending: { variants: 2, startedAt: 0 } });
    expect(dropStrandedRuns([dead, ...runs], Number.MAX_SAFE_INTEGER).map((r) => r.id)).toEqual(["a", "b"]);
  });
});

describe("several runs at once", () => {
  it("lands a run in its own card's place, not at the front", () => {
    const runs = [{ id: "b", v: "painting" }, { id: "a", v: "painting" }, { id: "old", v: "done" }];
    expect(landRun(runs, { id: "a", v: "done" }).map((r) => `${r.id}:${r.v}`)).toEqual([
      "b:painting",
      "a:done",
      "old:done",
    ]);
  });

  it("puts a run with no card yet at the front, capped", () => {
    const runs = Array.from({ length: 50 }, (_, i) => ({ id: `r${i}` }));
    const next = landRun(runs, { id: "new" });
    expect(next).toHaveLength(50);
    expect(next[0].id).toBe("new");
    expect(next.at(-1)?.id).toBe("r48");
  });

  const pending = { variants: 2, startedAt: 0 };

  it("New run keeps placeholders that are still rendering and drops stuck ones", () => {
    const runs = [
      run({ id: "live", imageUrls: [], pending }),
      run({ id: "stuck", imageUrls: [], pending }),
      run({ id: "done" }),
    ];
    expect(dropAbandonedRuns(runs, ["live"]).map((r) => r.id)).toEqual(["live", "done"]);
    expect(dropAbandonedRuns(runs, []).map((r) => r.id)).toEqual(["done"]);
  });

  it("New run returns the same array when nothing is dropped", () => {
    const runs = [run({ id: "live", imageUrls: [], pending }), run({ id: "done" })];
    expect(dropAbandonedRuns(runs, ["live"])).toBe(runs);
  });

  it("treats a second press on the same photos within the window as a double click", () => {
    const last = { key: "f.jpg|b.jpg", at: 10_000 };
    expect(isDoubleStart(last, "f.jpg|b.jpg", 10_000 + DOUBLE_START_MS - 1)).toBe(true);
    // A deliberate second take a moment later goes through.
    expect(isDoubleStart(last, "f.jpg|b.jpg", 10_000 + DOUBLE_START_MS)).toBe(false);
    // So does the next garment, however quickly it follows.
    expect(isDoubleStart(last, "g.jpg|", 10_001)).toBe(false);
    expect(isDoubleStart(null, "f.jpg|b.jpg", 10_000)).toBe(false);
  });

  it("a landing run keeps the stage only when the stage shows it", () => {
    expect(stageAfterLanding("a", "a")).toBe("a");
    expect(stageAfterLanding("b", "a")).toBe("b");
    // The operator pressed New run and is loading the next garment.
    expect(stageAfterLanding(null, "a")).toBeNull();
  });

  it("a feedback regeneration takes the stage from the run it came from", () => {
    expect(stageAfterLanding("src", "regen", "src")).toBe("regen");
    expect(stageAfterLanding("other", "regen", "src")).toBe("other");
    expect(stageAfterLanding(null, "regen", "src")).toBeNull();
  });

  it("a storage refresh keeps what is on stage, including the empty composer", () => {
    expect(stageAfterRefresh("b", "a", ["a", "b"])).toBe("b");
    expect(stageAfterRefresh(null, "a", ["a", "b"])).toBeNull();
  });

  it("a storage refresh falls back to the suggested run only when the current one is gone", () => {
    expect(stageAfterRefresh("gone", "a", ["a", "b"])).toBe("a");
    expect(stageAfterRefresh("gone", "missing", ["a", "b"])).toBe("gone");
    expect(stageAfterRefresh("gone", null, ["a"])).toBe("gone");
  });
});

describe("intake shots", () => {
  it("pairs two uploads as front and back, in composer order", () => {
    expect(intakeShots(run({ sourceImageUrls: ["f.jpg", "b.jpg"] }))).toEqual([
      { url: "f.jpg", label: "Front" },
      { url: "b.jpg", label: "Back" },
    ]);
  });

  // A single-back run's one upload is the back photo, not a front one.
  it("labels a lone upload with the side the run actually rendered", () => {
    expect(
      intakeShots(run({ sourceImageUrls: ["one.jpg"], viewLabels: ["Back · Variant 1"] }))[0].label
    ).toBe("Back");
    expect(intakeShots(run({ sourceImageUrls: ["one.jpg"] }))[0].label).toBe("Front");
  });

  it("shows nothing rather than an empty frame for a run with no uploads", () => {
    expect(intakeShots(run({ sourceImageUrls: [] }))).toEqual([]);
    expect(intakeShots(run({ sourceImageUrls: undefined }))).toEqual([]);
    expect(intakeShots(run({ sourceImageUrls: ["", "b.jpg"] }))).toHaveLength(1);
  });

  it("does not pretend a third photo is a side", () => {
    expect(intakeShots(run({ sourceImageUrls: ["a", "b", "c"] }))[2].label).toBe("Photo 3");
  });
});
