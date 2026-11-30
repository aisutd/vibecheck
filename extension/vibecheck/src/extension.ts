// Imports 'vscode' module that contains VS Code extension API and reference it with the alias vscode in your code below
import * as vscode from 'vscode';
import { execFile } from "child_process";
import { registerFixDiff, showFix } from "./fixDiff";

// Importing spawn from node:child_process to run external commands for scanning codebase
import { spawn } from 'node:child_process';
import * as os from 'node:os';
import * as path from 'node:path';
import { loadReports, type ScanSummary } from './reports';
import { writeScanFindings } from './scanFindings';
import {rmSync} from 'node:fs';

import { findPython } from './python';

// VS Code calls this method when the VibeCheck extension is activated
export function activate(context: vscode.ExtensionContext) {
	// Outputs to console when extension is activated
	console.log('VibeCheck extension is now active.');

	const provider = new VibeCheckSidebar(context.extensionUri);

	context.subscriptions.push(
		vscode.window.registerWebviewViewProvider(VibeCheckSidebar.viewType, provider)
	);

	// Method for scanning codebase using opengrep and trufflehog
	context.subscriptions.push(
		vscode.commands.registerCommand('vibecheck.scan', () => provider.scan())
	);

	// Registering the fix diff provider
	registerFixDiff(context);
		context.subscriptions.push(
		vscode.commands.registerCommand('vibecheck.fixCurrentFile', async () => {
			const editor = vscode.window.activeTextEditor;
			if (!editor) {
				vscode.window.showWarningMessage('Open a file first.');
				return;
			}
			await provider.fix(editor.document.uri);
		})
	);
}

// Runs the Gemini fix script on a file and opens the result in a diff view.
async function fixFile(uri: vscode.Uri, extensionPath: string): Promise<void> {
	const doc = await vscode.workspace.openTextDocument(uri);
	const fileName = path.basename(uri.fsPath);

	if (doc.isDirty) {
		vscode.window.showWarningMessage(`Save ${fileName} first, then run VibeCheck.`);
		return;
	}

	// extension lives at <repo>/extension/vibecheck
	const repoRoot = path.resolve(extensionPath, '..', '..');
	const python = findPython(repoRoot);
	const script = path.join(repoRoot, 'dataset', 'gemini', 'fix_and_diff.py');

	// The scan writes its reports into the project folder; pass it so the fix reuses those findings.
	const projectRoot = vscode.workspace.getWorkspaceFolder(uri)?.uri.fsPath;
	const scriptArgs = ['-X', 'utf8', script, uri.fsPath, '--stdout'];
	if (projectRoot) {
		scriptArgs.push('--reports-dir', projectRoot);
	}

	await vscode.window.withProgress(
		{ location: vscode.ProgressLocation.Notification, title: `VibeCheck: generating and validating a fix for ${fileName}...` },
		() =>
			new Promise<void>((resolve) => {
				execFile(
					python,
						scriptArgs,
					{
						cwd: repoRoot,
						timeout: 780_000, // Gemini plus up to 300 seconds per scanner.
						maxBuffer: 10 * 1024 * 1024,
						env: {
							...process.env,
							PATH: [
								path.join(os.homedir(), '.opengrep', 'cli', 'latest'),
								process.env.PATH ?? ''
							].join(path.delimiter)
						}
					},
					async (error, stdout, stderr) => {
						try {
							if (error) {
								vscode.window.showErrorMessage(
									`VibeCheck failed: ${stderr || error.message}`
								);
							} else {
								await showFix(uri, stdout);
							}
						} catch (error) {
							const message = error instanceof Error
								? error.message
								: String(error);

							vscode.window.showErrorMessage(
								`Could not display the fix: ${message}`
							);
						} finally {
							resolve();
						}
					}
				);
			})
	);
}

// Webview provider that extends from VS Code Webview View Provider
class VibeCheckSidebar implements vscode.WebviewViewProvider {
	
	public static readonly viewType = 'vibecheck.sidebar';

	private view?: vscode.WebviewView;
	private latestSummary?: ScanSummary;

	// True while a scan is running, so a second click can't start an overlapping scan.
	private scanning = false;

	// Used to trigger animation when fixing set to true
	private fixing = false;

	// Constructor for the VibeCheckSidebar class that takes an extensionUri parameter and assigns it to a private member variable
	constructor(private readonly extensionUri: vscode.Uri) {}
	
