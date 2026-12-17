// Hand-rolled YAML parser/serializer good enough for the .codecarto workflow
// files (mappings, sequences, scalars, nested maps, strings/numbers/booleans).
// Round-trips structured carry_forward/open_questions entries.

import { readFile } from "node:fs/promises";
import { isPlainObject } from "./utils.ts";

/**
 * True when the double quote at `index` is escaped, i.e. preceded by an odd
 * run of backslashes. Checking only the single previous character read `\\"`
 * (an escaped backslash, then the closing quote) as an escaped quote, so the
 * scalar never closed and a trailing ` # comment` leaked into the value (#134).
 */
function isEscapedQuote(text: string, index: number): boolean {
	let backslashes = 0;
	for (let i = index - 1; i >= 0 && text[i] === "\\"; i--) backslashes++;
	return backslashes % 2 === 1;
}

export function stripYamlComment(value: string): string {
	let inSingle = false;
	let inDouble = false;

	for (let i = 0; i < value.length; i++) {
		const char = value[i];
		if (char === "'" && !inDouble) {
			inSingle = !inSingle;
			continue;
		}
		if (char === '"' && !inSingle && !isEscapedQuote(value, i)) {
			inDouble = !inDouble;
			continue;
		}
		if (char === "#" && !inSingle && !inDouble) {
			if (i === 0 || /\s/.test(value[i - 1] ?? "")) {
				return value.slice(0, i).trimEnd();
			}
		}
	}

	return value.trimEnd();
}

function countIndent(line: string): number {
	let count = 0;
	for (const char of line) {
		if (char === " ") count++;
		else if (char === "\t") count += 2;
		else break;
	}
	return count;
}

function isBlankOrComment(line: string): boolean {
	const trimmed = line.trim();
	return trimmed === "" || trimmed.startsWith("#");
}

function findKeySeparator(text: string): number {
	let inSingle = false;
	let inDouble = false;

	for (let i = 0; i < text.length; i++) {
		const char = text[i];
		if (char === "'" && !inDouble) {
			inSingle = !inSingle;
			continue;
		}
		if (char === '"' && !inSingle && !isEscapedQuote(text, i)) {
			inDouble = !inDouble;
			continue;
		}
		if (char === ":" && !inSingle && !inDouble) {
			return i;
		}
	}

	return -1;
}

/**
 * Whether a line's content is a mapping entry in YAML's sense: a key followed
 * by `:` and then a space or the end of the line. `findKeySeparator` alone
 * finds any bare colon, which would read a wrapped value such as
 * `see https://example.com` as a key.
 */
function looksLikeMappingEntry(text: string): boolean {
	const separator = findKeySeparator(text);
	if (separator === -1) return false;
	const next = text[separator + 1];
	return next === undefined || next === " " || next === "\t";
}

function looksLikeSequenceItem(text: string): boolean {
	return text.startsWith("- ") || text === "-";
}

/**
 * Whether the scalar text is plain: unquoted, and not a block indicator. Only
 * a plain scalar can continue onto more-indented lines.
 */
function isPlainScalarText(text: string): boolean {
	const trimmed = text.trim();
	if (trimmed === "") return false;
	if (trimmed.startsWith('"') || trimmed.startsWith("'")) return false;
	if (trimmed.startsWith("[") || trimmed.startsWith("{")) return false;
	return true;
}

/**
 * Fold a plain scalar's first line with its continuation lines: a single line
 * break becomes a space and a run of k blank lines becomes k newlines, as for
 * a folded block scalar.
 */
function foldPlainScalar(first: string, continuation: readonly string[]): string {
	let result = first;
	let pendingBreaks = 0;
	for (const line of continuation) {
		if (line === "") {
			pendingBreaks++;
			continue;
		}
		result += pendingBreaks > 0 ? "\n".repeat(pendingBreaks) : " ";
		pendingBreaks = 0;
		result += line;
	}
	return result;
}

