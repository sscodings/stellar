import { ReplayResultJson, ReplayResultsBundle, ShieldResultJson } from "./replay";

const bundledModules = import.meta.glob<Record<string, unknown>>(
  "../../replay/results/*.json",
  { eager: true, import: "default" }
);

function getBundled<T>(filename: string): T | null {
  const match = Object.entries(bundledModules).find(([p]) =>
    p.endsWith(`/${filename}`)
  );
  return (match?.[1] as T) ?? null;
}

export const BUNDLED_RESULTS: ReplayResultsBundle = {
  s1A: getBundled<ReplayResultJson>("s1-A.json"),
  s1B: getBundled<ReplayResultJson>("s1-B.json"),
  s2A: getBundled<ReplayResultJson>("s2-A.json"),
  s2B: getBundled<ReplayResultJson>("s2-B.json"),
  s3B: getBundled<ReplayResultJson>("s3-B.json"),
};

export const BUNDLED_SHIELD: ShieldResultJson | null =
  getBundled<ShieldResultJson>("shield.json");
