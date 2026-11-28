import { z } from "zod";
export const categories = ["games", "fun", "creative", "utility"] as const;
// A backend host a mini-app may call: a plain lowercase DNS name. No wildcards, ports, paths,
// IP addresses or reserved/internal names. The plan decides how many a developer may list.
const reservedTlds =
  /\.(invalid|local|localhost|internal|test|example|onion|lan|home|corp)$/;
export const domainSchema = z
  .string()
  .max(253)
  .regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/)
  .refine((d) => !reservedTlds.test(d), "Reserved or internal domain");
export const MAX_DOMAINS = 5; // hard ceiling for every plan
/** Content-Security-Policy for a mini-app; connect-src is the only part that varies. */
export function cspFor(allowedDomains: readonly string[] = []) {
  const connect = allowedDomains.length
    ? allowedDomains.flatMap((d) => [`https://${d}`, `wss://${d}`]).join(" ")
    : "'none'";
  return `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src ${connect}; font-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'; object-src 'none'; worker-src 'none'`;
}
export const manifestSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{1,63}$/),
    name: z.string().min(2).max(70),
    description: z.string().min(5).max(180),
    version: z.string().regex(/^\d+\.\d+\.\d+$/),
    runtime: z.literal("webview-v1"),
    entry: z.literal("index.html"),
    category: z.enum(categories),
    estimatedDurationSeconds: z.number().int().min(5).max(3600),
    ageRating: z.literal("general"),
    capabilities: z
      .array(
        z.enum(["host.theme", "host.analytics", "host.feedback", "host.close"]),
      )
      .max(4)
      .default([]),
    network: z
      .object({
        allowedDomains: z
          .array(domainSchema)
          .max(MAX_DOMAINS)
          .refine((a) => new Set(a).size === a.length, "Duplicate domain"),
      })
      .strict(),
    assets: z
      .object({ icon: z.string().optional(), cover: z.string().optional() })
      .default({}),
  })
  .strict();
export type MiniManifest = z.infer<typeof manifestSchema>;
export const listingSchema = z
  .object({
    slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,63}$/),
    title: z.string().min(2).max(70),
    summary: z.string().min(5).max(180),
    category: z.enum(categories),
  })
  .strict();
export const feedbackSchema = z
  .object({
    rating: z.enum(["up", "down"]),
    body: z.string().max(140).default(""),
  })
  .strict();
export const reportSchema = z
  .object({
    category: z.enum(["harmful", "scam", "privacy", "ip", "other"]),
    detail: z.string().max(500).default(""),
  })
  .strict();
export const eventSchema = z
  .object({
    id: z.uuid(),
    name: z.enum(["ready", "round_completed", "task_completed"]),
    props: z
      .record(
        z.string(),
        z.union([
          z.number().finite(),
          z.boolean(),
          z.enum(["low", "medium", "high"]),
        ]),
      )
      .refine((v) => Object.keys(v).length <= 5),
  })
  .strict();
export const allowedTransitions: Record<string, string[]> = {
  validated: ["pending"],
  pending: ["approved", "rejected"],
  approved: [],
  rejected: [],
};
export function canTransition(from: string, to: string) {
  return allowedTransitions[from]?.includes(to) ?? false;
}
