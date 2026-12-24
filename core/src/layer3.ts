import type { AnalysisContext, Finding, ModuleRecord } from "./types.js";
import { walkAst } from "./parser.js";
import { instrumentCode } from "./instrument.js";

// Initializing z3-solver creates a WebAssembly runtime and its linear memory.
// Keep that runtime shared across analyze() calls; creating a new one for every
// project can exhaust WebAssembly memory in long-running test/CLI processes.
let z3ContextPromise: Promise<any> | undefined;

async function getZ3Context(): Promise<any> {
  z3ContextPromise ??= (async () => {
    const { init } = await import("z3-solver");
    const { Context } = await init();
    return Context("main");
  })();
  try {
    return await z3ContextPromise;
  } catch (err) {
    // Allow retry if WASM initialization failed transiently.
    z3ContextPromise = undefined;
    throw err;
  }
}

/**
 * Layer 3: SMT Constraint Solver
 * Uses Z3 to prove path unreachability in complex logical branches.
 */
export async function analyzeLayer3(context: AnalysisContext): Promise<Finding[]> {
  const findings: Finding[] = [];

  // Quick scan to see if we even need Z3
  let needsZ3 = false;
  for (const module of context.modules.values()) {
    if (module.parseStatus === "parsed" && module.ast) {
      walkAst(module.ast, (node) => {
        if (node.type === "IfStatement" || node.type === "LogicalExpression") {
          needsZ3 = true;
          return true; // Stop walking this AST
        }
      });
      if (needsZ3) break;
    }
  }

  if (!needsZ3) {
    return [];
  }

  let z3: any;
  try {
    z3 = await getZ3Context();
  } catch (e) {
    console.warn(
      `[Layer 3] Failed to initialize Z3 solver: ${e instanceof Error ? e.message : String(e)}`,
    );
    return [];
  }

  for (const module of context.modules.values()) {
    if (module.parseStatus === "fallback" || !module.ast) {
      continue;
    }

    const moduleFindings = await analyzeModuleLogic(module, z3, context);
    findings.push(...moduleFindings);
  }

  return findings;
}

async function analyzeModuleLogic(
  module: ModuleRecord,
  z3: any,
  context: AnalysisContext,
): Promise<Finding[]> {
  const findings: Finding[] = [];
  const ast = module.ast as any;

  const functionNodes: any[] = [];
  walkAst(ast, (node) => {
    if (
      node.type === "FunctionDeclaration" ||
      node.type === "ArrowFunctionExpression" ||
      node.type === "FunctionExpression"
    ) {
      functionNodes.push(node);
    }
  });

  for (const node of functionNodes) {
    const body = node.body;
    if (body.type === "BlockStatement") {
      const solver = new z3.Solver();

      // Apply SMT timeout from configuration
      const timeout = context.options.layers.smtTimeoutMs;
      if (timeout > 0) {
        solver.set("timeout", timeout);
      }

      const pathFindings: Finding[] = [];
      await analyzeSsaStatements(
        body.body ?? [],
        z3,
        solver,
        module,
        pathFindings,
        [],
        context,
        seedSsaState(node, z3),
      );
      findings.push(...pathFindings);
    }
  }

  return findings;
}

async function analyzeFunctionPaths(
  block: any,
  z3: any,
  solver: any,
  module: ModuleRecord,
  context: AnalysisContext,
): Promise<Finding[]> {
  const findings: Finding[] = [];
  const body = block.body || [];

  for (const stmt of body) {
    if (stmt.type === "IfStatement") {
      await analyzeIfStatement(stmt, z3, solver, module, findings, [], context);
    }
  }

  return findings;
}

type SsaState = {
  bindings: Map<string, any>;
  properties: Map<string, any>;
  functions: Map<string, FunctionSummary>;
  iterables: Map<string, any[]>;
  versions: Map<string, number>;
};

type FunctionSummary = {
  params: string[];
  body: any;
  closure: Map<string, any>;
};

/**
 * The symbolic pass deliberately uses expressions as SSA values.  A merged
 * value is therefore a real Z3 ITE (our phi node), rather than a value copied
 * from one of the paths.  This keeps assignments made on either side of a
 * join visible to all following predicates.
 */
const MAX_LOOP_UNROLL = 4;

function cloneSsaState(state: SsaState): SsaState {
  // Bindings are path-local, but symbol versions belong to the whole solver
  // analysis. Sharing the counter prevents sibling clones from generating the
  // same name_version constant in a common Z3 context.
  return {
    bindings: new Map(state.bindings),
    properties: new Map(state.properties),
    functions: new Map(state.functions),
    iterables: new Map(state.iterables),
    versions: state.versions,
  };
}

function nextSsaValue(name: string, value: any, z3: any, state: SsaState): any {
  const version = (state.versions.get(name) ?? -1) + 1;
  state.versions.set(name, version);
  const symbol = value ?? z3.Real.const(`${name}_${version}`);
  state.bindings.set(name, symbol);
  return symbol;
}

function seedSsaState(node: any, z3: any): SsaState {
  const state: SsaState = {
    bindings: new Map(),
    properties: new Map(),
    functions: new Map(),
    iterables: new Map(),
    versions: new Map(),
  };
  for (const param of node.params ?? []) {
    if (param.type === "Identifier") nextSsaValue(param.name, null, z3, state);
  }
  return state;
}

function isTerminalStatement(stmt: any): boolean {
  if (
    stmt?.type === "ReturnStatement" ||
    stmt?.type === "ThrowStatement" ||
    stmt?.type === "BreakStatement" ||
    stmt?.type === "ContinueStatement"
  ) {
    return true;
  }
  if (stmt?.type === "BlockStatement") {
    const last = stmt.body?.[stmt.body.length - 1];
    return Boolean(last && isTerminalStatement(last));
  }
  return false;
}

