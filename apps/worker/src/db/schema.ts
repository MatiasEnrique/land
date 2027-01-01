export type Policy = "squash" | "preserve";
export type AttemptState =
  | "queued"
  | "claimed"
  | "conflict"
  | "cancelled"
  | "publishing"
  | "integrated";
/** An attempt waits in `review` until someone approves it, and in `merge` to be integrated. */
export type Queue = "review" | "merge";
export type ConflictReason =
  | "merge_conflict"
  | "missing_commit"
  | "checks_failed"
  | "changes_requested";
export type PublicationOutcome = "pending" | "accepted" | "rejected";
export type Evidence = "push_accepted" | "ancestor" | "push_rejected" | "base_advanced";

/** The identity columns Land reads directly. Better Auth owns the rest of these tables. */
interface OrganizationTable {
  id: string;
  name: string;
  policy: Policy;
}

interface MemberTable {
  id: string;
  organization_id: string;
  user_id: string;
  role: string;
}

interface InvitationTable {
  id: string;
  organization_id: string;
  email: string;
  status: string;
  expires_at: string;
}

interface OauthClientTable {
  client_id: string;
  name: string | null;
  updated_at: string | null;
}

export interface ConnectionTable {
  connection_id: string;
  team_id: string;
  user_id: string;
  membership_id: string;
  client_id: string;
  created_at: number;
  authorized_at: number | null;
  revoked_at: number | null;
}

interface AuthorizationRequestTable {
  request_id: string;
  query: string;
  expires_at: number;
}

interface RateLimitTable {
  key: string;
  count: number;
  resets_at: number;
}

export interface AttemptTable {
  team_id: string;
  attempt_id: string;
  implementation_id: string;
  attempt_number: number;
  author_id: string;
  repo: string;
  source_ref: string;
  source_sha: string;
  target_ref: string;
  first_queued_at: number;
  queued_at: number;
  retry_of: string | null;
  queue: Queue;
  state: AttemptState;
  reason: ConflictReason | null;
  claim_id: string | null;
  claimed_by_grant_id: string | null;
  expires_at: number | null;
  policy: Policy | null;
  publication_id: string | null;
  ended_at: number | null;
  execution_id: string;
}

export interface PublicationTable {
  team_id: string;
  publication_id: string;
  repo: string;
  target_ref: string;
  base_sha: string;
  candidate_sha: string;
  policy: Policy;
  started_by_grant_id: string;
  execution_id: string;
  items_json: string;
  started_at: number;
  outcome: PublicationOutcome;
  finished_at: number | null;
  finished_by_grant_id: string | null;
  evidence: Evidence | null;
}

interface ReceiptTable {
  team_id: string;
  grant_id: string;
  operation: string;
  idempotency_key: string;
  input_hash: string;
  result_json: string;
  created_at: number;
  expires_at: number;
}

interface ReviewedMemberTable {
  team_id: string;
  user_id: string;
}

interface WebhookTable {
  team_id: string;
  url: string;
}

export interface Database {
  organization: OrganizationTable;
  member: MemberTable;
  invitation: InvitationTable;
  oauth_client: OauthClientTable;
  connection: ConnectionTable;
  authorization_request: AuthorizationRequestTable;
  rate_limit: RateLimitTable;
  attempt: AttemptTable;
  publication: PublicationTable;
  receipt: ReceiptTable;
  reviewed_member: ReviewedMemberTable;
  /** The address of the merge queue. */
  webhook: WebhookTable;
  review_webhook: WebhookTable;
}
