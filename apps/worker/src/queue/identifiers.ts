const MAX_LENGTH = 255;
const pathSegment = /^[A-Za-z0-9._-]+$/;
const hostLabel = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * True for `host/owner/path` in its normal form. Clients convert SSH and HTTPS addresses.
 * Land rejects any other spelling, because two spellings would be two repositories.
 */
export function isCanonicalRepo(repo: string) {
  const [host = "", ...path] = repo.split("/");
  return (
    repo.length <= MAX_LENGTH &&
    host.split(".").every((label) => hostLabel.test(label)) &&
    path.length >= 2 &&
    path.every((segment) => pathSegment.test(segment) && segment !== "." && segment !== "..") &&
    !repo.endsWith(".git") &&
    (host !== "github.com" || repo === repo.toLowerCase())
  );
}

/** True for a full branch name inside the subset of Git references that Land accepts. */
export function isBranchRef(ref: string) {
  const prefix = "refs/heads/";
  const branch = ref.slice(prefix.length);
  return (
    ref.length <= MAX_LENGTH &&
    ref.startsWith(prefix) &&
    !branch.startsWith("-") &&
    !branch.endsWith(".") &&
    !branch.includes("..") &&
    branch
      .split("/")
      .every(
        (segment) =>
          pathSegment.test(segment) && !segment.startsWith(".") && !segment.endsWith(".lock"),
      )
  );
}