function branchTerminates(branch: any): boolean {
  if (!branch) return false;
  if (isTerminalStatement(branch)) return true;
  if (branch.type === "BlockStatement") {
    for (const statement of branch.body ?? []) {
      if (branchTerminates(statement)) return true;
    }
    return false;
  }
  if (branch.type === "IfStatement") {
    return Boolean(
      branch.alternate && branchTerminates(branch.consequent) && branchTerminates(branch.alternate),
    );
  }
  return false;
}

/**
 * A loop-body state can only be used as a back-edge state when execution can
 * continue to the next loop header. A direct break/return/throw exits that
 * path instead. We keep conditional exits conservative: if a body contains
 * one, writes made by the body are invalidated before the back-edge merge so
 * an exit value can never be mistaken for a looping value.
 */
function hasNonBackEdgeExit(node: any, nestedBreakTarget = false): boolean {
  if (!node || typeof node !== "object") return false;
  if (
    node.type === "FunctionDeclaration" ||
    node.type === "FunctionExpression" ||
    node.type === "ArrowFunctionExpression"
  ) {
    return false;
  }
  if (node.type === "ReturnStatement" || node.type === "ThrowStatement") return true;
  // An unlabeled break exits the nearest loop or switch. A labeled break may
  // target this loop (or an outer labeled loop), so it is always treated as a
  // possible non-back-edge exit when using this intentionally conservative
  // heuristic.
  if (node.type === "BreakStatement") return node.label ? true : !nestedBreakTarget;

  const childNestedLoop =
    nestedBreakTarget ||
    node.type === "WhileStatement" ||
    node.type === "DoWhileStatement" ||
    node.type === "ForStatement" ||
    node.type === "ForInStatement" ||
    node.type === "ForOfStatement" ||
    node.type === "SwitchStatement";
  for (const [key, value] of Object.entries(node)) {
    if (key === "loc" || key === "parent") continue;
    if (Array.isArray(value)) {
      if (value.some((child) => hasNonBackEdgeExit(child, childNestedLoop))) return true;
    } else if (hasNonBackEdgeExit(value, childNestedLoop)) {
      return true;
    }
  }
  return false;
}

function isSyntacticallyFalse(node: any): boolean {
  return (
    (node?.type === "BooleanLiteral" && node.value === false) ||
    (node?.type === "Literal" && node.value === false)
  );
}

function invalidateState(state: SsaState, z3: any): void {
  for (const name of state.bindings.keys()) nextSsaValue(name, null, z3, state);
  state.properties.clear();
  state.functions.clear();
  state.iterables.clear();
}

function isSimpleArithmeticAssignment(operator: string): boolean {
  return operator === "+=" || operator === "-=" || operator === "*=";
}

function containsUnlabeledBreak(node: any): boolean {
  if (!node || typeof node !== "object") return false;
  if (
    node.type === "FunctionDeclaration" ||
    node.type === "FunctionExpression" ||
    node.type === "ArrowFunctionExpression" ||
    node.type === "SwitchStatement" ||
    node.type === "WhileStatement" ||
    node.type === "DoWhileStatement" ||
    node.type === "ForStatement" ||
    node.type === "ForInStatement" ||
    node.type === "ForOfStatement"
  )
    return false;
  if (node.type === "BreakStatement" && !node.label) return true;
  return Object.entries(node).some(([key, value]) => {
    if (key === "loc" || key === "parent") return false;
    return Array.isArray(value)
      ? value.some(containsUnlabeledBreak)
      : containsUnlabeledBreak(value);
  });
}

function asBooleanPredicate(value: any, z3: any): any {
  if (value && z3.isBool(value)) return value;
  if (value && z3.isArith(value)) return z3.Not(value.eq(z3.Real.val(0)));
  return null;
}

