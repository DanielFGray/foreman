/**
 * The classifier decides, for every `user` record of every CLI, whether it is
 * the person, a coordinator, a compaction, or the CLI's own furniture. These
 * fixtures are the shapes measured in real transcripts, so a change to the tags
 * that a CLI writes shows up here as a failure rather than as noise in a digest.
 */
import { describe, expect, test } from "bun:test";
import { classifyUser, isAsk, isBrief } from "./speech";

describe("harness furniture is not a message", () => {
  test("claude: a background-task notification is dropped whole", () => {
    const record = [
      "<task-notification>",
      "<task-id>bzkj5abo3</task-id>",
      "<status>completed</status>",
      "<summary>Background command finished</summary>",
      "</task-notification>",
    ].join("\n");
    expect(classifyUser("claude", record)).toBeNull();
  });

  test("claude: the interrupt marker and a command echo are dropped", () => {
    expect(classifyUser("claude", "[Request interrupted by user]")).toBeNull();
    expect(classifyUser("claude", "[Request interrupted by user for tool use]")).toBeNull();
    expect(
      classifyUser(
        "claude",
        "<command-name>/compact</command-name>\n<command-message>compact</command-message>",
      ),
    ).toBeNull();
  });

  test("claude: a record the CLI marks as its own is dropped, even when it reads as prose", () => {
    // A skill replay is the skill's SKILL.md, so its body reads like a request.
    const replay =
      "Base directory for this skill: /home/dan/.claude/skills/go-forth\n\nPlease do everything you think is advisable.";
    expect(classifyUser("claude", replay, { meta: true })).toBeNull();
    expect(
      classifyUser(
        "claude",
        "<local-command-caveat>Caveat: the messages below were generated</local-command-caveat>",
        { meta: true },
      ),
    ).toBeNull();
  });

  test("claude: a command's stderr echo is dropped as a command's stdout is", () => {
    expect(classifyUser("claude", "<bash-stderr></bash-stderr>")).toBeNull();
  });

  test("codex: a subagent or plugin notice is dropped", () => {
    expect(
      classifyUser(
        "codex",
        '<subagent_notification>\n{"agent_path":"019f"}\n</subagent_notification>',
      ),
    ).toBeNull();
    expect(
      classifyUser(
        "codex",
        "<recommended_plugins>\nHere is a list of plugins\n</recommended_plugins>",
      ),
    ).toBeNull();
  });

  test("cursor: the subagent and dynamic-tool blocks are dropped", () => {
    const record = [
      "<available_subagent_models>",
      "If the user explicitly asks for the model of a subagent, use only these slugs.",
      "</available_subagent_models>",
      "<dynamic_tools>",
      "Call tools through CallDynamicTool.",
      "</dynamic_tools>",
    ].join("\n");
    expect(classifyUser("cursor", record)).toBeNull();
  });

  test("cursor: the notice that a subagent finished is dropped", () => {
    const record =
      "<timestamp>Tuesday, Oct 20, 2026, 5:09 PM (UTC-5)</timestamp>\n<user_query>The beginning of the above subagent result is already visible to the user. Perform any follow-up actions.</user_query>";
    expect(classifyUser("cursor", record)).toBeNull();
  });

  test("claude: the words typed after a slash command are the person's turn", () => {
    const record =
      "<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>haiku</command-args>";
    expect(classifyUser("claude", record)).toEqual({ kind: "human", text: "haiku" });
  });

  test("claude: a reminder prepended to a real message keeps the message", () => {
    const record =
      "<system-reminder>Todo list is stale.</system-reminder>\ncan you review the diff";
    expect(classifyUser("claude", record)).toEqual({
      kind: "human",
      text: "can you review the diff",
    });
  });

  test("codex: a replayed skill, shell command or aborted turn is dropped", () => {
    expect(classifyUser("codex", "<skill>\n<name>pick-up</name>\n...\n</skill>")).toBeNull();
    expect(
      classifyUser(
        "codex",
        "<user_shell_command>\n<command>\n\\ls\n</command>\n</user_shell_command>",
      ),
    ).toBeNull();
    expect(classifyUser("codex", "<turn_aborted> The user interrupted the turn")).toBeNull();
    expect(classifyUser("codex", "# AGENTS.md instructions for /home/dan\n...")).toBeNull();
    expect(
      classifyUser("codex", '[22] tool exec call: text(await tools.exec_command({cmd:"ls"}))'),
    ).toBeNull();
  });

  test("cursor: the context block on its own is dropped", () => {
    const record = [
      "<user_info>",
      "Operating System: linux",
      "Shell: zsh",
      "</user_info>",
      "<timestamp>Friday, Sep 18, 2026, 3:14 PM (UTC-5)</timestamp>",
    ].join("\n");
    expect(classifyUser("cursor", record)).toBeNull();
  });
});

