// Parser tests for core/yaml.ts.
//
// The YAML here is not internal plumbing: pipeline files, status.yaml and the
// Broad-Side config are all hand-editable by users, and a breaking change to
// their shape is ABI. Two defects below were found by a live Broad-Side scan of
// this repository and confirmed against the parser before being fixed.

import { test } from "node:test";
import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { parseSimpleYaml, stringifySimpleYaml } = await import(pathToFileURL(`${REPO_ROOT}/core/yaml.ts`).href);

// ---------- keys that collide with Object.prototype ----------

test("a key named after a prototype member is an ordinary key", () => {
	// `key in result` is true for every Object.prototype member before anything
	// is parsed, so these were each rejected as a duplicate on first sight.
	for (const key of ["constructor", "toString", "valueOf", "hasOwnProperty", "isPrototypeOf"]) {
		const parsed = parseSimpleYaml(`${key}: hello\nother: world\n`);
		assert.equal(parsed[key], "hello", `${key} must parse as a value`);
		assert.equal(parsed.other, "world");
	}
});

test("a __proto__ key in a sequence item is an entry too, on the first key and on a nested one (#365)", () => {
	// The item's first key is the one the `- key: value` shape assigns directly;
	// a following key comes through the nested-mapping merge. Both used to
	// plain-assign, so `__proto__` set the item's prototype instead.
	const first = parseSimpleYaml("items:\n  - __proto__:\n      polluted: yes\n    id: a\n");
	const [item] = first.items;
	assert.ok(Object.prototype.hasOwnProperty.call(item, "__proto__"), "__proto__ is an own key of the item");
	assert.equal(item.polluted, undefined, "nothing was inherited");
	assert.equal(item.id, "a");

	const nested = parseSimpleYaml("items:\n  - id: b\n    __proto__:\n      polluted: yes\n");
	const [second] = nested.items;
	assert.ok(Object.prototype.hasOwnProperty.call(second, "__proto__"), "__proto__ merged from the nested mapping is an own key");
	assert.equal(second.polluted, undefined);
	assert.equal(Object.getPrototypeOf(second), Object.prototype);
});

test("a __proto__ key becomes an entry rather than changing the prototype", () => {
	const parsed = parseSimpleYaml("__proto__: injected\nkept: yes\n");
	assert.equal(parsed.kept, "yes");
	assert.ok(Object.prototype.hasOwnProperty.call(parsed, "__proto__"), "__proto__ must be an own property");
	assert.equal(Object.getPrototypeOf(parsed), Object.prototype, "the object's prototype must be untouched");
	assert.equal({}.injected, undefined, "nothing may leak onto Object.prototype");
});

test("a genuinely repeated key is still rejected", () => {
	assert.throws(() => parseSimpleYaml("dup: one\ndup: two\n"), /Duplicate YAML key: dup/);
	// Including one that happens to share a name with a prototype member.
	assert.throws(() => parseSimpleYaml("toString: one\ntoString: two\n"), /Duplicate YAML key: toString/);
});

// ---------- sequence item indentation ----------

test("a sequence item's mapping continues at its own content column", () => {
	// The child mapping used to be parsed at a fixed two columns past the dash,
	// so any item whose content started further in — a perfectly ordinary way to
	// align a list — threw "Invalid YAML indentation".
	const layouts = {
		"one space after the dash": "phases:\n  - id: architecture\n    primary_output: reports/architecture.md\n",
		"three spaces after the dash": "phases:\n  -   id: architecture\n      primary_output: reports/architecture.md\n",
		"four-space list indent": "phases:\n    - id: architecture\n      primary_output: reports/architecture.md\n",
		"five spaces after the dash": "phases:\n  -     id: architecture\n        primary_output: reports/architecture.md\n",
	};
	for (const [name, text] of Object.entries(layouts)) {
		const parsed = parseSimpleYaml(text);
		assert.deepEqual(
			parsed.phases,
			[{ id: "architecture", primary_output: "reports/architecture.md" }],
			`${name} must parse to the same mapping`,
		);
	}
});