async function analyzeSsaStatements(
  statements: any[],
  z3: any,
  solver: any,
  module: ModuleRecord,
  findings: Finding[],
  pathConditions: any[],
  context: AnalysisContext,
  state: SsaState,
): Promise<SsaState> {
  for (const stmt of statements) {
    if (stmt.type === "VariableDeclaration") {
      for (const declaration of stmt.declarations ?? []) {
        if (declaration.id?.type === "Identifier") {
          if (
            declaration.init?.type === "ArrowFunctionExpression" ||
            declaration.init?.type === "FunctionExpression"
          ) {
            state.functions.set(
              declaration.id.name,
              functionSummary(declaration.init, state.bindings),
            );
          }
          if (declaration.init?.type === "ObjectExpression") {
            setObjectProperties(declaration.id.name, declaration.init, state, z3);
          }
          if (declaration.init?.type === "ArrayExpression") {
            const elements = declaration.init.elements ?? [];
            if (
              elements.every(
                (element: any) =>
                  element?.type === "StringLiteral" ||
                  element?.type === "NumericLiteral" ||
                  (element?.type === "Literal" &&
                    (typeof element.value === "string" || typeof element.value === "number")),
              )
            ) {
              state.iterables.set(
                declaration.id.name,
                elements.map((element: any) => element.value),
              );
            }
          }
          const value = declaration.init
            ? encodePredicate(
                declaration.init,
                z3,
                solver,
                module,
                state.bindings,
                state.properties,
                state.functions,
              )
            : null;
          if (value && typeof value === "object" && value.body && value.closure) {
            state.functions.set(declaration.id.name, value as FunctionSummary);
          }
          nextSsaValue(declaration.id.name, value, z3, state);
        }
      }
      continue;
    }
    if (stmt.type === "ExpressionStatement" && stmt.expression?.type === "AssignmentExpression") {
      const assignment = stmt.expression;
      if (assignment.left?.type === "Identifier") {
        clearObjectProperties(assignment.left.name, state);
        state.functions.delete(assignment.left.name);
        state.iterables.delete(assignment.left.name);
        if (
          assignment.right?.type === "ArrowFunctionExpression" ||
          assignment.right?.type === "FunctionExpression"
        ) {
          state.functions.set(
            assignment.left.name,
            functionSummary(assignment.right, state.bindings),
          );
        }
        if (assignment.right?.type === "ObjectExpression") {
          clearObjectProperties(assignment.left.name, state);
          setObjectProperties(assignment.left.name, assignment.right, state, z3);
        }
        const right = encodePredicate(
          assignment.right,
          z3,
          solver,
          module,
          state.bindings,
          state.properties,
          state.functions,
        );
        let value = right;
        if (assignment.operator !== "=") {
          const previous = state.bindings.get(assignment.left.name);
          if (
            isSimpleArithmeticAssignment(assignment.operator) &&
            previous &&
            right &&
            z3.isArith(previous) &&
            z3.isArith(right)
          ) {
            value =
              assignment.operator === "+="
                ? previous.add(right)
                : assignment.operator === "-="
                  ? previous.sub(right)
                  : assignment.operator === "*="
                    ? previous.mul(right)
                    : previous.div(right);
          } else {
            value = null;
          }
        }
        if (value && typeof value === "object" && value.body && value.closure) {
          state.functions.set(assignment.left.name, value as FunctionSummary);
        }
        nextSsaValue(assignment.left.name, value, z3, state);
      } else if (assignment.left?.type === "MemberExpression") {
        const key = flattenMemberExpression(assignment.left);
        if (key) {
          const value = encodePredicate(
            assignment.right,
            z3,
            solver,
            module,
            state.bindings,
            state.properties,
            state.functions,
          );
          state.properties.set(
            key,
            assignment.right?.type === "ArrowFunctionExpression" ||
              assignment.right?.type === "FunctionExpression"
              ? functionSummary(assignment.right, state.bindings)
              : value,
          );
        }
      }
      continue;
    }
    if (stmt.type === "ExpressionStatement" && stmt.expression?.type === "UpdateExpression") {
      const target = stmt.expression.argument;
      if (target?.type === "Identifier") {
        const previous = state.bindings.get(target.name) ?? z3.Real.const(`${target.name}_unknown`);
        const delta = z3.Real.val(1);
        nextSsaValue(
          target.name,
          stmt.expression.operator === "--" ? previous.sub(delta) : previous.add(delta),
          z3,
          state,
        );
      }
      continue;
    }
    if (stmt.type === "IfStatement") {
      const predicate = asBooleanPredicate(
        encodePredicate(
          stmt.test,
          z3,
          solver,
          module,
          state.bindings,
          state.properties,
          state.functions,
        ),
        z3,
      );
      if (!predicate) {
        // Unsupported tests may execute and mutate bindings; retaining the
        // pre-branch values would turn uncertainty into a false proof.
        invalidateState(state, z3);
        continue;
      }
      const thenState = cloneSsaState(state);
      const elseState = cloneSsaState(state);
      const thenReachable = await analyzeSsaBranch(
        stmt.consequent,
        predicate,
        pathConditions,
        true,
        z3,
        solver,
        module,
        findings,
        context,
        thenState,
      );
      const elseReachable = stmt.alternate
        ? await analyzeSsaBranch(
            stmt.alternate,
            z3.Not(predicate),
            pathConditions,
            false,
            z3,
            solver,
            module,
            findings,
            context,
            elseState,
          )
        : true;
      mergeSsaStates(
        state,
        thenState,
        elseState,
        predicate,
        z3,
        thenReachable && !branchTerminates(stmt.consequent),
        elseReachable && (!stmt.alternate || !branchTerminates(stmt.alternate)),
      );
      continue;
    }
    if (stmt.type === "WhileStatement" || stmt.type === "DoWhileStatement") {
      await analyzeSsaLoop(stmt, z3, solver, module, findings, pathConditions, context, state);
      continue;
    }
    if (stmt.type === "ForOfStatement" || stmt.type === "ForInStatement") {
      await analyzeSsaIterableLoop(
        stmt,
        z3,
        solver,
        module,
        findings,
        pathConditions,
        context,
        state,
      );
      continue;
    }
    if (stmt.type === "ForStatement") {
      // Treat the initializer and update as ordinary SSA statements and use
      // the same bounded loop engine for the test/body.  This covers the
      // common numeric-loop form without pretending to prove unbounded JS.
      if (stmt.init?.type === "VariableDeclaration") {
        await analyzeSsaStatements(
          [stmt.init],
          z3,
          solver,
          module,
          findings,
          pathConditions,
          context,
          state,
        );
      } else if (stmt.init?.type === "ExpressionStatement") {
        await analyzeSsaStatements(
          [stmt.init],
          z3,
          solver,
          module,
          findings,
          pathConditions,
          context,
          state,
        );
      } else if (stmt.init && stmt.init.type !== "VariableDeclaration") {
        await analyzeSsaStatements(
          [{ type: "ExpressionStatement", expression: stmt.init }],
          z3,
          solver,
          module,
          findings,
          pathConditions,
          context,
          state,
        );
      }
      const loop = { ...stmt, test: stmt.test ?? { type: "Literal", value: true, raw: "true" } };
      await analyzeSsaLoop(
        loop,
        z3,
        solver,
        module,
        findings,
        pathConditions,
        context,
        state,
        stmt.update,
      );
      continue;
    }
    if (stmt.type === "TryStatement") {
      await analyzeSsaStatements(
        stmt.block?.body ?? [],
        z3,
        solver,
        module,
        findings,
        pathConditions,
        context,
        cloneSsaState(state),
      );
      // A throw may occur after any try mutation. Catch and finally must not
      // inherit the pre-try bindings, and their sibling mutations must not leak.
      invalidateState(state, z3);
      if (stmt.handler?.body) {
        await analyzeSsaStatements(
          stmt.handler.body.body ?? [],
          z3,
          solver,
          module,
          findings,
          pathConditions,
          context,
          cloneSsaState(state),
        );
      }
      if (stmt.finalizer) {
        await analyzeSsaStatements(
          stmt.finalizer.body ?? [],
          z3,
          solver,
          module,
          findings,
          pathConditions,
          context,
          cloneSsaState(state),
        );
      }
      invalidateState(state, z3);
      continue;
    }
    if (stmt.type === "SwitchStatement") {
      let entryState = cloneSsaState(state);
      for (const switchCase of stmt.cases ?? []) {
        const caseState = cloneSsaState(entryState);
        await analyzeSsaStatements(
          switchCase.consequent ?? [],
          z3,
          solver,
          module,
          findings,
          pathConditions,
          context,
          caseState,
        );
        const lastStmt = switchCase.consequent?.[switchCase.consequent.length - 1];
        const endsWithBreakOrTerm =
          lastStmt && (lastStmt.type === "BreakStatement" || isTerminalStatement(lastStmt));
        if (!endsWithBreakOrTerm) invalidateState(entryState, z3);
      }
      invalidateState(state, z3);
      continue;
    }
    if (stmt.type === "BlockStatement") {
      const shadowed = new Map<string, any>();
      for (const child of stmt.body ?? []) {
        if (child.type === "VariableDeclaration" && child.kind !== "var") {
          for (const declaration of child.declarations ?? []) {
            if (declaration.id?.type === "Identifier" && state.bindings.has(declaration.id.name)) {
              shadowed.set(declaration.id.name, state.bindings.get(declaration.id.name));
            }
          }
        }
      }
      await analyzeSsaStatements(
        stmt.body ?? [],
        z3,
        solver,
        module,
        findings,
        pathConditions,
        context,
        state,
      );
      for (const [name, value] of shadowed) {
        nextSsaValue(name, value, z3, state);
      }
    }
    if (isTerminalStatement(stmt)) break;
  }
  return state;
}