	// Method that sets up the webview when the sidebar is opened, including HTML content and message listeners for scan and edit commands.
	public resolveWebviewView(webviewView: vscode.WebviewView, context: vscode.WebviewViewResolveContext, token: vscode.CancellationToken) {
		this.view = webviewView;

		// Enabling scripts in the webview to allow for interactivity with buttons in HTML.
		webviewView.webview.options = {
			enableScripts: true,
		};

		// Creating a message listener to handle messages sent from the webview to the extension.
		const listener = webviewView.webview.onDidReceiveMessage((message) => {
			if (message.command === 'scan') {
				this.scan();
			}

			// Fix button in the files list.
			if (message.command === 'fix' && typeof message.file === 'string') {
				void this.fixFromSidebar(message.file);
			}

			// Restore the loading state and saved results when the sidebar reopens.
			if (message.command === 'ready') {
				webviewView.webview.postMessage({
					type: 'scanState',
					scanning: this.scanning
				});
				webviewView.webview.postMessage({
					type: 'fixState',
					fixing: this.fixing
				});
				if (this.latestSummary) {
					webviewView.webview.postMessage({
						type: 'scanResults',
						summary: this.latestSummary
					});
				}
			}
		});

		webviewView.onDidDispose(() => {listener.dispose();});

		// Wordmark logo for webview
		const logoUri = webviewView.webview.asWebviewUri(
			vscode.Uri.joinPath(
				this.extensionUri,
				'media',
				'vibecheck-wordmark.svg'
			)
		);
		
		// Resting image when scan is not running.
		const restingUri = webviewView.webview.asWebviewUri(
			vscode.Uri.joinPath(this.extensionUri, 'media', 'resting.png')
		);

		// Dig animation when scan is running.
		const digUri = webviewView.webview.asWebviewUri(
			vscode.Uri.joinPath(this.extensionUri, 'media', 'scan.png')
		);

		// Fix animation when clicking fix button
		const fixUri = webviewView.webview.asWebviewUri(
			vscode.Uri.joinPath(this.extensionUri, 'media', 'fix.png')
		);

		// HTML content for the webview.
		webviewView.webview.html = `
			<!DOCTYPE html>
			<html lang="en">
				<head>
					<meta charset="UTF-8">
					<meta name="viewport" content="width=device-width, initial-scale=1.0">
					<title>VibeCheck</title>

					<!-- Adding CSS styles for the webview -->
					<style>
						/*
						 * Theme tokens. Backgrounds, text and lines come from the VS Code theme (no tint);
						 * the accents (sage, red, issue colors) follow the design mockup.
						 * High-contrast themes fall back entirely to VS Code's own colors.
						 */
						body {
							--vc-bg: var(--vscode-sideBar-background);
							--vc-band: color-mix(in srgb, var(--vc-bg) 72%, #000);
							--vc-panel: color-mix(in srgb, var(--vc-bg) 94%, var(--vscode-foreground));
							--vc-border: color-mix(in srgb, var(--vscode-foreground) 18%, transparent);
							--vc-row-line: color-mix(in srgb, var(--vscode-foreground) 9%, transparent);
							--vc-title: var(--vscode-foreground);
							--vc-text: var(--vscode-foreground);
							--vc-muted: var(--vscode-descriptionForeground);
							--vc-dim: color-mix(in srgb, var(--vscode-descriptionForeground) 75%, transparent);
							--vc-sage: #B7CA92;
							--vc-sage-shadow: #474E3D;
							--vc-btn-bg: color-mix(in srgb, var(--vc-bg) 92%, var(--vscode-foreground));
							--vc-btn-hover: color-mix(in srgb, var(--vc-bg) 86%, var(--vscode-foreground));
							--vc-btn-text: var(--vscode-foreground);
							--vc-btn-border: color-mix(in srgb, var(--vscode-foreground) 18%, transparent);
							--vc-btn-shadow: color-mix(in srgb, var(--vc-bg) 60%, #000);
							--vc-red: #E3968A;
							--vc-red-bg: color-mix(in srgb, #E3968A 16%, var(--vc-bg));
							--vc-block-off: color-mix(in srgb, var(--vscode-foreground) 10%, transparent);
							--vc-file-1: color-mix(in srgb, var(--vc-bg) 91%, #B7CA92);
							--vc-file-2: color-mix(in srgb, var(--vc-bg) 91%, #CB9C69);
							--vc-file-3: color-mix(in srgb, var(--vc-bg) 91%, #8C929A);
							--vc-file-4: color-mix(in srgb, var(--vc-bg) 91%, #EBD3A6);
							--vc-cat-1: #DCB174;
							--vc-cat-2: #809FE3;
							--vc-cat-3: #D3CB8F;
							--vc-cat-4: #B19ADD;
							--vc-cat-5: #CB9C69;
							--vc-cat-6: #78B7C5;
							--vc-cat-7: #EBD3A6;
							--vc-cat-8: #CF91B3;
							--vc-cat-9: #B68458;
							--vc-cat-10: #AEC6CF;
							--vc-sans: var(--vscode-font-family), -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
							--vc-mono: var(--vscode-editor-font-family), ui-monospace, "SF Mono", Menlo, Consolas, monospace;
						}
						body.vscode-light {
							--vc-band: color-mix(in srgb, var(--vc-bg) 95%, #000);
							--vc-btn-shadow: color-mix(in srgb, var(--vc-bg) 85%, #000);
							--vc-sage: #5C7636;
							--vc-sage-shadow: #D5DEC0;
							--vc-red: #A64B3D;
							--vc-red-bg: color-mix(in srgb, #A64B3D 12%, var(--vc-bg));
							--vc-file-1: color-mix(in srgb, var(--vc-bg) 86%, #B7CA92);
							--vc-file-2: color-mix(in srgb, var(--vc-bg) 86%, #CB9C69);
							--vc-file-3: color-mix(in srgb, var(--vc-bg) 86%, #8C929A);
							--vc-file-4: color-mix(in srgb, var(--vc-bg) 86%, #EBD3A6);
							--vc-cat-1: #A87A2E;
							--vc-cat-2: #4E6FB8;
							--vc-cat-3: #8E7F2E;
							--vc-cat-4: #7C62B0;
							--vc-cat-5: #9E6E3E;
							--vc-cat-6: #3F8798;
							--vc-cat-7: #8E7440;
							--vc-cat-8: #A65D86;
							--vc-cat-9: #8A5A32;
							--vc-cat-10: #5F7F8C;
						}
						body.vscode-high-contrast,
						body.vscode-high-contrast-light {
							--vc-bg: var(--vscode-sideBar-background);
							--vc-band: var(--vscode-sideBar-background);
							--vc-panel: var(--vscode-sideBar-background);
							--vc-border: var(--vscode-contrastBorder);
							--vc-row-line: var(--vscode-contrastBorder);
							--vc-title: var(--vscode-foreground);
							--vc-text: var(--vscode-foreground);
							--vc-muted: var(--vscode-descriptionForeground);
							--vc-dim: var(--vscode-descriptionForeground);
							--vc-sage: var(--vscode-textLink-foreground);
							--vc-sage-shadow: transparent;
							--vc-btn-bg: var(--vscode-button-background);
							--vc-btn-hover: var(--vscode-button-hoverBackground);
							--vc-btn-text: var(--vscode-button-foreground);
							--vc-btn-border: var(--vscode-contrastBorder);
							--vc-btn-shadow: transparent;
							--vc-red: var(--vscode-errorForeground);
							--vc-red-bg: transparent;
							--vc-block-off: var(--vscode-contrastBorder);
							--vc-file-1: var(--vc-bg);
							--vc-file-2: var(--vc-bg);
							--vc-file-3: var(--vc-bg);
							--vc-file-4: var(--vc-bg);
						}
						body {
							margin: 0;
							padding: 0 21px 24px;
							font-family: var(--vc-sans);
							font-size: 13px;
							line-height: 1.5;
							color: var(--vc-text);
							background: var(--vc-bg);
						}
						p {
							margin: 0;
						}
						button {
							font-family: var(--vc-sans);
						}
						.visually-hidden {
							position: absolute;
							width: 1px;
							height: 1px;
							overflow: hidden;
							clip: rect(0 0 0 0);
							white-space: nowrap;
						}

						/* Header: pixel wordmark on a 52px bar with a divider */
						.header {
							display: flex;
							align-items: center;
							height: 52px;
							margin: 0 -21px;
							padding: 0 21px;
							border-bottom: 1px solid var(--vc-border);
						}
						.pixel-text {
							display: block;
							shape-rendering: crispEdges;
							fill: var(--vc-sage);
							filter: drop-shadow(1px 1px 0 var(--vc-sage-shadow));
						}
						.wordmark {
							height: 12px;
							width: auto;
						}

						/* Intro: centered muted copy */
						.intro {
							margin: 28px auto 0;
							max-width: 260px;
							text-align: center;
							font-size: 13px;
							line-height: 1.55;
							color: var(--vc-muted);
						}

						/* Button: dark, outlined, centered (as "Cancel scan" / "Scan workspace") */
						.actions {
							display: flex;
							justify-content: center;
							margin-top: 22px;
						}
						.actions button {
							height: 33px;
							padding: 0 18px;
							border: 1px solid var(--vc-btn-border);
							border-radius: 2px;
							background: var(--vc-btn-bg);
							box-shadow: 0 2px 0 var(--vc-btn-shadow);
							color: var(--vc-btn-text);
							font-size: 14px;
							font-weight: 600;
							cursor: pointer;
						}
						.actions button:hover {
							background: var(--vc-btn-hover);
						}
						.actions button:focus-visible,
						.fix-button:focus-visible {
							outline: 2px solid var(--vscode-focusBorder);
							outline-offset: 2px;
						}
						.actions button[hidden] {
							display: none;
						}
						.actions button:disabled {
							opacity: 0.55;
							cursor: not-allowed;
						}

						/* Scan progress: label row, block meter, mono footnote row */
						#scan-loading {
							margin-top: 26px;
						}
						#scan-loading[hidden] {
							display: none;
						}
						#scan-status {
							font-size: 13px;
							color: var(--vc-muted);
						}
						.meter {
							display: grid;
							grid-template-columns: repeat(22, 1fr);
							gap: 3px;
							height: 7px;
						}
						.scan-track {
							position: relative;
							margin-top: 10px;
							container-type: inline-size;
							--vc-block: calc((100cqw - 63px) / 22);
							background: repeating-linear-gradient(90deg,
								var(--vc-block-off) 0 var(--vc-block),
								transparent var(--vc-block) calc(var(--vc-block) + 3px));
						}
						.scan-fill {
							position: absolute;
							inset: 0 auto 0 0;
							background: repeating-linear-gradient(90deg,
								var(--vc-sage) 0 var(--vc-block),
								transparent var(--vc-block) calc(var(--vc-block) + 3px));
							animation: scan-fill 6.6s steps(23, jump-none) infinite;
						}
						@keyframes scan-fill {
							from {width: 0;}
							to {width: 100%;}
						}
						@media (prefers-reduced-motion: reduce) {
							.scan-fill {animation: none; width: 50%;}
						}
						.scan-meta {
							display: flex;
							justify-content: space-between;
							margin-top: 10px;
							font-family: var(--vc-mono);
							font-size: 11px;
							color: var(--vc-muted);
						}

						/* Results */
						#scan-results {
							margin: 28px -21px 0;
							padding: 20px 21px 0;
							border-top: 1px solid var(--vc-border);
						}
						.results-title {
							margin: 0;
							font-size: 14px;
							font-weight: 600;
							color: var(--vc-text);
						}
						/* Summary card: big pixel number + label (as the mockup's summary cards) */
						#findings-total {
							display: flex;
							align-items: center;
							gap: 16px;
							margin-top: 14px;
							padding: 16px 18px;
							border: 1px solid var(--vc-border);
							background: var(--vc-bg);
							font-size: 13px;
							font-weight: 600;
							color: var(--vc-sage);
						}
						.findings-number {
							display: inline-flex;
						}
						.findings-number svg {
							height: 18px;
							width: auto;
						}
						.distribution-caption {
							margin-top: 20px;
							font-family: var(--vc-mono);
							font-size: 11px;
							letter-spacing: 0.08em;
							text-transform: uppercase;
							color: var(--vc-muted);
						}
						#findings-strip {
							margin: 8px 0 24px;
						}
						#findings-strip[hidden],
						.distribution-caption[hidden] {
							display: none;
						}
						.strip-segment {
							display: grid;
							grid-template-columns: subgrid;
						}
						.strip-block {
							background: currentColor;
						}

						/* Dark full-width label band (as "FINDINGS 5") */
						.findings-header {
							display: flex;
							justify-content: space-between;
							margin: 0 -21px;
							padding: 11px 21px;
							background: var(--vc-band);
							font-family: var(--vc-mono);
							font-size: 11px;
							letter-spacing: 0.08em;
							text-transform: uppercase;
							color: var(--vc-muted);
						}
						.findings-header[hidden] {
							display: none;
						}

						/* Finding and file rows: badge line, title, mono detail line */
						#findings-list {
							padding: 0;
							margin: 0 -21px;
						}
						#findings-list li {
							list-style: none;
							padding: 16px 21px;
							border-bottom: 1px solid var(--vc-row-line);
						}
						.row-meta {
							display: flex;
							align-items: center;
							gap: 10px;
						}
						.badge {
							padding: 2px 7px;
							border-radius: 2px;
							font-family: var(--vc-mono);
							font-size: 11px;
							font-weight: 700;
							letter-spacing: 0.06em;
							text-transform: uppercase;
							background: color-mix(in srgb, currentColor 16%, var(--vc-bg));
						}
						.file-count {
							color: var(--vc-red);
							background: var(--vc-red-bg);
						}
						.row-code {
							font-family: var(--vc-mono);
							font-size: 11px;
							color: var(--vc-dim);
						}
						.row-title {
							margin-top: 8px;
							font-size: 14px;
							font-weight: 600;
							color: var(--vc-text);
							overflow-wrap: anywhere;
						}
						.row-detail {
							margin-top: 4px;
							font-family: var(--vc-mono);
							font-size: 11px;
							color: var(--vc-muted);
							overflow-wrap: anywhere;
						}
						#files-section {
							margin-top: 24px;
						}
						/*
						 * Files: overlapping folder dividers, outlined like the mockup's boxes. Each tab carries the
						 * file's name; hovering (or keyboard-focusing) a folder opens it to show the issue count and Fix.
						 */
						#files-list {
							padding: 0;
							margin: 36px 0 0;
						}
						#files-list li {
							--vc-file: var(--vc-file-1);
							--vc-tab-left: 0%;
							list-style: none;
							position: relative;
							margin: 0;
							padding: 10px 14px 18px;
							border: 1px solid var(--vc-border);
							border-radius: 2px;
							background: var(--vc-file);
							outline: none;
						}
						/* Next folder's tab overlaps the bottom of the one before it, like stacked dividers. */
						#files-list li + li {
							margin-top: 18px;
						}
						#files-list li:last-child {
							padding-bottom: 12px;
						}
						#files-list li:nth-child(4n+1) { border-top-left-radius: 0; }
						#files-list li:nth-child(4n+2) { --vc-file: var(--vc-file-2); --vc-tab-left: 16%; }
						#files-list li:nth-child(4n+3) { --vc-file: var(--vc-file-3); --vc-tab-left: 32%; }
						#files-list li:nth-child(4n+4) { --vc-file: var(--vc-file-4); --vc-tab-left: 48%; }
						#files-list li:hover,
						#files-list li:focus-within {
							border-color: color-mix(in srgb, var(--vc-sage) 55%, var(--vc-border));
						}
						#files-list li:focus-visible {
							outline: 1px solid var(--vscode-focusBorder);
							outline-offset: 2px;
						}
						/* The tab: file name, outlined on three sides and sharing the folder's fill. */
						.file-tab {
							position: absolute;
							bottom: 100%;
							left: var(--vc-tab-left);
							box-sizing: border-box;
							max-width: calc(100% - var(--vc-tab-left) - 8px);
							margin: 0 0 -1px -1px;
							padding: 6px 12px 5px;
							border: 1px solid var(--vc-border);
							border-bottom: 0;
							border-radius: 2px 2px 0 0;
							background: var(--vc-file);
							font-size: 13px;
							font-weight: 600;
							line-height: 1.3;
							color: var(--vc-text);
							white-space: nowrap;
							overflow: hidden;
							text-overflow: ellipsis;
						}
						#files-list li:hover .file-tab,
						#files-list li:focus-within .file-tab {
							border-color: color-mix(in srgb, var(--vc-sage) 55%, var(--vc-border));
						}
						.file-name.row-detail {
							margin-top: 0;
						}
						/* Hidden until hover/focus: issue count and Fix, opened with a short height transition. */
						.file-reveal {
							display: grid;
							grid-template-rows: 0fr;
							transition: grid-template-rows 180ms ease;
						}
						.file-reveal > .row-meta {
							min-height: 0;
							overflow: hidden;
							visibility: hidden;
							transition: visibility 180ms;
						}
						.file-reveal > .row-meta > * {
							margin-top: 12px;
						}
						#files-list li:hover .file-reveal,
						#files-list li:focus-within .file-reveal {
							grid-template-rows: 1fr;
						}
						#files-list li:hover .file-reveal > .row-meta,
						#files-list li:focus-within .file-reveal > .row-meta {
							visibility: visible;
						}
						@media (prefers-reduced-motion: reduce) {
							.file-reveal,
							.file-reveal > .row-meta {
								transition: none;
							}
						}
						#files-section[hidden] {
							display: none;
						}
						/* Fix: sage text action (as "Fix available" / "Review fix →") */
						.fix-button {
							margin-left: auto;
							padding: 0;
							border: 0;
							background: none;
							font-size: 13px;
							font-weight: 500;
							color: var(--vc-sage);
							cursor: pointer;
						}
						.fix-button::after {
							content: "  →";
							white-space: pre;
						}
						.fix-button:hover {
							text-decoration: underline;
						}
						.resting-scene {
							width: 100%;
							max-width: 320px;
							aspect-ratio: 320 / 144;
							margin: 16px auto 0;
							background-image: url('${restingUri}');
							background-size: 500% 100%;
							background-repeat: no-repeat;
							image-rendering: pixelated;
							animation: resting-frames 0.5s step-end infinite;
						}
						@keyframes resting-frames {
							0%   { background-position: 0% 0; }
							20%  { background-position: 25% 0; }
							40%  { background-position: 50% 0; }
							60%  { background-position: 75% 0; }
							80%  { background-position: 100% 0; }
							100% { background-position: 100% 0; }
						}
					</style>
				</head>

				<body>
					<!-- Header bar with the pixel wordmark. -->
					<div class="header">
						<svg class="pixel-text wordmark" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 59 7" role="img" aria-label="VibeCheck"><rect x="0" y="0" width="1" height="5"/><rect x="1" y="5" width="1" height="1"/><rect x="2" y="6" width="1" height="1"/><rect x="3" y="5" width="1" height="1"/><rect x="4" y="0" width="1" height="5"/><rect x="7" y="0" width="1" height="1"/><rect x="7" y="6" width="1" height="1"/><rect x="8" y="0" width="1" height="7"/><rect x="9" y="0" width="1" height="1"/><rect x="9" y="6" width="1" height="1"/><rect x="12" y="0" width="1" height="7"/><rect x="13" y="0" width="1" height="1"/><rect x="13" y="3" width="1" height="1"/><rect x="13" y="6" width="1" height="1"/><rect x="14" y="0" width="1" height="1"/><rect x="14" y="3" width="1" height="1"/><rect x="14" y="6" width="1" height="1"/><rect x="15" y="0" width="1" height="1"/><rect x="15" y="3" width="1" height="1"/><rect x="15" y="6" width="1" height="1"/><rect x="16" y="1" width="1" height="2"/><rect x="16" y="4" width="1" height="2"/><rect x="19" y="0" width="1" height="7"/><rect x="20" y="0" width="1" height="1"/><rect x="20" y="3" width="1" height="1"/><rect x="20" y="6" width="1" height="1"/><rect x="21" y="0" width="1" height="1"/><rect x="21" y="3" width="1" height="1"/><rect x="21" y="6" width="1" height="1"/><rect x="22" y="0" width="1" height="1"/><rect x="22" y="3" width="1" height="1"/><rect x="22" y="6" width="1" height="1"/><rect x="23" y="0" width="1" height="1"/><rect x="23" y="6" width="1" height="1"/><rect x="26" y="1" width="1" height="5"/><rect x="27" y="0" width="1" height="1"/><rect x="27" y="6" width="1" height="1"/><rect x="28" y="0" width="1" height="1"/><rect x="28" y="6" width="1" height="1"/><rect x="29" y="0" width="1" height="1"/><rect x="29" y="6" width="1" height="1"/><rect x="30" y="0" width="1" height="1"/><rect x="30" y="6" width="1" height="1"/><rect x="33" y="0" width="1" height="7"/><rect x="34" y="3" width="1" height="1"/><rect x="35" y="3" width="1" height="1"/><rect x="36" y="3" width="1" height="1"/><rect x="37" y="0" width="1" height="7"/><rect x="40" y="0" width="1" height="7"/><rect x="41" y="0" width="1" height="1"/><rect x="41" y="3" width="1" height="1"/><rect x="41" y="6" width="1" height="1"/><rect x="42" y="0" width="1" height="1"/><rect x="42" y="3" width="1" height="1"/><rect x="42" y="6" width="1" height="1"/><rect x="43" y="0" width="1" height="1"/><rect x="43" y="3" width="1" height="1"/><rect x="43" y="6" width="1" height="1"/><rect x="44" y="0" width="1" height="1"/><rect x="44" y="6" width="1" height="1"/><rect x="47" y="1" width="1" height="5"/><rect x="48" y="0" width="1" height="1"/><rect x="48" y="6" width="1" height="1"/><rect x="49" y="0" width="1" height="1"/><rect x="49" y="6" width="1" height="1"/><rect x="50" y="0" width="1" height="1"/><rect x="50" y="6" width="1" height="1"/><rect x="51" y="0" width="1" height="1"/><rect x="51" y="6" width="1" height="1"/><rect x="54" y="0" width="1" height="7"/><rect x="55" y="3" width="1" height="1"/><rect x="56" y="2" width="1" height="1"/><rect x="56" y="4" width="1" height="1"/><rect x="57" y="1" width="1" height="1"/><rect x="57" y="5" width="1" height="1"/><rect x="58" y="0" width="1" height="1"/><rect x="58" y="6" width="1" height="1"/></svg>
					</div>

					<p class="intro">Find security issues and vulnerabilities in your codebase, then review suggested fixes.</p>

					<div class = "actions">
						<button id = "scan-button">Run scan</button>
					</div>

					<div id="mascot-scene" class="resting-scene" aria-hidden="true"></div>

					<!-- Show scanning progress beneath the Run scan button. -->
					<div id="scan-loading" hidden>
						<p id="scan-status" role="status">Scanning your codebase…</p>

						<div class="meter scan-track"
							role="progressbar"
							aria-label="Scanning your codebase">
							<div class="scan-fill"></div>
						</div>

						<div class="scan-meta" aria-hidden="true">
							<span>opengrep · trufflehog</span>
							<span id="scan-elapsed">00:00</span>
						</div>
					</div>

					<!-- Section to display summarized horizontal bar chart and findings with their counts. Hidden by default until scan results are available. -->
					<section id="scan-results" hidden>
						<h2 class="results-title">Scan results</h2>
						<p id = "findings-total"></p>
						<p class = "distribution-caption">Total findings</p>
						<div id = "findings-strip" class = "meter" aria-label = "Findings by issue type"></div>
						<div class = "findings-header">
							<span>Issue type</span>
							<span>Count</span>
						</div>
						<ul id="findings-list"></ul>

						<!-- Files Hidden until there are files to show. -->
						<div id="files-section" hidden>
							<div class="findings-header">
								<span>Files</span>
							</div>
							<ul id="files-list"></ul>
						</div>
					</section>

					<!-- Adding listener for button clicks to trigger scan edit command -->
					<script>
						const vscode = acquireVsCodeApi();
						const scanButton = document.getElementById('scan-button');

						// For animating the mascot when scanning is in progress.
						const mascotScene = document.getElementById('mascot-scene');

						const animations = {
							scan: {
								image: new Image(),
								frames: 111,
								loopStart: 40,
								loopEnd: 74
							},
							fix: {
								image: new Image(),
								frames: 72,
								loopStart: 28,
								loopEnd: 36
							}
						};

						let animationTimer;
						let activeAnimation = null;
						let currentFrame = 1;

						let scanIsRunning = false;
						let fixIsRunning = false;

						function applyBusyState() {
							const busy = scanIsRunning || fixIsRunning;

							scanButton.disabled = busy;
							scanButton.textContent = scanIsRunning
								? 'Scanning…'
								: 'Run scan';

							document.querySelectorAll('.fix-button').forEach(button => {
								button.disabled = busy;
							});
						}

						function restoreSleeping() {
							clearInterval(animationTimer);
							animationTimer = undefined;
							activeAnimation = null;

							mascotScene.style.removeProperty('animation');
							mascotScene.style.removeProperty('background-image');
							mascotScene.style.removeProperty('background-size');
							mascotScene.style.removeProperty('background-position');
						}

						function showAnimationFrame() {
							const animation = animations[activeAnimation];
							const position =
								(currentFrame - 1) * 100 / (animation.frames - 1);

							mascotScene.style.backgroundPosition = '0% ' + position + '%';
						}

						function startAnimation(name) {
							const animation = animations[name];

							if (!animation.image.naturalWidth) {
								return;
							}

							if (activeAnimation === name && currentFrame <= animation.loopEnd) {
								return;
							}

							clearInterval(animationTimer);
							activeAnimation = name;
							currentFrame = 1;

							mascotScene.style.animation = 'none';
							mascotScene.style.backgroundImage =
								'url("' + animation.image.src + '")';
							mascotScene.style.backgroundSize =
								'100% ' + (animation.frames * 100) + '%';

							showAnimationFrame();

							animationTimer = setInterval(() => {
								const running = activeAnimation === 'scan'
									? scanIsRunning
									: fixIsRunning;

								if (currentFrame === animation.loopEnd && running) {
									currentFrame = animation.loopStart;
								} else if (currentFrame < animation.frames) {
									currentFrame += 1;
								} else {
									restoreSleeping();
									return;
								}

								showAnimationFrame();
							}, 100);
						}

						animations.scan.image.addEventListener('load', () => {
							if (scanIsRunning) {
								startAnimation('scan');
							}
						});

						animations.fix.image.addEventListener('load', () => {
							if (fixIsRunning) {
								startAnimation('fix');
							}
						});

						animations.scan.image.src = '${digUri}';
						animations.fix.image.src = '${fixUri}';

						// Predefined colors for different issue types in the findings summary.
						// Badge amber/yellow from the design plus the original project palette and the squirrel's browns.
						// Each is a CSS variable so light and dark themes can use their own shade.
						const issueColors = ['var(--vc-cat-1)', 'var(--vc-cat-2)', 'var(--vc-cat-3)', 'var(--vc-cat-4)', 'var(--vc-cat-5)', 'var(--vc-cat-6)', 'var(--vc-cat-7)', 'var(--vc-cat-8)', 'var(--vc-cat-9)', 'var(--vc-cat-10)'];

						// 5x7 pixel digits used to draw the total findings number.
						const pixelDigits = {'0':['.XXX.','X...X','X..XX','X.X.X','XX..X','X...X','.XXX.'],'1':['..X..','.XX..','..X..','..X..','..X..','..X..','.XXX.'],'2':['.XXX.','X...X','....X','...X.','..X..','.X...','XXXXX'],'3':['XXXX.','....X','....X','.XXX.','....X','....X','XXXX.'],'4':['...X.','..XX.','.X.X.','X..X.','XXXXX','...X.','...X.'],'5':['XXXXX','X....','XXXX.','....X','....X','X...X','.XXX.'],'6':['.XXX.','X....','X....','XXXX.','X...X','X...X','.XXX.'],'7':['XXXXX','....X','...X.','..X..','.X...','.X...','.X...'],'8':['.XXX.','X...X','X...X','.XXX.','X...X','X...X','.XXX.'],'9':['.XXX.','X...X','X...X','.XXXX','....X','....X','.XXX.']};

						// Builds an SVG of pixel blocks for a number, using SVG elements only (no innerHTML).
						function pixelNumber(value) {
							const svgNS = 'http://www.w3.org/2000/svg';
							const digits = String(value);
							const svg = document.createElementNS(svgNS, 'svg');
							svg.setAttribute('class', 'pixel-text');
							svg.setAttribute('viewBox', '0 0 ' + (digits.length * 6 - 1) + ' 7');
							svg.setAttribute('aria-hidden', 'true');
							digits.split('').forEach((digit, index) => {
								const rows = pixelDigits[digit] || [];
								rows.forEach((row, y) => {
									row.split('').forEach((cell, x) => {
										if (cell !== 'X') {
											return;
										}
										const block = document.createElementNS(svgNS, 'rect');
										block.setAttribute('x', String(index * 6 + x));
										block.setAttribute('y', String(y));
										block.setAttribute('width', '1');
										block.setAttribute('height', '1');
										svg.appendChild(block);
									});
								});
							});
							return svg;
						}

						// Splits a 22-block meter between categories by their share of findings (largest remainder),
						// giving every category at least one block so none disappear.
						function blocksPerCategory(categories, total) {
							const slots = Math.max(22, categories.length);
							const exact = categories.map(category => category.count / total * slots);
							const blocks = exact.map(value => Math.max(1, Math.floor(value)));
							let left = slots - blocks.reduce((sum, value) => sum + value, 0);
							const order = exact
								.map((value, index) => ({ index, rest: value - Math.floor(value) }))
								.sort((a, b) => b.rest - a.rest);
							for (let i = 0; left > 0 && order.length > 0; i = (i + 1) % order.length, left--) {
								blocks[order[i].index]++;
							}
							for (let i = blocks.length - 1; left < 0 && i >= 0; i--) {
								while (blocks[i] > 1 && left < 0) {
									blocks[i]--;
									left++;
								}
							}
							return { slots, blocks };
						}

						// Elapsed-time display under the progress meter (display only).
						let elapsedTimer;
						function startElapsed() {
							const elapsed = document.getElementById('scan-elapsed');
							const started = Date.now();
							const tick = () => {
								const seconds = Math.floor((Date.now() - started) / 1000);
								elapsed.textContent = String(Math.floor(seconds / 60)).padStart(2, '0') + ':' + String(seconds % 60).padStart(2, '0');
							};
							clearInterval(elapsedTimer);
							tick();
							elapsedTimer = setInterval(tick, 1000);
						}

						// Map to store the assigned color for each unique issue type based on its scanner and name.
						const colorByIssue = new Map();

						function getIssueColor(category) {
							const key = category.scanner + ':' + category.name;

							if (!colorByIssue.has(key)) {
								const color = issueColors[colorByIssue.size % issueColors.length];
								colorByIssue.set(key, color);
							}

							return colorByIssue.get(key);
						}

						// Adding event listeners for the scan button to send messages to the extension when clicked.
						scanButton.addEventListener('click', () => {
							vscode.postMessage({ command: 'scan' });
						});

						// Adding a message listener to receive scan results from the extension and update the webview with the findings summary.
						window.addEventListener('message', event => {
							const message = event.data;

							if (message.type === 'fixState') {
								fixIsRunning = Boolean(message.fixing);

								if (fixIsRunning) {
									startAnimation('fix');
								}

								applyBusyState();
								return;
							}

							// Showing scan loading bar and disable the buttons while scanning.
							if (message.type === 'scanState') {
								scanIsRunning = Boolean(message.scanning);

								if (scanIsRunning) {
									startAnimation('scan');
									startElapsed();
								} else {
									clearInterval(elapsedTimer);
								}

								document.getElementById('scan-loading').hidden =
									!scanIsRunning;

								applyBusyState();
								return;
							}

							// Ignoring messages that are not scan results and exiting the listener early.
							if (message.type !== 'scanResults') {
								return;
							}

							const results = document.getElementById('scan-results');
							const total = document.getElementById('findings-total');
							const list = document.getElementById('findings-list');

							// Show the scan results section and clear any previous findings.
							results.hidden = false;
							list.replaceChildren();

							// Hides the findings strip and header when there are no findings to display. Replaces the findings strip with a new one to ensure it is empty before adding new segments.
							const strip = document.getElementById('findings-strip');
							strip.replaceChildren();

							// Evaluates whether findings exist. Strip remains hidden if there are no findings, and the findings header is also hidden. If findings exist, the findings strip and header are shown.
							const hasFindings = message.summary.totalFindings > 0;
							strip.hidden = !hasFindings;

							document.querySelector('.distribution-caption').hidden = !hasFindings;
							document.querySelector('.findings-header').hidden = !hasFindings;

							const findingCount = message.summary.totalFindings;

							const number = document.createElement('span');
							number.className = 'findings-number';
							// Pixel digits for the eye, plain text for screen readers.
							const numberText = document.createElement('span');
							numberText.className = 'visually-hidden';
							numberText.textContent = String(findingCount);
							number.append(pixelNumber(findingCount), numberText);

							const caption = document.createElement('span');
							caption.textContent = findingCount === 1
								? 'finding detected'
								: 'findings detected';

							total.replaceChildren(number, caption);

							// Block meter layout for the findings strip.
							const meter = blocksPerCategory(message.summary.categories, message.summary.totalFindings);
							strip.style.gridTemplateColumns = 'repeat(' + meter.slots + ', 1fr)';
							let position = 0;

							// Loop through each category of findings and create a row with a count badge, name, and share of findings.
							for (const category of message.summary.categories) {
								const item = document.createElement('li');
								const color = getIssueColor(category);
								const percentage = category.count / message.summary.totalFindings * 100;
								const blockCount = meter.blocks[position];
								position++;

								// Create a segment of blocks in the findings strip for this category.
								const segment = document.createElement('div');
								segment.className = 'strip-segment';
								segment.style.gridColumn = 'span ' + blockCount;
								segment.style.color = color;
								segment.setAttribute('aria-label', category.name + ': ' + category.count + ' findings');
								for (let i = 0; i < blockCount; i++) {
									const block = document.createElement('span');
									block.className = 'strip-block';
									segment.appendChild(block);
								}
								strip.appendChild(segment);

								// Badge line: count in the category color, plus a short row code.
								const meta = document.createElement('div');
								meta.className = 'row-meta';

								const count = document.createElement('span');
								count.className = 'badge finding-count';
								count.style.color = color;
								count.textContent = category.count + (category.count === 1 ? ' finding' : ' findings');

								const code = document.createElement('span');
								code.className = 'row-code';
								code.textContent = 'VC' + String(position).padStart(3, '0');
								code.setAttribute('aria-hidden', 'true');

								meta.append(count, code);

								// Title: readable issue name. Capitalizing first character for readability.
								const readableName = category.name.replace(/-/g, ' ');
								const displayName = readableName.charAt(0).toUpperCase() + readableName.slice(1);
								const name = document.createElement('div');
								name.className = 'row-title finding-name';
								name.textContent = displayName;

								// Detail line: share of all findings.
								const share = document.createElement('div');
								share.className = 'row-detail';
								share.textContent = Math.round(percentage) + '% of findings';

								item.append(meta, name, share);
								list.appendChild(item);
							}

							// Build the files list.
							const filesSection = document.getElementById('files-section');
							const filesList = document.getElementById('files-list');
							const files = message.summary.files || [];

							filesList.replaceChildren();
							filesSection.hidden = files.length === 0;

							for (const file of files) {
								const fileItem = document.createElement('li');

								// Badge line: issue count and the Fix action.
								const meta = document.createElement('div');
								meta.className = 'row-meta';

								const fileCount = document.createElement('span');
								fileCount.className = 'badge file-count';
								fileCount.textContent = file.count + (file.count === 1 ? ' issue' : ' issues');

								const fixButton = document.createElement('button');
								fixButton.className = 'fix-button';
								fixButton.textContent = 'Fix';
								fixButton.setAttribute('aria-label', 'Fix ' + file.path);

								// Ask the extension to fix this file .
								fixButton.addEventListener('click', () => {
									vscode.postMessage({ command: 'fix', file: file.path });
								});

								meta.append(fileCount, fixButton);

								// Folder tab: the file's name. Body: its full path.
								const fileTitle = document.createElement('div');
								fileTitle.className = 'file-tab';
								fileTitle.textContent = file.path.split('/').pop();
								fileTitle.title = file.path;

								const fileName = document.createElement('div');
								fileName.className = 'row-detail file-name';
								fileName.textContent = file.path;
								fileName.title = file.path;

								// Issue count and Fix sit in a drawer that opens on hover or keyboard focus.
								const reveal = document.createElement('div');
								reveal.className = 'file-reveal';
								reveal.appendChild(meta);

								// Focusable so keyboard users can open the folder and reach Fix.
								fileItem.tabIndex = 0;

								fileItem.append(fileTitle, fileName, reveal);
								filesList.appendChild(fileItem);
							}
							applyBusyState();
						});

						// Tell the extension the webview is ready so it can resend saved results.
						vscode.postMessage({ command: 'ready' });
					</script>
				</body>
    		</html>
		`;
	}

