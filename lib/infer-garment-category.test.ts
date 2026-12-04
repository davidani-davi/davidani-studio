import { describe, expect, it } from "vitest";
import { buildTwoImagePrompt, inferGarmentCategory } from "./fal";

const FEATURES = "a ribbed collar, a full-length center front zipper, two front flap pockets";

// The flat-lay template's layout clause names every garment type ("tops: ...;
// pants: waistband centered at top ..."). Before the fix every Image studio
// prompt scanned as pants, so a feedback regenerate with no canvas edited the
// stock jeans photo whatever the garment.
describe("inferGarmentCategory: the garment decides, not the template", () => {
  it("the layout clause that tripped it is still in the template", () => {
    expect(buildTwoImagePrompt("olive nylon bomber jacket", FEATURES)).toMatch(/pants: waistband centered at top/);
  });

  it.each(["olive crinkle nylon bomber jacket", "cream ribbed cotton tank top", "black ponte midi dress"])(
    "%s is not pants",
    (garment) => {
      for (const mode of ["preserve", "backdrop"] as const) {
        expect(inferGarmentCategory(buildTwoImagePrompt(garment, FEATURES, mode))).toBe("other");
      }
    }
  );

  it.each(["barrel-fit deep indigo denim jeans", "olive cotton balloon pants", "black linen shorts"])(
    "%s is pants",
    (garment) => {
      expect(inferGarmentCategory(buildTwoImagePrompt(garment, FEATURES, "preserve"))).toBe("pants");
    }
  );
});
