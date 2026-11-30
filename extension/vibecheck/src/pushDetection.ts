// Decides whether a change in a repository's Git state means the user just pushed.
// Kept free of the vscode module so it can be unit tested on its own.

// The parts of a repository's current branch that matter for spotting a push.
export interface BranchSnapshot {
	branch?: string;
	commit?: string;
	upstream?: string;
	ahead?: number;
}

// True when going from `previous` to `next` looks like a push of the current branch:
// - commits that were waiting to be pushed are now on the remote (ahead dropped to 0), or
// - a branch with no remote got one for the first time (e.g. `git push -u`),
// while the branch and its latest commit stayed the same.
export function isPush(previous: BranchSnapshot | undefined, next: BranchSnapshot): boolean {
	if (!previous || !next.branch || !next.commit || !next.upstream) {
		return false;
	}

	// Switching branches, committing, pulling, or rebasing changes one of these; none of those is a push.
	if (previous.branch !== next.branch || previous.commit !== next.commit) {
		return false;
	}

	if (next.ahead !== 0) {
		return false;
	}

	const pushedWaitingCommits = previous.upstream === next.upstream && (previous.ahead ?? 0) > 0;
	const publishedNewBranch = previous.upstream === undefined;

	return pushedWaitingCommits || publishedNewBranch;
}
