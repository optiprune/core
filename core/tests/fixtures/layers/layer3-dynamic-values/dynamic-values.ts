export function dynamicObjectProperty() {
  const registry: Record<string, () => number> = {};
  registry.live = () => 1;
  if (registry.live() === 2) {
    console.log("unreachable through an object property");
  }
}

export function capturedClosure() {
  const make = (value: number) => () => value;
  const result = make(1);
  if (result() === 2) {
    console.log("unreachable through a captured closure");
  }
}

export function reassignedFactoryClosure() {
  const make = (value: number) => () => value;
  let result = make(1);
  result = make(2);
  if (result() === 1) {
    console.log("unreachable after factory reassignment");
  }
}

export function reassignedObjectProperty() {
  let registry = { live: () => 1 };
  registry = { other: () => 2 };
  if (registry.other() === 1) {
    console.log("unreachable after object reassignment");
  }
}

export function finiteForOfValue() {
  const modules = ["./plugins/live.js", "./plugins/other.js"];
  for (const module of modules) {
    if (module === "./never.js") {
      console.log("unreachable finite-loop branch");
    }
  }
}
