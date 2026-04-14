import { execFile } from 'child_process';
import * as path from 'path';
import { promisify } from 'util';
import * as vscode from 'vscode';

const execFileAsync = promisify(execFile);
const CONFIG_SECTION = 'miniGitBlame';
const SHOW_COMMIT_HASH_SETTING = `${CONFIG_SECTION}.showCommitHash`;

interface BlameLineInfo {
	commitHash: string;
	author: string;
	dateText: string;
	commitDate: Date;
	lineNumber: number;
}

interface AnnotationPalette {
	darkBackground: string;
	lightBackground: string;
	borderColor: string;
}

function shouldShowCommitHash(): boolean {
	return vscode.workspace.getConfiguration(CONFIG_SECTION).get<boolean>('showCommitHash', true);
}

function isUncommittedHash(commitHash: string): boolean {
	return /^0+$/.test(commitHash);
}

function clamp(value: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, value));
}

function padRight(value: string, targetLength: number): string {
	if (value.length >= targetLength) {
		return value;
	}

	return value + ' '.repeat(targetLength - value.length);
}

function parseBlameLine(line: string): BlameLineInfo | undefined {
	const match = line.match(/^\^?([0-9a-f]+)\s+\((.*?)\s+(\d{4}-\d{2}-\d{2})\s+(\d+)\)\s/);
	if (!match) {
		return undefined;
	}

	const commitDate = new Date(`${match[3]}T00:00:00`);
	if (Number.isNaN(commitDate.getTime())) {
		return undefined;
	}

	return {
		commitHash: match[1],
		author: match[2].trim(),
		dateText: match[3].replace(/-/g, '/'),
		commitDate,
		lineNumber: parseInt(match[4], 10) - 1,
	};
}

function buildBlameText(blameLine: BlameLineInfo, showCommitHash: boolean): string {
	if (showCommitHash) {
		return `${blameLine.commitHash} ${blameLine.dateText} ${blameLine.author}`;
	}

	return `${blameLine.dateText} ${blameLine.author}`;
}

function getRecencyRatio(commitTime: number, oldestCommitTime: number, newestCommitTime: number): number {
	if (oldestCommitTime === newestCommitTime) {
		return 1;
	}

	return clamp((commitTime - oldestCommitTime) / (newestCommitTime - oldestCommitTime), 0, 1);
}

function getAnnotationPalette(recencyRatio: number): AnnotationPalette {
	const saturation = Math.round(18 + recencyRatio * 72);
	const borderSaturation = Math.round(30 + recencyRatio * 55);
	const borderLightness = Math.round(70 - recencyRatio * 14);
	const darkAlpha = (0.1 + recencyRatio * 0.32).toFixed(2);
	const lightAlpha = (0.06 + recencyRatio * 0.18).toFixed(2);

	return {
		darkBackground: `hsla(258, ${saturation}%, 58%, ${darkAlpha})`,
		lightBackground: `hsla(258, ${saturation}%, 50%, ${lightAlpha})`,
		borderColor: `hsl(258, ${borderSaturation}%, ${borderLightness}%)`,
	};
}

async function isGitRepository(workspacePath: string): Promise<boolean> {
	try {
		const { stdout } = await execFileAsync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: workspacePath });
		return stdout.trim() === 'true';
	} catch {
		return false;
	}
}

async function getBlameLines(editor: vscode.TextEditor): Promise<BlameLineInfo[]> {
	const workspaceFolder = vscode.workspace.getWorkspaceFolder(editor.document.uri);
	if (!workspaceFolder) {
		return [];
	}

	const relativeFilePath = path.relative(workspaceFolder.uri.fsPath, editor.document.fileName).replace(/\\/g, '/');
	const { stdout } = await execFileAsync(
		'git',
		['blame', '--date=short', '--', relativeFilePath],
		{
			cwd: workspaceFolder.uri.fsPath,
			maxBuffer: 10 * 1024 * 1024,
		}
	);

	return stdout
		.split(/\r?\n/)
		.map(parseBlameLine)
		.filter((blameLine: BlameLineInfo | undefined): blameLine is BlameLineInfo => Boolean(blameLine))
		.filter((blameLine: BlameLineInfo) => !isUncommittedHash(blameLine.commitHash));
}