async function analyzeSsaIterableLoop(
  node: any,
  z3: any,
  solver: any,
  module: ModuleRecord,
  findings: Finding[],
  pathConditions: any[],
  context: AnalysisContext,
  state: SsaState,
): Promise<void> {
  const knownElements =
    node.right?.type === "Identifier"
      ? state.iterables.get(node.right.name)
      : node.right?.type === "ArrayExpression" &&
          (node.right.elements ?? []).every(
            (element: any) =>
              element?.type === "StringLiteral" ||
              element?.type === "NumericLiteral" ||
              (element?.type === "Literal" &&
                (typeof element.value === "string" || typeof element.value === "number")),
          )
        ? (node.right.elements ?? []).map((element: any) => element.value)
        : undefined;
  if (knownElements) {
    const target = node.left;
    for (const element of knownElements) {
      const bodyState = cloneSsaState(state);
      if (target?.type === "VariableDeclaration") {
        for (const declaration of target.declarations ?? []) {
          if (declaration.id?.type === "Identifier") {
            nextSsaValue(declaration.id.name, encodeLiteral(element, z3), z3, bodyState);
          }
        }
      } else if (target?.type === "Identifier") {
        nextSsaValue(target.name, encodeLiteral(element, z3), z3, bodyState);
      }
      await analyzeSsaBranch(
        node.body,
        z3.Bool.val(true),
        pathConditions,
        true,
        z3,
        solver,
        module,
        findings,
        context,
        bodyState,
      );
    }
    // The body was analyzed for findings, but this path has no separate
    // normal-exit state. Do not publish a value from one iteration as the
    // post-loop value; invalidate all facts that may have been changed.
    invalidateState(state, z3);
    return;
  }

  // An iterable may be empty or may execute an arbitrary number of times.
  // Analyze one symbolic body execution and merge it with the zero-iteration
  // path.  This is deliberately conservative: values written in the body
  // cannot remain falsely constant after an unknown iterable loop.
  const loopMayExecute = z3.Bool.const(
    `iterable_loop_${node.loc?.start.line ?? 0}_${node.loc?.start.column ?? 0}`,
  );
  const bodyState = cloneSsaState(state);
  const target = node.left;
  if (target?.type === "VariableDeclaration") {
    for (const declaration of target.declarations ?? []) {
      if (declaration.id?.type === "Identifier") {
        nextSsaValue(declaration.id.name, null, z3, bodyState);
      }
    }
  } else if (target?.type === "Identifier") {
    nextSsaValue(target.name, null, z3, bodyState);
  }

  const findingStart = findings.length;
  const reachable = await analyzeSsaBranch(
    node.body,
    loopMayExecute,
    pathConditions,
    true,
    z3,
    solver,
    module,
    findings,
    context,
    bodyState,
  );
  if (containsUnlabeledBreak(node.body)) {
    // This executor has no separate break-exit state yet. Discard writes
    // rather than turning one break path into a proof about the whole loop.
    invalidateState(state, z3);
    return;
  }
  if (reachable) {
    // A break exits the loop but continues at the statement after it. Its
    // writes therefore belong to the post-loop merge, unlike return/throw.
    mergeSsaStates(state, bodyState, state, loopMayExecute, z3, !branchTerminates(node.body), true);
  } else {
    // A symbolic loop guard should be satisfiable.  If an analyzer backend
    // rejects the body, invalidate its writes rather than retaining stale
    // constants from before the unsupported loop.
    for (let index = findingStart; index < findings.length; index++) {
      const finding = findings[index];
      if (finding) finding.evidence.loop = true;
    }
    mergeSsaStates(state, bodyState, state, loopMayExecute, z3, false, true);
  }
}

