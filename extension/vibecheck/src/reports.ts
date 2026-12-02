// Used to summarize the findings from both Opengrep and TruffleHog reports into a single data structure for the webview.

import { readFile } from 'node:fs/promises';
import * as path from 'node:path';

// What single line output from each scanner should be used to categorize findings.
export interface FindingCategory {name: string; scanner: 'Opengrep' | 'TruffleHog'; count: number;}

// Number of findings in a single file, with the path relative to the scanned folder.
export interface FileSummary {path: string; count: number;}

// Summarized findings including total number of findings, categories, and files.
// fixedSinceScan: files with an accepted, saved fix that were left out since the last scan.
// scannedFiles: the files the last scan covered; absent when it covered the whole project.
export interface ScanSummary {totalFindings: number; categories: FindingCategory[]; files: FileSummary[]; fixedSinceScan?: number; scannedFiles?: string[];}

// Path of a finding relative to the scanned folder, so the same file matches across both reports.
function relativeFindingPath(file: unknown): string {
	if (typeof file !== 'string' || !file.trim()) {
		throw new Error('A finding is missing its file path.');
	}

	const containerRoot = '/workspace/';
	const relativePath = file.startsWith(containerRoot)
		? file.slice(containerRoot.length)
		: file;

	if (
		path.posix.isAbsolute(relativePath) ||
		path.win32.isAbsolute(relativePath) ||
		relativePath.includes('\\') ||
		relativePath.split('/').some(part => part === '' || part === '.' || part === '..')
	) {
		throw new Error('A finding has a path outside the scanned folder.');
	}
	return relativePath;
}

// Checking to see if a value is an object (not null and not an array).
function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Main function to load and summarize the findings from both Opengrep and TruffleHog reports.
// Findings in skipFiles (relative paths) are left out of every count.
export async function loadReports(folderPath: string, skipFiles: ReadonlySet<string> = new Set()): Promise<ScanSummary> {
	
    // Reading both reports.
	const [opengrepText, trufflehogText] = await Promise.all([
		readFile(path.join(folderPath, 'findings.json'), 'utf8'),
		readFile(path.join(folderPath, 'trufflehog_report.json'), 'utf8')
	]);

    // Parsing both reports from JSON strings into JavaScript objects.
	const opengrep: unknown = JSON.parse(opengrepText);
	const trufflehog: unknown = JSON.parse(trufflehogText);


    // Throwing error if parsed reports do not contain objects or if findings are in array format.
	if (!isObject(opengrep) || !Array.isArray(opengrep.findings)) {
		throw new Error('Opengrep report is missing its findings list.');
	}

	if (!isObject(trufflehog) || !isObject(trufflehog.summary)) {
		throw new Error('TruffleHog report is missing its summary.');
	}

	const summary = trufflehog.summary;

    // Throwing error if the TruffleHog scan is incomplete or if detector counts are missing or invalid.
	if (summary.scan_complete !== true) {
		throw new Error('TruffleHog scan is incomplete.');
	}

    // Throwing error if the TruffleHog report is missing detector counts.
	if (!isObject(summary.by_detector)) {
		throw new Error('TruffleHog report is missing its detector counts.');
	}

	// Counting each Opengrep rule.
	const ruleCounts = new Map<string, number>();
	let keptOpengrep = 0;

    // Going through each finding in the Opengrep report and counting the occurrences of each rule ID.
	for (const finding of opengrep.findings) {
		if (!isObject(finding) || typeof finding.rule_id !== 'string' || !finding.rule_id.trim()) {
			throw new Error('An Opengrep finding has an invalid rule ID.');
		}

		if (skipFiles.has(relativeFindingPath(finding.file))) {
			continue;
		}

		const ruleId = finding.rule_id;
		ruleCounts.set(ruleId, (ruleCounts.get(ruleId) ?? 0) + 1);
		keptOpengrep++;
	}

    // Declaring an array to hold the categorized findings from both scanners.
	const categories: FindingCategory[] = [];

    // Adding the counted Opengrep rules to the categories array.
	for (const [name, count] of ruleCounts) {
		categories.push({ name, scanner: 'Opengrep', count });
	}

	// Reuse TruffleHog's existing counts.
	let secretCount = 0;

	for (const [name, count] of Object.entries(summary.by_detector)) {
		if (!name.trim() || typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) {
			throw new Error('TruffleHog report contains an invalid detector count.');
		}

		secretCount += count;

		if (count > 0 && skipFiles.size === 0) {
			categories.push({ name, scanner: 'TruffleHog', count });
		}
	}

	if (secretCount !== summary.total_findings) {
		throw new Error('TruffleHog detector counts do not match its total.');
	}

	// Counting findings in each file across both scanners.
	if (!Array.isArray(trufflehog.findings)) {
		throw new Error('TruffleHog report is missing its findings list.');
	}

	// With files left out, the detector totals can't be split by file, so count the remaining findings.
	let keptSecrets = secretCount;
	if (skipFiles.size > 0) {
		const detectorCounts = new Map<string, number>();
		keptSecrets = 0;
		for (const finding of trufflehog.findings) {
			if (!isObject(finding) || skipFiles.has(relativeFindingPath(finding.file))) {
				continue;
			}
			const name = String(finding.detector ?? 'Unknown');
			detectorCounts.set(name, (detectorCounts.get(name) ?? 0) + 1);
			keptSecrets++;
		}
		for (const [name, count] of detectorCounts) {
			categories.push({ name, scanner: 'TruffleHog', count });
		}
	}

	const fileCounts = new Map<string, number>();

	const countFile = (file: unknown) => {
		const relativePath = relativeFindingPath(file);
		if (!skipFiles.has(relativePath)) {
			fileCounts.set(relativePath, (fileCounts.get(relativePath) ?? 0) + 1);
		}
	};

	for (const finding of opengrep.findings) {
		if (isObject(finding)) {
			countFile(finding.file);
		}
	}

	for (const finding of trufflehog.findings) {
		if (isObject(finding)) {
			countFile(finding.file);
		}
	}

	// Show the files with the most findings first.
	const files: FileSummary[] = [...fileCounts]
		.map(([filePath, count]) => ({ path: filePath, count }))
		.sort((a, b) => b.count - a.count || a.path.localeCompare(b.path));

	// Show the most frequent finding types first.
	categories.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

	return {
		totalFindings: keptOpengrep + keptSecrets,
		categories,
		files
	};
}