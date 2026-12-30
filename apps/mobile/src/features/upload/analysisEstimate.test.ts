import { describe, expect, it } from "vitest";
import { estimateAnalysisMinutes, estimateDeadlineSec } from "./analysisEstimate";

describe("estimateAnalysisMinutes", () => {
  it("길이를 모르면 null", () => {
    expect(estimateAnalysisMinutes(0)).toBeNull();
    expect(estimateAnalysisMinutes(-5)).toBeNull();
    expect(estimateAnalysisMinutes(Number.NaN)).toBeNull();
  });
  it("짧은 녹음은 1분 안(0)", () => {
    expect(estimateAnalysisMinutes(60)).toBe(0);
    expect(estimateAnalysisMinutes(15 * 60)).toBe(0); // 실측 25초
  });
  it("길수록 분 단위로 올림", () => {
    expect(estimateAnalysisMinutes(45 * 60)).toBe(3); // 실측 81초
    expect(estimateAnalysisMinutes(3 * 3600)).toBe(8);
  });
});

describe("estimateDeadlineSec", () => {
  it("1분 미만 예상도 60초", () => {
    expect(estimateDeadlineSec(0)).toBe(60);
    expect(estimateDeadlineSec(3)).toBe(180);
  });
});
