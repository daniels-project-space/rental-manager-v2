import type { WebsiteVerification } from "../../convex/lib/websiteVerification";

type VerificationSnapshot = Pick<WebsiteVerification, "approved" | "documentsApproved"> &
  Partial<Pick<WebsiteVerification, "status">>;

export function websiteVerificationLabel(snapshot: VerificationSnapshot | null | undefined, stockReview = false): string {
  if (stockReview) return "Stock needs review · check website before collection";
  if (!snapshot) return "No website result · check website before collection";
  switch (snapshot.status) {
    case "rejected": return "Last sync: verification declined · check website";
    case "requires_input": return "Last sync: resubmission requested · check website";
    case "manual_review": return "Last sync: manual review needed · check website";
    case "processing": return "Last sync: verification in progress · check website";
    case "required": return "Last sync: verification required · check website";
    case "not_required": return "Last sync: verification not required · check website before collection";
  }
  if (snapshot.approved) return "Last sync: checks passed · verify on website before collection";
  if (snapshot.documentsApproved) return "Last sync: documents approved · check website before collection";
  if (snapshot.status === "verified") return "Last sync: verification reported · check website before collection";
  return "Last sync: verification pending · check website";
}