test("nested sequences under an aligned item still parse", () => {
	const parsed = parseSimpleYaml("phases:\n  -   id: contracts\n      depends_on:\n        - architecture\n        - protocols\n");
	assert.deepEqual(parsed.phases, [{ id: "contracts", depends_on: ["architecture", "protocols"] }]);
});

// ---------- round trip ----------

test("the shipped emitter's output parses back to the same object", () => {
	const original = {
		project_name: "example",
		schema_version: 1,
		phases: [
			{ id: "architecture", status: "complete" },
			{ id: "contracts", status: "pending" },
		],
	};
	assert.deepEqual(parseSimpleYaml(stringifySimpleYaml(original)), original);
});

// ---------- block scalars ----------
//
// A handoff is usually written by a model, and a model reaching for a wrapped
// prose field reaches for `>-`. Before #211 that fell through to the plain
// scalar path and the block body then failed the indentation check, so valid
// YAML was rejected with a message that blamed whitespace.

test("a folded scalar joins its lines with spaces instead of being rejected", () => {
	const parsed = parseSimpleYaml("closeout_summary: >-\n  one line\n  two line\n");
	assert.equal(parsed.closeout_summary, "one line two line");
});

test("folded chomping: strip, clip and keep each behave", () => {
	assert.equal(parseSimpleYaml("k: >-\n  a\n  b\n").k, "a b", "`-` strips every trailing newline");
	assert.equal(parseSimpleYaml("k: >\n  a\n  b\n").k, "a b\n", "bare `>` clips to one trailing newline");
	assert.equal(parseSimpleYaml("k: >+\n  a\n\n\n").k, "a\n\n\n", "`+` keeps them all");
});

test("a blank line inside a folded scalar becomes a newline, and a run becomes that many", () => {
	assert.equal(parseSimpleYaml("k: >-\n  para one a\n  para one b\n\n  para two\n").k, "para one a para one b\npara two");
	assert.equal(parseSimpleYaml("k: >-\n  a\n\n\n  b\n").k, "a\n\nb");
});

test("a more-indented line inside a folded scalar keeps its breaks", () => {
	// This is what lets a folded block hold a snippet without flattening it.
	assert.equal(parseSimpleYaml("k: >-\n  intro\n    code line\n  outro\n").k, "intro\n  code line\noutro");
});

test("literal scalars are unchanged, and `|+` now works alongside them", () => {
	assert.equal(parseSimpleYaml("k: |-\n  one\n  two\n").k, "one\ntwo");
	assert.equal(parseSimpleYaml("k: |\n  one\n  two\n").k, "one\ntwo\n");
	assert.equal(parseSimpleYaml("k: |+\n  one\n\n").k, "one\n\n");
});

test("a value that merely starts with a block indicator is still a plain scalar", () => {
	assert.equal(parseSimpleYaml("k: |x\n").k, "|x");
	assert.equal(parseSimpleYaml("k: > not a header\n").k, "> not a header");
});

// ---------- block scalar divergences from YAML (#470) ----------
//
// A differential run against yaml@2.9.0 found four: keep chomping lost the
// final line break whenever another entry followed, an indentation indicator
// (`>2`, `|1`) stayed in the text, a block with no body read as "\n", and a
// header with an unspaced `#` was accepted as a plain value. Expected values
// below are what yaml@2.9.0 returns for the same documents.

