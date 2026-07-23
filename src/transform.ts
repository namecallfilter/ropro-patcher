import {
	parseSync,
	visitorKeys,
	type ArrowFunctionExpression,
	type Expression,
	type Function as OxcFunction,
	type FunctionBody,
	type Node,
	type ObjectExpression,
	type ObjectProperty,
	type Program,
	type Statement,
	type SwitchCase,
} from "oxc-parser";

const ENDPOINT = "getSubscription.php";
const API_ROUTE = "RoProApiRequest";
const SUBSCRIPTION_ROUTE = "GetSubscription";
const CACHE_KEY = "rpSubscription";
const FRESHNESS_KEY = "rpSubscriptionFreshness";
const FREE_TIER = "free_tier";
const PRO_TIER = "pro_tier";

type FunctionNode = OxcFunction | ArrowFunctionExpression;
type BodyItem = FunctionBody["body"][number];

interface CallFact {
	callee: string;
	firstString: string | null;
}

interface FunctionInfo {
	awaitsFirstParameter: boolean;
	body: FunctionBody;
	calls: CallFact[];
	name: string;
	node: FunctionNode;
	strings: Set<string>;
}

interface Targets {
	executor: FunctionInfo;
	fallback: FunctionInfo;
	operation: string;
}

interface Insertion {
	position: number;
	text: string;
}

export interface TransformResult {
	code: string;
	operationName: string;
	status: "patched" | "already-patched";
}

function isNode(value: unknown): value is Node {
	return value != null && typeof value === "object" && "type" in value;
}

function walk(node: Node, visit: (node: Node) => void): void {
	visit(node);
	for (const key of visitorKeys[node.type] ?? []) {
		const value = (node as unknown as Record<string, unknown>)[key];
		for (const child of Array.isArray(value) ? value : [value]) {
			if (isNode(child)) {
				walk(child, visit);
			}
		}
	}
}

function only<T>(values: T[], label: string): T {
	if (values.length !== 1) {
		throw new Error(
			`Expected exactly one ${label}, found ${values.length}. The extension layout may have changed; no patch was written.`,
		);
	}
	return values[0]!;
}

function identifier(node: unknown): string | null {
	return isNode(node) && node.type === "Identifier" ? node.name : null;
}

function stringValue(node: unknown): string | null {
	return isNode(node) && node.type === "Literal" && typeof node.value === "string" ? node.value : null;
}

function propertyName(property: ObjectProperty): string | null {
	return property.computed ? stringValue(property.key) : (identifier(property.key) ?? stringValue(property.key));
}

function property(object: ObjectExpression, name: string): ObjectProperty | null {
	const matches = object.properties.filter(
		(candidate): candidate is ObjectProperty =>
			candidate.type === "Property" && candidate.kind === "init" && propertyName(candidate) === name,
	);
	return matches.length === 1 ? matches[0]! : null;
}

function isFunction(node: unknown): node is FunctionNode {
	return (
		isNode(node) &&
		(node.type === "FunctionDeclaration" ||
			node.type === "FunctionExpression" ||
			node.type === "ArrowFunctionExpression")
	);
}

function subscriptionOperations(program: Program): string[] {
	const operations: string[] = [];
	walk(program, (node) => {
		if (node.type !== "ObjectExpression") {
			return;
		}
		for (const candidate of node.properties) {
			if (
				candidate.type !== "Property" ||
				candidate.kind !== "init" ||
				candidate.value.type !== "ObjectExpression"
			) {
				continue;
			}
			const descriptor = candidate.value;
			if (
				stringValue(property(descriptor, "path")?.value) === ENDPOINT &&
				stringValue(property(descriptor, "method")?.value)?.toUpperCase() === "POST" &&
				isFunction(property(descriptor, "buildRequest")?.value)
			) {
				const name = propertyName(candidate);
				if (name != null) {
					operations.push(name);
				}
			}
		}
	});
	return operations;
}

function topLevelFunctions(program: Program): Array<{
	body: FunctionBody;
	name: string;
	node: FunctionNode;
}> {
	const functions: Array<{ body: FunctionBody; name: string; node: FunctionNode }> = [];
	const add = (node: FunctionNode, name: string | null): void => {
		if (name != null && node.body?.type === "BlockStatement") {
			functions.push({ body: node.body, name, node });
		}
	};

	for (const statement of program.body) {
		if (statement.type === "FunctionDeclaration") {
			add(statement, identifier(statement.id));
		} else if (statement.type === "VariableDeclaration") {
			for (const declaration of statement.declarations) {
				if (isFunction(declaration.init)) {
					add(declaration.init, identifier(declaration.id));
				}
			}
		}
	}
	return functions;
}

