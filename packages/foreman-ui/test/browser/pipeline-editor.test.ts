/**
 * The pipeline editor: a drag previews its result and a drop sends exactly one
 * PipelineEdit, and the palette, drags and inspector build a whole pipeline
 * on a project with no drawing (docs/web-ui.md, "Checks").
 *
 * The count is taken from the frames the page sends over its WebSocket, and the
 * result from the drafts and pipelines files the UI server writes.
 */
import { RegistryProvider } from "@effect/atom-react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { commands, page, userEvent } from "vitest/browser";
import { createRoot, type Root } from "react-dom/client";
import { createElement } from "react";
import { Option, Schema } from "effect";
import { type Drawing, STANDARD_PIPELINES } from "foreman/pipeline";
import type { PipelineChange } from "foreman/pipeline-edit";
import { CHECKOUT_BUILD } from "foreman/pipeline-fixture";
import { PipelineEdit } from "foreman/ui-contract";
import { App } from "../../src/App.tsx";
import { portKey } from "../../src/pipeline-preview.ts";
import { pageInputsAtom } from "../../src/rpc.ts";
import "../../src/styles.css";

const RequestId = Schema.Union([Schema.String, Schema.Finite]);
const Answer = Schema.fromJsonString(Schema.TaggedStruct("Exit", { requestId: RequestId }));
const answerOf = Schema.decodeUnknownOption(Answer);

/**
 * A PipelineEdit request, decoded with the JSON codec the RPC protocol encodes
 * it with (an absent optional field is sent as null). Every other frame the
 * page sends fails to decode, so it is not counted.
 */
const EditRequest = Schema.fromJsonString(
  Schema.TaggedStruct("Request", {
    id: RequestId,
    tag: Schema.Literal("PipelineEdit"),
    payload: Schema.toCodecJson(PipelineEdit.payloadSchema),
  }),
);
const editRequestOf = Schema.decodeUnknownOption(EditRequest);

/** The id and project of every PipelineEdit frame the page sent, as the server answers by id. */
const editRequestIds = (project: string) =>
  sent.flatMap((frame) =>
    Option.toArray(editRequestOf(frame)).flatMap((request) =>
      request.payload.project === project ? [String(request.id)] : [],
    ),
  );

/** The verb tag of any request frame the page sends. */
const RequestTag = Schema.fromJsonString(Schema.Struct({ tag: Schema.String }));
const requestTagOf = Schema.decodeUnknownOption(RequestTag);

const PROJECT = "amux";
/** A fixture project with no drawing, which runs the empty pipeline. */
const UNDRAWN = "foreman";

let root: Root | undefined;
let uiPort = 0;
/** The text frames the page has sent since the test began. */
let sent: Array<string> = [];

/** While true, the page's sockets keep what the server sends instead of delivering it. */
let holding = false;
/** While true, a held message is passing through the first listener. */
let delivering = false;
/** The sockets the page opened, so a test can deliver what they held. */
let sockets: Array<RecordingWebSocket> = [];

const NativeWebSocket = globalThis.WebSocket;
/**
 * The page's socket, with every text frame it sends kept in `sent`. While
 * `holding`, a message from the server stops at the first listener, which this
 * constructor registers ahead of the page's, until a test delivers it.
 */
class RecordingWebSocket extends NativeWebSocket {
  private held: Array<MessageEvent> = [];

  constructor(...args: ConstructorParameters<typeof WebSocket>) {
    super(...args);
    sockets.push(this);
    this.addEventListener("message", (event) => {
      if (!holding || delivering) return;
      event.stopImmediatePropagation();
      this.held.push(new MessageEvent("message", { data: event.data }));
    });
  }

  override send(data: Parameters<WebSocket["send"]>[0]): void {
    if (typeof data === "string") sent.push(data);
    super.send(data);
  }

  /** Sends on every held message, in the order it arrived. */
  deliver(): void {
    const held = this.held;
    this.held = [];
    held.forEach((event) => this.dispatchEvent(event));
  }

  /** Sends on the held messages `wanted` accepts, and keeps the others held. */
  deliverMatching(wanted: (data: string) => boolean): void {
    const [now, later] = [
      this.held.filter((event) => wanted(String(event.data))),
      this.held.filter((event) => !wanted(String(event.data))),
    ];
    this.held = later;
    delivering = true;
    try {
      now.forEach((event) => this.dispatchEvent(event));
    } finally {
      delivering = false;
    }
  }

  /** Sends on every message held now, while new ones keep stopping here. */
  deliverHeld(): void {
    const held = this.held;
    this.held = [];
    delivering = true;
    try {
      held.forEach((event) => this.dispatchEvent(event));
    } finally {
      delivering = false;
    }
  }
}

/** Stops the server's messages reaching the page, as a slow answer would. */
const hold = () => {
  holding = true;
};

/** Lets the server's messages through again, the held ones first. */
const release = () => {
  holding = false;
  sockets.forEach((socket) => socket.deliver());
};

/**
 * Delivers the answers already held but keeps holding, so the answer to the
 * request the page sends next is held too. Microtasks run after this returns,
 * so the page has not sent that request yet when new messages are still caught.
 */
const releaseHeld = () => {
  sockets.forEach((socket) => socket.deliverHeld());
};

beforeAll(async () => {
  uiPort = await commands.startUiServer(location.origin);
});

afterAll(async () => {
  await commands.stopUiServer();
});

beforeEach(async () => {
  await commands.resetPipelines();
  sent = [];
  sockets = [];
  holding = false;
  delivering = false;
  globalThis.WebSocket = RecordingWebSocket;
});

afterEach(() => {
  globalThis.WebSocket = NativeWebSocket;
  root?.unmount();
  root = undefined;
  document.body.replaceChildren();
});

const mountProject = (project = PROJECT) => {
  history.replaceState(null, "", `/p/${project}`);
  const host = document.createElement("div");
  host.id = "root";
  document.body.replaceChildren(host);
  root = createRoot(host);
  root.render(
    createElement(
      RegistryProvider,
      {
        initialValues: [
          [
            pageInputsAtom,
            {
              rpcUrl: `ws://127.0.0.1:${uiPort}/rpc`,
              reload: () => {},
            },
          ],
        ],
      },
      createElement(App),
    ),
  );
};

/** The PipelineEdit frames the page has sent since the test began. */
const editRequests = () => sent.flatMap((frame) => Option.toArray(editRequestOf(frame)));

/** The verb tag of every frame the page has sent since the test began. */
const requestTags = () =>
  sent.flatMap((frame) => Option.toArray(requestTagOf(frame)).map((request) => request.tag));

/** Where `id`'s next exit leads in a drawing. */
const nextOf = (drawing: Drawing | null, id: string): Option.Option<string> =>
  Option.fromNullishOr(drawing?.nodes.find((one) => one.id === id)).pipe(
    Option.flatMap((node) => ("next" in node ? Option.fromNullishOr(node.next) : Option.none())),
  );

