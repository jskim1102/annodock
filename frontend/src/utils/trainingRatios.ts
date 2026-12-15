export type TrainingSplitMode = "2way" | "3way";

export type RecommendedRatios = {
  train: number;
  valid: number;
  test: number;
};

export function getRecommendedRatios(
  train: number,
  valid: number,
  mode: TrainingSplitMode,
): RecommendedRatios | null {
  if (!Number.isFinite(train) || train < 0 || train > 100) return null;

  const remaining = 100 - train;
  if (mode === "2way") return { train, valid: remaining, test: 0 };

  if (!Number.isFinite(valid) || valid < 0 || valid > remaining) return null;
  return { train, valid, test: remaining - valid };
}

// Match the server's largest-remainder targets. Related frames can move together
// during the actual split, so these are estimates.
export function splitPreviewCounts(total: number, ratios: RecommendedRatios, testOnly: number) {
  const keys = ["train", "valid", "test"] as const;
  if (keys.some(key => !Number.isFinite(ratios[key]) || ratios[key] < 0 || ratios[key] > 100)
    || Math.abs(ratios.train + ratios.valid + ratios.test - 100) > 1e-7) return null;
  const counts = { train: 0, valid: 0, test: 0 };
  const remainders = keys.map(key => {
    const exact = total * (ratios[key] / 100);
    counts[key] = Math.floor(exact);
    return { key, fraction: exact - counts[key] };
  });
  const remaining = total - counts.train - counts.valid - counts.test;
  remainders.sort((a, b) => b.fraction - a.fraction);
  for (const { key } of remainders.slice(0, remaining)) counts[key]++;
  counts.test += testOnly;
  return counts;
}
