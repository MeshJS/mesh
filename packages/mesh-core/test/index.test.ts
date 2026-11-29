import { OfflineEvaluatorScalus } from "@meshsdk/core-cst";

import { OfflineEvaluator } from "../src";

describe("OfflineEvaluator", () => {
  it("is OfflineEvaluatorScalus of @meshsdk/core-cst", () => {
    expect(OfflineEvaluator).toBe(OfflineEvaluatorScalus);
  });
});