function mergeSsaStates(
  state: SsaState,
  thenState: SsaState,
  elseState: SsaState,
  predicate: any,
  z3: any,
  thenReachable = true,
  elseReachable = true,
): void {
  const mergedNames = new Set([
    ...state.bindings.keys(),
    ...thenState.bindings.keys(),
    ...elseState.bindings.keys(),
  ]);
  for (const name of mergedNames) {
    const before = state.bindings.get(name);
    const thenValue = thenState.bindings.get(name) ?? before;
    const elseValue = elseState.bindings.get(name) ?? before;
    if (thenValue === undefined && elseValue === undefined) continue;
    const selected = !thenReachable
      ? elseValue
      : !elseReachable
        ? thenValue
        : thenValue === elseValue
          ? thenValue
          : (z3.isBool(thenValue) && z3.isBool(elseValue)) ||
              (z3.isArith(thenValue) && z3.isArith(elseValue))
            ? z3.If(predicate, thenValue, elseValue)
            : null;
    if (selected !== undefined) nextSsaValue(name, selected, z3, state);
  }

  mergeAuxiliaryFacts(state, thenState, elseState, thenReachable, elseReachable);
}

function mergeAuxiliaryFacts(
  state: SsaState,
  thenState: SsaState,
  elseState: SsaState,
  thenReachable: boolean,
  elseReachable: boolean,
): void {
  const mergeMap = <T>(
    target: Map<string, T>,
    thenMap: Map<string, T>,
    elseMap: Map<string, T>,
  ) => {
    const keys = new Set([...target.keys(), ...thenMap.keys(), ...elseMap.keys()]);
    for (const key of keys) {
      const thenValue = thenMap.get(key);
      const elseValue = elseMap.get(key);
      const selected = !thenReachable
        ? elseValue
        : !elseReachable
          ? thenValue
          : thenValue !== undefined && thenValue === elseValue
            ? thenValue
            : undefined;
      if (selected === undefined) target.delete(key);
      else target.set(key, selected);
    }
  };

  mergeMap(state.properties, thenState.properties, elseState.properties);
  mergeMap(state.functions, thenState.functions, elseState.functions);
  mergeMap(state.iterables, thenState.iterables, elseState.iterables);
}

async function analyzeSsaLoop(
  node: any,
  z3: any,
  solver: any,
  module: ModuleRecord,
  findings: Finding[],
  pathConditions: any[],
  context: AnalysisContext,
  state: SsaState,
  update?: any,
): Promise<void> {
  const preLoop = cloneSsaState(state);
  let current = cloneSsaState(state);
  let naturalExit = false;
  const isDoWhile = node.type === "DoWhileStatement";
  for (let iteration = 0; iteration < MAX_LOOP_UNROLL; iteration++) {
    // A do-while executes its body once before evaluating the test.
    const predicate =
      isDoWhile && iteration === 0
        ? z3.Bool.val(true)
        : encodePredicate(
            node.test,
            z3,
            solver,
            module,
            current.bindings,
            current.properties,
            current.functions,
          );
    if (!predicate || typeof predicate === "string" || !z3.isBool(predicate)) return;
    solver.push();
    let loopResult: any;
    try {
      for (const path of pathConditions) solver.add(path);
      solver.add(predicate);
      loopResult = await solver.check();
    } finally {
      solver.pop();
    }
    if (loopResult === "unsat") {
      // A standard while tests its body condition at iteration 0. A do-while
      // performs its first test only after the initial body execution.
      const isFirstTest = isDoWhile ? iteration === 1 : iteration === 0;
      if (!isFirstTest || (isDoWhile && isSyntacticallyFalse(node.test))) {
        naturalExit = true;
        break;
      }
      findings.push({
        rule: "constant-condition",
        severity: "warning",
        confidence: "high",
        message: "Logical path is mathematically unreachable (Always False).",
        file: module.id,
        location: node.body?.loc,
        evidence: {
          reason: "unsat-path-then",
          phi: true,
          loop: true,
          iteration,
          ...(isDoWhile && { doWhile: true }),
        },
      });
      return;
    }
    const bodyState = cloneSsaState(current);
    const findingStart = findings.length;
    const reachable = await analyzeSsaBranch(
      node.body,
      predicate,
      pathConditions,
      true,
      z3,
      solver,
      module,
      findings,
      context,
      bodyState,
    );
    if (containsUnlabeledBreak(node.body)) {
      invalidateState(state, z3);
      return;
    }
    if (!reachable) {
      for (let index = findingStart; index < findings.length; index++) {
        const finding = findings[index];
        if (finding) {
          finding.evidence.loop = true;
          finding.evidence.iteration = iteration;
        }
      }
      return;
    }
    if (update) {
      await analyzeSsaStatements(
        [{ type: "ExpressionStatement", expression: update }],
        z3,
        solver,
        module,
        findings,
        [...pathConditions, predicate],
        context,
        bodyState,
      );
    }
    if (hasNonBackEdgeExit(node.body)) {
      // The body state may include values from a break/return/throw path.
      // Do not feed those concrete values into the loop-header phi as if they
      // were guaranteed to reach the back edge. Unknown values preserve sound
      // reachability without claiming that the exit path iterates again.
      for (const name of new Set([...current.bindings.keys(), ...bodyState.bindings.keys()])) {
        if (bodyState.bindings.get(name) !== current.bindings.get(name)) {
          nextSsaValue(name, null, z3, bodyState);
        }
      }
    }
    // The next iteration is the loop-header phi. If the current header
    // predicate is true, execution takes the body/back-edge value; otherwise
    // the loop is skipped and the pre-loop/header value is retained. Passing
    // `current` first here reverses those arms and makes values written in a
    // loop appear to have happened on the exit path, producing false
    // `constant-condition` findings in plugin-style code.
    const next = cloneSsaState(current);
    mergeSsaStates(next, bodyState, current, predicate, z3, true, true);
    current = next;
  }
  // A bounded symbolic unroll is not a proof of the runtime's final value.
  // Keep a state only when the solver proved a natural exit; otherwise restore
  // the pre-loop state and invalidate bindings changed by the loop.
  if (naturalExit) {
    state.bindings = current.bindings;
    state.versions = current.versions;
    return;
  }
  state.bindings = new Map(preLoop.bindings);
  // Versions must remain monotonic: loop symbols may already exist in the
  // solver, so rewinding would allow later assignments to reuse their names.
  state.versions = new Map(current.versions);
  for (const name of new Set([...preLoop.bindings.keys(), ...current.bindings.keys()])) {
    if (preLoop.bindings.get(name) !== current.bindings.get(name)) {
      nextSsaValue(name, null, z3, state);
    }
  }
}

