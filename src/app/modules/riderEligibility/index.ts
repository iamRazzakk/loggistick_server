/**
 * Public API of the riderEligibility module — each Funding Source's approved
 * passenger list (referral list) and the Authorization ID checks built on it.
 * HTTP routes are mounted by src/app/routes/index.ts.
 */
export { RiderEligibility } from "./riderEligibility.model";
export {
  verifyForSignup,
  claimForUser,
  notifyEligibilityApproved,
  eligibilityViolation,
  approvedFundingSources,
  effectiveStatusOf,
  fundingSourceLabel,
  eligibilityForUser,
  mismatchesOf,
  linkExistingRiders,
} from "./riderEligibility.service";