test("keep chomping keeps the final line break when a sibling key or item follows (#470)", () => {
	// The issue's example, verbatim.
	assert.deepEqual(parseSimpleYaml("a: |+\n  line one\n  line two\nb: x\n"), { a: "line one\nline two\n", b: "x" });
	assert.deepEqual(parseSimpleYaml("a: >+\n  line one\n  line two\nb: x\n"), { a: "line one line two\n", b: "x" });
	assert.equal(parseSimpleYaml("a: |+\n  one\n\n\nb: x\n").a, "one\n\n\n", "trailing blank lines are kept too");
	assert.equal(parseSimpleYaml("outer:\n  a: |+\n    one\n  b: x\n").outer.a, "one\n", "nested mapping");
	assert.deepEqual(parseSimpleYaml("items:\n  - |+\n    one\n  - next\n").items, ["one\n", "next"], "sequence item");
	assert.deepEqual(parseSimpleYaml("items:\n  - text: >+\n      one\n    tail: t\n").items, [{ text: "one\n", tail: "t" }], "first key of an item");
	assert.deepEqual(parseSimpleYaml("items:\n  - id: x\n    text: |+\n      one\n  - next\n").items, [{ id: "x", text: "one\n" }, "next"], "later key before the next item");
	assert.equal(parseSimpleYaml("a: |+\n  one\n\n# c\nb: x\n").a, "one\n\n", "a comment line ends the body without taking its line break");
	assert.equal(parseSimpleYaml("a: |+\n  one").a, "one\n", "end of input without a newline, as clip already does");
	assert.equal(parseSimpleYaml("a: |+\n\n\nb: x\n").a, "\n\n", "a literal body of blank lines");
	assert.equal(parseSimpleYaml("a: >+\n\nb: x\n").a, "\n", "a folded body of blank lines");
	// Clip and strip were already right before a sibling; pin them.
	assert.equal(parseSimpleYaml("a: |\n  one\n\nb: x\n").a, "one\n");
	assert.equal(parseSimpleYaml("a: >-\n  one\n\nb: x\n").a, "one");
});

test("an explicit indentation indicator sets the content indent instead of staying in the text (#470)", () => {
	assert.deepEqual(parseSimpleYaml("a: >2\n  line one\n  line two\nb: x\n"), { a: "line one line two\n", b: "x" });
	assert.equal(parseSimpleYaml("a: |1\n  one\n  two\n").a, " one\n two\n", "spaces past the declared indent are content");
	assert.equal(parseSimpleYaml("a: |2\n    code\n  text\n").a, "  code\ntext\n", "a first line deeper than the indent keeps its extra spaces");
	assert.equal(parseSimpleYaml("a: |2\n\n    x\n").a, "\n  x\n", "a leading blank line");
	for (const [header, expected] of [["|2-", "one"], ["|-2", "one"], ["|1+", " one\n\n"], ["|+1", " one\n\n"]]) {
		assert.equal(parseSimpleYaml(`a: ${header}\n  one\n\nb: x\n`).a, expected, `header ${header}`);
	}
	assert.equal(parseSimpleYaml("a: |2- # note\n   one\nb: x\n").a, " one", "indicators followed by a comment");
	// The indent is relative to the node the scalar belongs to: the dash's
	// column for an item, the key's column for an item's key.
	assert.deepEqual(parseSimpleYaml("items:\n  - |1\n     one\n  - next\n").items, ["  one\n", "next"]);
	assert.deepEqual(parseSimpleYaml("items:\n  - text: |1\n      one\n    tail: t\n").items, [{ text: " one\n", tail: "t" }]);
	assert.equal(parseSimpleYaml("outer:\n  a: >1\n    one\n    two\n").outer.a, " one\n two\n", "more-indented folded lines keep their breaks");
});

test("folded more-indented lines keep the line break on both sides of a blank line (#470)", () => {
	// Reached through an indicator (`>1` makes every line more-indented) and
	// through ordinary auto-detected folded blocks holding an indented snippet.
	assert.equal(parseSimpleYaml("a: >1\n   one\n\n   two\n").a, "  one\n\n  two\n");
	assert.equal(parseSimpleYaml("a: >\n  intro\n    one\n\n    two\n").a, "intro\n  one\n\n  two\n");
	assert.equal(parseSimpleYaml("a: >-\n  one\n\n  two\n").a, "one\ntwo", "ordinary lines still fold a blank line to one break");
});

