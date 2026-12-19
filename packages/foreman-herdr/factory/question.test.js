import { describe, expect, test } from "bun:test";
import {
  ASK_LEASE_MS,
  askOf,
  createAskSource,
  DELIVERY_EXPIRY_MS,
  DELIVERY_WAIT_MS,
  deliveryOf,
  keysFor,
  permissionOptions,
  refusal,
  staleAsks,
} from "./question.js";

// Screens as Claude Code draws an AskUserQuestion: one question, then one of two.
const single = `  Ask · Colour
  Which colour?
  ❯ 1. Red
       A warm, bold colour.
    2. Green
       A cool, natural colour.
    3. Blue
       A calm, deep colour.
    4. Type something else
  ↑/↓ to navigate · Enter to select · Esc to cancel`;

const several = `  Ask  Size   Toppings   Submit
  Pick a size?
  ❯ 1. Small
       A smaller portion.
    2. Large
       A bigger portion.
    3. Type something else
  ↑/↓ to navigate · ←/→ to switch · Enter to select · Esc to cancel`;

const colour = { kind: "question", question: "Which colour?", options: ["Red", "Green", "Blue"] };

describe("askOf", () => {
  test("reads the question and its option labels from hc's status", () => {
    expect(
      askOf({
        app: "claude-code",
        kind: "question",
        msg: "answer: Which colour? (Red · Green · Blue)",
        state: "blocked",
      }),
    ).toEqual(colour);
  });
  test("a status that is no question is none", () => {
    expect(askOf({ app: "claude-code", state: "idle" })).toBe(null);
    expect(askOf({ kind: "permission", msg: "allow: Bash" })).toBe(null);
    expect(askOf(undefined)).toBe(null);
  });
  test("a question with no listed options keeps its text", () => {
    expect(askOf({ kind: "question", msg: "answer: Go on?" })).toEqual({
      kind: "question",
      question: "Go on?",
      options: [],
    });
  });
});

describe("keysFor", () => {
  test("the first option is Enter; later ones go down first", () => {
    expect(keysFor(0)).toEqual(["enter"]);
    expect(keysFor(2)).toEqual(["down", "down", "enter"]);
  });
});

describe("refusal", () => {
  test("a lone single-select question on screen can be answered", () => {
    expect(refusal(single, colour)).toBe("");
  });
  test("a screen that does not show the question refuses", () => {
    expect(refusal("$ ls", colour)).toBe("the terminal does not show this question");
    expect(refusal(single, { ...colour, options: ["Red", "Purple"] })).toBe(
      "the terminal does not show this question",
    );
  });
  test("one of several questions refuses: its keys are not known", () => {
    expect(refusal(several, { kind: "question", question: "Pick a size?", options: ["Small", "Large"] })).toBe(
      "it is one of several questions",
    );
  });
  test("a multi-select question refuses", () => {
    const boxes = "Pick toppings?\n ❯ 1. [ ] Cheese\n   2. [ ] Olives";
    expect(refusal(boxes, { kind: "question", question: "Pick toppings?", options: ["Cheese", "Olives"] })).toBe(
      "it takes several answers",
    );
  });
});

describe("staleAsks", () => {
  const agent = (address, status, since, app = "claude-code") => ({ address, status, since, app });
  test("asks for a new wait, again for an empty answer, drops ended waits", () => {
    const known = new Map([
      ["t1", { since: 5, ask: colour }],
      ["t2", { since: 5, ask: null }],
      ["t3", { since: 5, ask: colour }],
    ]);
    const agents = [
      agent("t1", "blocked", 5),
      agent("t2", "blocked", 5),
      agent("t3", "working", 9),
      agent("t4", "blocked", 7),
      agent("t5", "blocked", 7, "codex"),
    ];
    expect(staleAsks(known, agents)).toEqual({ drop: ["t3"], ask: ["t2", "t4"] });
  });
  test("a changed since asks again", () => {
    const known = new Map([["t1", { since: 5, ask: colour }]]);
    expect(staleAsks(known, [agent("t1", "blocked", 6)]).ask).toEqual(["t1"]);
  });
});

// Real captures: `hc get --json` status and `hc read` screen of a Claude Code
// agent (v2.1.340) waiting on a Bash permission, and one on a Write.
const bashStatus = {
  app: "claude-code",
  kind: "permission",
  msg: "approve Bash: touch y && ls -l y",
  state: "blocked",
};
const bashScreen = `❯ <hc from="t2c3">Run the shell command: touch y</hc>
● Creating empty file y and listing it
  ⎿  $ touch y && ls -l y
────────────────────────────────────────────────────────────────────────────────
 Bash command
 Create empty file y and list it
╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌
 touch y && ls -l y
╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌

 Do you want to proceed?
 ❯ 1. Yes
   2. Yes, and always allow access to /work/proj from this project
   3. Yes, and switch to auto mode · auto mode handles these prompts for you
   4. No

 Tab to amend · ctrl+x r to report unwanted prompt · Esc to cancel`;
