/**
 * 从只读代码预览里解析「长按的这一行到底属于哪个符号」。
 *
 * 有语法树时优先用 Lezer 节点（方法/函数/类 -> 整个声明范围，变量 -> 变量所在行）；
 * 语言包还没加载或不支持时退回按行文本的保守解析。找不到符号返回 null，
 * 调用方仍然可以用行号创建引用。
 */
import type { EditorState } from '@codemirror/state';
import { syntaxTree } from '@codemirror/language';

export type CodeSymbolKind = 'function' | 'method' | 'class' | 'type' | 'variable' | 'symbol';

export interface CodeSymbol {
	name: string;
	kind: CodeSymbolKind;
	/** 1-based，含首尾 */
	startLine: number;
	endLine: number;
}

/** 只看结构字段，避免把 @lezer/common 变成直接依赖。 */
interface TreeNode {
	name: string;
	from: number;
	to: number;
	firstChild: TreeNode | null;
	nextSibling: TreeNode | null;
	parent: TreeNode | null;
}

interface TreeLike {
	topNode: TreeNode;
	resolveInner(offset: number, side?: -1 | 0 | 1): TreeNode;
}

const NAME_NODE =
	/(?:^|_)(?:Identifier|Definition|DefName|VariableName|VariableDefinition|PropertyDefinition|PropertyName|TypeDefinition|ClassName|ValueName|Label|PatternProperty)$|^(?:Identifier|Definition|VariableName|VariableDefinition|PropertyDefinition|PropertyName|TypeDefinition|DefName|PatternProperty)$/u;

const BLOCK_DECL =
	/(?:Function|Method|Class|Interface|Trait|Struct|Enum|TypeAlias|TypeDecl|TypeSpec|Namespace|Module|Impl|Constructor|ArrowFunction)/iu;

const VALUE_DECL =
	/(?:VariableDeclaration|VariableDeclarator|AssignStatement|VarDecl|ShortVarDecl|ConstDecl|LetDeclaration|LocalVariableDeclaration|FieldDeclaration|PropertyDeclaration|AssignmentExpression)/iu;

const KEYWORD =
	/^(?:const|let|var|export|default|async|function|class|interface|type|enum|public|private|protected|static|return|import|from|package|func|def|fn|struct|impl|use|mod|if|else|for|while|switch|case|break|continue|new|await|yield|throw|try|catch|finally|do|in|of|as|extends|implements|void|int|string|bool|boolean|number|this|self)$/u;

function isNameNode(node: TreeNode): boolean {
	return NAME_NODE.test(node.name) && node.to > node.from;
}

function nameText(text: string, node: TreeNode): string {
	return text.slice(node.from, node.to).trim();
}

function firstNamedDescendant(text: string, node: TreeNode): TreeNode | null {
	let child = node.firstChild;
	while (child) {
		if (isNameNode(child) && nameText(text, child)) return child;
		const nested = firstNamedDescendant(text, child);
		if (nested) return nested;
		child = child.nextSibling;
	}
	return null;
}

function lineNumberAt(state: EditorState, offset: number): number {
	return state.doc.lineAt(Math.max(0, Math.min(offset, state.doc.length))).number;
}

function endLineOf(state: EditorState, node: TreeNode): number {
	const last = node.to > node.from ? node.to - 1 : node.to;
	return lineNumberAt(state, last);
}

function resolveSymbolNode(
	state: EditorState,
	node: TreeNode,
	text: string,
	kindHint?: CodeSymbolKind,
): CodeSymbol | null {
	const name = nameText(text, node);
	if (!name) return null;
	// 从命中的名字往上找声明：方法/函数/类展开整个声明；变量精确到名字所在行。
	let parent = node.parent;
	while (parent) {
		const owner = firstNamedDescendant(text, parent);
		if (owner && owner.from === node.from && owner.to === node.to) {
			if (BLOCK_DECL.test(parent.name)) {
				const kind: CodeSymbolKind = /Method/iu.test(parent.name)
					? 'method'
					: /Class|Struct|Interface|Trait|Impl|Enum/iu.test(parent.name)
						? /Enum|Trait|Interface/iu.test(parent.name)
							? 'type'
							: 'class'
						: /TypeAlias|TypeDecl|TypeSpec/iu.test(parent.name)
							? 'type'
							: 'function';
				return {
					name,
					kind,
					startLine: lineNumberAt(state, parent.from),
					endLine: endLineOf(state, parent),
				};
			}
			if (VALUE_DECL.test(parent.name)) {
				return {
					name,
					kind: kindHint ?? 'variable',
					startLine: lineNumberAt(state, node.from),
					endLine: endLineOf(state, node),
				};
			}
		}
		parent = parent.parent;
	}
	return {
		name,
		kind: kindHint ?? 'symbol',
		startLine: lineNumberAt(state, node.from),
		endLine: endLineOf(state, node),
	};
}