// Leading blank lines of a folded block are kept, one line break each, ahead
// of the first line. They were counted as pending breaks but not written
// before the first line, so they leaked into the break after it: `one two`
// read as `one\ntwo`. Expected values are yaml@2.9.0's (#478).
test("folded block scalars keep their leading blank lines (#478)", () => {
	// The issue's example.
	assert.equal(parseSimpleYaml("a: >\n\n  one\n  two\n").a, "\none two\n");
	// Through an indentation indicator, with a more-indented first line.
	assert.equal(parseSimpleYaml("a: >2\n\n   lead\n  text\n").a, "\n lead\ntext\n");
	assert.equal(parseSimpleYaml("a: >\n\n\n  one\n  two\n").a, "\n\none two\n", "two leading blank lines");
	assert.equal(parseSimpleYaml("a: >\n  \n  one\n").a, "\none\n", "a whitespace-only leading line");
	assert.equal(parseSimpleYaml("a: >1\n\n   one\n").a, "\n  one\n");
	assert.equal(parseSimpleYaml("a: >\n\n  one\n\n  two\n").a, "\none\ntwo\n", "a later blank line still folds to one break");
	assert.equal(parseSimpleYaml("a: >-\n\n  one\n").a, "\none", "strip");
	assert.deepEqual(parseSimpleYaml("a: >+\n\n  one\nb: x\n"), { a: "\none\n", b: "x" }, "keep, before a sibling");
	assert.deepEqual(parseSimpleYaml("items:\n  - >\n\n    one\n  - next\n").items, ["\none\n", "next"], "sequence item");
	assert.deepEqual(parseSimpleYaml("items:\n  - text: >-\n\n      one\n    tail: t\n").items, [{ text: "\none", tail: "t" }], "first key of an item");
});

test("a block scalar with no body is an empty string (#470)", () => {
	for (const header of [">", ">-", ">+", "|", "|-", "|+", "|2", ">1-"]) {
		assert.equal(parseSimpleYaml(`a: ${header}\n`).a, "", `${header} at the end of input`);
		assert.equal(parseSimpleYaml(`a: ${header}`).a, "", `${header} with no final newline`);
		assert.deepEqual(parseSimpleYaml(`a: ${header}\nb: x\n`), { a: "", b: "x" }, `${header} before a sibling`);
		assert.deepEqual(parseSimpleYaml(`items:\n  - ${header}\n  - next\n`).items, ["", "next"], `${header} as an item`);
		assert.deepEqual(parseSimpleYaml(`items:\n  - text: ${header}\n    tail: t\n`).items, [{ text: "", tail: "t" }], `${header} on an item's first key`);
	}
	for (const header of [">", ">-", "|", "|-"]) {
		assert.equal(parseSimpleYaml(`a: ${header}\n\n\nb: x\n`).a, "", `${header}: blank lines alone are not content`);
	}
});

test("a block scalar header followed by `#` with no space is rejected, as YAML rejects it (#470)", () => {
	for (const doc of ["a: >#x\n", "a: |#x\n  one\n", "a: |-#x\n  one\n", "a: >2#x\n  one\n", "a: |+1#\n  one\n"]) {
		assert.throws(() => parseSimpleYaml(doc), /^Error: YAML line 1: .*space before "#"/, JSON.stringify(doc));
	}
	assert.throws(() => parseSimpleYaml("items:\n  - >#x\n"), /^Error: YAML line 2: .*space before "#"/, "sequence item");
	assert.throws(() => parseSimpleYaml("items:\n  - text: |#x\n"), /^Error: YAML line 2: .*space before "#"/, "first key of an item");
	assert.throws(() => parseSimpleYaml("items:\n  - id: q\n    text: >-#x\n"), /^Error: YAML line 3: .*space before "#"/, "later key of an item");
	// A spaced comment is a valid header; quoted and inline text is not a header.
	assert.equal(parseSimpleYaml("a: > # note\n  one\n").a, "one\n");
	assert.equal(parseSimpleYaml("a: >	# note\n  one\n").a, "one\n");
	assert.equal(parseSimpleYaml('a: ">#x"\n').a, ">#x");
	assert.equal(parseSimpleYaml("a: '|#x'\n").a, "|#x");
	assert.equal(parseSimpleYaml("a: b >#x\n").a, "b >#x");
});