export function activate(context: vscode.ExtensionContext) {
	let isBlameActive = false;
	let blameDecorationType: vscode.TextEditorDecorationType | undefined;
	let selectionChangeListener: vscode.Disposable | undefined;
	const lineCommitHashMap = new Map<number, string>();

	function disposeSelectionChangeListener() {
		if (selectionChangeListener) {
			selectionChangeListener.dispose();
			selectionChangeListener = undefined;
		}
	}

	function clearBlameDecorations() {
		lineCommitHashMap.clear();

		if (blameDecorationType) {
			blameDecorationType.dispose();
			blameDecorationType = undefined;
		}
	}

	function resetBlameState() {
		isBlameActive = false;
		vscode.commands.executeCommand('setContext', 'blameActive', false);
		clearBlameDecorations();
		disposeSelectionChangeListener();
	}

	async function checkGitRepositoryForActiveEditor() {
		const editor = vscode.window.activeTextEditor;
		if (!editor) {
			await vscode.commands.executeCommand('setContext', 'isGitRepository', false);
			return;
		}

		const workspaceFolder = vscode.workspace.getWorkspaceFolder(editor.document.uri);
		if (!workspaceFolder) {
			await vscode.commands.executeCommand('setContext', 'isGitRepository', false);
			return;
		}

		const gitRepository = await isGitRepository(workspaceFolder.uri.fsPath);
		await vscode.commands.executeCommand('setContext', 'isGitRepository', gitRepository);
	}

	function registerSelectionListener(workspaceFolder: vscode.WorkspaceFolder) {
		disposeSelectionChangeListener();

		selectionChangeListener = vscode.window.onDidChangeTextEditorSelection((event: vscode.TextEditorSelectionChangeEvent) => {
			const selection = event.selections[0];
			if (!selection || selection.active.character !== 0) {
				return;
			}

			const commitHash = lineCommitHashMap.get(selection.start.line);
			if (!commitHash) {
				return;
			}

			void vscode.commands.executeCommand('gitlens.showInCommitGraphView', {
				ref: {
					name: commitHash,
					ref: commitHash,
					refType: 'revision',
					repoPath: workspaceFolder.uri.fsPath,
					sha: commitHash,
				},
			}).then(undefined, () => {
				vscode.window.showErrorMessage(`Failed to open commit graph for commit hash: ${commitHash}`);
			});
		});
	}

	async function renderBlameAnnotations(editor: vscode.TextEditor) {
		const workspaceFolder = vscode.workspace.getWorkspaceFolder(editor.document.uri);
		if (!workspaceFolder) {
			vscode.window.showErrorMessage('This file is not part of a workspace folder.');
			return false;
		}

		if (!(await isGitRepository(workspaceFolder.uri.fsPath))) {
			vscode.window.showErrorMessage('This file is not part of a Git repository.');
			return false;
		}

		const blameLines = await getBlameLines(editor);
		if (blameLines.length === 0) {
			vscode.window.showWarningMessage('No committed blame information found for this file.');
			return false;
		}

		clearBlameDecorations();

		const showCommitHash = shouldShowCommitHash();
		const maxLength = blameLines.reduce((currentMaxLength, blameLine) => {
			return Math.max(currentMaxLength, buildBlameText(blameLine, showCommitHash).length);
		}, 0);
		const commitTimes = blameLines.map((blameLine) => blameLine.commitDate.getTime());
		const oldestCommitTime = Math.min(...commitTimes);
		const newestCommitTime = Math.max(...commitTimes);

		const decorations: vscode.DecorationOptions[] = blameLines.map((blameLine) => {
			const recencyRatio = getRecencyRatio(
				blameLine.commitDate.getTime(),
				oldestCommitTime,
				newestCommitTime
			);
			const palette = getAnnotationPalette(recencyRatio);
			const blameText = padRight(buildBlameText(blameLine, showCommitHash), maxLength);

			lineCommitHashMap.set(blameLine.lineNumber, blameLine.commitHash);

			return {
				range: new vscode.Range(blameLine.lineNumber, 0, blameLine.lineNumber, 0),
				hoverMessage: `${blameLine.commitHash}\n${blameLine.dateText} ${blameLine.author}`,
				renderOptions: {
					before: {
						contentText: ` ${blameText}`,
						color: 'rgb(142,145,152)',
						backgroundColor: palette.darkBackground,
						fontStyle: 'normal',
						fontWeight: 'normal',
						margin: '0 1em 0 0',
						textDecoration: 'none',
						borderRadius: '3px 0 0 3px',
						padding: '0 5px',
						width: `${maxLength + 1}ch`,
						display: 'inline-block',
						cursor: 'pointer',
						borderWidth: '0 2px 0 0',
						borderStyle: 'solid',
						borderColor: palette.borderColor,
					},
					light: {
						before: {
							color: '#1f2328',
							backgroundColor: palette.lightBackground,
							borderColor: palette.borderColor,
						}
					},
					dark: {
						before: {
							color: 'rgb(142,145,152)',
							backgroundColor: palette.darkBackground,
							borderColor: palette.borderColor,
						}
					}
				}
			};
		});

		blameDecorationType = vscode.window.createTextEditorDecorationType({});
		editor.setDecorations(blameDecorationType, decorations);
		registerSelectionListener(workspaceFolder);
		return true;
	}

	void checkGitRepositoryForActiveEditor();

	const annotateDisposable = vscode.commands.registerCommand('extension.annotateWithGitBlame', async () => {
		if (isBlameActive) {
			vscode.window.showWarningMessage('Annotate with Git Blame is already active.');
			return;
		}

		const editor = vscode.window.activeTextEditor;
		if (!editor) {
			vscode.window.showWarningMessage('No active editor found.');
			return;
		}

		isBlameActive = true;
		await vscode.commands.executeCommand('setContext', 'blameActive', true);

		try {
			const rendered = await renderBlameAnnotations(editor);
			if (!rendered) {
				resetBlameState();
			}
		} catch (error) {
			resetBlameState();
			const errorMessage = error instanceof Error ? error.message : String(error);
			vscode.window.showErrorMessage(`Error: ${errorMessage}`);
		}
	});

	const clearDisposable = vscode.commands.registerCommand('extension.clearAnnotations', () => {
		if (!isBlameActive) {
			vscode.window.showWarningMessage('No annotations to clear.');
			return;
		}

		resetBlameState();
	});

	const activeEditorChangeDisposable = vscode.window.onDidChangeActiveTextEditor(async () => {
		resetBlameState();
		await checkGitRepositoryForActiveEditor();
	});

	const configurationChangeDisposable = vscode.workspace.onDidChangeConfiguration(async (event: vscode.ConfigurationChangeEvent) => {
		if (!event.affectsConfiguration(SHOW_COMMIT_HASH_SETTING)) {
			return;
		}

		if (!isBlameActive || !vscode.window.activeTextEditor) {
			return;
		}

		try {
			await renderBlameAnnotations(vscode.window.activeTextEditor);
		} catch (error) {
			resetBlameState();
			const errorMessage = error instanceof Error ? error.message : String(error);
			vscode.window.showErrorMessage(`Error: ${errorMessage}`);
		}
	});

	context.subscriptions.push(annotateDisposable);
	context.subscriptions.push(clearDisposable);
	context.subscriptions.push(activeEditorChangeDisposable);
	context.subscriptions.push(configurationChangeDisposable);
	context.subscriptions.push({
		dispose: () => {
			resetBlameState();
		}
	});
}

export function deactivate() {}