function nearestNameOnLine(text: string, pos: number, from: number, to: number): TreeNode | null {
	// 递归遍历行范围；Lezer 的 tree.iterate 在这里拿不到具体节点类型（为了不直接依赖 @lezer/common），
	// 所以用 TreeNode 形状的 resolveInner 在行内找名字节点。
	const lineText = text.slice(from, to);
	const matches: { from: number; to: number }[] = [];
	const pattern = /[$A-Za-z_\p{L}][$\w\p{L}]*/gu;
	for (const match of lineText.matchAll(pattern)) {
		if (KEYWORD.test(match[0])) continue;
		const start = from + (match.index ?? 0);
		matches.push({ from: start, to: start + match[0].length });
	}
	if (!matches.length) return null;
	let best = matches[0];
	let bestDistance = Number.POSITIVE_INFINITY;
	for (const match of matches) {
		const distance =
			pos < match.from ? match.from - pos : pos > match.to ? pos - match.to : 0;
		if (distance < bestDistance) {
			best = match;
			bestDistance = distance;
		}
	}
	return {
		name: 'VariableName',
		from: best.from,
		to: best.to,
		firstChild: null,
		nextSibling: null,
		parent: null,
	};
}

function collectNameNodes(tree: TreeNode, from: number, to: number): TreeNode[] {
	const found: TreeNode[] = [];
	const visit = (node: TreeNode) => {
		if (node.to < from || node.from > to) return;
		if (isNameNode(node)) found.push(node);
		let child = node.firstChild;
		while (child) {
			visit(child);
			child = child.nextSibling;
		}
	};
	visit(tree);
	return found;
}

/** 找距离 pos 最近的名字节点；pos 命中时距离为 0。 */
function nearestNameNode(tree: TreeNode, pos: number, from: number, to: number): TreeNode | null {
	const names = collectNameNodes(tree, from, to);
	if (!names.length) return null;
	let best: TreeNode | null = null;
	let bestDistance = Number.POSITIVE_INFINITY;
	for (const node of names) {
		const distance = pos < node.from ? node.from - pos : pos > node.to ? pos - node.to : 0;
		if (distance < bestDistance) {
			best = node;
			bestDistance = distance;
		}
	}
	return best;
}

function containerAt(tree: TreeLike, pos: number, text: string): TreeNode | null {
	let node: TreeNode | null = tree.resolveInner(pos, 1);
	while (node) {
		if (BLOCK_DECL.test(node.name) || VALUE_DECL.test(node.name)) {
			if (firstNamedDescendant(text, node)) return node;
		}
		node = node.parent;
	}
	return null;
}