function functionFacts(program: Program): FunctionInfo[] {
	return topLevelFunctions(program).map(({ body, name, node }) => {
		const calls: CallFact[] = [];
		const strings = new Set<string>();
		const firstParameter = identifier(node.params[0]);
		let awaitsFirstParameter = false;

		walk(body, (child) => {
			const text = stringValue(child);
			if (text != null) strings.add(text);

			if (child.type === "CallExpression") {
				const callee = identifier(child.callee);
				if (callee != null) {
					calls.push({
						callee,
						firstString: stringValue(child.arguments[0]),
					});
				}
			} else if (child.type === "AwaitExpression" && child.argument.type === "CallExpression") {
				const firstArgument = identifier(child.argument.arguments[0]);
				if (firstArgument != null && firstArgument === firstParameter) {
					awaitsFirstParameter = true;
				}
			}
		});
		return { awaitsFirstParameter, body, calls, name, node, strings };
	});
}

function routeCalls(program: Program, route: string): Set<string> {
	const clauses: SwitchCase[] = [];
	walk(program, (node) => {
		if (node.type === "SwitchCase" && stringValue(node.test) === route) {
			clauses.push(node);
		}
	});
	const clause = only(clauses, `${route} message route`);
	const calls = new Set<string>();
	walk(clause, (node) => {
		if (node.type === "CallExpression") {
			const callee = identifier(node.callee);
			if (callee != null) calls.add(callee);
		}
	});
	return calls;
}

function calls(fn: FunctionInfo, callee: string, firstString?: string): boolean {
	return fn.calls.some((call) => call.callee === callee && (firstString == null || call.firstString === firstString));
}

function locate(program: Program): Targets {
	const operation = only(subscriptionOperations(program), `POST ${ENDPOINT} operation descriptor`);
	const functions = functionFacts(program);
	const apiRouteCalls = routeCalls(program, API_ROUTE);
	const subscriptionRouteCalls = routeCalls(program, SUBSCRIPTION_ROUTE);
	const operationCallees = new Set(
		functions.flatMap((fn) => fn.calls.filter((call) => call.firstString === operation).map((call) => call.callee)),
	);

	const executor = only(
		functions.filter((fn) => {
			const operationParameter = identifier(fn.node.params[0]);
			return (
				fn.node.async &&
				operationParameter != null &&
				identifier(fn.node.params[1]) != null &&
				operationCallees.has(fn.name) &&
				apiRouteCalls.has(fn.name) &&
				fn.awaitsFirstParameter
			);
		}),
		"async subscription API executor",
	);
	const fetcher = only(
		functions.filter((fn) => calls(fn, executor.name, operation)),
		"subscription fetch function",
	);
	const getter = only(
		functions.filter(
			(fn) =>
				fn.node.async &&
				subscriptionRouteCalls.has(fn.name) &&
				fn.strings.has(FRESHNESS_KEY) &&
				calls(fn, fetcher.name),
		),
		"subscription getter",
	);
	const fallback = only(
		functions.filter(
			(fn) => fn.node.async && calls(getter, fn.name) && fn.strings.has(CACHE_KEY) && fn.strings.has(FREE_TIER),
		),
		"cached-tier fallback",
	);
	return { executor, fallback, operation };
}

function isExactReturn(statement: Statement, value: string): boolean {
	if (statement.type === "ReturnStatement") {
		return stringValue(statement.argument) === value;
	}
	return (
		statement.type === "BlockStatement" && statement.body.length === 1 && isExactReturn(statement.body[0]!, value)
	);
}

function compares(expression: Expression, parameter: string, operation: string): boolean {
	if (expression.type !== "BinaryExpression" || (expression.operator !== "==" && expression.operator !== "===")) {
		return false;
	}
	return (
		(identifier(expression.left) === parameter && stringValue(expression.right) === operation) ||
		(stringValue(expression.left) === operation && identifier(expression.right) === parameter)
	);
}