export function parseYamlScalar(rawValue: string): unknown {
	const trimmed = stripYamlComment(rawValue).trim();
	if (trimmed === "") return "";
	if (trimmed === "[]") return [];
	if (trimmed === "{}") return {};
	if (trimmed === "null") return null;
	if (trimmed === "true") return true;
	if (trimmed === "false") return false;
	if (/^-?\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10);
	if (/^-?\d+\.\d+$/.test(trimmed)) return Number.parseFloat(trimmed);
	// A quoted scalar needs at least its two quotes: a lone quote character
	// satisfied startsWith and endsWith at once and was sliced to "" (#134).
	const canBeQuoted = trimmed.length >= 2;
	if (canBeQuoted && trimmed.startsWith('"') && trimmed.endsWith('"')) {
		try {
			return JSON.parse(trimmed);
		} catch {
			return trimmed.slice(1, -1);
		}
	}
	if (canBeQuoted && trimmed.startsWith("'") && trimmed.endsWith("'")) {
		return trimmed.slice(1, -1).replace(/''/g, "'");
	}
	return trimmed;
}

/**
 * Block scalar header: the `|`/`>` style plus optional chomping and
 * indentation indicators, in either order (`|2-` and `|-2` are the same).
 *
 * Folded (`>`) is supported because a handoff is usually written by a model,
 * and a model reaching for a wrapped prose field reaches for `>-` — the field
 * `closeout_summary` is exactly that shape. Before this, `>-` fell through to
 * the plain-scalar path and the block body then failed the indentation check,
 * so valid YAML was rejected with a message that blamed whitespace (#211).
 */
interface BlockScalarHeader {
	/** true for `|` (literal), false for `>` (folded). */
	literal: boolean;
	/** `-` strip, `+` keep, `` clip (a single trailing newline). */
	chomp: "strip" | "keep" | "clip";
	/**
	 * The explicit indentation indicator (`>2`, `|1`): content columns past
	 * the parent node's own column, or null to detect them from the first
	 * nonblank line. Without it a block whose first line starts with spaces
	 * cannot be written, and the indicator was kept as text (#470).
	 */
	indent: number | null;
}

const BLOCK_SCALAR_INDICATORS = String.raw`[|>](?:[-+][1-9]?|[1-9][-+]?)?`;
const BLOCK_SCALAR_HEADER = new RegExp(`^${BLOCK_SCALAR_INDICATORS}$`);
const BLOCK_SCALAR_HEADER_UNSPACED_COMMENT = new RegExp(`^${BLOCK_SCALAR_INDICATORS}#`);

function parseBlockScalarHeader(rawValue: string): BlockScalarHeader | null {
	// YAML allows a comment after the header (`description: >  # note`).
	// Matching the raw text missed it, and the value fell through to the plain
	// path with the indicator kept as its first word (#459).
	const header = stripYamlComment(rawValue).trim();
	if (!BLOCK_SCALAR_HEADER.test(header)) return null;
	const chomp = /[-+]/.exec(header)?.[0];
	const indent = /[1-9]/.exec(header)?.[0];
	return {
		literal: header[0] === "|",
		chomp: chomp === "-" ? "strip" : chomp === "+" ? "keep" : "clip",
		indent: indent === undefined ? null : Number(indent),
	};
}

/**
 * Whether the value is a block scalar header run straight into a `#`
 * (`>#x`). A comment needs whitespace before it, so YAML rejects this. Read
 * as a plain scalar it was accepted as the text ">#x", which hid a header
 * whose comment was meant to be stripped (#470).
 */
function isBlockScalarHeaderWithUnspacedComment(rawValue: string): boolean {
	return BLOCK_SCALAR_HEADER_UNSPACED_COMMENT.test(rawValue.trim());
}

/**
 * Fold a block scalar's lines per YAML's folding rules: a single line break
 * between two content lines becomes a space, and a run of k blank lines becomes
 * k newlines. Lines indented deeper than the block's own content indent are
 * "more indented" and keep their breaks literally, which is what lets a folded
 * block hold an indented snippet without it being flattened onto one line.
 */
function foldBlockLines(blockLines: readonly string[]): string {
	let result = "";
	let pendingBreaks = 0;
	let started = false;
	let previousMoreIndented = false;

	for (const line of blockLines) {
		if (line.trim() === "") {
			pendingBreaks++;
			continue;
		}
		const moreIndented = /^[ \t]/.test(line);
		if (!started) {
			// Leading blank lines are kept, one break each, and the break
			// after them does not fold. Left pending, they leaked into the
			// break after the first line instead (#478).
			result = "\n".repeat(pendingBreaks) + line;
			pendingBreaks = 0;
			started = true;
			previousMoreIndented = moreIndented;
			continue;
		}
		if (pendingBreaks > 0) {
			// Only a break between two ordinary lines folds away. Beside a
			// more-indented line it is kept, ahead of the blank lines' own
			// breaks, so a blank line inside an indented snippet survives.
			result += "\n".repeat(pendingBreaks + (moreIndented || previousMoreIndented ? 1 : 0));
			pendingBreaks = 0;
		} else if (moreIndented || previousMoreIndented) {
			result += "\n";
		} else {
			result += " ";
		}
		result += line;
		previousMoreIndented = moreIndented;
	}

	// A body of blank lines has nothing to fold: it keeps its breaks, as a
	// literal body does.
	return started ? result + "\n".repeat(pendingBreaks) : blockLines.join("\n");
}

