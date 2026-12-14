process.on("exit", () => {
  console.log("TOPLEVEL-EXIT-HANDLER-RAN");
});

import { test } from "bun:test";

test("registers an exit handler at top level", () => {
  process.on("exit", () => {
    console.log("IN-TEST-EXIT-HANDLER-RAN");
  });
});