// ---------- block scalar bodies less indented than their content (#479) ----------
//
// A block scalar's content indent is the indentation indicator, or else the
// first nonblank line's indentation. A later line indented less than that,
// but still deeper than the parent node, is not content: it ends the body,
// and YAML then rejects it as a misplaced line. Slicing each line at the
// smaller of the two indents accepted it as content instead, and a
// less-indented comment line was read as text. Expected values and
// rejections below are yaml@2.9.0's for the same documents; the line numbers
// are this parser's, naming the misplaced line.

test("a block scalar line less indented than the detected content indent is rejected (#479)", () => {
	// The issue's example.
	assert.throws(() => parseSimpleYaml("a: |\n   one\n  two\n"), /^Error: YAML line 3: /);
	assert.throws(() => parseSimpleYaml("a: >\n   one\n  two\n"), /^Error: YAML line 3: /, "folded");
	assert.throws(() => parseSimpleYaml("a: |-\n    deep\n  one\n"), /^Error: YAML line 3: /, "strip");
	assert.throws(() => parseSimpleYaml("a: |\n   one\n  two\nb: x\n"), /^Error: YAML line 3: /, "before a sibling");
	assert.throws(() => parseSimpleYaml("a: |\n   one\n\n  two\n"), /^Error: YAML line 4: /, "after a blank line");
	assert.throws(() => parseSimpleYaml("a: |\n    one\n  two: x\n"), /^Error: YAML line 3: /, "a line shaped like a key");
	assert.throws(() => parseSimpleYaml("outer:\n  a: |\n      one\n    two\n  b: x\n"), /^Error: YAML line 4: /, "nested mapping");
	assert.throws(() => parseSimpleYaml("outer:\n  a: |\n      one\n    b: x\n"), /^Error: YAML line 4: /, "nested mapping, a line shaped like a key");
	assert.throws(() => parseSimpleYaml("items:\n  - |\n      one\n    two\n  - next\n"), /^Error: YAML line 4: /, "sequence item");
	assert.throws(() => parseSimpleYaml("- |\n    one\n  two\n"), /^Error: YAML line 3: /, "top-level sequence item");
	assert.throws(() => parseSimpleYaml("items:\n  - text: |\n        one\n      two\n    tail: t\n"), /^Error: YAML line 4: /, "first key of an item");
	// A line no deeper than the parent still ends the body, as it always did.
	assert.deepEqual(parseSimpleYaml("a: |\n   one\nb: x\n"), { a: "one\n", b: "x" });
});

test("a block scalar line less indented than the declared indentation indicator is rejected (#479)", () => {
	assert.throws(() => parseSimpleYaml("a: |2\n  one\n two\n"), /^Error: YAML line 3: /);
	// A first line short of the declared indent is not content either.
	assert.throws(() => parseSimpleYaml("a: |3\n  one\n"), /^Error: YAML line 2: /, "first line");
	assert.throws(() => parseSimpleYaml("a: |2\n one\n"), /^Error: YAML line 2: /, "first line, one column short");
	assert.throws(() => parseSimpleYaml("items:\n  - |2\n     one\n   two\n"), /^Error: YAML line 4: /, "sequence item");
	// Exactly the declared indent is content, spaces past it included.
	assert.deepEqual(parseSimpleYaml("items:\n  - text: |1\n      one\n     two\n").items, [{ text: " one\ntwo\n" }]);
});

test("a comment line less indented than a block scalar's content ends the body (#479)", () => {
	assert.deepEqual(parseSimpleYaml("a: |\n   one\n  # c\nb: x\n"), { a: "one\n", b: "x" });
	assert.deepEqual(parseSimpleYaml("a: |\n   one\n  # c\n"), { a: "one\n" });
	assert.deepEqual(parseSimpleYaml("a: |2\n  one\n # c\nb: x\n"), { a: "one\n", b: "x" }, "declared indent");
});