const writeStatus = {
  app: "claude-code",
  kind: "permission",
  msg: "approve Write: /work/proj/z.txt",
  state: "blocked",
};
const writeScreen = ` Create file
 z.txt
╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌
  1 hi
╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌

 Do you want to create z.txt?
 ❯ 1. Yes
   2. Yes, and switch to accept edits (auto-approve file edits and common file commands) for this session (shift+tab)
   3. No

 Tab to amend · ctrl+x r to report unwanted prompt · Esc to cancel`;

describe("permission asks", () => {
  test("askOf reads the tool and target from hc's status", () => {
    expect(askOf(bashStatus)).toEqual({
      kind: "permission",
      question: "Bash: touch y && ls -l y",
      tool: "Bash",
      target: "touch y && ls -l y",
      options: [],
    });
    expect(askOf(writeStatus)?.target).toBe("/work/proj/z.txt");
  });
  test("the options are the numbered lines under the prompt", () => {
    expect(permissionOptions(bashScreen)).toEqual([
      "Yes",
      "Yes, and always allow access to /work/proj from this project",
      "Yes, and switch to auto mode · auto mode handles these prompts for you",
      "No",
    ]);
    expect(permissionOptions(writeScreen)).toHaveLength(3);
    expect(permissionOptions("$ ls")).toEqual([]);
  });
  test("a prompt that shows can be answered by the question's keys", () => {
    const bash = { ...askOf(bashStatus), options: permissionOptions(bashScreen) };
    const write = { ...askOf(writeStatus), options: permissionOptions(writeScreen) };
    expect(refusal(bashScreen, bash)).toBe("");
    expect(refusal(writeScreen, write)).toBe("");
    expect(keysFor(3)).toEqual(["down", "down", "down", "enter"]);
  });
  test("a screen that moved on, or shows another prompt, refuses", () => {
    const bash = { ...askOf(bashStatus), options: permissionOptions(bashScreen) };
    expect(refusal("$ ls", bash)).toBe("the terminal does not show this prompt");
    expect(refusal(writeScreen, bash)).toBe("the terminal does not show this prompt");
    expect(refusal(bashScreen, askOf(bashStatus))).toBe("the prompt lists no options");
  });
  test("a cursor off the first option refuses", () => {
    const bash = { ...askOf(bashStatus), options: permissionOptions(bashScreen) };
    const moved = bashScreen.replace("❯ 1.", "  1.").replace("   4. No", " ❯ 4. No");
    expect(refusal(moved, bash)).toBe("its cursor is not on the first option");
  });
  test("a permission with no options yet is asked again", () => {
    const known = new Map([["t1", { since: 5, ask: askOf(bashStatus) }]]);
    const agents = [{ address: "t1", status: "blocked", since: 5, app: "claude-code" }];
    expect(staleAsks(known, agents).ask).toEqual(["t1"]);
  });
});

// Real captures of a turn that ended on an API error (the endpoint refused
// the connection), and of a login error. The `continue` message was sent to
// the first live and started a turn.
const errorStatus = {
  app: "claude-code",
  msg: "API Error: Connection refused — a firewall or proxy may be blocking it (ECONNREFUSED)",
  state: "error",
};
const errorScreen = `❯ <hc from="t2c3">say hi</hc>
∷ API Error: Connection refused — a firewall or proxy may be blocking it (ECONNREFUSED)
────────────────────────────────────────────────────────────────────────────────
❯ Resend your message to try again
────────────────────────────────────────────────────────────────────────────────`;
const authStatus = {
  app: "claude-code",
  kind: "auth",
  msg: "Please run /login · API Error: 401 Invalid bearer token",
  state: "blocked",
};
const authScreen = `❯ <hc from="t2c3">say hi</hc>
∷ Please run /login · API Error: 401 Invalid bearer token
────────────────────────────────────────────────────────────────────────────────
❯ Once fixed, resend your message`;

describe("stopped asks", () => {
  test("an error state offers Continue", () => {
    expect(askOf(errorStatus)).toEqual({
      kind: "stopped",
      question: errorStatus.msg,
      login: false,
      options: ["Continue"],
    });
  });
  test("a login error offers nothing but the terminal", () => {
    for (const status of [authStatus, { ...errorStatus, msg: "Not logged in · Please run /login" }]) {
      const ask = askOf(status);
      expect(ask).toMatchObject({ kind: "stopped", login: true, options: [] });
      expect(refusal(authScreen, ask)).toBe("it needs a login, done in the terminal");
    }
  });
  test("Continue is allowed while the screen shows the error", () => {
    const ask = askOf(errorStatus);
    expect(refusal(errorScreen, ask)).toBe("");
    expect(refusal("$ ls", ask)).toBe("the terminal does not show this error");
  });
});

