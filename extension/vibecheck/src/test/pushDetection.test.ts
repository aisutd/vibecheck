import * as assert from 'assert';
import { isPush, type BranchSnapshot } from '../pushDetection';

const base: BranchSnapshot = { branch: 'feature', commit: 'abc123', upstream: 'origin/feature', ahead: 2 };

suite('isPush', () => {
	test('pushing waiting commits is a push', () => {
		assert.strictEqual(isPush(base, { ...base, ahead: 0 }), true);
	});

	test('publishing a new branch (git push -u) is a push', () => {
		assert.strictEqual(isPush({ ...base, upstream: undefined, ahead: undefined }, { ...base, ahead: 0 }), true);
	});

	test('nothing to push (already 0 ahead) is not a push', () => {
		assert.strictEqual(isPush({ ...base, ahead: 0 }, { ...base, ahead: 0 }), false);
	});

	test('a new commit is not a push', () => {
		assert.strictEqual(isPush(base, { ...base, commit: 'def456', ahead: 3 }), false);
	});

	test('switching branches is not a push', () => {
		assert.strictEqual(isPush(base, { ...base, branch: 'main', upstream: 'origin/main', ahead: 0 }), false);
	});

	test('pulling or resetting to the remote (commit changes) is not a push', () => {
		assert.strictEqual(isPush(base, { ...base, commit: 'fff999', ahead: 0 }), false);
	});

	test('changing to a different upstream is not a push', () => {
		assert.strictEqual(isPush(base, { ...base, upstream: 'fork/feature', ahead: 0 }), false);
	});

	test('still ahead after the change is not a push', () => {
		assert.strictEqual(isPush(base, { ...base, ahead: 1 }), false);
	});

	test('no previous state or detached HEAD is not a push', () => {
		assert.strictEqual(isPush(undefined, { ...base, ahead: 0 }), false);
		assert.strictEqual(isPush(base, { commit: 'abc123', ahead: 0 }), false);
	});
});