// A block scalar can also open a sequence item. Supporting it only as a mapping
// value (#211) left `- >-` still failing with the same indentation error, which
// is what a real handoff hit: an LLM writing a `decisions:` list reaches for
// `- >-` per entry just as readily as it reaches for `key: >-`.

test("a block scalar can open a sequence item", () => {
	assert.deepEqual(parseSimpleYaml("k:\n  - >-\n    a\n    b\n").k, ["a b"]);
	assert.deepEqual(parseSimpleYaml("k:\n  - |-\n    a\n    b\n").k, ["a\nb"]);
});

test("sequence block scalars sit alongside their siblings without swallowing them", () => {
	const parsed = parseSimpleYaml(
		"decisions:\n  - >-\n    first one wrapped\n    across two lines\n  - plain second\n  - >-\n    third one\nother: kept\n",
	);
	assert.deepEqual(parsed.decisions, ["first one wrapped across two lines", "plain second", "third one"]);
	assert.equal(parsed.other, "kept", "the key after the sequence must survive");
});

test("a block scalar inside a sequence item's mapping still parses", () => {
	const parsed = parseSimpleYaml(
		"carry_forward:\n  - id: arch-CF1\n    description: >-\n      wrapped one\n      wrapped two\n    target_phase: contracts\n",
	);
	assert.deepEqual(parsed.carry_forward, [
		{ id: "arch-CF1", description: "wrapped one wrapped two", target_phase: "contracts" },
	]);
});

test("chomping works on sequence block scalars too", () => {
	assert.deepEqual(parseSimpleYaml("k:\n  - >\n    a\n").k, ["a\n"]);
	assert.deepEqual(parseSimpleYaml("k:\n  - >-\n    a\n").k, ["a"]);
});

// ---------- a block scalar on the first key of a sequence item (#459) ----------
//
// The first key of `- key: value` had its own value path, which knew nothing
// of block scalars: `- description: >` kept the `>` as the first word of the
// text and did not fold. A later key in the same item parsed it correctly. A
// model-written handoff uses exactly this shape, and the indicator leaked into
// status.yaml, the dashboard and the next phase's prompt.

test("a folded block scalar on an item's first key parses like one on a later key (#459, issue examples)", () => {
	// Both examples verbatim from the issue, header comments included.
	const first = parseSimpleYaml(
		"open_questions:\n  - description: >          # first key of the item\n      Does it resolve libc?\n    kind: needs-runtime-test\n",
	);
	assert.deepEqual(first.open_questions, [{ description: "Does it resolve libc?\n", kind: "needs-runtime-test" }]);
	const later = parseSimpleYaml(
		"open_questions:\n  - id: q1\n    description: >          # later key\n      Does it resolve libc?\n",
	);
	assert.deepEqual(later.open_questions, [{ id: "q1", description: "Does it resolve libc?\n" }]);
	assert.equal(first.open_questions[0].description, later.open_questions[0].description);
});

test("first-key and later-key block scalars agree for every style and chomping indicator (#459)", () => {
	const body = "      line one\n      line two\n\n      para two\n\n";
	for (const header of [">", ">-", ">+", "|", "|-", "|+"]) {
		const firstKey = parseSimpleYaml(`k:\n  - text: ${header}\n${body}    tail: t\n`).k;
		const laterKey = parseSimpleYaml(`k:\n  - id: x\n    text: ${header}\n${body}    tail: t\n`).k;
		assert.equal(firstKey[0].text, laterKey[0].text, `header ${header}`);
		assert.equal(firstKey[0].tail, "t", `header ${header}: the next key is not swallowed`);
		assert.ok(!firstKey[0].text.startsWith(header[0]), `header ${header}: the indicator is not kept as text`);
	}
});

test("a literal block scalar on an item's first key keeps its line breaks (#459)", () => {
	const parsed = parseSimpleYaml("steps:\n  - run: |\n      npm ci\n      npm test\n    name: build\n");
	assert.deepEqual(parsed.steps, [{ run: "npm ci\nnpm test\n", name: "build" }]);
});