function applyBlockScalar(blockLines: readonly string[], header: BlockScalarHeader): string {
	const content = header.literal ? blockLines.join("\n") : foldBlockLines(blockLines);
	if (header.chomp === "keep") return content;
	const stripped = content.replace(/\n+$/, "");
	// Clip keeps one final break, but only after content: a block with no
	// body is "", not "\n" (#470).
	return header.chomp === "strip" || stripped === "" ? stripped : `${stripped}\n`;
}

export function parseSimpleYaml(raw: string): unknown {
	const lines = raw.split(/\r?\n/);
	let index = 0;

	/**
	 * Every parse error names the line it failed on, quotes it, and says which
	 * construct was expected: a model writing a handoff has to be able to tell
	 * a parser limitation from its own mistake (#246).
	 */
	const fail = (at: number, message: string): never => {
		throw new Error(`YAML line ${at + 1}: ${message} — "${(lines[at] ?? "").trim()}"`);
	};

	// YAML indents with spaces only. A tab was counted as two columns and then
	// sliced as one character, so `\tkey: v` parsed as the key "" — garbage
	// rather than an error.
	for (let at = 0; at < lines.length; at++) {
		if (/^ *\t/.test(lines[at] ?? "") && !isBlankOrComment(lines[at] ?? "")) {
			fail(at, "tabs are not allowed in YAML indentation; use spaces");
		}
	}

	const skipBlank = (): void => {
		while (index < lines.length && isBlankOrComment(lines[index] ?? "")) index++;
	};

	/**
	 * Consume the continuation lines of a plain scalar that began on the line
	 * just consumed: lines indented deeper than `baseIndent` that are neither
	 * a mapping entry nor a sequence item nor a comment. A wrapped
	 * `closeout_summary:` is exactly this shape, and it used to fail the
	 * indentation check with a message that blamed whitespace (#246, probe D).
	 * Blank lines inside the run are kept (they fold to newlines); trailing
	 * blank lines are left for the caller.
	 */
	const collectPlainContinuation = (baseIndent: number): string[] => {
		const collected: string[] = [];
		let pendingBlank = 0;
		let cursor = index;
		while (cursor < lines.length) {
			const candidate = lines[cursor] ?? "";
			if (candidate.trim() === "") {
				pendingBlank++;
				cursor++;
				continue;
			}
			const candidateIndent = countIndent(candidate);
			if (candidateIndent <= baseIndent) break;
			const text = candidate.slice(candidateIndent);
			if (text.startsWith("#") || looksLikeSequenceItem(text) || looksLikeMappingEntry(text)) break;
			for (let i = 0; i < pendingBlank; i++) collected.push("");
			pendingBlank = 0;
			collected.push(stripYamlComment(text).trim());
			cursor++;
			index = cursor;
		}
		return collected;
	};

	/** A scalar value read from `rawValue`, folded with any continuation lines. */
	const parseScalarWithContinuation = (rawValue: string, baseIndent: number): unknown => {
		if (!isPlainScalarText(rawValue)) return parseYamlScalar(rawValue);
		const continuation = collectPlainContinuation(baseIndent);
		if (continuation.length === 0) return parseYamlScalar(rawValue);
		return foldPlainScalar(stripYamlComment(rawValue).trim(), continuation);
	};

	/**
	 * Read the body of a block scalar that opened on the line just consumed.
	 * Shared by mapping values (`key: >-`) and sequence items (`- >-`): when only
	 * the mapping path had it, a handoff whose `decisions:` list used `- >-`
	 * still failed with the indentation error that #211 was supposed to end.
	 */
	const collectBlockScalarLines = (baseIndent: number, header: BlockScalarHeader): string[] => {
		const blockLines: string[] = [];
		// An indentation indicator counts from the column of the node the
		// scalar belongs to: the key for `key: |2`, the dash for `- |2`.
		let contentIndent: number | null = header.indent === null ? null : baseIndent + header.indent;
		while (index < lines.length) {
			const blockLine = lines[index] ?? "";
			if (blockLine.trim() === "") {
				blockLines.push("");
				index++;
				continue;
			}
			const blockIndent = countIndent(blockLine);
			if (blockIndent <= baseIndent) break;
			contentIndent ??= blockIndent;
			// A line short of the content indent is not content, even when it
			// sits deeper than the parent: it ends the body and is left for
			// the caller, which rejects it as misplaced (or skips it, if it is
			// a comment). Slicing it at its own indent kept it as text (#479).
			if (blockIndent < contentIndent) break;
			blockLines.push(blockLine.slice(contentIndent));
			index++;
		}
		// The body's last line break belongs to the scalar even when the next
		// key or item, not the end of input, is what ends the body. Splitting
		// on newlines leaves that break as a trailing "" only at the end of
		// input, so keep chomping lost it before every sibling (#470). A last
		// line with no newline at the end of input gets one too, as yaml@2 and
		// clip chomping already give it.
		if (blockLines.length > 0 && (index < lines.length || blockLines.at(-1) !== "")) blockLines.push("");
		return blockLines;
	};

	/** Reject `>#x`: the line just consumed holds it, so name that line. */
	const rejectUnspacedHeaderComment = (rawValue: string): void => {
		if (isBlockScalarHeaderWithUnspacedComment(rawValue)) {
			fail(index - 1, 'a comment after a block scalar header needs a space before "#"');
		}
	};

	/**
	 * The value of a `key: value` entry, read from the text after the colon on
	 * the key's own line: a block scalar whose body sits deeper than
	 * `keyIndent`, or a scalar folded with any continuation lines deeper than
	 * `continuationIndent`. Shared by every key of a mapping and the first key
	 * of a sequence item (`- description: >`), which had its own copy that
	 * knew nothing of block scalars and kept the `>` as text (#459).
	 */
	const parseEntryValue = (rawValue: string, keyIndent: number, continuationIndent: number = keyIndent): unknown => {
		rejectUnspacedHeaderComment(rawValue);
		const blockHeader = parseBlockScalarHeader(rawValue);
		if (blockHeader) return applyBlockScalar(collectBlockScalarLines(keyIndent, blockHeader), blockHeader);
		return parseScalarWithContinuation(rawValue, continuationIndent);
	};

	const parseBlock = (indent: number): unknown => {
		skipBlank();
		if (index >= lines.length) return {};
		const line = lines[index] ?? "";
		const lineIndent = countIndent(line);
		const trimmed = line.slice(lineIndent);
		if (trimmed.startsWith("- ") || trimmed === "-") {
			return parseSequence(indent);
		}
		return parseMapping(indent);
	};

	const parseMapping = (indent: number): Record<string, unknown> => {
		const result: Record<string, unknown> = {};
		// Duplicate detection tracks keys explicitly rather than testing
		// `key in result`. A bare object inherits from Object.prototype, so
		// `"constructor" in result` is already true before anything is parsed —
		// a document whose key is `constructor`, `toString`, `valueOf` or any
		// other prototype member was rejected as a duplicate on first sight.
		const seen = new Set<string>();
		// Assignment goes through defineProperty for the same reason: plain
		// `result[key] = value` with the key `__proto__` invokes the prototype
		// setter instead of creating an entry, so a hand-edited YAML file could
		// change the shape of every object in the process rather than parse.
		const assign = (key: string, value: unknown): void => {
			Object.defineProperty(result, key, { value, writable: true, enumerable: true, configurable: true });
		};

		while (index < lines.length) {
			skipBlank();
			if (index >= lines.length) break;
			const line = lines[index] ?? "";
			const lineIndent = countIndent(line);
			if (lineIndent < indent) break;
			if (lineIndent > indent) {
				fail(index, `this line is indented ${lineIndent} columns but the mapping it belongs to starts at column ${indent}; a sibling key must align with the first key, and a wrapped value must not contain ": "`);
			}

			const trimmed = line.slice(indent);
			if (looksLikeSequenceItem(trimmed)) {
				// A list that is a key's value is consumed by that key's branch
				// below before the loop ever sees it, so a dash here has no key.
				fail(index, "a sequence item where a mapping entry was expected; a list that belongs to the key above must be indented under it, or sit at that key's own column");
			}

			const separator = findKeySeparator(trimmed);
			if (separator === -1) {
				fail(index, 'expected a mapping entry ("key: value")');
			}

			const key = trimmed.slice(0, separator).trim();
			const rawValue = trimmed.slice(separator + 1).trim();
			if (seen.has(key)) {
				fail(index, `Duplicate YAML key: ${key}`);
			}
			seen.add(key);
			index++;

			if (rawValue !== "") {
				assign(key, parseEntryValue(rawValue, indent));
				continue;
			}

			skipBlank();
			if (index >= lines.length) {
				assign(key, null);
				continue;
			}
			const nextLine = lines[index] ?? "";
			const nextIndent = countIndent(nextLine);
			if (nextIndent > indent) {
				const nextText = nextLine.slice(nextIndent);
				if (looksLikeMappingEntry(nextText) || looksLikeSequenceItem(nextText)) {
					assign(key, parseBlock(nextIndent));
				} else {
					// A scalar that starts on the line after its key
					// (`summary:` / `  The phase mapped…`), wrapped or not.
					index++;
					assign(key, parseScalarWithContinuation(nextText, indent));
				}
			} else if (nextIndent === indent && looksLikeSequenceItem(nextLine.slice(nextIndent))) {
				// YAML lets a block sequence sit at the same indent as the key it
				// belongs to (`items:` / `- a`). This read as `items: null` and
				// then, at the top level, dropped every line after it (#246).
				assign(key, parseSequence(indent));
			} else {
				assign(key, null);
			}
		}

		return result;
	};

	const parseSequence = (indent: number): unknown[] => {
		const result: unknown[] = [];

		while (index < lines.length) {
			skipBlank();
			if (index >= lines.length) break;
			const line = lines[index] ?? "";
			const lineIndent = countIndent(line);
			if (lineIndent < indent) break;
			const trimmed = line.slice(lineIndent);
			if (lineIndent !== indent || (!trimmed.startsWith("- ") && trimmed !== "-")) break;

			const afterDash = trimmed === "-" ? "" : trimmed.slice(2);
			const rawItem = afterDash.trim();
			// A sequence item's mapping continues at the column where its own
			// content starts, which is not always two past the dash: `-   id: x`
			// aligns its siblings under the `i`, four columns in. Hardcoding two
			// rejected that valid layout as bad indentation.
			const itemIndent = indent + 2 + (afterDash.length - afterDash.trimStart().length);
			index++;

			if (rawItem === "") {
				skipBlank();
				const nextLine = lines[index] ?? "";
				const nextIndent = countIndent(nextLine);
				if (index < lines.length && nextIndent > indent) {
					const nextText = nextLine.slice(nextIndent);
					if (looksLikeMappingEntry(nextText) || looksLikeSequenceItem(nextText)) {
						result.push(parseBlock(nextIndent));
					} else {
						index++;
						result.push(parseScalarWithContinuation(nextText, indent));
					}
				} else {
					result.push(null);
				}
				continue;
			}

			rejectUnspacedHeaderComment(rawItem);
			const itemBlockHeader = parseBlockScalarHeader(rawItem);
			if (itemBlockHeader) {
				result.push(applyBlockScalar(collectBlockScalarLines(indent, itemBlockHeader), itemBlockHeader));
				continue;
			}

			if (looksLikeSequenceItem(rawItem)) {
				// A sequence item that is itself a sequence (`- - a`). Rewrite the
				// line as the inner item at its own column and parse a block there,
				// so the inner sequence's later items (`    - b`) find their first.
				index--;
				lines[index] = `${" ".repeat(itemIndent)}${afterDash.trimStart()}`;
				result.push(parseBlock(itemIndent));
				continue;
			}

			const separator = findKeySeparator(rawItem);
			if (separator !== -1) {
				const key = rawItem.slice(0, separator).trim();
				const rawValue = rawItem.slice(separator + 1).trim();
				const item: Record<string, unknown> = {};
				// Through defineProperty for the same reason the mapping parser
				// does it (#365): `item["__proto__"] = …` would set the item's
				// prototype and drop the key from its own entries.
				const assignItem = (k: string, v: unknown): void => {
					Object.defineProperty(item, k, { value: v, writable: true, enumerable: true, configurable: true });
				};
				// The item's keys sit at `itemIndent`, so a block scalar's body
				// ends at the next line no deeper than that, just as it does
				// for a later key. A wrapped plain value keeps its existing,
				// more lenient bound: anything deeper than the dash.
				assignItem(key, rawValue === "" ? null : parseEntryValue(rawValue, itemIndent, indent));

				skipBlank();
				if (rawValue === "" && index < lines.length && countIndent(lines[index] ?? "") > indent + 1) {
					assignItem(key, parseBlock(countIndent(lines[index] ?? "")));
				}
				if (index < lines.length && countIndent(lines[index] ?? "") > indent) {
					const nested = parseMapping(itemIndent);
					for (const [nestedKey, nestedValue] of Object.entries(nested)) assignItem(nestedKey, nestedValue);
				}
				result.push(item);
				continue;
			}

			result.push(parseScalarWithContinuation(rawItem, indent));
		}

		return result;
	};

	skipBlank();
	if (index >= lines.length) return {};
	const document = parseBlock(countIndent(lines[index] ?? ""));
	// A top-level block that ends before the input does used to leave the rest
	// unread and unreported — a mapping followed by a stray `- item` silently
	// lost everything from that line on (#246).
	skipBlank();
	if (index < lines.length) {
		fail(index, "unexpected content after the document's top-level block ended (is this line indented like its neighbours?)");
	}
	return document;
}