/** The drawn wire from `from`'s `next` exit, as the SVG path the page renders. */
const wireOf = (from: string): SVGPathElement => {
  const wire = document.getElementById(`wire-${from}-next`);
  if (!(wire instanceof SVGPathElement)) throw new Error(`no wire-${from}-next path`);
  return wire;
};

/**
 * Ends the drag where dragology is listening. A second userEvent.pointer release
 * can hang once React has re-rendered the drag, so the release is dispatched on
 * the document, at the centre of the target block.
 */
const releaseOver = (blockId: string, pointerType: "mouse" | "touch" = "mouse") => {
  const box = document.querySelector(`[data-testid="block-${blockId}"]`)?.getBoundingClientRect();
  const clientX = box !== undefined ? box.left + box.width / 2 : 0;
  const clientY = box !== undefined ? box.top + box.height / 2 : 0;
  document.dispatchEvent(
    new PointerEvent("pointerup", {
      bubbles: true,
      cancelable: true,
      pointerId: 1,
      pointerType,
      button: 0,
      buttons: 0,
      clientX,
      clientY,
    }),
  );
};

/** The target a named exit of a drafted node leads to. */
const exitTarget = (drawing: Drawing | null, id: string, name: string): Option.Option<string> =>
  Option.fromNullishOr(drawing?.nodes.find((one) => one.id === id)).pipe(
    Option.flatMap((node) => {
      if (!("exits" in node)) return Option.none();
      const exits: ReadonlyArray<{ readonly name?: string; readonly to?: string }> = node.exits;
      return Option.fromNullishOr(exits.find((exit) => exit.name === name)?.to);
    }),
  );

/** Holds a drag from the exit handle `handleId` over a block, and waits for the preview. */
const dragHandleOver = async (handleId: string, blockId: string) => {
  await expect.element(page.getByTestId("pipeline-editor")).toBeInTheDocument();
  await expect.element(page.getByTestId(handleId)).toBeInTheDocument();
  await expect.element(page.getByTestId(`block-${blockId}`)).toBeInTheDocument();
  await userEvent.pointer([
    { keys: "[MouseLeft>]", target: page.getByTestId(handleId) },
    { target: page.getByTestId(`block-${blockId}`) },
  ]);
  await expect.element(page.getByTestId("drag-preview")).toBeInTheDocument();
};

const dragNextExitOver = (from: string, blockId: string) =>
  dragHandleOver(`exit-${from}-next`, blockId);

/** The centre of the element with test id `id`, in client coordinates. */
const centreOf = (id: string) => {
  const box = document.querySelector(`[data-testid="${id}"]`)?.getBoundingClientRect();
  if (box === undefined) throw new Error(`no ${id}`);
  return { clientX: box.left + box.width / 2, clientY: box.top + box.height / 2 };
};

/**
 * Presses a finger on `handleId` and moves it over `blockId`, as a phone's
 * pointer events do once touch-action lets the drag through.
 */
const touchDragOver = async (handleId: string, blockId: string) => {
  const touch = { bubbles: true, cancelable: true, pointerId: 2, pointerType: "touch" };
  const handle = document.querySelector(`[data-testid="${handleId}"]`);
  if (handle === null) throw new Error(`no ${handleId}`);
  const from = centreOf(handleId);
  const to = centreOf(`block-${blockId}`);
  handle.dispatchEvent(
    new PointerEvent("pointerdown", { ...touch, isPrimary: true, button: 0, buttons: 1, ...from }),
  );
  for (const step of [0.25, 0.5, 0.75, 1]) {
    document.dispatchEvent(
      new PointerEvent("pointermove", {
        ...touch,
        isPrimary: true,
        buttons: 1,
        clientX: from.clientX + (to.clientX - from.clientX) * step,
        clientY: from.clientY + (to.clientY - from.clientY) * step,
      }),
    );
  }
  await expect.element(page.getByTestId("drag-preview")).toBeInTheDocument();
};

describe("pipeline editor on a phone", () => {
  it("fits the screen with its palette and inspector, lays out down, and sends one PipelineEdit for a touch drag", async () => {
    const desktop = { width: innerWidth, height: innerHeight };
    await page.viewport(390, 844);
    try {
      mountProject();
      await expect.element(page.getByTestId("exit-start-next")).toBeInTheDocument();
      await expect.element(page.getByTestId("block-climb")).toBeInTheDocument();

      const html = document.documentElement;
      expect(html.scrollWidth).toBeLessThanOrEqual(html.clientWidth);
      // The palette and the inspector of the block with the most settings fit too.
      await expect.element(page.getByTestId("pipeline-palette")).toBeInTheDocument();
      await selectBlock("review");
      await expect.element(page.getByTestId("inspector-exit-approved")).toBeInTheDocument();
      expect(html.scrollWidth).toBeLessThanOrEqual(html.clientWidth);
      // A finger on the drawing scrolls; a finger on an exit handle drags.
      const svg = document.querySelector('[data-testid="pipeline-canvas"] svg');
      if (svg === null) throw new Error("no pipeline svg");
      expect(getComputedStyle(svg).touchAction).toBe("pan-x pan-y");
      const handle = document.querySelector('[data-testid="exit-start-next"]');
      if (handle === null) throw new Error("no exit-start-next");
      expect(getComputedStyle(handle).touchAction).toBe("none");

      await touchDragOver("exit-start-next", "climb");
      releaseOver("climb", "touch");

      await expect.poll(() => editRequests().length).toBe(1);
      expect(editRequests()[0]?.payload).toEqual({
        project: PROJECT,
        change: { _tag: "Rejoin", wire: { from: "start", port: "next" }, to: "climb" },
        flow: "down",
      });
      await expect
        .poll(async () => nextOf(await commands.draftPipeline(PROJECT), "start"))
        .toEqual(Option.some("climb"));

      await userEvent.click(page.getByTestId("pipeline-discard"));
      await expect.poll(() => commands.draftPipeline(PROJECT)).toBeNull();
    } finally {
      await page.viewport(desktop.width, desktop.height);
    }
  });
});