test("a multi-line first-key block scalar ends at the item's next key and next item (#459)", () => {
	const parsed = parseSimpleYaml(
		"carry_forward:\n" +
			"  - description: >-\n" +
			"      wrapped one\n" +
			"      wrapped two\n" +
			"\n" +
			"      second paragraph\n" +
			"    target_phase: contracts\n" +
			"  - description: |\n" +
			"      literal a\n" +
			"      literal b\n" +
			"    target_phase: build\n" +
			"after: kept\n",
	);
	assert.deepEqual(parsed, {
		carry_forward: [
			{ description: "wrapped one wrapped two\nsecond paragraph", target_phase: "contracts" },
			{ description: "literal a\nliteral b\n", target_phase: "build" },
		],
		after: "kept",
	});
});

test("ordinary first-key values, quoted '>' and inline '>' are unchanged (#459)", () => {
	assert.deepEqual(parseSimpleYaml("k:\n  - a: plain\n    b: 2\n").k, [{ a: "plain", b: 2 }]);
	assert.deepEqual(parseSimpleYaml("k:\n  - a: 3\n").k, [{ a: 3 }]);
	assert.deepEqual(parseSimpleYaml("k:\n  - a: true\n").k, [{ a: true }]);
	assert.deepEqual(parseSimpleYaml("k:\n  - a: wrapped\n    on two lines\n").k, [{ a: "wrapped on two lines" }]);
	assert.deepEqual(parseSimpleYaml('k:\n  - description: "> not a block"\n    kind: x\n').k, [
		{ description: "> not a block", kind: "x" },
	]);
	assert.deepEqual(parseSimpleYaml("k:\n  - description: '| not a block'\n").k, [{ description: "| not a block" }]);
	assert.deepEqual(parseSimpleYaml("k:\n  - a: b > c\n").k, [{ a: "b > c" }]);
	assert.deepEqual(parseSimpleYaml("k:\n  - a: >b\n").k, [{ a: ">b" }]);
	assert.deepEqual(parseSimpleYaml("k:\n  - a: x | y\n").k, [{ a: "x | y" }]);
});

// ---------- layouts the self-audit found rejected or mangled (#246) ----------
//
// Every expectation below was checked against a spec-compliant parser
// (PyYAML) before being pinned. The two invalid layouts at the end are the
// audit's probes C and C2: they are not valid YAML, so they still fail — but
// the message now names the line and the construct instead of "indentation".

test("a block sequence at the same indent as its key is that key's value, and nothing after it is lost", () => {
	// This parsed as `items: null` and, at the top level, silently dropped
	// every line after it — `next` never existed as far as the reader knew.
	assert.deepEqual(parseSimpleYaml("items:\n- id: x\n  kind: y\nnext: 1\n"), { items: [{ id: "x", kind: "y" }], next: 1 });
	// Nested, the same layout threw the indentation error.
	assert.deepEqual(
		parseSimpleYaml("outer:\n  items:\n  - id: x\n    kind: y\n  other: 2\n"),
		{ outer: { items: [{ id: "x", kind: "y" }], other: 2 } },
	);
});

test("a plain scalar continues onto more-indented lines and folds like a block scalar", () => {
	// Probe D. A model wrapping a long closeout_summary produces exactly this.
	assert.deepEqual(parseSimpleYaml("k: first line\n  second line\n"), { k: "first line second line" });
	assert.deepEqual(
		parseSimpleYaml("closeout_summary: The phase mapped the\n  core modules and routed\n  two gaps.\nphase_id: architecture\n"),
		{ closeout_summary: "The phase mapped the core modules and routed two gaps.", phase_id: "architecture" },
	);
	assert.deepEqual(parseSimpleYaml("k: first\n\n  third\nn: 1\n"), { k: "first\nthird", n: 1 }, "a blank line inside the run folds to a newline");
	assert.deepEqual(parseSimpleYaml("k: see\n  https://example.com/x for details\n"), { k: "see https://example.com/x for details" }, "a colon without a following space is not a key");
	assert.deepEqual(parseSimpleYaml("k: first\n  # a comment ends it\nn: 1\n"), { k: "first", n: 1 });
	assert.deepEqual(parseSimpleYaml("k: first # trailing\n  second # also trailing\n"), { k: "first second" });
});

