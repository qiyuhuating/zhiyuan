#!/usr/bin/env node

import { evaluateNodeRuntimeSupport } from "./runtime-requirements.js";

const runtime = evaluateNodeRuntimeSupport();
if (!runtime.ok) {
  console.error(runtime.detail);
  process.exitCode = 1;
} else {
  const { runProgram } = await import("./startup.js");
  await runProgram();
}
