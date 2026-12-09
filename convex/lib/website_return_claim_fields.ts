import { v } from "convex/values";

/** Website booking and evidence IDs cross the app boundary as strings. */
export const websiteReturnClaimFields = {
  claimBasis: v.optional(v.union(v.literal("loss"), v.literal("severe_cosmetic_damage"))),
  claimItemKey: v.optional(v.string()),
  claimEvidenceIds: v.optional(v.array(v.string())),
  lateClaimReason: v.optional(v.string()),
  sendReviewRequest: v.optional(v.boolean()),
};
