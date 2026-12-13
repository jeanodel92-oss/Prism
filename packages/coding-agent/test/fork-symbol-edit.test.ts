import { describe, expect, it } from "vitest";
import { insertNear, leadingStart, replaceSymbol, resolveSymbol } from "../src/fork/symbol-edit/apply.ts";
import {
	formatOutline,
	outlineOf,
	overrideTreeSitterWasmDir,
	type SymbolInfo,
} from "../src/fork/symbol-edit/outline.ts";
import { gateToolName, isFileWriteTool } from "../src/fork/symbol-edit/tool-names.ts";

async function paths(file: string, content: string): Promise<string[]> {
	const outline = await outlineOf(file, content);
	return (outline?.symbols ?? []).map((s) => `${s.kind} ${s.path} ${s.startRow + 1}-${s.endRow + 1}`);
}

describe("symbol outline", () => {
	it("lists TypeScript classes, methods, functions and exported declarations", async () => {
		const src = [
			"import x from 'y';",
			"/** Doc. */",
			"export class Parser {",
			"  private n = 0;",
			"  parse(text: string): number {",
			"    return text.length;",
			"  }",
			"}",
			"export function main() {}",
			"const helper = () => 1;",
			"export interface Options { a: string }",
			"type Id = string;",
		].join("\n");
		expect(await paths("a.ts", src)).toEqual([
			"class Parser 3-8",
			"property Parser.n 4-4",
			"method Parser.parse 5-7",
			"function main 9-9",
			"const helper 10-10",
			"interface Options 11-11",
			"type Id 12-12",
		]);
	});

	it("lists Python, Rust, Go, C, C++, Java and Bash symbols", async () => {
		expect(await paths("a.py", "@dec\ndef f():\n    pass\n\nclass A:\n    def m(self):\n        return 1\n")).toEqual(
			["function f 1-3", "class A 5-7", "method A.m 6-7"],
		);
		expect(await paths("a.rs", "struct S;\nimpl S {\n    fn new() -> S { S }\n}\nfn main() {}\n")).toEqual([
			"struct S 1-1",
			"impl S 2-4",
			"method S.new 3-3",
			"function main 5-5",
		]);
		expect(
			await paths("a.go", "package m\n\ntype S struct{}\n\nfunc (s *S) Run() {}\n\nfunc New() *S { return nil }\n"),
		).toEqual(["type S 3-3", "method S.Run 5-5", "function New 7-7"]);
		expect(
			await paths(
				"a.c",
				"#include <x.h>\nstruct P { int x; };\nstatic int add(int a, int b) {\n  return a + b;\n}\n#ifdef X\nchar *g(void) { return 0; }\n#endif\n",
			),
		).toEqual(["struct P 2-2", "function add 3-5", "function g 7-7"]);
		expect(
			await paths(
				"a.cpp",
				"namespace n {\nclass A {\n public:\n  int f() { return 1; }\n};\nint A::g() { return 2; }\n}\n",
			),
		).toEqual(["namespace n 1-7", "class n.A 2-5", "method n.A.f 4-4", "method n.A.g 6-6"]);
		expect(await paths("A.java", "class A {\n  A() {}\n  int f(int x) { return x; }\n}\n")).toEqual([
			"class A 1-4",
			"constructor A.A 2-2",
			"method A.f 3-3",
		]);
		expect(await paths("a.sh", "f() { echo; }\nfunction g {\n  echo\n}\n")).toEqual([
			"function f 1-1",
			"function g 2-4",
		]);
	});

	it("lists Markdown sections and JSON/YAML top-level keys without a grammar", async () => {
		expect(await paths("a.md", "# T\n\ntext\n\n## A\n\n```\n# not a heading\n```\n\n## B\nb\n")).toEqual([
			"h1 T 1-12",
			"h2 T.A 5-9",
			"h2 T.B 11-12",
		]);
		expect(await paths("a.json", '{\n  "a": 1,\n  "b": {\n    "c": 2\n  }\n}\n')).toEqual(["key a 2-2", "key b 3-5"]);
		expect(await paths("a.yml", "a: 1\nb:\n  c: 2\n  d: 3\n")).toEqual(["key a 1-1", "key b 2-4"]);
	});

	it("reports syntax errors and unsupported files", async () => {
		const outline = await outlineOf("a.ts", "function f( {\n");
		expect(outline?.errorRows.length).toBeGreaterThan(0);
		expect(await outlineOf("a.txt", "hello")).toBeUndefined();
		expect(formatOutline("a.ts", { language: "typescript", symbols: [], errorRows: [] }, 1)).toContain("No symbols");
	});

	it("evicts rejected runtime and grammar promises so a subsequent retry succeeds", async () => {
		try {
			// Runtime load failure must not poison subsequent calls.
			overrideTreeSitterWasmDir("/nonexistent-prism-wasm-dir", true);
			await expect(outlineOf("a.ts", "export function ok() {}")).rejects.toThrow();
			overrideTreeSitterWasmDir(undefined, false);
			expect(await paths("a.ts", "export function ok() {}")).toEqual(["function ok 1-1"]);

			// Grammar load failure (with runtime already loaded) must not poison subsequent calls.
			overrideTreeSitterWasmDir("/nonexistent-prism-wasm-dir", false);
			await expect(outlineOf("a.py", "def ok():\n    pass\n")).rejects.toThrow();
			overrideTreeSitterWasmDir(undefined, false);
			expect(await paths("a.py", "def ok():\n    pass\n")).toEqual(["function ok 1-2"]);
		} finally {
			overrideTreeSitterWasmDir(undefined, false);
		}
	});
});