describe("pipeline editor wire drag", () => {
  it("previews a second drag while the first drop waits for the server's answer", async () => {
    mountProject();
    await dragNextExitOver("start", "climb");
    hold();
    releaseOver("climb");

    await expect.poll(() => editRequests().length).toBe(1);
    await expect
      .poll(async () => nextOf(await commands.draftPipeline(PROJECT), "start"))
      .toEqual(Option.some("climb"));

    // The answer to the first edit has not reached the page, and a drag still previews.
    await dragNextExitOver("branch", "land-gate");
    await expect.element(page.getByTestId("drag-preview")).toHaveAttribute("data-tone", "amber");
    releaseOver("land-gate");
    // The page sends its next edit only after the server answers the first.
    expect(editRequests()).toHaveLength(1);

    release();
    await expect.poll(() => editRequests().length).toBe(2);
    await expect
      .poll(async () => nextOf(await commands.draftPipeline(PROJECT), "branch"))
      .toEqual(Option.some("land-gate"));
    expect(nextOf(await commands.draftPipeline(PROJECT), "start")).toEqual(Option.some("climb"));

    await userEvent.click(page.getByTestId("pipeline-discard"));
    await expect.poll(() => commands.draftPipeline(PROJECT)).toBeNull();
  });

  it("draws the server's draft when it differs from the drawing the page dropped", async () => {
    mountProject();
    await expect.element(page.getByTestId("block-branch")).toBeInTheDocument();
    // Another writer removes branch, and the page has not heard yet, so it drops
    // onto a drawing that still has branch. No drawing the server sends equals it.
    hold();
    await commands.removeDraftBlock(PROJECT, "branch");
    await dragNextExitOver("start", "climb");
    releaseOver("climb");
    await expect
      .poll(async () => nextOf(await commands.draftPipeline(PROJECT), "start"))
      .toEqual(Option.some("climb"));
    expect(document.querySelector('[data-testid="block-branch"]')).not.toBeNull();
    release();

    await expect.poll(() => document.querySelector('[data-testid="block-branch"]')).toBeNull();
    await expect.element(page.getByTestId("exit-start-next")).toBeInTheDocument();
    expect(document.getElementById("wire-branch-next")).toBeNull();

    await userEvent.click(page.getByTestId("pipeline-discard"));
    await expect.poll(() => commands.draftPipeline(PROJECT)).toBeNull();
  });

  it("shows the server's reason and redraws its drawing when it refuses an edit", async () => {
    mountProject();
    await dragNextExitOver("branch", "start");

    // The page keeps its frame while a drag is held. The operator's draft loses
    // branch meanwhile, so the drop names a block the server no longer has.
    await commands.removeDraftBlock(PROJECT, "branch");
    releaseOver("start");

    await expect.poll(() => editRequests().length).toBe(1);
    await expect
      .poll(() => document.querySelector('[data-testid="pipeline-toolbar-message"]')?.textContent)
      .toBe("Edit not saved: branch cannot lead to start: one of them is not in the pipeline");
    // The server's drawing has no branch, so the page drops its own frame for the server's.
    await expect.poll(() => document.querySelector('[data-testid="block-branch"]')).toBeNull();
    expect(document.getElementById("wire-branch-next")).toBeNull();
    await expect.element(page.getByTestId("drag-preview")).not.toBeInTheDocument();
    expect(nextOf(await commands.draftPipeline(PROJECT), "start")).toEqual(Option.some("author"));

    await userEvent.click(page.getByTestId("pipeline-discard"));
    await expect.poll(() => commands.draftPipeline(PROJECT)).toBeNull();
  });

  it("draws a queue exit with a handle, and rejoins it onto a block", async () => {
    mountProject();

    // author's done exit leads to review-gate; returning it to the queue is a valid rejoin.
    await dragHandleOver("exit-author-exit-done", "queue");
    releaseOver("queue");

    await expect.poll(() => editRequests().length).toBe(1);
    expect(editRequests()[0]?.payload).toEqual({
      project: PROJECT,
      change: { _tag: "Rejoin", wire: { from: "author", port: "exit:done" }, to: "queue" },
      flow: "across",
    });
    await expect
      .poll(async () => exitTarget(await commands.draftPipeline(PROJECT), "author", "done"))
      .toEqual(Option.some("queue"));

    // The stream's drawing keeps the queue exit: its handle is on the page and its wire is drawn.
    await expect.element(page.getByTestId("exit-author-exit-done")).toBeInTheDocument();
    expect(document.getElementById("wire-author-exit-done")).not.toBeNull();

    await dragHandleOver("exit-author-exit-done", "review-gate");
    releaseOver("review-gate");

    await expect.poll(() => editRequests().length).toBe(2);
    expect(editRequests()[1]?.payload).toEqual({
      project: PROJECT,
      change: { _tag: "Rejoin", wire: { from: "author", port: "exit:done" }, to: "review-gate" },
      flow: "across",
    });
    await expect
      .poll(async () => exitTarget(await commands.draftPipeline(PROJECT), "author", "done"))
      .toEqual(Option.some("review-gate"));
  });

  it("shows an amber one-problem preview for a rejoin that skips review, and drops one PipelineEdit", async () => {
    mountProject();

    await dragNextExitOver("branch", "land-gate");

    const preview = page.getByTestId("drag-preview");
    await expect.element(preview).toHaveAttribute("data-tone", "amber");
    await expect.element(preview).toHaveAttribute("data-problems", "1");
    // The tone is an SVG attribute; a CSS rule on .wire would override it.
    await expect.poll(() => getComputedStyle(wireOf("branch")).stroke).toBe("rgb(154, 103, 0)");
    expect(getComputedStyle(wireOf("branch")).strokeWidth).toBe("3px");

    releaseOver("land-gate");

    await expect.poll(() => editRequests().length).toBe(1);
    expect(editRequests()[0]?.payload).toEqual({
      project: PROJECT,
      change: { _tag: "Rejoin", wire: { from: "branch", port: "next" }, to: "land-gate" },
      flow: "across",
    });
    // The server wrote the change to the draft.
    await expect
      .poll(async () => nextOf(await commands.draftPipeline(PROJECT), "branch"))
      .toEqual(Option.some("land-gate"));
    expect(editRequests()).toHaveLength(1);

    await expect.element(page.getByTestId("pipeline-discard")).toBeInTheDocument();
    await userEvent.click(page.getByTestId("pipeline-discard"));
    await expect
      .element(page.getByTestId("pipeline-toolbar-message"))
      .toHaveTextContent("Discarded.");
    await expect.poll(() => commands.draftPipeline(PROJECT)).toBeNull();
  });

  it("shows a green preview when the candidate passes the check, and drops nothing for the unchanged target", async () => {
    mountProject();

    // branch.next already leads to retry, the one target the checkout pipeline can take.
    await dragNextExitOver("branch", "retry");

    const preview = page.getByTestId("drag-preview");
    await expect.element(preview).toHaveAttribute("data-tone", "green");
    await expect.element(preview).toHaveAttribute("data-problems", "0");
    await expect.poll(() => getComputedStyle(wireOf("branch")).stroke).toBe("rgb(26, 127, 55)");
    expect(getComputedStyle(wireOf("branch")).strokeWidth).toBe("3px");

    releaseOver("retry");

    await expect.element(page.getByTestId("drag-preview")).not.toBeInTheDocument();
    expect(editRequests()).toEqual([]);
  });

  it("sends one PipelineEdit for a valid rejoin, and Save writes it to the pipelines file", async () => {
    mountProject();

    // start.next leads to author; climb is also a valid target, so this drop passes the check.
    await dragNextExitOver("start", "climb");
    await expect.element(page.getByTestId("drag-preview")).toHaveAttribute("data-tone", "green");

    releaseOver("climb");

    await expect.poll(() => editRequests().length).toBe(1);
    expect(editRequests()[0]?.payload).toEqual({
      project: PROJECT,
      change: { _tag: "Rejoin", wire: { from: "start", port: "next" }, to: "climb" },
      flow: "across",
    });
    await expect
      .poll(async () => nextOf(await commands.draftPipeline(PROJECT), "start"))
      .toEqual(Option.some("climb"));

    await expect.element(page.getByTestId("pipeline-save")).toBeEnabled();
    await userEvent.click(page.getByTestId("pipeline-save"));
    await expect.element(page.getByTestId("pipeline-toolbar-message")).toHaveTextContent("Saved.");
    await expect
      .poll(async () => nextOf(await commands.savedPipeline(PROJECT), "start"))
      .toEqual(Option.some("climb"));
    await expect.poll(() => commands.draftPipeline(PROJECT)).toBeNull();
    expect(editRequests()).toHaveLength(1);
  });
});

