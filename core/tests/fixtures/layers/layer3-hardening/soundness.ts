export function knownLoopPostState() {
  let seen = false;
  for (const mod of ["./plugins/live.js"]) {
    if (mod === "./plugins/live.js") seen = true;
  }
  if (!seen) {
    console.log("reachable when the loop is empty or unknown");
  }
}

export function divergentPropertyFact(flag: boolean) {
  let registry = { live: () => 1 };
  if (flag) {
    registry = { live: () => 2 };
  }
  if (registry.live() === 1) {
    console.log("reachable on one branch");
  }
}

export function conditionalClosure(flag: boolean) {
  const fn = (value: boolean) => {
    if (value) return 1;
    return 2;
  };
  if (fn(flag) === 1) {
    console.log("reachable when the flag is true");
  }
}