async function analyzeSsaBranch(
  branch: any,
  condition: any,
  pathConditions: any[],
  isThen: boolean,
  z3: any,
  solver: any,
  module: ModuleRecord,
  findings: Finding[],
  context: AnalysisContext,
  state: SsaState,
): Promise<boolean> {
  solver.push();
  try {
    for (const path of pathConditions) solver.add(path);
    solver.add(condition);
    const result = await solver.check();
    if (result === "unsat") {
      findings.push({
        rule: "constant-condition",
        severity: "warning",
        confidence: "high",
        message: isThen
          ? "Logical path is mathematically unreachable (Always False)."
          : "Logical path is mathematically unreachable (Always True).",
        file: module.id,
        location: branch.loc,
        evidence: {
          reason: isThen ? "unsat-path-then" : "unsat-path-else",
          phi: true,
        },
      });
      return false;
    }
    const branchStatements = branch.type === "BlockStatement" ? (branch.body ?? []) : [branch];
    await analyzeSsaStatements(
      branchStatements,
      z3,
      solver,
      module,
      findings,
      [...pathConditions, condition],
      context,
      state,
    );
    // Only UNSAT proves that a branch is unreachable. `unknown` (for example
    // after an SMT timeout) must remain reachable so the phi merge keeps both
    // incoming values instead of silently selecting the other arm and
    // manufacturing a downstream constant-condition finding.
    return result !== "unsat";
  } catch {
    // Backend/parser failures are inconclusive, not proofs of dead code.
    return true;
  } finally {
    solver.pop();
  }
}

async function extractModel(solver: any): Promise<Record<string, any>> {
  const model = solver.model();
  const inputs: Record<string, any> = {};
  for (const decl of model.decls()) {
    const val = model.getConst(decl);
    if (val) {
      const strVal = val.toString();
      if (!isNaN(Number(strVal))) {
        inputs[decl.name().toString()] = Number(strVal);
      } else {
        inputs[decl.name().toString()] = strVal;
      }
    }
  }
  return inputs;
}

async function analyzeIfStatement(
  node: any,
  z3: any,
  solver: any,
  module: ModuleRecord,
  findings: Finding[],
  pathConditions: any[],
  context: AnalysisContext,
) {
  const file = module.id;
  const condition = node.test;
  const predicate = encodePredicate(condition, z3, solver, module);

  if (predicate && typeof predicate !== "string") {
    // 1. Check if the 'then' branch is reachable
    solver.push();
    try {
      for (const pc of pathConditions) {
        if (pc) solver.add(pc);
      }
      solver.add(predicate);

      const result = await solver.check();

      if (result === "sat") {
        // SAT -> Candidate for Layer 4 Proof
        const seedInput = await extractModel(solver);
        context.candidateBranches.push({
          file: file,
          line: node.consequent.loc?.start.line ?? 0,
          instrumentedCode: instrumentCode(module.sourceText, file) ?? "",
          seedInput,
        });
      }

      if (result === "unsat") {
        findings.push({
          rule: "constant-condition",
          severity: "warning",
          confidence: "high",
          message: "Logical path is mathematically unreachable (Always False).",
          file: file,
          location: node.consequent.loc,
          evidence: { reason: "unsat-path-then" },
        });
      } else {
        // Recurse into nested blocks if reachable
        if (node.consequent.type === "BlockStatement") {
          for (const stmt of node.consequent.body) {
            if (stmt.type === "IfStatement") {
              await analyzeIfStatement(
                stmt,
                z3,
                solver,
                module,
                findings,
                [...pathConditions, predicate],
                context,
              );
            }
          }
        }
      }
    } catch (e) {
      // Ignore
    } finally {
      solver.pop();
    }

    // 2. Check if the 'else' branch is reachable
    if (node.alternate) {
      solver.push();
      try {
        for (const pc of pathConditions) {
          if (pc) solver.add(pc);
        }
        solver.add(z3.Not(predicate));

        const result = await solver.check();

        if (result === "sat") {
          // SAT -> Candidate for Layer 4 Proof (Else branch)
          const seedInput = await extractModel(solver);
          context.candidateBranches.push({
            file: file,
            line: node.alternate.loc?.start.line ?? 0,
            instrumentedCode: instrumentCode(module.sourceText, file) ?? "",
            seedInput,
          });
        }

        if (result === "unsat") {
          findings.push({
            rule: "constant-condition",
            severity: "warning",
            confidence: "high",
            message: "Logical path is mathematically unreachable (Always True).",
            file: file,
            location: node.alternate.loc,
            evidence: { reason: "unsat-path-else" },
          });
        } else {
          // Recurse into else branch
          if (node.alternate.type === "BlockStatement") {
            for (const stmt of node.alternate.body) {
              if (stmt.type === "IfStatement") {
                await analyzeIfStatement(
                  stmt,
                  z3,
                  solver,
                  module,
                  findings,
                  [...pathConditions, z3.Not(predicate)],
                  context,
                );
              }
            }
          } else if (node.alternate.type === "IfStatement") {
            await analyzeIfStatement(
              node.alternate,
              z3,
              solver,
              module,
              findings,
              [...pathConditions, z3.Not(predicate)],
              context,
            );
          }
        }
      } catch (e) {
        // Ignore
      } finally {
        solver.pop();
      }
    }
  }
}

