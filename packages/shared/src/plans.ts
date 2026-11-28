// Developer plans and entitlements (see docs/TIERS.md). Plan is data, enforcement lives in the API.
// Only limits the platform can enforce today are listed; storage, network, device APIs and testers
// join this type when those capabilities exist.
export const plans = ["free", "premium"] as const;
export type Plan = (typeof plans)[number];

export type Entitlements = {
  /** Mini-apps a developer may own. */
  maxApps: number;
  /** Compressed bundle size limit for uploads (the bundle validator's own hard cap still applies). */
  maxBundleBytes: number;
  /** Non-dev versions kept per app. Published versions are immutable, so reaching it blocks new uploads. */
  versionsKept: number;
  /** Throwaway live-reload builds kept per app; the oldest are pruned. */
  devBuildsKept: number;
};

export const entitlementsByPlan: Record<Plan, Entitlements> = {
  free: {
    maxApps: 3,
    maxBundleBytes: 2 * 1024 * 1024,
    versionsKept: 20,
    devBuildsKept: 10,
  },
  premium: {
    maxApps: 25,
    maxBundleBytes: 10 * 1024 * 1024,
    versionsKept: 100,
    devBuildsKept: 50,
  },
};

export function entitlementsFor(plan: string | null | undefined): Entitlements {
  return entitlementsByPlan[plan === "premium" ? "premium" : "free"];
}
