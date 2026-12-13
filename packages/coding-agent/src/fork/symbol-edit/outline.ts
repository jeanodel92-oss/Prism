/**
 * fork: the symbols of a source file (classes, functions, methods...) with their
 * lines, for the outline, edit_symbol and insert_symbol tools.
 *
 * Code is parsed with tree-sitter (WASM grammars of @vscode/tree-sitter-wasm), loaded on first use. Markdown
 * headings and the top-level keys of JSON and YAML files are found without a grammar.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { extname, join } from "node:path";
import type { Language, Node, Parser } from "@vscode/tree-sitter-wasm";
import { isMap, LineCounter, parseDocument } from "yaml";
import { getTreeSitterWasmDir } from "../../config.ts";

export interface SymbolInfo {
	/** Kind shown in the outline: function, method, class... */
	kind: string;
	/** Dotted path from the outermost symbol, e.g. `Parser.parse`. */
	path: string;
	/** First and last line of the symbol, 0-based. */
	startRow: number;
	endRow: number;
	depth: number;
}

export interface FileOutline {
	language: string;
	symbols: SymbolInfo[];
	/** Rows of syntax errors (tree-sitter languages only), 0-based. */
	errorRows: number[];
}

type GrammarId = "typescript" | "tsx" | "javascript" | "python" | "rust" | "go" | "cpp" | "java" | "bash";
type LanguageId = GrammarId | "markdown" | "json" | "yaml";

const EXTENSIONS: Record<string, LanguageId> = {
	".ts": "typescript",
	".mts": "typescript",
	".cts": "typescript",
	".tsx": "tsx",
	".js": "javascript",
	".mjs": "javascript",
	".cjs": "javascript",
	".jsx": "javascript",
	".py": "python",
	".pyi": "python",
	".rs": "rust",
	".go": "go",
	// The C++ grammar reads C: one grammar file less to ship.
	".c": "cpp",
	".h": "cpp",
	".cc": "cpp",
	".cpp": "cpp",
	".cxx": "cpp",
	".hpp": "cpp",
	".hh": "cpp",
	".hxx": "cpp",
	".java": "java",
	".sh": "bash",
	".bash": "bash",
	".md": "markdown",
	".markdown": "markdown",
	".json": "json",
	".yaml": "yaml",
	".yml": "yaml",
};

/** Language names for messages; C files are parsed by the C++ grammar. */
export const SUPPORTED_LANGUAGES =
	"TypeScript, JavaScript, Python, Rust, Go, C, C++, Java, Bash, Markdown headings, JSON and YAML top-level keys";