describe("pipeline editor queue", () => {
  it("discards after the edits already dropped, so no waiting edit recreates the draft", async () => {
    mountProject();
    // The first drop is in flight, with the server's answer held.
    await dragNextExitOver("start", "climb");
    hold();
    releaseOver("climb");
    await expect.poll(() => editRequests().length).toBe(1);
    await expect
      .poll(async () => nextOf(await commands.draftPipeline(PROJECT), "start"))
      .toEqual(Option.some("climb"));

    // The second drop waits behind the first answer, so the page sends nothing.
    await dragNextExitOver("branch", "start");
    releaseOver("start");
    expect(editRequests()).toHaveLength(1);

    // Discard takes its place behind both edits instead of jumping the queue.
    await userEvent.click(page.getByTestId("pipeline-discard"));
    expect(requestTags()).not.toContain("PipelineDiscard");

    releaseHeld();
    await expect.poll(() => editRequests().length).toBe(2);
    // The second edit's answer is still held, so the discard must still wait.
    expect(requestTags()).not.toContain("PipelineDiscard");

    release();

    await expect.poll(() => commands.draftPipeline(PROJECT)).toBeNull();
    await expect
      .element(page.getByTestId("pipeline-toolbar-message"))
      .toHaveTextContent("Discarded.");
    // The page draws the pipeline the project runs: no draft came back after the discard.
    await expect
      .element(page.getByTestId("pipeline-toolbar").getByText("No draft open"))
      .toBeInTheDocument();
  });

  it("saves after the edits already dropped, so the saved pipeline holds both", async () => {
    mountProject();
    await dragNextExitOver("start", "climb");
    hold();
    releaseOver("climb");
    await expect.poll(() => editRequests().length).toBe(1);
    await expect
      .poll(async () => nextOf(await commands.draftPipeline(PROJECT), "start"))
      .toEqual(Option.some("climb"));

    await dragNextExitOver("branch", "start");
    releaseOver("start");
    expect(editRequests()).toHaveLength(1);

    await userEvent.click(page.getByTestId("pipeline-save"));
    expect(requestTags()).not.toContain("PipelineSave");

    releaseHeld();
    await expect.poll(() => editRequests().length).toBe(2);
    // The second edit's answer is still held, so the save must still wait.
    expect(requestTags()).not.toContain("PipelineSave");

    release();

    await expect.element(page.getByTestId("pipeline-toolbar-message")).toHaveTextContent("Saved.");
    await expect
      .poll(async () => nextOf(await commands.savedPipeline(PROJECT), "start"))
      .toEqual(Option.some("climb"));
    expect(nextOf(await commands.savedPipeline(PROJECT), "branch")).toEqual(Option.some("start"));
    await expect.poll(() => commands.draftPipeline(PROJECT)).toBeNull();
    await expect
      .element(page.getByTestId("pipeline-toolbar").getByText("No draft open"))
      .toBeInTheDocument();
  });

  it("still discards when an earlier edit is refused", async () => {
    mountProject();
    // The page still draws branch, but another writer has removed it, so the
    // drop is refused once the answers are let through.
    await dragNextExitOver("branch", "start");
    hold();
    await commands.removeDraftBlock(PROJECT, "branch");
    releaseOver("start");
    await expect.poll(() => editRequests().length).toBe(1);

    await userEvent.click(page.getByTestId("pipeline-discard"));
    expect(requestTags()).not.toContain("PipelineDiscard");

    release();

    // A refused edit drops the drops drawn over it, never the discard.
    await expect.poll(() => commands.draftPipeline(PROJECT)).toBeNull();
    await expect
      .element(page.getByTestId("pipeline-toolbar-message"))
      .toHaveTextContent("Discarded.");
  });

  it("sends a queued save after the editor leaves the page", async () => {
    mountProject();
    await dragNextExitOver("start", "climb");
    hold();
    releaseOver("climb");
    await expect.poll(() => editRequests().length).toBe(1);
    await expect
      .poll(async () => nextOf(await commands.draftPipeline(PROJECT), "start"))
      .toEqual(Option.some("climb"));

    await userEvent.click(page.getByTestId("pipeline-save"));
    expect(requestTags()).not.toContain("PipelineSave");

    await userEvent.click(page.getByTestId("graph-link"));
    await expect.element(page.getByTestId("graph-page-amux")).toBeInTheDocument();

    release();

    await expect
      .poll(async () => nextOf(await commands.savedPipeline(PROJECT), "start"))
      .toEqual(Option.some("climb"));
    await expect.poll(() => commands.draftPipeline(PROJECT)).toBeNull();
  });

  it("sends a queued discard after the editor leaves the page", async () => {
    mountProject();
    await dragNextExitOver("start", "climb");
    hold();
    releaseOver("climb");
    await expect.poll(() => editRequests().length).toBe(1);
    await expect
      .poll(async () => nextOf(await commands.draftPipeline(PROJECT), "start"))
      .toEqual(Option.some("climb"));

    await userEvent.click(page.getByTestId("pipeline-discard"));
    expect(requestTags()).not.toContain("PipelineDiscard");

    await userEvent.click(page.getByTestId("graph-link"));
    await expect.element(page.getByTestId("graph-page-amux")).toBeInTheDocument();

    // Remount before the held answer arrives; the durable queue still owns it.
    await userEvent.click(page.getByRole("link", { name: "← amux", exact: true }));
    await expect.element(page.getByTestId("project-page-amux")).toBeInTheDocument();

    release();

    await expect.poll(() => commands.draftPipeline(PROJECT)).toBeNull();
    await expect
      .element(page.getByTestId("pipeline-toolbar").getByText("No draft open"))
      .toBeInTheDocument();
  });

  it("draws a remounted editor from the queue's last answer, so a later edit hits the route it shows", async () => {
    mountProject();
    await selectBlock("retry");
    await userEvent.fill(page.getByTestId("inspector-route-when"), "size>=3");
    await userEvent.click(page.getByTestId("inspector-route-add"));
    await expect
      .poll(async () => routeWhens(await commands.draftPipeline(PROJECT)))
      .toEqual(["failed", "attempts>=1", "size>=3"]);

    hold();
    await userEvent.click(page.getByTestId("inspector-route-remove-0"));
    await expect
      .poll(async () => routeWhens(await commands.draftPipeline(PROJECT)))
      .toEqual(["attempts>=1", "size>=3"]);

    await userEvent.click(page.getByTestId("graph-link"));
    await expect.element(page.getByTestId("graph-page-amux")).toBeInTheDocument();
    await userEvent.click(page.getByRole("link", { name: "← amux", exact: true }));
    // Stream frames reach the new editor, which already show the removal; the
    // edit's own answer stays held.
    await expect
      .poll(() => {
        sockets.forEach((socket) =>
          socket.deliverMatching((data) => !data.includes('"_tag":"Exit"')),
        );
        return document.querySelector('[data-testid="select-retry"]') !== null;
      })
      .toBe(true);
    await selectBlock("retry");
    await expect.element(page.getByTestId("inspector-route-remove-1")).toBeInTheDocument();
    await expect.element(page.getByTestId("inspector-route-remove-2")).not.toBeInTheDocument();

    // Index 1 is size>=3 in the drawing the server holds.
    await userEvent.click(page.getByTestId("inspector-route-remove-1"));
    release();

    await expect
      .poll(async () => routeWhens(await commands.draftPipeline(PROJECT)))
      .toEqual(["attempts>=1"]);
  });

  it("draws nothing from an earlier visit when it mounts on an idle queue", async () => {
    mountProject();
    await selectBlock("retry");
    await userEvent.fill(page.getByTestId("inspector-route-when"), "size>=3");
    await userEvent.click(page.getByTestId("inspector-route-add"));
    await expect
      .poll(async () => routeWhens(await commands.draftPipeline(PROJECT)))
      .toEqual(["failed", "attempts>=1", "size>=3"]);
    await expect.element(page.getByTestId("pipeline-toolbar-message")).not.toBeInTheDocument();
    await expect.element(page.getByTestId("pipeline-save")).toBeEnabled();

    await userEvent.click(page.getByTestId("graph-link"));
    await expect.element(page.getByTestId("graph-page-amux")).toBeInTheDocument();
    hold();
    await commands.resetPipelines();
    await userEvent.click(page.getByRole("link", { name: "← amux", exact: true }));

    // The draft this page drew last time is gone; until the server answers,
    // the editor draws nothing an edit could act on.
    await expect.element(page.getByTestId("pipeline-loading")).toBeInTheDocument();
    expect(document.querySelector('[data-testid="select-retry"]')).toBeNull();

    release();
    await expect
      .element(page.getByTestId("pipeline-toolbar").getByText("No draft open"))
      .toBeInTheDocument();
  });

  it("accepts no drop while a discard waits in the queue", async () => {
    mountProject();
    // A draft-only gate whose place the server has not answered yet.
    await userEvent.selectOptions(page.getByTestId("palette-kind"), "gate");
    await userEvent.fill(page.getByTestId("palette-id"), "extra-gate");
    hold();
    await userEvent.click(page.getByTestId("palette-place"));
    await expect.poll(() => editRequests().length).toBe(1);
    await expect.element(page.getByTestId("block-extra-gate")).toBeInTheDocument();

    await userEvent.click(page.getByTestId("pipeline-discard"));
    expect(requestTags()).not.toContain("PipelineDiscard");

    // The gate is drawn from the waiting place, but the pending discard has
    // claimed the drawing: the rejoin is not offered and no request goes out.
    await userEvent.pointer([
      { keys: "[MouseLeft>]", target: page.getByTestId("exit-start-next") },
      { target: page.getByTestId("block-extra-gate") },
    ]);
    await expect.element(page.getByTestId("drag-preview")).not.toBeInTheDocument();
    expect(wireOf("start").getAttribute("stroke")).toBe(WIRE_DEFAULT);
    releaseOver("extra-gate");
    await expect.element(page.getByTestId("drag-preview")).not.toBeInTheDocument();

    release();

    await expect.poll(() => commands.draftPipeline(PROJECT)).toBeNull();
    expect(editRequests()).toHaveLength(1);
  });

  it("draws a discard another writer made while the queue is idle", async () => {
    mountProject();
    await dragNextExitOver("start", "climb");
    releaseOver("climb");
    await expect
      .poll(async () => nextOf(await commands.draftPipeline(PROJECT), "start"))
      .toEqual(Option.some("climb"));
    await expect
      .element(page.getByTestId("pipeline-toolbar").getByText("No draft open"))
      .not.toBeInTheDocument();

    // The pipelines and drafts return to the checkout's own, as an operator's CLI discard would.
    await commands.resetPipelines();

    await expect
      .element(page.getByTestId("pipeline-toolbar").getByText("No draft open"))
      .toBeInTheDocument();
  });

  it("reads an external discard made before the last edit answer arrives", async () => {
    mountProject();
    await dragNextExitOver("start", "climb");
    hold();
    releaseOver("climb");
    await expect
      .poll(async () => nextOf(await commands.draftPipeline(PROJECT), "start"))
      .toEqual(Option.some("climb"));

    await commands.resetPipelines();
    // Deliver the edit answer, but leave all earlier stream frames held. The
    // fresh subscription must read the external discard without seeing a frame
    // that matches the edit answer first.
    const [id] = editRequestIds(PROJECT);
    holding = false;
    sockets.forEach((socket) =>
      socket.deliverMatching((data) =>
        Option.exists(answerOf(data), (answer) => String(answer.requestId) === id),
      ),
    );
    await expect
      .element(page.getByTestId("pipeline-toolbar").getByText("No draft open"))
      .toBeInTheDocument();

    // Late frames from the previous subscription cannot reopen the draft.
    release();
    await expect
      .element(page.getByTestId("pipeline-toolbar").getByText("No draft open"))
      .toBeInTheDocument();
  });

  it("disables the palette while a discard waits, so a placed block is not lost", async () => {
    mountProject();
    await userEvent.selectOptions(page.getByTestId("palette-kind"), "gate");
    await userEvent.fill(page.getByTestId("palette-id"), "extra-gate");
    hold();
    await userEvent.click(page.getByTestId("palette-place"));
    await expect.poll(() => editRequests().length).toBe(1);

    await userEvent.click(page.getByTestId("pipeline-discard"));

    await expect.element(page.getByTestId("palette-place")).toBeDisabled();
    await expect.element(page.getByTestId("palette-id")).toBeDisabled();
    release();
    await expect.poll(() => commands.draftPipeline(PROJECT)).toBeNull();
  });

  it("answers each project's request with its own reply", async () => {
    mountProject();
    await dragNextExitOver("start", "climb");
    hold();
    releaseOver("climb");
    await expect.poll(() => editRequestIds(PROJECT).length).toBe(1);
    await userEvent.click(page.getByTestId("pipeline-save"));

    // Another project's editor sends its own edit while amux's answer is held.
    await userEvent.click(page.getByText("← dashboard"));
    await userEvent.click(page.getByRole("link", { name: UNDRAWN, exact: true }));
    // Stream frames reach the new editor; only request answers stay held.
    await expect
      .poll(() => {
        sockets.forEach((socket) =>
          socket.deliverMatching((data) => !data.includes('"_tag":"Exit"')),
        );
        return document.querySelector('[data-testid="palette-standard"]') !== null;
      })
      .toBe(true);
    await userEvent.selectOptions(page.getByTestId("palette-standard"), "worktree");
    await userEvent.click(page.getByTestId("palette-start"));
    await expect.poll(() => editRequestIds(UNDRAWN).length).toBe(1);
    // A second edit waits behind the first, so its send shows the page took
    // the first edit's answer.
    await userEvent.selectOptions(page.getByTestId("palette-kind"), "gate");
    await userEvent.fill(page.getByTestId("palette-id"), "extra-gate");
    await userEvent.click(page.getByTestId("palette-place"));
    expect(editRequestIds(UNDRAWN)).toHaveLength(1);

    // Only the other project's answer arrives. amux's edit is still unanswered,
    // so its Save must wait.
    const [other] = editRequestIds(UNDRAWN);
    await expect
      .poll(() => {
        sockets.forEach((socket) =>
          socket.deliverMatching((data) =>
            Option.exists(answerOf(data), (answer) => String(answer.requestId) === other),
          ),
        );
        return editRequestIds(UNDRAWN).length;
      })
      .toBe(2);
    expect(requestTags()).not.toContain("PipelineSave");

    release();
    await expect
      .poll(async () => nextOf(await commands.savedPipeline(PROJECT), "start"))
      .toEqual(Option.some("climb"));
  });
});