	// Update the scan state and tell the webview to show or hide the loading bar.
	private setScanning(scanning: boolean): void {
		this.scanning = scanning;

		this.view?.webview.postMessage({
			type: 'scanState', scanning
		});
	}

	// Creating Scan function to connect with opengrep and trufflehog runner.py files to scan the codebase for vulnerabilities.
	public scan() {
		// Preliminary check to ensure that a workspace folder is open.
		const folders = vscode.workspace.workspaceFolders;
		if (!folders || folders.length === 0) {
			vscode.window.showErrorMessage('No workspace folder is open. Please open a folder and try again.');
			return;
		}

		// To prevent second scan from starting while one is already running.
		if (this.scanning) {
			vscode.window.showWarningMessage('A scan is already running.');
			return;
		}
		if (this.fixing) {
			vscode.window.showWarningMessage(
				'Wait for the fix to finish before scanning.'
			);
			return;
		}
		this.setScanning(true);

		// Displaying notification message in Debug Console to indicate that a scan has been requested.
		console.log('Preparing to scan the codebase...');

		// Starting target path at first workspace folder in selected codebase
		const targetPath = folders[0].uri.fsPath;

		// Locates the opengrep runner.py file in the opengrep directory relative to the extension's URI and constructs its file system path.
		const opengrepRunnerPath = vscode.Uri.joinPath(
			this.extensionUri,
			'..',
			'opengrep',
			'runner.py'
		).fsPath;

		// Locates the trufflehog runner.py file in the trufflehog directory relative to the extension's URI and constructs its file system path.
		const trufflehogRunnerPath = vscode.Uri.joinPath(
			this.extensionUri,
			'..',
			'trufflehog',
			'trufflehog_runner.py'
		).fsPath;

		// Logging the target path and runner path to console.
		console.log('Project to scan:', targetPath);
		console.log('Opengrep runner:', opengrepRunnerPath);
		console.log('Trufflehog runner:', trufflehogRunnerPath);

		const outputPath = targetPath;
		// Finding two levels up.
		const python = findPython(path.resolve(this.extensionUri.fsPath, '..', '..'));



		// Clearing older reports before starting scan runners.
		try {
			for (const name of ['findings.json', 'trufflehog_report.json']) {
				rmSync(path.join(outputPath, name), { force: true });
			}
		} catch (error) {
			const message = error instanceof Error
				? error.message
				: String(error);

			vscode.window.showErrorMessage(`Could not clear old reports: ${message}`);

			this.setScanning(false);
			return;
		}

		// Runs the Opengrep scanner script with the runner and target paths.
		console.log('Opengrep scan in progress...');
		const opengrepScanner = spawn(
			python,
			[opengrepRunnerPath, targetPath, '--out', outputPath],
			{
				cwd: targetPath,
				env: {
					...process.env,
					PATH: [
						path.join(os.homedir(), '.opengrep', 'cli', 'latest'),
						process.env.PATH ?? ''
					].join(path.delimiter)
				}
			}
		);

		// Runs the Trufflehog scanner script with the runner and target paths.
		console.log('Trufflehog scan in progress...');
		const trufflehogScanner = spawn(
			python,
			[trufflehogRunnerPath, targetPath, '--output', outputPath, '--no-verification'],
			{
				cwd: targetPath,
				env: process.env
			}
		);

		// Log the output of the runners to the debug console.
		opengrepScanner.stdout.on('data', data => {
			console.log('[Opengrep]',data.toString().trim());
		});

		trufflehogScanner.stdout.on('data', data => {
			console.log('[Trufflehog]',data.toString().trim());
		});

		// Log diagnostic output, which may include warnings or errors.
		opengrepScanner.stderr.on('data', data => {
			console.error('[Opengrep]',data.toString().trim());
		});
		trufflehogScanner.stderr.on('data', data => {
			console.error('[Trufflehog]',data.toString().trim());
		});

		let runnersCompleted = 0;
		let scanFailed = false;

		// Display a VS Code notification if runners cannot start.
		opengrepScanner.on('error', error => {
			scanFailed = true;
			vscode.window.showErrorMessage(`Could not start Opengrep runner: ${error.message}`);
		});
		trufflehogScanner.on('error', error => {
			scanFailed = true;
			vscode.window.showErrorMessage(`Could not start Trufflehog runner: ${error.message}`);
		});

		const markRunnerCompleted = async () => {
			runnersCompleted++;

			// Wait until both runners have completed.
			if (runnersCompleted !== 2) {
				return;
			}

			try {
				// Both scanners must succeed before loading their reports.
				if (scanFailed) {
					vscode.window.showErrorMessage('Scan failed. Both Opengrep and TruffleHog must complete successfully.');
					return;
				}

				const summary = await loadReports(outputPath);

				// Saves the scan results so they can be shown again later.
				this.latestSummary = summary;

				// Send the results to the sidebar.
				this.view?.webview.postMessage({
					type: 'scanResults',
					summary
				});

				console.log('Combined scan results:', JSON.stringify(summary, null, 2));
				try {
					await writeScanFindings(outputPath);
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					vscode.window.showWarningMessage(`Scan finished, but the findings file couldn't be written: ${message}`);
				}
			
			} catch (error) {
				const message = error instanceof Error
					? error.message
					: String(error);

				vscode.window.showErrorMessage(
					`Could not load scan results: ${message}`
				);
			} finally {
				this.setScanning(false);
			}
		};

		// Closing the Opengrep scanner process and displaying appropriate messages in VS Code.
		opengrepScanner.once('close', (code, signal) => {
			if (code === 0) {
				console.log('Opengrep runner completed. View report at:', path.join(outputPath, 'findings.json'));
			} 
			else {
				scanFailed = true;
				console.error('Opengrep runner failed:', signal ? 'signal ' + signal : 'exit code ' + code);
			}
			void markRunnerCompleted();
		});

		// Closing the Trufflehog scanner process and displaying appropriate messages in VS Code.
		trufflehogScanner.once('close', (code, signal) => {
			if (code === 0 || code === 1) {
				console.log('Trufflehog runner completed. View report at:', path.join(outputPath, 'trufflehog_report.json'));
			} 
			else {
				scanFailed = true;
				console.error('Trufflehog runner failed:', signal ? 'signal ' + signal : 'exit code ' + code);
			}
			void markRunnerCompleted();
		});
	}