export function languageOf(path: string, content: string): LanguageId | undefined {
	const byExtension = EXTENSIONS[extname(path).toLowerCase()];
	if (byExtension) return byExtension;
	const shebang = /^#!.*\b(?:ba|z|da)?sh\b/.exec(content.slice(0, 200));
	if (shebang) return "bash";
	if (/^#!.*\bpython/.test(content.slice(0, 200))) return "python";
	if (/^#!.*\bnode\b/.test(content.slice(0, 200))) return "javascript";
	return undefined;
}

// ---------------------------------------------------------------------------
// tree-sitter, loaded on first use
// ---------------------------------------------------------------------------

type TreeSitterModule = { Parser: typeof Parser; Language: typeof Language };

let runtime: Promise<TreeSitterModule> | undefined;
const languages = new Map<GrammarId, Promise<Language>>();
let wasmDirOverride: string | undefined;

/** Tests only: overrides the tree-sitter WASM folder without clearing caches unless requested. */
export function overrideTreeSitterWasmDir(dir: string | undefined, resetCache = false): void {
	wasmDirOverride = dir;
	if (resetCache) {
		runtime = undefined;
		languages.clear();
	}
}

const wasmDir = () => wasmDirOverride ?? getTreeSitterWasmDir();
const WASM_FILES: Record<GrammarId, string> = {
	typescript: "tree-sitter-typescript.wasm",
	tsx: "tree-sitter-tsx.wasm",
	javascript: "tree-sitter-javascript.wasm",
	python: "tree-sitter-python.wasm",
	rust: "tree-sitter-rust.wasm",
	go: "tree-sitter-go.wasm",
	cpp: "tree-sitter-cpp.wasm",
	java: "tree-sitter-java.wasm",
	bash: "tree-sitter-bash.wasm",
};

function loadRuntime(): Promise<TreeSitterModule> {
	if (!runtime) {
		const pending = (async () => {
			const dir = wasmDir();
			// A CommonJS module next to its wasm file, required at run time so the bundle does not inline it.
			const module = createRequire(import.meta.url)(join(dir, "tree-sitter.js")) as TreeSitterModule;
			await module.Parser.init();
			return module;
		})().catch((error) => {
			if (runtime === pending) runtime = undefined;
			throw error;
		});
		runtime = pending;
	}
	return runtime;
}

async function parserFor(id: GrammarId): Promise<Parser> {
	const ts = await loadRuntime();
	let language = languages.get(id);
	if (!language) {
		const pending = Promise.resolve()
			.then(() => ts.Language.load(readFileSync(join(wasmDir(), WASM_FILES[id]))))
			.catch((error) => {
				if (languages.get(id) === pending) languages.delete(id);
				throw error;
			});
		languages.set(id, pending);
		language = pending;
	}
	const parser = new ts.Parser();
	parser.setLanguage(await language);
	return parser;
}

// ---------------------------------------------------------------------------
// Symbol rules per grammar
// ---------------------------------------------------------------------------

interface GrammarRules {
	/** Node type -> kind. */
	symbols: Record<string, string>;
	/** Symbols whose body holds more symbols. */
	containers: Set<string>;
	/** Wrappers (export, decorators, templates): the inner declaration's name and kind over the wrapper's lines. */
	wrappers: Record<string, (node: Node) => Node | null>;
	/** Nodes whose children are read as if they were the parent's (preprocessor blocks, extern "C"). */
	transparent: Set<string>;
	/** Node types kept only at the top level of the file (constants, variables). */
	topLevelOnly?: Set<string>;
	name?: (node: Node) => string | undefined;
	/** Where a container's member symbols are. */
	body?: (node: Node) => Node | null;
}

const field = (node: Node, name: string) => node.childForFieldName(name);
const named = (node: Node | null): Node[] => (node ? node.namedChildren.filter((n): n is Node => n !== null) : []);

const JS_RULES: GrammarRules = {
	symbols: {
		class_declaration: "class",
		abstract_class_declaration: "class",
		function_declaration: "function",
		generator_function_declaration: "function",
		method_definition: "method",
		abstract_method_signature: "method",
		public_field_definition: "property",
		field_definition: "property",
		interface_declaration: "interface",
		type_alias_declaration: "type",
		enum_declaration: "enum",
		internal_module: "namespace",
		module: "namespace",
		lexical_declaration: "const",
		variable_declaration: "var",
	},
	containers: new Set(["class_declaration", "abstract_class_declaration", "internal_module", "module"]),
	wrappers: {
		export_statement: (node) => field(node, "declaration") ?? named(node).find((n) => n.type !== "decorator") ?? null,
		ambient_declaration: (node) => named(node)[0] ?? null,
		expression_statement: (node) => {
			const inner = named(node)[0];
			return inner && (inner.type === "internal_module" || inner.type === "module") ? inner : null;
		},
	},
	transparent: new Set(),
	topLevelOnly: new Set(["lexical_declaration", "variable_declaration"]),
	name(node) {
		if (node.type === "lexical_declaration" || node.type === "variable_declaration") {
			return named(node)
				.find((n) => n.type === "variable_declarator")
				?.childForFieldName("name")?.text;
		}
		return (field(node, "name") ?? field(node, "property"))?.text;
	},
};

const PYTHON_RULES: GrammarRules = {
	symbols: { function_definition: "function", class_definition: "class" },
	containers: new Set(["class_definition"]),
	wrappers: { decorated_definition: (node) => field(node, "definition") },
	transparent: new Set(),
};

const RUST_RULES: GrammarRules = {
	symbols: {
		function_item: "function",
		function_signature_item: "function",
		struct_item: "struct",
		enum_item: "enum",
		union_item: "union",
		trait_item: "trait",
		impl_item: "impl",
		mod_item: "mod",
		const_item: "const",
		static_item: "static",
		type_item: "type",
		macro_definition: "macro",
	},
	containers: new Set(["trait_item", "impl_item", "mod_item"]),
	wrappers: {},
	transparent: new Set(),
	name(node) {
		if (node.type === "impl_item") return field(node, "type")?.text.replace(/<.*$/s, "");
		return field(node, "name")?.text;
	},
};

const GO_RULES: GrammarRules = {
	symbols: { function_declaration: "function", method_declaration: "method", type_declaration: "type" },
	containers: new Set(),
	wrappers: {},
	transparent: new Set(),
	name(node) {
		if (node.type === "type_declaration")
			return named(node)
				.find((n) => n.type === "type_spec")
				?.childForFieldName("name")?.text;
		const name = field(node, "name")?.text;
		if (node.type !== "method_declaration" || !name) return name;
		// The receiver's type names the method: `func (s *Server) Start()` is Server.Start.
		const receiver = field(node, "receiver")?.text ?? "";
		const type = /([A-Za-z_]\w*)\s*(?:\[[^\]]*\])?\s*\)\s*$/.exec(receiver)?.[1];
		return type ? `${type}.${name}` : name;
	},
};