/** The `when` of each route on the checkout pipeline's retry router. */
const routeWhens = (drawing: Drawing | null): ReadonlyArray<string> =>
  drawing?.nodes.flatMap((node) =>
    node.kind === "router" && node.id === "retry" ? node.routes.map((route) => route.when) : [],
  ) ?? [];

/** The stroke of a wire no drag is moving. */
const WIRE_DEFAULT = "#656d76";
/** The stroke of a wire that runs back against the flow. */
const WIRE_BACK = "#8250df";

/** The centre of the element with test id `id`, in client coordinates. */
const centreOfTestId = (id: string) => {
  const box = document.querySelector(`[data-testid="${id}"]`)?.getBoundingClientRect();
  if (box === undefined) throw new Error(`no ${id}`);
  return { clientX: box.left + box.width / 2, clientY: box.top + box.height / 2 };
};

/**
 * Presses the element with test id `from` and moves the pointer to `to`, with
 * raw pointer events: a drag that re-renders on every move can hang
 * userEvent's second step.
 */
const dragTestIdTo = async (from: string, to: string) => {
  await expect.element(page.getByTestId(to)).toBeInTheDocument();
  await dragFromTo(from, centreOfTestId(to));
};

/** The tick a move waits for, because dragology attaches its listener in an effect and varies over frames. */
const tick = (ms = 60) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Presses the element with test id `from` and moves the pointer to `end`, then releases. */
const dragFromTo = async (
  from: string,
  end: { readonly clientX: number; readonly clientY: number },
) => {
  await expect.element(page.getByTestId("pipeline-editor")).toBeInTheDocument();
  await expect.element(page.getByTestId(from)).toBeInTheDocument();
  const element = document.querySelector(`[data-testid="${from}"]`);
  if (element === null) throw new Error(`no ${from}`);
  const start = centreOfTestId(from);
  const mouse = { bubbles: true, cancelable: true, pointerId: 1, pointerType: "mouse" };
  element.dispatchEvent(
    new PointerEvent("pointerdown", {
      ...mouse,
      isPrimary: true,
      button: 0,
      buttons: 1,
      ...start,
    }),
  );
  await tick();
  for (const step of [0.25, 0.5, 0.75, 1]) {
    document.dispatchEvent(
      new PointerEvent("pointermove", {
        ...mouse,
        isPrimary: true,
        buttons: 1,
        clientX: start.clientX + (end.clientX - start.clientX) * step,
        clientY: start.clientY + (end.clientY - start.clientY) * step,
      }),
    );
    await tick();
  }
  // Let the last frame render before the drop.
  await tick(60);
  document.dispatchEvent(
    new PointerEvent("pointerup", {
      ...mouse,
      button: 0,
      buttons: 0,
      ...end,
    }),
  );
};