test("a plain scalar can start on the line after its key", () => {
	assert.deepEqual(parseSimpleYaml("a:\n  just words\n"), { a: "just words" });
	assert.deepEqual(
		parseSimpleYaml("closeout_summary:\n  The phase mapped\n  the modules.\nphase_id: x\n"),
		{ closeout_summary: "The phase mapped the modules.", phase_id: "x" },
	);
	assert.deepEqual(parseSimpleYaml('a:\n  "quoted"\nb: 1\n'), { a: "quoted", b: 1 });
	assert.deepEqual(parseSimpleYaml("a:\n  b: 1\n"), { a: { b: 1 } }, "a nested mapping is still a mapping");
});

test("sequence items wrap the same way, including an item's first key", () => {
	assert.deepEqual(parseSimpleYaml("items:\n  - first line\n    second line\n  - other\n"), { items: ["first line second line", "other"] });
	assert.deepEqual(
		parseSimpleYaml("items:\n  - id: a long value\n      that wraps\n    kind: y\n"),
		{ items: [{ id: "a long value that wraps", kind: "y" }] },
	);
	assert.deepEqual(parseSimpleYaml("items:\n  -\n    plain text\n  - other\n"), { items: ["plain text", "other"] });
});

test("a sequence of sequences parses", () => {
	assert.deepEqual(parseSimpleYaml("items:\n  - - a\n    - b\n  - - c\n"), { items: [["a", "b"], ["c"]] });
});

test("a quoted scalar does not continue, so a stray line after it is an error that names the line", () => {
	assert.throws(() => parseSimpleYaml('k: "quoted"\n  more\n'), /^Error: YAML line 2: this line is indented 2 columns but the mapping it belongs to starts at column 0; .* — "more"$/);
});

test("tabs in indentation are an error rather than a mis-sliced key", () => {
	// `\tb: 1` counted the tab as two columns and sliced one character: the key "".
	assert.throws(() => parseSimpleYaml("a:\n\tb: 1\n"), /^Error: YAML line 2: tabs are not allowed in YAML indentation; use spaces — "b: 1"$/);
});

test("content after the top-level block ended is an error, not silently dropped", () => {
	assert.throws(() => parseSimpleYaml("- a\nb: 1\n"), /^Error: YAML line 2: unexpected content after the document's top-level block ended .* — "b: 1"$/);
});

test("a sequence item where a mapping entry was expected names the construct", () => {
	const pattern = /^Error: YAML line \d: a sequence item where a mapping entry was expected; a list that belongs to the key above must be indented under it, or sit at that key's own column — "- [bc]"$/;
	assert.throws(() => parseSimpleYaml("a: 1\n- b\n"), pattern);
	assert.throws(() => parseSimpleYaml("a:\n  b: 1\n  - c\n"), pattern);
});

test("the audit's invalid probes C and C2 still fail, naming the line and the construct", () => {
	// A sibling key deeper than the first key is not valid YAML (PyYAML:
	// "mapping values are not allowed here"). The old message said only
	// "Invalid YAML indentation near: kind: y".
	for (const [label, text] of [["C", "items:\n  - id: x\n     kind: y\n"], ["C2", "items:\n  - id: x\n      kind: y\n"]]) {
		assert.throws(
			() => parseSimpleYaml(text),
			/^Error: YAML line 3: this line is indented [56] columns but the mapping it belongs to starts at column 4; a sibling key must align with the first key, and a wrapped value must not contain ": " — "kind: y"$/,
			label,
		);
	}
	assert.throws(() => parseSimpleYaml("dup: one\ndup: two\n"), /^Error: YAML line 2: Duplicate YAML key: dup — "dup: two"$/);
	assert.throws(() => parseSimpleYaml("a: 1\nb\n"), /^Error: YAML line 2: expected a mapping entry \("key: value"\) — "b"$/);
});
