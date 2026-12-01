import { describe, expect, it } from "vitest";
import { findCpuTemp, findGpuTemp } from "./utils";

describe("sysmon sensor finders (UI-06)", () => {
  it("returns null instead of throwing when components is undefined", () => {
    expect(findCpuTemp(undefined)).toBeNull();
    expect(findGpuTemp(undefined)).toBeNull();
  });

  it("extracts CPU and GPU temperatures when present", () => {
    const components = [
      { label: "Tctl", temp: 62, max: 70, critical: 95 },
      { label: "GPU edge", temp: 58, max: 65, critical: 90 },
    ];
    expect(findCpuTemp(components)).toEqual({ temp: 62, critical: 95 });
    expect(findGpuTemp(components)).toEqual({ temp: 58, critical: 90 });
  });
});