/** Where the drawing puts the block, read from its transform. */
const transformXY = (id: string): { x: number; y: number } | undefined => {
  const text = document.getElementById(`block-${id}`)?.getAttribute("transform") ?? "";
  const found = /translate\(\s*(-?[\d.]+)[ ,]+(-?[\d.]+)\s*\)/.exec(text);
  return found === null ? undefined : { x: Number(found[1]), y: Number(found[2]) };
};

/** The bottom edge of the lowest block, in client coordinates. */
const lowestBlockBottom = (): number => {
  const bottoms = Array.from(document.querySelectorAll('[data-testid^="select-"]')).map(
    (block) => block.getBoundingClientRect().bottom,
  );
  return Math.max(...bottoms);
};

/** The tray's bounding box, in client coordinates. */
const trayBox = (): DOMRect => {
  const box = document.querySelector('[data-testid="palette-tray"]')?.getBoundingClientRect();
  if (box === undefined) throw new Error("no palette tray");
  return box;
};

describe("pipeline editor free-form drawing", () => {
  it("moves a block where the operator drops it, keeps the others put, and saves the position", async () => {
    mountProject();
    await expect.element(page.getByTestId("select-climb")).toBeInTheDocument();
    await expect.element(page.getByTestId("block-author")).toBeInTheDocument();
    const authorBefore = transformXY("author");

    const target = centreOfTestId("block-author");
    await dragTestIdTo("select-climb", "block-author");

    await expect.poll(() => editRequests().length).toBe(1);
    const change = editRequests()[0]?.payload.change;
    expect(change?._tag).toBe("Move");
    if (change?._tag !== "Move" || change.id !== "climb") throw new Error("not a move of climb");
    expect(change.x).toBeGreaterThanOrEqual(0);
    expect(change.y).toBeGreaterThanOrEqual(0);

    await expect
      .poll(async () => (await commands.draftPipeline(PROJECT))?.positions?.["climb"])
      .toEqual({ x: Math.round(change.x), y: Math.round(change.y) });
    // The block came to where the pointer released it, not to the canvas's corner.
    await expect
      .poll(() => {
        const box = document.querySelector('[data-testid="select-climb"]')?.getBoundingClientRect();
        return box === undefined
          ? Number.POSITIVE_INFINITY
          : Math.hypot(
              box.left + box.width / 2 - target.clientX,
              box.top + box.height / 2 - target.clientY,
            );
      })
      .toBeLessThan(25);
    // A block with no stored position still stands where its belt put it.
    expect(transformXY("author")).toEqual(authorBefore);

    await userEvent.click(page.getByTestId("pipeline-save"));
    await expect.element(page.getByTestId("pipeline-toolbar-message")).toHaveTextContent("Saved.");
    await expect
      .poll(async () => (await commands.savedPipeline(PROJECT))?.positions?.["climb"])
      .toEqual({ x: Math.round(change.x), y: Math.round(change.y) });
    await expect
      .poll(() => transformXY("climb"))
      .toEqual({ x: Math.round(change.x), y: Math.round(change.y) });
  });

  it("places a block dragged in from the palette where it lands", async () => {
    mountProject();
    await expect.element(page.getByTestId("tray-gate")).toBeInTheDocument();

    const target = centreOfTestId("block-author");
    await dragTestIdTo("tray-gate", "block-author");

    await expect.poll(() => editRequests().length).toBe(1);
    const change = editRequests()[0]?.payload.change;
    expect(change?._tag).toBe("Place");
    if (change?._tag !== "Place" || change.at === undefined) throw new Error("not a placed drop");
    expect(change.kind).toBe("gate");
    expect(change.id).not.toBe("");
    await expect
      .poll(async () => {
        const draft = await commands.draftPipeline(PROJECT);
        const node = draft?.nodes.find((one) => one.id === change.id);
        return node === undefined ? null : { kind: node.kind, at: draft?.positions?.[change.id] };
      })
      .toEqual({
        kind: "gate",
        at: { x: Math.round(change.at.x), y: Math.round(change.at.y) },
      });
    await expect
      .poll(() => transformXY(change.id))
      .toEqual({ x: Math.round(change.at.x), y: Math.round(change.at.y) });
    // The new block came to where the pointer released it.
    await expect
      .poll(() => {
        const box = document.querySelector(`[data-testid="select-${change.id}"]`);
        const rect = box?.getBoundingClientRect();
        return rect === undefined
          ? Number.POSITIVE_INFINITY
          : Math.hypot(
              rect.left + rect.width / 2 - target.clientX,
              rect.top + rect.height / 2 - target.clientY,
            );
      })
      .toBeLessThan(25);
    await userEvent.click(page.getByTestId("pipeline-discard"));
    await expect.poll(() => commands.draftPipeline(PROJECT)).toBeNull();
  });

  it("removes a block dragged back to the palette", async () => {
    mountProject();
    await expect.element(page.getByTestId("select-climb")).toBeInTheDocument();

    await dragTestIdTo("select-climb", "palette-tray");

    await expect.poll(() => editRequests().length).toBe(1);
    expect(editRequests()[0]?.payload.change).toEqual({ _tag: "Remove", id: "climb" });
    await expect
      .poll(async () =>
        (await commands.draftPipeline(PROJECT))?.nodes.some((node) => node.id === "climb"),
      )
      .toBe(false);
    await expect.poll(() => document.getElementById("block-climb")).toBeNull();
    await userEvent.click(page.getByTestId("pipeline-discard"));
    await expect.poll(() => commands.draftPipeline(PROJECT)).toBeNull();
  });

  it("moves a block well below the lowest one, rather than reading the open room as the tray", async () => {
    mountProject();
    await expect.element(page.getByTestId("select-climb")).toBeInTheDocument();
    const before = transformXY("climb");
    const at = centreOfTestId("select-climb");

    // 64px below the lowest block is open room, not the tray, so it moves down.
    await dragFromTo("select-climb", { clientX: at.clientX, clientY: lowestBlockBottom() + 64 });

    await expect.poll(() => editRequests().length).toBe(1);
    const change = editRequests()[0]?.payload.change;
    expect(change?._tag).toBe("Move");
    if (change?._tag !== "Move" || change.id !== "climb") throw new Error("not a move of climb");
    expect(change.y).toBeGreaterThan((before?.y ?? 0) + 32);
    await expect
      .poll(async () => (await commands.draftPipeline(PROJECT))?.positions?.["climb"])
      .toEqual({ x: Math.round(change.x), y: Math.round(change.y) });
    await userEvent.click(page.getByTestId("pipeline-discard"));
    await expect.poll(() => commands.draftPipeline(PROJECT)).toBeNull();
  });

  it("places a tray chip well below the lowest block", async () => {
    mountProject();
    await expect.element(page.getByTestId("tray-gate")).toBeInTheDocument();
    const at = centreOfTestId("tray-gate");

    // A chip dragged into the open room below the drawing places there, not back on the tray.
    await dragFromTo("tray-gate", { clientX: at.clientX, clientY: lowestBlockBottom() + 64 });

    await expect.poll(() => editRequests().length).toBe(1);
    const change = editRequests()[0]?.payload.change;
    expect(change?._tag).toBe("Place");
    if (change?._tag !== "Place" || change.at === undefined) throw new Error("not a placed drop");
    expect(change.at.y).toBeGreaterThan(0);
    await expect
      .poll(async () => (await commands.draftPipeline(PROJECT))?.positions?.[change.id])
      .toEqual({ x: Math.round(change.at.x), y: Math.round(change.at.y) });
    await userEvent.click(page.getByTestId("pipeline-discard"));
    await expect.poll(() => commands.draftPipeline(PROJECT)).toBeNull();
  });

  it("releases just above the tray without removing the block", async () => {
    mountProject();
    await expect.element(page.getByTestId("select-climb")).toBeInTheDocument();
    const at = centreOfTestId("select-climb");

    // The gap between the open room and the tray is not the tray: a drop there moves.
    await dragFromTo("select-climb", { clientX: at.clientX, clientY: trayBox().top - 6 });

    await expect.poll(() => editRequests().length).toBe(1);
    expect(editRequests()[0]?.payload.change._tag).toBe("Move");
    await userEvent.click(page.getByTestId("pipeline-discard"));
    await expect.poll(() => commands.draftPipeline(PROJECT)).toBeNull();
  });

  it("drops a tray chip back on the tray without an edit", async () => {
    mountProject();
    await expect.element(page.getByTestId("tray-gate")).toBeInTheDocument();

    // A chip dropped on the tray itself places nothing, so no edit is sent and
    // no draft opens (there is nothing to discard).
    const box = trayBox();
    await dragFromTo("tray-gate", {
      clientX: box.left + box.width / 2,
      clientY: box.bottom - 12,
    });
    await tick(60);
    expect(editRequests()).toEqual([]);
    await expect
      .element(page.getByTestId("pipeline-toolbar").getByText("No draft open"))
      .toBeInTheDocument();
  });

  it("drags a wire from an exit dot to a block on a drawing the operator has positioned", async () => {
    mountProject();
    await expect.element(page.getByTestId("select-climb")).toBeInTheDocument();
    await dragTestIdTo("select-climb", "block-review");
    await expect.poll(() => editRequests().length).toBe(1);
    await expect
      .poll(async () => (await commands.draftPipeline(PROJECT))?.positions?.["climb"])
      .toBeDefined();

    await dragTestIdTo("exit-start-next", "block-climb");
    await expect.poll(() => editRequests().length).toBe(2);
    expect(editRequests()[1]?.payload.change).toEqual({
      _tag: "Rejoin",
      wire: { from: "start", port: "next" },
      to: "climb",
    });
    await expect
      .poll(async () => nextOf(await commands.draftPipeline(PROJECT), "start"))
      .toEqual(Option.some("climb"));
    await userEvent.click(page.getByTestId("pipeline-discard"));
    await expect.poll(() => commands.draftPipeline(PROJECT)).toBeNull();
  });

  it("draws a back wire in a colour of its own", async () => {
    mountProject();
    await expect.element(page.getByTestId("exit-review-exit-returned")).toBeInTheDocument();
    const back = document.getElementById("wire-review-exit-returned");
    if (back === null) throw new Error("no returned wire");
    expect(getComputedStyle(back).stroke).toBe("rgb(130, 80, 223)");
    expect(back.getAttribute("stroke")).toBe(WIRE_BACK);
    expect(getComputedStyle(wireOf("branch")).stroke).toBe("rgb(101, 109, 118)");
  });
});

