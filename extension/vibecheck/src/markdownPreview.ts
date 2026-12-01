// Keeps a single markdown preview per report file name, without taking focus.

import * as vscode from 'vscode';
import * as path from 'node:path';

const PREVIEW_EDITOR = 'vscode.markdown.preview.editor';

// Previews opened here carry their file; ones from "Open Preview" are titled "Preview <name>" (or "[Preview] <name>" when locked).
function isPreviewTabFor(tab: vscode.Tab, fileName: string): boolean {
	const input = tab.input;
	if (input instanceof vscode.TabInputCustom && input.viewType === PREVIEW_EDITOR) {
		return path.basename(input.uri.fsPath) === fileName;
	}
	return input instanceof vscode.TabInputWebview
		&& input.viewType.includes('markdown.preview')
		&& (tab.label === `Preview ${fileName}` || tab.label === `[Preview] ${fileName}`);
}

// Shows the report in the existing preview's place, or opens one beside the editor when asked to.
export async function showReportPreview(fileUri: vscode.Uri, options: { openIfMissing: boolean }): Promise<void> {
	const fileName = path.basename(fileUri.fsPath);
	const existing = vscode.window.tabGroups.all.flatMap(group => group.tabs.filter(tab => isPreviewTabFor(tab, fileName)));

	if (existing.some(tab => tab.input instanceof vscode.TabInputCustom && tab.input.uri.toString() === fileUri.toString())) {
		return;
	}

	if (existing.length === 0 && !options.openIfMissing) {
		return;
	}

	const viewColumn = existing.length > 0 ? existing[0].group.viewColumn : vscode.ViewColumn.Beside;
	await vscode.commands.executeCommand('vscode.openWith', fileUri, PREVIEW_EDITOR, { viewColumn, preserveFocus: true, preview: false });

	if (existing.length > 0) {
		await vscode.window.tabGroups.close(existing, true);
	}
}