/** 不依赖语法树的兜底：按当前行文本识别常见声明。 */
function fallbackSymbol(state: EditorState, pos: number, lineNumber: number): CodeSymbol | null {
	const doc = state.doc.toString();
	const lines = doc.split(/\r?\n/);
	const current = lines[lineNumber - 1] ?? '';
	const column = pos - state.doc.line(lineNumber).from;
	const declaration =
		/^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function|class|interface|type|enum|struct|trait|fn|def|func)\s+([$A-Za-z_\p{L}][$\w\p{L}]*)/u.exec(
			current,
		);
	if (declaration?.[1]) {
		const kind: CodeSymbolKind = /^(?:def|func|fn)\b/u.test(declaration[0].trim())
			? 'function'
			: /^(?:class|struct|trait|interface|type|enum)\b/u.test(
						declaration[0].trim().replace(/^export\s+|^default\s+|^async\s+/u, ''),
					)
				? 'class'
				: 'function';
		return {
			name: declaration[1],
			kind,
			startLine: lineNumber,
			endLine: guessBlockEnd(lines, lineNumber, kind),
		};
	}
	const variable =
		/^\s*(?:export\s+)?(?:const|let|var|final|val)\s+([$A-Za-z_\p{L}][$\w\p{L}]*)/u.exec(current);
	if (variable?.[1]) {
		return { name: variable[1], kind: 'variable', startLine: lineNumber, endLine: lineNumber };
	}
	const method = /^\s*(?:(?:public|private|protected|static|async|override|get|set|readonly)\s+)*([$A-Za-z_\p{L}][$\w\p{L}]*)\s*\([^)]*\)\s*(?::[^={]+)?\s*\{?\s*$/u.exec(
		current,
	);
	if (method?.[1] && !/^(?:if|for|while|switch|catch|function|constructor)$/u.test(method[1])) {
		return { name: method[1], kind: 'method', startLine: lineNumber, endLine: guessBlockEnd(lines, lineNumber, 'method') };
	}
	// 行首没有声明时，取离光标最近的一个标识符，至少让引用落在变量名上。
	const pattern = /[$A-Za-z_\p{L}][$\w\p{L}]*/gu;
	let best = '';
	let bestDistance = Number.POSITIVE_INFINITY;
	for (const match of current.matchAll(pattern)) {
		const start = match.index ?? 0;
		const distance = column < start ? start - column : column > start + match[0].length ? column - start - match[0].length : 0;
		if (distance < bestDistance) {
			best = match[0];
			bestDistance = distance;
		}
	}
	if (best && !KEYWORD.test(best)) {
		return { name: best, kind: 'symbol', startLine: lineNumber, endLine: lineNumber };
	}
	return null;
}

function guessBlockEnd(lines: string[], startLine: number, kind: CodeSymbolKind): number {
	const start = lines[startLine - 1] ?? '';
	// Python：靠缩进找块结束。
	if (/^\s*(?:async\s+)?(?:def|class)\b/u.test(start)) {
		const indent = (start.match(/^\s*/u)?.[0] ?? '').length;
		let end = startLine;
		for (let index = startLine; index < lines.length; index += 1) {
			const line = lines[index] ?? '';
			if (!line.trim()) continue;
			const nextIndent = (line.match(/^\s*/u)?.[0] ?? '').length;
			if (nextIndent <= indent) break;
			end = index + 1;
		}
		return end;
	}
	if (kind === 'variable') return startLine;
	// C/JS/Go 等：从第一行开始数花括号；字符串里的括号不参与（足够应付长按的场景）。
	let depth = 0;
	let opened = false;
	for (let index = startLine - 1; index < lines.length; index += 1) {
		const line = (lines[index] ?? '').replace(/(['"`])(?:\\.|(?!\1).)*\1/gu, '');
		for (const char of line) {
			if (char === '{') {
				depth += 1;
				opened = true;
			} else if (char === '}') {
				depth -= 1;
				if (opened && depth <= 0) return index + 1;
			}
		}
		if (!opened && index - startLine > 8) break;
	}
	return opened ? lines.length : startLine;
}

/** 解析 pos 所在的符号；没有符号时返回 null，调用方按纯行号引用。 */
export function resolveCodeSymbol(state: EditorState, pos: number): CodeSymbol | null {
	const text = state.doc.toString();
	const line = state.doc.lineAt(Math.max(0, Math.min(pos, state.doc.length)));
	const tree = syntaxTree(state) as unknown as TreeLike;
	const top = tree?.topNode;
	if (top && top.to > top.from) {
		const name =
			nearestNameNode(top, pos, line.from, line.to) ??
			nearestNameOnLine(text, pos, line.from, line.to);
		// 行内没有名字（空行、只有 `}`）时，引用包含它的函数/类。
		if (!name) {
			const container = containerAt(tree, pos, text);
			if (container) {
				const owner = firstNamedDescendant(text, container);
				if (owner) return resolveSymbolNode(state, owner, text);
			}
			return null;
		}
		// 语法树里找到的名字节点优先；纯文本兜底节点没有声明父节点，直接按行处理。
		if (isNameNode(name)) return resolveSymbolNode(state, name, text);
		return fallbackSymbol(state, pos, line.number);
	}
	return fallbackSymbol(state, pos, line.number);
}