describe("symbol edits", () => {
	const src = [
		"class A {",
		"  // Says hi.",
		"  hi() {",
		"    return 1;",
		"  }",
		"",
		"  bye() {",
		"    return 2;",
		"  }",
		"}",
		"",
	];
	const symbols = async () => (await outlineOf("a.ts", src.join("\n")))?.symbols as SymbolInfo[];

	it("finds a symbol by full or short name, and asks for a line when names repeat", async () => {
		const list = await symbols();
		expect("symbol" in resolveSymbol(list, "A.hi") && resolveSymbol(list, "A.hi")).toMatchObject({
			symbol: { path: "A.hi" },
		});
		expect(resolveSymbol(list, "bye")).toMatchObject({ symbol: { path: "A.bye" } });
		expect(resolveSymbol(list, "A::bye()")).toMatchObject({ symbol: { path: "A.bye" } });
		expect(resolveSymbol(list, "nope")).toMatchObject({ error: expect.stringContaining("No symbol") });
		const twice: SymbolInfo[] = [
			{ kind: "function", path: "f", startRow: 0, endRow: 0, depth: 0 },
			{ kind: "function", path: "f", startRow: 2, endRow: 2, depth: 0 },
		];
		expect(resolveSymbol(twice, "f")).toMatchObject({ error: expect.stringContaining("matches 2") });
		expect(resolveSymbol(twice, "f", 3)).toMatchObject({ symbol: { startRow: 2 } });
	});

	it("replaces a method, indenting flush-left text and keeping the comment above", async () => {
		const symbol = (await symbols()).find((s) => s.path === "A.hi") as SymbolInfo;
		const out = replaceSymbol(src, symbol, "hi() {\n  return 42;\n}", "c");
		expect(out.lines.join("\n")).toBe(
			[
				"class A {",
				"  // Says hi.",
				"  hi() {",
				"    return 42;",
				"  }",
				"",
				"  bye() {",
				"    return 2;",
				"  }",
				"}",
				"",
			].join("\n"),
		);
	});

	it("replaces the comment too when newText starts with one, and removes a symbol with its comment", async () => {
		const symbol = (await symbols()).find((s) => s.path === "A.hi") as SymbolInfo;
		const replaced = replaceSymbol(src, symbol, "  // Greets.\n  hi() { return 0; }", "c");
		expect(replaced.lines.slice(0, 4)).toEqual(["class A {", "  // Greets.", "  hi() { return 0; }", ""]);
		const removed = replaceSymbol(src, symbol, "", "c");
		expect(removed.lines.join("\n")).toBe(["class A {", "  bye() {", "    return 2;", "  }", "}", ""].join("\n"));
	});

	it("inserts after or before a symbol, and at the end of the file", async () => {
		const list = await symbols();
		const bye = list.find((s) => s.path === "A.bye") as SymbolInfo;
		const after = insertNear(src, bye, "after", "later() {}", "c");
		expect(after.lines.slice(8, 11)).toEqual(["  }", "", "  later() {}"]);
		const hi = list.find((s) => s.path === "A.hi") as SymbolInfo;
		const before = insertNear(src, hi, "before", "first() {}", "c");
		expect(before.lines.slice(0, 4)).toEqual(["class A {", "  first() {}", "", "  // Says hi."]);
		const end = insertNear(src, undefined, "after", "function z() {}", "c");
		expect(end.lines.slice(-3)).toEqual(["", "function z() {}", ""]);
	});

	it("leadingStart recognizes standalone block-comment closing lines and ignores code starting with '*'", () => {
		const blockComment = ["/**", "  doc without leading stars", "*/", "export function f() {}"];
		expect(leadingStart(blockComment, 3, "c")).toBe(0);

		const blockWithBlank = ["/*", " * line one", "", " * line two", " */", "function g() {}"];
		expect(leadingStart(blockWithBlank, 5, "c")).toBe(0);

		const multContinuation = ["const total = a", "  * factor;", "function h() {}"];
		expect(leadingStart(multContinuation, 2, "c")).toBe(2);

		const deref = ["*ptr = 1;", "void k(void) {}"];
		expect(leadingStart(deref, 1, "c")).toBe(1);
	});
});

describe("symbol tools for the rest of Prism", () => {
	it("are judged and tracked as edit and read", () => {
		expect(gateToolName("edit_symbol")).toBe("edit");
		expect(gateToolName("insert_symbol")).toBe("edit");
		expect(gateToolName("outline")).toBe("read");
		expect(gateToolName("bash")).toBe("bash");
		expect(isFileWriteTool("insert_symbol")).toBe(true);
		expect(isFileWriteTool("read")).toBe(false);
	});
});