export function formatYamlScalar(value: unknown): string {
	if (value === null) return "null";
	if (typeof value === "number" || typeof value === "boolean") return String(value);
	if (Array.isArray(value)) return value.length === 0 ? "[]" : JSON.stringify(value);
	if (isPlainObject(value)) return Object.keys(value).length === 0 ? "{}" : JSON.stringify(value);
	const stringValue = String(value);
	if (stringValue === "") return '""';
	// Bare only when the reader would hand the same string back. The charset
	// keeps out spaces, quotes, `#` and `:`; the round-trip check keeps out the
	// strings the reader coerces — "2048", "true", "null", "1.5" — which used
	// to go out bare and come back as a number, a boolean, or nothing, until a
	// repository named `2048` bricked its workspace on `project_name.trim`
	// (#225). A lone `-` is a sequence marker inside a list, so it is quoted too.
	if (/^[A-Za-z0-9_./-]+$/.test(stringValue) && stringValue !== "-" && parseYamlScalar(stringValue) === stringValue) {
		return stringValue;
	}
	return JSON.stringify(stringValue);
}

export function stringifySimpleYaml(value: unknown, indent: number = 0): string {
	const prefix = " ".repeat(indent);
	if (Array.isArray(value)) {
		if (value.length === 0) return `${prefix}[]`;
		return value
			.map((item) => {
				if (Array.isArray(item) || isPlainObject(item)) {
					const isEmptyObject = isPlainObject(item) && Object.keys(item).length === 0;
					if (Array.isArray(item) && item.length === 0) return `${prefix}- []`;
					if (isEmptyObject) return `${prefix}- {}`;
					return `${prefix}-\n${stringifySimpleYaml(item, indent + 2)}`;
				}
				return `${prefix}- ${formatYamlScalar(item)}`;
			})
			.join("\n");
	}
	if (isPlainObject(value)) {
		const entries = Object.entries(value);
		if (entries.length === 0) return `${prefix}{}`;
		return entries
			.map(([key, entryValue]) => {
				if (Array.isArray(entryValue) || isPlainObject(entryValue)) {
					const isEmptyObject = isPlainObject(entryValue) && Object.keys(entryValue).length === 0;
					if (Array.isArray(entryValue) && entryValue.length === 0) return `${prefix}${key}: []`;
					if (isEmptyObject) return `${prefix}${key}: {}`;
					return `${prefix}${key}:\n${stringifySimpleYaml(entryValue, indent + 2)}`;
				}
				return `${prefix}${key}: ${formatYamlScalar(entryValue)}`;
			})
			.join("\n");
	}
	return `${prefix}${formatYamlScalar(value)}`;
}

export async function loadYamlFile<T>(path: string): Promise<T> {
	const raw = await readFile(path, "utf8");
	return (parseSimpleYaml(raw) ?? {}) as T;
}