	// Fixes a file chosen from the sidebar's files list.
	public async fix(uri: vscode.Uri): Promise<void> {
		if (this.scanning) {
			vscode.window.showWarningMessage(
				'Wait for the scan to finish before fixing.'
			);
			return;
		}

		if (this.fixing) {
			vscode.window.showWarningMessage(
				'A fix is already running.'
			);
			return;
		}

		if (uri.scheme !== 'file') {
			vscode.window.showWarningMessage(
				'Open a saved local file first.'
			);
			return;
		}

		this.fixing = true;
		this.view?.webview.postMessage({
			type: 'fixState',
			fixing: true
		});

		try {
			await fixFile(uri, this.extensionUri.fsPath);
		} catch (error) {
			const message = error instanceof Error
				? error.message
				: String(error);

			vscode.window.showErrorMessage(
				`Could not fix ${path.basename(uri.fsPath)}: ${message}`
			);
		} finally {
			this.fixing = false;
			this.view?.webview.postMessage({
				type: 'fixState',
				fixing: false
			});
		}
	}

	// Fixes a file chosen from the sidebar's files list.
	private async fixFromSidebar(relativePath: string): Promise<void> {
		const folders = vscode.workspace.workspaceFolders;
		if (!folders || folders.length === 0) {
			vscode.window.showErrorMessage('No workspace folder is open.');
			return;
		}

		// Same folder the scan used, so the relative paths line up.
		const projectRoot = folders[0].uri.fsPath;
		const fullPath = path.resolve(projectRoot, relativePath);

		// Security check: refuse paths that point outside the project folder.
		const insideCheck = path.relative(projectRoot, fullPath);
		if (insideCheck.startsWith('..') || path.isAbsolute(insideCheck)) {
			vscode.window.showErrorMessage('VibeCheck will only fix files inside the open project.');
			return;
		}
		
		// Used for triggering fix animation
		await this.fix(vscode.Uri.file(fullPath));
	}
}

// Method called when VibeCheck extension is deactivated.
export function deactivate() {}