function hasExecutorOverride(targets: Targets): boolean {
	const parameter = identifier(targets.executor.node.params[0]);
	const statement = firstExecutable(targets.executor.body);
	return (
		parameter != null &&
		statement?.type === "IfStatement" &&
		compares(statement.test, parameter, targets.operation) &&
		isExactReturn(statement.consequent, PRO_TIER)
	);
}

function isDirective(statement: BodyItem): boolean {
	return statement.type === "ExpressionStatement" && typeof statement.directive === "string";
}

function firstExecutable(body: FunctionBody): BodyItem | undefined {
	return body.body.find((statement) => !isDirective(statement));
}

function hasFallbackOverride(targets: Targets): boolean {
	const statement = firstExecutable(targets.fallback.body);
	return statement?.type === "ReturnStatement" && stringValue(statement.argument) === PRO_TIER;
}

function parse(code: string, fileName: string): Program {
	const result = parseSync(fileName, code, {
		lang: "js",
		preserveParens: false,
		sourceType: "unambiguous",
	});
	if (result.errors.length > 0) {
		throw new Error(`Cannot parse ${fileName}: ${result.errors[0]!.message}`);
	}
	return result.program;
}

function indentationAt(code: string, position: number): string {
	const lineStart = code.lastIndexOf("\n", position - 1) + 1;
	let cursor = lineStart;
	while (cursor < position && (code[cursor] === " " || code[cursor] === "\t")) cursor++;
	return code.slice(lineStart, cursor);
}

function insertion(code: string, target: FunctionInfo, lines: string[]): Insertion {
	const functionIndent = indentationAt(code, target.node.start);
	const firstStatement = target.body.body[0];
	const existingIndent = firstStatement == null ? "" : indentationAt(code, firstStatement.start);
	const bodyIndent = existingIndent.length > functionIndent.length ? existingIndent : `${functionIndent}  `;
	const indentUnit = bodyIndent.slice(functionIndent.length) || "  ";
	let position = target.body.start + 1;
	for (const statement of target.body.body) {
		if (!isDirective(statement)) break;
		position = statement.end;
	}
	const eol = code.includes("\r\n") ? "\r\n" : "\n";
	const rendered = lines
		.map((line, index) => bodyIndent + (index > 0 && index < lines.length - 1 ? indentUnit : "") + line)
		.join(eol);
	const trailing = code[position] === "\r" || code[position] === "\n" ? "" : eol + bodyIndent;
	return { position, text: `${eol}${rendered}${trailing}` };
}

function apply(code: string, insertions: Insertion[]): string {
	if (new Set(insertions.map((edit) => edit.position)).size !== insertions.length) {
		throw new Error("Patch targets overlap; no patch was written.");
	}
	let output = code;
	for (const edit of [...insertions].sort((a, b) => b.position - a.position)) {
		output = output.slice(0, edit.position) + edit.text + output.slice(edit.position);
	}
	return output;
}

export function patchServiceWorker(code: string, fileName = "background.js"): TransformResult {
	const targets = locate(parse(code, fileName));
	const executorPatched = hasExecutorOverride(targets);
	const fallbackPatched = hasFallbackOverride(targets);
	if (executorPatched !== fallbackPatched) {
		throw new Error(`${fileName} is only partially patched; no patch was written.`);
	}
	if (executorPatched) {
		return { code, operationName: targets.operation, status: "already-patched" };
	}
	if (targets.executor.strings.has(targets.operation) || targets.fallback.strings.has(PRO_TIER)) {
		throw new Error(`${fileName} contains unrecognized subscription overrides; no patch was written.`);
	}

	const parameter = identifier(targets.executor.node.params[0])!;
	const patchedCode = apply(code, [
		insertion(code, targets.executor, [
			`if (${parameter} === ${JSON.stringify(targets.operation)}) {`,
			`return ${JSON.stringify(PRO_TIER)};`,
			"}",
		]),
		insertion(code, targets.fallback, [`return ${JSON.stringify(PRO_TIER)};`]),
	]);
	const verified = locate(parse(patchedCode, fileName));
	if (verified.operation !== targets.operation || !hasExecutorOverride(verified) || !hasFallbackOverride(verified)) {
		throw new Error(`Post-patch verification failed for ${fileName}; no patch was written.`);
	}
	return { code: patchedCode, operationName: targets.operation, status: "patched" };
}