describe("a wrapper holds the person's words", () => {
  test("cursor: the message inside <user_query> is the turn", () => {
    const record = [
      "<timestamp>Saturday, Oct 3, 2026, 8:24 AM (UTC-5)</timestamp>",
      "<user_query>",
      "do a critical review of the working changes",
      "</user_query>",
    ].join("\n");
    expect(classifyUser("cursor", record)).toEqual({
      kind: "human",
      text: "do a critical review of the working changes",
    });
  });

  test("cursor: a context block beside a query does not swallow the query", () => {
    const record = [
      "<user_info>",
      "Workspace: /home/dan/build/quill",
      "</user_info>",
      "<timestamp>Friday, Sep 18, 2026 (UTC-5)</timestamp>",
      "<user_query>why did the gate fail</user_query>",
    ].join("\n");
    expect(classifyUser("cursor", record)?.text).toBe("why did the gate fail");
  });

  test("claude: a message typed while the agent worked is kept, without its prefix", () => {
    const record =
      "The user sent a new message while you were working:\nexplore again with the latest git pull";
    expect(classifyUser("claude", record, { meta: true })).toEqual({
      kind: "human",
      text: "explore again with the latest git pull",
    });
  });

  test("claude: another session's message is kept as a brief", () => {
    const record = '<agent-message from="a6d9ffac2cfe05bee">\nexplore the parser\n</agent-message>';
    const message = `Another Claude session sent a message:\n${record}`;
    expect(classifyUser("claude", message, { meta: true })?.kind).toBe("brief");
  });

  test("cursor: a closing prompt to the agent, written about 'the user', is a brief", () => {
    // The person does not call themselves "the user"; this prompt is written for the agent.
    const record =
      "<timestamp>Monday, Oct 20, 2026, 5:09 PM (UTC-5)</timestamp>\n<user_query>Briefly inform the user about the task result.</user_query>";
    expect(classifyUser("cursor", record)).toEqual({
      kind: "brief",
      text: "Briefly inform the user about the task result.",
    });
  });

  test("codex: the answer to a question is the person speaking", () => {
    const record = [
      "<send_user_message_question_reply>",
      '[{"answer":"Full proposed API (Recommended)","question":"Should the tests define it?"}]',
      "</send_user_message_question_reply>",
    ].join("\n");
    expect(classifyUser("codex", record)).toEqual({
      kind: "human",
      text: "Full proposed API (Recommended)",
    });
  });

  test("a compaction replayed as a message is a summary, not a person", () => {
    const record =
      "This session is being continued from a previous conversation that ran out of context. The summary covers the earlier portion.";
    expect(classifyUser("claude", record)?.kind).toBe("summary");
  });
});

describe("a coordinator's brief", () => {
  test("the launch template reads as a brief", () => {
    const prompt =
      "Read ~/.agents/skills/shared-tree/SKILL.md for how work runs in this checkout. Then run `prog show ts-18b975`: its description is your task. Execute it in order, then report with `prog log ts-18b975`.";
    expect(classifyUser("codex", prompt)?.kind).toBe("brief");
  });

  test("a brief that names the tasks command reads as a brief", () => {
    expect(isBrief("Then run `tasks show ts-18b975`: its description is your task.")).toBe(true);
  });

  test("the correction template reads as a brief", () => {
    expect(isBrief("Execute correction round 1 in `prog show ts-5fbdb5`.")).toBe(true);
    expect(isBrief("Read CORRECTION ROUND 1 in `prog show ts-22df34` and do it.")).toBe(true);
  });

  test("the review vocabulary reads as a brief", () => {
    expect(isBrief("Coordinator review: prog show ts-55844e, then do it.")).toBe(true);
    expect(isBrief("Execute ts-a94dbf now: `prog show ts-a94dbf`, read the newest log.")).toBe(
      true,
    );
    expect(isBrief('<hc from="t44 rev-ffi3p2">review done</hc>')).toBe(true);
  });

  test("a person naming a tool or a skill path is not a brief", () => {
    // These are the false positives the rule was measured against.
    expect(isBrief("that seems like a good rule for ~/.agents/skills/herd/SKILL.md")).toBe(false);
    expect(isBrief("btw prog uses an sqlite db and sometimes calls lock it")).toBe(false);
    expect(isBrief("can you $pick-up from `opencode -s ses_ee8f49de8ffeiNydgXL0ukkzI4`")).toBe(
      false,
    );
    expect(isBrief("do a critical review of working changes")).toBe(false);
  });

  test("a brief and a request are both asks", () => {
    expect(isAsk({ kind: "brief", text: "x" })).toBe(true);
    expect(isAsk({ kind: "human", text: "x" })).toBe(true);
    expect(isAsk({ kind: "assistant", text: "x" })).toBe(false);
  });
});