describe("deliveryOf", () => {
  const base = { sentAt: 1_000, waiting: true, onScreen: true };
  const at = (ms, over = {}) => deliveryOf({ ...base, now: 1_000 + ms, ...over });
  test("too soon to tell is pending", () => {
    expect(at(DELIVERY_WAIT_MS - 1)).toBe("pending");
  });
  test("an agent that left the wait got the answer", () => {
    expect(at(10, { waiting: false })).toBe("delivered");
    expect(at(DELIVERY_WAIT_MS, { waiting: false })).toBe("delivered");
  });
  test("still waiting with the ask on screen is undelivered, then expired", () => {
    expect(at(DELIVERY_WAIT_MS)).toBe("undelivered");
    expect(at(DELIVERY_EXPIRY_MS - 1)).toBe("undelivered");
    expect(at(DELIVERY_EXPIRY_MS)).toBe("expired");
  });
  test("still waiting behind a screen that moved on counts as delivered", () => {
    expect(at(DELIVERY_WAIT_MS, { onScreen: false })).toBe("delivered");
  });
});

describe("createAskSource", () => {
  const blocked = (address, since = 1000) => ({
    address,
    app: "claude-code",
    status: "blocked",
    since,
  });

  const makeStore = () => {
    const store = new Map();
    return {
      shared: (key) => store.get(key),
      setShared: (key, value) => store.set(key, value),
    };
  };

  test("mounting both floor and rail polls each blocked agent once and shares askOf", async () => {
    const { shared, setShared } = makeStore();
    let now = 10_000;
    const reads = [];
    const pending = [];
    const later = (fn) => pending.push(fn());
    const agentList = [blocked("t1", 500)];
    const readAsk = async (terminal) => {
      reads.push(terminal);
      return colour;
    };
    const floor = createAskSource({
      owner: "floor-1",
      agents: () => agentList,
      shared,
      setShared,
      readAsk,
      stillShown: async () => true,
      now: () => now,
    });
    const rail = createAskSource({
      owner: "rail-1",
      agents: () => agentList,
      shared,
      setShared,
      readAsk,
      stillShown: async () => true,
      now: () => now,
    });

    expect(floor.poll(later, () => {})).toBe(true);
    expect(rail.poll(later, () => {})).toBe(false);
    await Promise.all(pending);

    expect(reads).toEqual(["t1"]);
    expect(floor.askOf("t1")).toEqual({ since: 500, ask: colour });
    expect(rail.askOf("t1")).toEqual({ since: 500, ask: colour });
  });

  test("standalone rail polls on its own, and takes over when floor releases or its lease expires", async () => {
    const { shared, setShared } = makeStore();
    let now = 20_000;
    const reads = [];
    const pending = [];
    const later = (fn) => pending.push(fn());
    let agentList = [blocked("t1", 500)];
    const readAsk = async (terminal) => {
      reads.push(terminal);
      return colour;
    };
    const rail = createAskSource({
      owner: "rail-1",
      agents: () => agentList,
      shared,
      setShared,
      readAsk,
      stillShown: async () => true,
      now: () => now,
    });

    // Standalone rail claims the lease and reads.
    expect(rail.poll(later, () => {})).toBe(true);
    await Promise.all(pending.splice(0));
    expect(reads).toEqual(["t1"]);
    expect(rail.askOf("t1")).toEqual({ since: 500, ask: colour });

    // A second view takes over after lease release and reads a newly blocked agent.
    rail.release();
    agentList = [blocked("t1", 500), blocked("t2", 600)];
    const floor = createAskSource({
      owner: "floor-1",
      agents: () => agentList,
      shared,
      setShared,
      readAsk,
      stillShown: async () => true,
      now: () => now,
    });
    expect(floor.poll(later, () => {})).toBe(true);
    await Promise.all(pending.splice(0));
    expect(reads).toEqual(["t1", "t2"]);
    expect(rail.askOf("t2")).toEqual({ since: 600, ask: colour });

    // Without release, rail takes over once the lease expires.
    now += ASK_LEASE_MS;
    agentList = [blocked("t2", 600), blocked("t3", 700)];
    expect(rail.poll(later, () => {})).toBe(true);
    await Promise.all(pending.splice(0));
    expect(reads).toEqual(["t1", "t2", "t3"]);
    expect(rail.askOf("t1")).toBeUndefined();
    expect(rail.askOf("t3")).toEqual({ since: 700, ask: colour });
  });
});