function evaluateStaticExpression(node: any, module: ModuleRecord, depth = 0): any | null {
  if (!node || depth > 12) return null;
  if (
    node.type === "Literal" ||
    node.type === "NumericLiteral" ||
    node.type === "StringLiteral" ||
    node.type === "BooleanLiteral"
  )
    return node.value;
  if (node.type === "Identifier") return resolveFunctionLiteral(node.name, module, depth + 1);
  if (node.type === "UnaryExpression") {
    const value = evaluateStaticExpression(node.argument, module, depth + 1);
    if (value === null) return null;
    if (node.operator === "-") return -value;
    if (node.operator === "+") return +value;
    if (node.operator === "!") return !value;
  }
  if (node.type === "BinaryExpression") {
    const left = evaluateStaticExpression(node.left, module, depth + 1);
    const right = evaluateStaticExpression(node.right, module, depth + 1);
    if (left === null || right === null) return null;
    switch (node.operator) {
      case "+":
        return left + right;
      case "-":
        return left - right;
      case "*":
        return left * right;
      case "/":
        return left / right;
      case "%":
        return left % right;
      case "===":
        return left === right;
      case "!==":
        return left !== right;
      case "==":
        return left == right;
      case "!=":
        return left != right;
    }
  }
  return null;
}

function resolveFunctionLiteral(name: string, module: ModuleRecord, depth = 0): any | null {
  if (depth > 12) return null;
  const ast = module.ast as any;
  let returnValue: any = null;
  let found = false;

  walkAst(ast, (n) => {
    const node = n as any;
    if (found) return;
    if (node.type === "FunctionDeclaration" && node.id?.name === name) {
      const body = node.body?.body ?? [];
      if (body.length === 1 && body[0].type === "ReturnStatement") {
        const evaluated = evaluateStaticExpression(body[0].argument, module, depth + 1);
        if (evaluated !== null) {
          returnValue = evaluated;
          found = true;
        }
      }
    }
  });
  return found ? returnValue : null;
}

function encodeLiteral(value: any, z3: any): any {
  if (typeof value === "number") {
    // Always use Real for numbers to avoid sort mismatches when comparing with Real identifiers
    return z3.Real.val(value);
  }
  if (typeof value === "boolean") {
    return z3.Bool.val(value);
  }
  if (typeof value === "string") {
    return z3.String.val(value);
  }
  return null;
}

function flattenMemberExpression(node: any): string | null {
  if (node.type === "Identifier") return node.name;
  if (node.type === "MemberExpression") {
    const obj = flattenMemberExpression(node.object);
    const prop = node.computed
      ? null
      : node.property.type === "Identifier"
        ? node.property.name
        : null;
    if (obj && prop) return `${obj}.${prop}`;
  }
  return null;
}

function functionSummary(node: any, bindings: Map<string, any>): FunctionSummary {
  return {
    params: (node.params ?? [])
      .filter((param: any) => param?.type === "Identifier")
      .map((param: any) => param.name),
    body: node.body,
    closure: new Map(bindings),
  };
}

function clearObjectProperties(name: string, state: SsaState): void {
  const prefix = `${name}.`;
  for (const key of state.properties.keys()) {
    if (key.startsWith(prefix)) state.properties.delete(key);
  }
}

function setObjectProperties(name: string, object: any, state: SsaState, z3: any): void {
  clearObjectProperties(name, state);
  for (const property of object.properties ?? []) {
    if ((property?.type !== "ObjectProperty" && property?.type !== "Property") || property.computed)
      continue;
    const propertyName =
      property.key?.type === "Identifier" ? property.key.name : property.key?.value;
    if (typeof propertyName !== "string") continue;
    const value = property.value;
    state.properties.set(
      `${name}.${propertyName}`,
      value?.type === "ArrowFunctionExpression" || value?.type === "FunctionExpression"
        ? functionSummary(value, state.bindings)
        : encodePredicate(
            value,
            z3,
            undefined,
            undefined,
            state.bindings,
            state.properties,
            state.functions,
          ),
    );
  }
}

/**
 * Raw identifier names are not sound SMT variables when their lexical
 * binding can be reassigned or shadowed.
 * The SSA traversal supplies safe bindings for analyzed function bodies; this
 * fallback remains conservative for expressions outside that traversal.
 */
function hasUnsafeIdentifierBinding(name: string, module?: ModuleRecord): boolean {
  if (!module?.ast) return true;
  let declarations = 0;
  let unsafe = false;
  walkAst(module.ast, (node: any) => {
    if (
      node.type === "VariableDeclarator" &&
      node.id?.type === "Identifier" &&
      node.id.name === name
    ) {
      declarations += 1;
    }
    if (
      node.type === "AssignmentExpression" &&
      node.left?.type === "Identifier" &&
      node.left.name === name
    ) {
      unsafe = true;
    }
    if (
      node.type === "UpdateExpression" &&
      node.argument?.type === "Identifier" &&
      node.argument.name === name
    ) {
      unsafe = true;
    }
  });
  // Parameters and globals remain usable symbolic inputs. A binding becomes
  // unsafe once it is written or the same name is declared more than once.
  return unsafe || declarations > 1;
}