function cppDeclaratorName(node: Node | null): string | undefined {
	let current = node;
	for (let depth = 0; current && depth < 8; depth++) {
		switch (current.type) {
			case "identifier":
			case "field_identifier":
			case "type_identifier":
			case "destructor_name":
			case "operator_name":
				return current.text;
			case "qualified_identifier":
				return current.text.replace(/<[^<>]*>/g, "").replace(/::/g, ".");
			default:
				current = current.childForFieldName("declarator");
		}
	}
	return undefined;
}

const CPP_RULES: GrammarRules = {
	symbols: {
		function_definition: "function",
		class_specifier: "class",
		struct_specifier: "struct",
		union_specifier: "union",
		enum_specifier: "enum",
		namespace_definition: "namespace",
		type_definition: "typedef",
	},
	containers: new Set(["class_specifier", "struct_specifier", "union_specifier", "namespace_definition"]),
	wrappers: {
		template_declaration: (node) =>
			named(node).find((n) => n.type === "function_definition" || n.type.endsWith("_specifier")) ?? null,
		// `struct S {...};` at the top level of a C file.
		declaration: (node) => {
			const type = field(node, "type");
			return type && /^(?:struct|class|union|enum)_specifier$/.test(type.type) && field(type, "body") ? type : null;
		},
	},
	transparent: new Set([
		"preproc_if",
		"preproc_ifdef",
		"preproc_else",
		"preproc_elif",
		"preproc_elifdef",
		"linkage_specification",
		"declaration_list",
	]),
	name(node) {
		if (node.type === "function_definition") return cppDeclaratorName(field(node, "declarator"));
		if (node.type === "type_definition") return cppDeclaratorName(field(node, "declarator"));
		if (node.type === "namespace_definition") return field(node, "name")?.text ?? "(anonymous)";
		const name = field(node, "name")?.text;
		// A specifier without a body (`struct S *p;`) declares nothing here.
		return name && field(node, "body") ? name : undefined;
	},
};

const JAVA_RULES: GrammarRules = {
	symbols: {
		class_declaration: "class",
		interface_declaration: "interface",
		enum_declaration: "enum",
		record_declaration: "record",
		annotation_type_declaration: "annotation",
		method_declaration: "method",
		constructor_declaration: "constructor",
	},
	containers: new Set([
		"class_declaration",
		"interface_declaration",
		"enum_declaration",
		"record_declaration",
		"annotation_type_declaration",
	]),
	wrappers: {},
	transparent: new Set(["enum_body_declarations"]),
};

const BASH_RULES: GrammarRules = {
	symbols: { function_definition: "function" },
	containers: new Set(),
	wrappers: {},
	transparent: new Set(),
};

const RULES: Record<GrammarId, GrammarRules> = {
	typescript: JS_RULES,
	tsx: JS_RULES,
	javascript: JS_RULES,
	python: PYTHON_RULES,
	rust: RUST_RULES,
	go: GO_RULES,
	cpp: CPP_RULES,
	java: JAVA_RULES,
	bash: BASH_RULES,
};

function collect(nodes: Node[], rules: GrammarRules, prefix: string, depth: number, out: SymbolInfo[]): void {
	for (const outer of nodes) {
		if (rules.transparent.has(outer.type)) {
			collect(named(outer), rules, prefix, depth, out);
			continue;
		}
		let inner: Node | null = outer;
		const unwrap = rules.wrappers[outer.type];
		if (unwrap) {
			inner = unwrap(outer);
			// A wrapper around a wrapper (an exported, decorated class).
			const again = inner && rules.wrappers[inner.type];
			if (inner && again) inner = again(inner);
		}
		if (!inner) continue;
		const kind = rules.symbols[inner.type];
		if (!kind) continue;
		if (depth > 0 && rules.topLevelOnly?.has(inner.type)) continue;
		const name = (rules.name ?? ((node: Node) => field(node, "name")?.text))(inner);
		if (!name) continue;
		const path = prefix ? `${prefix}.${name}` : name;
		out.push({
			kind: kind === "function" && depth > 0 ? "method" : kind,
			path,
			startRow: outer.startPosition.row,
			endRow: endRowOf(outer),
			depth,
		});
		if (rules.containers.has(inner.type)) {
			const body = rules.body ? rules.body(inner) : field(inner, "body");
			collect(named(body), rules, path, depth + 1, out);
		}
	}
}

/** The last row holding the node's text: a node that ends with its newline ends on the row before. */
function endRowOf(node: Node): number {
	const end = node.endPosition;
	return end.column === 0 && end.row > node.startPosition.row ? end.row - 1 : end.row;
}

function errorRows(root: Node): number[] {
	if (!root.hasError) return [];
	const rows: number[] = [];
	const visit = (node: Node): void => {
		if (rows.length >= 5) return;
		if (node.isError || node.isMissing) {
			rows.push(node.startPosition.row);
			return;
		}
		if (!node.hasError) return;
		for (const child of node.children) if (child) visit(child);
	};
	visit(root);
	return rows;
}