/** A drawing with each exit's id left out: the page's edits give a new exit a random one. */
const withoutExitIds = (drawing: Drawing | null) =>
  drawing === null
    ? null
    : {
        nodes: drawing.nodes.map((node) =>
          node.kind === "agent" || node.kind === "check"
            ? {
                ...node,
                exits: node.exits.map(({ name, to, fails, empty }) => ({ name, to, fails, empty })),
              }
            : node,
        ),
      };

/** Selects a block by clicking it, and waits for the inspector to show it. */
const selectBlock = async (id: string) => {
  await userEvent.click(page.getByTestId(`select-${id}`));
  await expect.element(page.getByTestId("inspector-block")).toHaveAttribute("data-block", id);
};

/** Makes one change with the page's own controls: the palette, a drag, or the inspector. */
const gesture = async (change: PipelineChange): Promise<void> => {
  switch (change._tag) {
    case "Place":
      await userEvent.selectOptions(page.getByTestId("palette-kind"), change.kind);
      await userEvent.fill(page.getByTestId("palette-id"), change.id);
      await userEvent.click(page.getByTestId("palette-place"));
      return;
    case "Rejoin":
      await dragHandleOver(`exit-${change.wire.from}-${portKey(change.wire.port)}`, change.to);
      releaseOver(change.to);
      return;
    case "Configure": {
      await selectBlock(change.id);
      const { setting } = change;
      if (setting.kind === "gate") {
        await userEvent.selectOptions(page.getByTestId("inspector-step"), setting.step);
      } else if (setting.kind === "agent") {
        await userEvent.selectOptions(page.getByTestId("inspector-role"), setting.role);
        await userEvent.selectOptions(page.getByTestId("inspector-model"), setting.model);
      } else if (setting.kind === "land") {
        await userEvent.selectOptions(page.getByTestId("inspector-how"), setting.how);
        await userEvent.fill(page.getByTestId("inspector-onto"), setting.onto ?? "");
      } else {
        throw new Error(`no gesture sets a ${setting.kind} block`);
      }
      await userEvent.click(page.getByTestId("inspector-set"));
      return;
    }
    case "AddRoute":
      await selectBlock(change.router);
      await userEvent.fill(page.getByTestId("inspector-route-when"), change.when);
      await userEvent.click(page.getByTestId("inspector-route-add"));
      return;
    case "RenameExit":
      await selectBlock(change.id);
      await userEvent.fill(page.getByTestId(`inspector-exit-${change.name}-name`), change.to);
      await userEvent.click(page.getByTestId(`inspector-exit-${change.name}-rename`));
      return;
    case "SetEmpty":
      await selectBlock(change.id);
      await userEvent.selectOptions(
        page.getByTestId(`inspector-exit-${change.name}-empty`),
        change.empty ?? "",
      );
      return;
    case "ChargeExit":
      await selectBlock(change.id);
      await userEvent.selectOptions(
        page.getByTestId(`inspector-exit-${change.name}-fails`),
        change.fails ?? "",
      );
      return;
    default:
      throw new Error(`no gesture for ${change._tag}`);
  }
};