export function encodePredicate(
  node: any,
  z3: any,
  solver?: any,
  module?: ModuleRecord,
  bindings?: Map<string, any>,
  properties?: Map<string, any>,
  functions?: Map<string, FunctionSummary>,
  depth = 0,
): any {
  if (!node) return null;

  if (node.type === "BinaryExpression") {
    const left = encodePredicate(node.left, z3, solver, module, bindings, properties, functions);
    const right = encodePredicate(node.right, z3, solver, module, bindings, properties, functions);

    if (left && right && typeof left !== "string" && typeof right !== "string") {
      try {
        switch (node.operator) {
          case "===":
          case "==":
            return left.eq(right);
          case "!==":
          case "!=":
            return z3.Not(left.eq(right));
          case ">":
            return left.gt(right);
          case "<":
            return left.lt(right);
          case ">=":
            return left.ge(right);
          case "<=":
            return left.le(right);
        }
      } catch (e) {
        return null;
      }
    }
  }

  if (node.type === "Identifier") {
    // NaN is not reflexive in JavaScript and is not representable by Z3 Real.
    if (node.name === "NaN") return null;
    // Identifier binding is scope-sensitive. Without a lexical resolver, treating
    // a same-named function declaration as a constant is unsound under shadowing,
    // parameters, reassignment, and block scope. Keep the value symbolic instead.
    if (bindings?.has(node.name)) return bindings.get(node.name);
    if (hasUnsafeIdentifierBinding(node.name, module)) return null;
    try {
      // Use Real for identifiers to handle both integers and floats in JS
      return z3.Real.const(node.name);
    } catch (e) {
      return null;
    }
  }

  if (node.type === "MemberExpression") {
    const name = flattenMemberExpression(node);
    if (name && properties?.has(name)) return properties.get(name);
    if (name) {
      return z3.Real.const(name);
    }
  }

  if (
    node.type === "NumericLiteral" ||
    ((node.type === "StringLiteral" || node.type === "Literal") &&
      (typeof node.value === "number" || typeof node.value === "string"))
  ) {
    return encodeLiteral(node.value, z3);
  }

  if (
    node.type === "BooleanLiteral" ||
    (node.type === "Literal" && typeof node.value === "boolean")
  ) {
    return z3.Bool.val(node.value);
  }

  if (node.type === "UnaryExpression") {
    const arg = encodePredicate(node.argument, z3, solver, module, bindings, properties, functions);
    if (arg) {
      if (node.operator === "!") {
        if (z3.isBool(arg)) return z3.Not(arg);
        if (z3.isArith(arg)) {
          const zero = z3.isInt(arg) ? z3.Int.val(0) : z3.Real.val(0);
          return arg.eq(zero);
        }
        return z3.Not(arg);
      }
      if (node.operator === "-") {
        if (z3.isArith(arg)) return arg.neg();
      }
    }
  }

  if (node.type === "AwaitExpression") {
    const awaited = encodePredicate(
      node.argument,
      z3,
      solver,
      module,
      bindings,
      properties,
      functions,
    );
    if (awaited) return awaited;
    const id =
      typeof node.start === "number"
        ? node.start
        : `${node.loc?.start.line ?? 0}_${node.loc?.start.column ?? 0}`;
    return z3.Bool.const(`unknown_await_${id}`);
  }

  if (node.type === "CallExpression") {
    const callee = node.callee;
    const functionKey =
      callee?.type === "Identifier" ? callee.name : flattenMemberExpression(callee);
    const summary = functionKey
      ? (functions?.get(functionKey) ?? properties?.get(functionKey))
      : undefined;
    if (summary && summary.body && depth < 8) {
      const localBindings = new Map<string, any>(summary.closure as Map<string, any>);
      for (const [index, param] of summary.params.entries()) {
        const argument = node.arguments?.[index];
        const value = encodePredicate(
          argument,
          z3,
          solver,
          module,
          bindings,
          properties,
          functions,
        );
        if (value != null) localBindings.set(param, value);
      }
      if (
        summary.body.type === "BlockStatement" &&
        summary.body.body?.length === 1 &&
        summary.body.body[0]?.type === "ReturnStatement"
      ) {
        const returned = summary.body.body[0];
        if (returned) {
          return encodePredicate(
            returned.argument,
            z3,
            solver,
            module,
            localBindings,
            properties,
            functions,
            depth + 1,
          );
        }
      } else {
        return summary.body.type === "ArrowFunctionExpression" ||
          summary.body.type === "FunctionExpression"
          ? functionSummary(summary.body, localBindings)
          : encodePredicate(
              summary.body,
              z3,
              solver,
              module,
              localBindings,
              properties,
              functions,
              depth + 1,
            );
      }
    }
    // Handle Math.random()
    if (
      callee.type === "MemberExpression" &&
      callee.object.type === "Identifier" &&
      callee.object.name === "Math" &&
      callee.property.type === "Identifier" &&
      callee.property.name === "random"
    ) {
      const id =
        typeof node.start === "number"
          ? node.start
          : `${node.loc?.start.line ?? 0}_${node.loc?.start.column ?? 0}`;
      const randVar = z3.Real.const(`math_random_${id}`);
      if (solver) {
        solver.add(randVar.ge(z3.Real.val(0)));
        solver.add(randVar.lt(z3.Real.val(1)));
      }
      return randVar;
    }
    // Handle simple pure functions in the same module
    // Do not fold ordinary identifier calls here. A module-wide AST walk cannot
    // prove which lexical binding the callee resolves to: a parameter, local
    // declaration, or block binding may shadow a same-named function. Treating
    // `value()` as a module-level pure function in that situation creates a
    // high-confidence false `constant-condition` finding. Pure-call folding
    // must happen only in a scope-aware pass with declaration identity.
    // Ordinary calls remain unsupported here to avoid inventing a return sort
    // for arbitrary JavaScript. AwaitExpression models async/I/O calls as
    // symbolic booleans, which is the conservative case needed by plugin
    // discovery loops.
    return null;
  }

  if (node.type === "LogicalExpression") {
    const left = encodePredicate(node.left, z3, solver, module, bindings, properties, functions);
    const right = encodePredicate(node.right, z3, solver, module, bindings, properties, functions);
    if (left && right && typeof left !== "string" && typeof right !== "string") {
      try {
        if (node.operator === "&&") return z3.And(left, right);
        if (node.operator === "||") return z3.Or(left, right);
      } catch (e) {
        return null;
      }
    }
  }

  return null;
}