// ---------------------------------------------------------------------------
// Markdown, JSON, YAML
// ---------------------------------------------------------------------------

function markdownSymbols(content: string): SymbolInfo[] {
	const lines = content.split("\n");
	const headings: { level: number; title: string; row: number }[] = [];
	let fence: string | undefined;
	for (let row = 0; row < lines.length; row++) {
		const line = lines[row] ?? "";
		const fenceMark = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1];
		if (fenceMark) {
			if (fence === undefined) fence = fenceMark[0];
			else if (fenceMark[0] === fence) fence = undefined;
			continue;
		}
		if (fence !== undefined) continue;
		const heading = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
		if (heading) headings.push({ level: heading[1].length, title: heading[2], row });
	}
	let last = lines.length - 1;
	while (last > 0 && (lines[last] ?? "").trim() === "") last--;
	const stack: { level: number; path: string }[] = [];
	return headings.map((heading, index) => {
		// A section runs to the next heading of the same or a higher level.
		const next = headings.slice(index + 1).find((other) => other.level <= heading.level);
		let endRow = next ? next.row - 1 : last;
		while (endRow > heading.row && (lines[endRow] ?? "").trim() === "") endRow--;
		while (stack.length > 0 && (stack[stack.length - 1]?.level ?? 0) >= heading.level) stack.pop();
		const parent = stack[stack.length - 1];
		const path = parent ? `${parent.path}.${heading.title}` : heading.title;
		stack.push({ level: heading.level, path });
		return { kind: `h${heading.level}`, path, startRow: heading.row, endRow, depth: stack.length - 1 };
	});
}

/** The top-level keys of a JSON or YAML document (the yaml parser reads both). */
function keySymbols(content: string): { symbols: SymbolInfo[]; errorRows: number[] } {
	const lineCounter = new LineCounter();
	const doc = parseDocument(content, { lineCounter, keepSourceTokens: false, uniqueKeys: false });
	const errorRows = doc.errors.slice(0, 5).map((error) => lineCounter.linePos(error.pos[0]).line - 1);
	const symbols: SymbolInfo[] = [];
	if (!isMap(doc.contents)) return { symbols, errorRows };
	const lineOf = (offset: number) => lineCounter.linePos(offset).line - 1;
	for (const pair of doc.contents.items) {
		const key = pair.key as { range?: [number, number, number]; toString(): string } | null;
		const value = pair.value as { range?: [number, number, number] } | null;
		if (!key?.range) continue;
		const end = value?.range ? value.range[1] : key.range[1];
		// The value's end offset is just past its last character; that character's row ends the symbol.
		symbols.push({
			kind: "key",
			path: String(key),
			startRow: lineOf(key.range[0]),
			endRow: lineOf(Math.max(key.range[0], end - 1)),
			depth: 0,
		});
	}
	return { symbols, errorRows };
}

// ---------------------------------------------------------------------------

/** The outline of `content`, or undefined when its language is not supported. */
export async function outlineOf(path: string, content: string): Promise<FileOutline | undefined> {
	const language = languageOf(path, content);
	if (!language) return undefined;
	if (language === "markdown") return { language, symbols: markdownSymbols(content), errorRows: [] };
	if (language === "json" || language === "yaml") return { language, ...keySymbols(content) };
	const parser = await parserFor(language);
	const tree = parser.parse(content);
	parser.delete();
	if (!tree) throw new Error(`Could not parse ${path}.`);
	try {
		const symbols: SymbolInfo[] = [];
		collect(named(tree.rootNode), RULES[language], "", 0, symbols);
		return { language, symbols, errorRows: errorRows(tree.rootNode) };
	} finally {
		tree.delete();
	}
}

/** The outline as the model reads it: one symbol per line, `start-end kind path`, 1-based lines. */
export function formatOutline(path: string, outline: FileOutline, lineCount: number, limit = 400): string {
	const header = `${path}: ${outline.language}, ${lineCount} lines, ${outline.symbols.length} symbols`;
	if (outline.symbols.length === 0) return `${header}. No symbols found; use read.`;
	const shown = outline.symbols.slice(0, limit);
	const lines = shown.map(
		(symbol) =>
			`${"  ".repeat(symbol.depth)}${symbol.startRow + 1}-${symbol.endRow + 1} ${symbol.kind} ${symbol.path}`,
	);
	if (outline.symbols.length > limit) lines.push(`[${outline.symbols.length - limit} more symbols not shown]`);
	if (outline.errorRows.length > 0)
		lines.push(`Syntax errors near line(s) ${outline.errorRows.map((row) => row + 1).join(", ")}.`);
	return `${header}\n${lines.join("\n")}`;
}