describe("pipeline editor from nothing", () => {
  // Runs before the build below, which saves the undrawn project's pipeline; Discard leaves it undrawn.
  it("starts an undrawn project from a standard pipeline, and hides the control once it has blocks", async () => {
    mountProject(UNDRAWN);
    await expect.element(page.getByTestId("palette-start")).toBeInTheDocument();
    await userEvent.selectOptions(page.getByTestId("palette-standard"), "worktree");
    await userEvent.click(page.getByTestId("palette-start"));

    await expect
      .poll(() => editRequests().map((request) => request.payload.change))
      .toEqual([{ _tag: "StartFrom", standard: "worktree" }]);
    await expect
      .poll(async () => withoutExitIds(await commands.draftPipeline(UNDRAWN)), { timeout: 15_000 })
      .toEqual(withoutExitIds(STANDARD_PIPELINES.worktree));
    await expect.element(page.getByTestId("palette-start")).not.toBeInTheDocument();

    await userEvent.click(page.getByTestId("pipeline-discard"));
    await expect.poll(() => commands.draftPipeline(UNDRAWN)).toBeNull();
  }, 180_000);

  it("builds the standard checkout pipeline on an undrawn project with the palette, drags and the inspector, and saves it", async () => {
    mountProject(UNDRAWN);
    await expect.element(page.getByTestId("pipeline-palette")).toBeInTheDocument();
    expect(await commands.savedPipeline(UNDRAWN)).toBeNull();

    for (const [index, change] of CHECKOUT_BUILD.entries()) {
      await gesture(change);
      await expect.poll(() => editRequests().length).toBe(index + 1);
    }
    expect(editRequests().map((request) => request.payload.change)).toEqual(CHECKOUT_BUILD);

    await expect
      .poll(async () => withoutExitIds(await commands.draftPipeline(UNDRAWN)), { timeout: 15_000 })
      .toEqual(withoutExitIds(STANDARD_PIPELINES.checkout));
    await expect.element(page.getByTestId("pipeline-problems")).toHaveTextContent("No problems");
    await userEvent.click(page.getByTestId("pipeline-save"));
    await expect.element(page.getByTestId("pipeline-toolbar-message")).toHaveTextContent("Saved.");
    expect(withoutExitIds(await commands.savedPipeline(UNDRAWN))).toEqual(
      withoutExitIds(STANDARD_PIPELINES.checkout),
    );
  }, 180_000);
});

describe("pipeline inspector", () => {
  it("sends one SetEmpty when an exit's empty-branch choice changes", async () => {
    mountProject();
    await selectBlock("author");
    await userEvent.selectOptions(page.getByTestId("inspector-exit-already-done-empty"), "");

    await expect.poll(() => editRequests().length).toBe(1);
    expect(editRequests()[0]?.payload.change).toEqual({
      _tag: "SetEmpty",
      id: "author",
      name: "already-done",
      empty: undefined,
    });
    await expect
      .poll(async () => {
        const author = (await commands.draftPipeline(PROJECT))?.nodes.find(
          (node) => node.id === "author",
        );
        return author?.kind === "agent"
          ? author.exits.find((exit) => exit.name === "already-done")?.empty
          : "no author";
      })
      .toBeUndefined();

    await userEvent.click(page.getByTestId("pipeline-discard"));
    await expect.poll(() => commands.draftPipeline(PROJECT)).toBeNull();
  });
});
