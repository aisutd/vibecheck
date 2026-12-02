import * as path from 'node:path';

// Same folders the scanners skip.
export const SCAN_SKIP_DIRS = ['node_modules', '.venv', 'venv', '.git', 'dist', 'build', '__pycache__', '.vibecheck', 'vibecheck-reports'];

const SCAN_EXTENSIONS = new Set(['.py', '.js', '.jsx', '.ts', '.tsx']);

export function isScannableName(name: string): boolean {
	const base = path.posix.basename(name);
	return base === '.env' || base.startsWith('.env.') || SCAN_EXTENSIONS.has(path.posix.extname(base).toLowerCase());
}

// Project-relative path (with forward slashes) if the file can be scanned on its own, otherwise undefined.
export function scannableRelativePath(root: string, filePath: string): string | undefined {
	const relative = path.relative(root, filePath);
	if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
		return undefined;
	}
	const posix = relative.split(path.sep).join('/');
	if (posix.split('/').some(part => SCAN_SKIP_DIRS.includes(part))) {
		return undefined;
	}
	return isScannableName(posix) ? posix : undefined;
}

// TruffleHog include-paths file: one exact pattern per chosen file, matched against the path inside the container.
export function includePathsFile(containerRoot: string, files: readonly string[]): string {
	const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	return files.map(file => `^${escape(`${containerRoot}/${file}`)}$`).join('\n') + '\n';
}

type Report = Record<string, unknown> & { findings: Record<string, unknown>[] };

// Previous findings for files that weren't just scanned, plus the fresh findings for the files that were.
export function mergeOpengrep(previous: Report, fresh: Report, scanned: ReadonlySet<string>): Report {
	const findings = [
		...previous.findings.filter(finding => !scanned.has(String(finding.file))),
		...fresh.findings,
	].sort((a, b) => String(a.file).localeCompare(String(b.file)) || Number(a.start_line) - Number(b.start_line));
	return { ...fresh, count: findings.length, findings };
}

// Same merge for TruffleHog, recounting its summary the way the runner builds it.
export function mergeTrufflehog(previous: Report, fresh: Report, scanned: ReadonlySet<string>): Report {
	const findings = [
		...previous.findings.filter(finding => !scanned.has(String(finding.file))),
		...fresh.findings,
	];
	const byDetector: Record<string, number> = {};
	const byFile: Record<string, number> = {};
	let verified = 0;
	let unknown = 0;
	for (const finding of findings) {
		const detector = String(finding.detector ?? 'unknown');
		const file = String(finding.file);
		byDetector[detector] = (byDetector[detector] ?? 0) + 1;
		byFile[file] = (byFile[file] ?? 0) + 1;
		if (finding.verified === true) {
			verified++;
		} else if (finding.status === 'unknown') {
			unknown++;
		}
	}
	const sortCounts = (counts: Record<string, number>) =>
		Object.fromEntries(Object.entries(counts).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])));
	const previousSummary = (previous.summary ?? {}) as Record<string, unknown>;
	const freshSummary = (fresh.summary ?? {}) as Record<string, unknown>;
	return {
		...fresh,
		summary: {
			...freshSummary,
			total_findings: findings.length,
			verified,
			unverified: findings.length - verified - unknown,
			unknown,
			files_affected: Object.keys(byFile).length,
			by_detector: sortCounts(byDetector),
			by_file: sortCounts(byFile),
			risk_level: verified ? 'critical' : findings.length ? 'high' : 'none',
			scan_complete: previousSummary.scan_complete === true && freshSummary.scan_complete === true,
		},
		findings,
	};
}
