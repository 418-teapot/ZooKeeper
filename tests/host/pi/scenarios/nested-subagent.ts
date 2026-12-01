import type { CheckInput } from "../harness/checks.js";
import {
  MARKERS,
  NEST_LEVEL2_TAG,
  NESTED_CHILD_REPLY,
} from "../harness/constants.js";
import {
  type ScenarioDefinition,
  SUBAGENT_TIMEOUT_MS,
  type TraceRecord,
} from "../harness/scenario-runtime.js";

const SPIDER_PROMPT_TAG = "E2E-CHILD spider";

const BEAVER_DENIES = ["fetch"] as const;

const SPIDER_DENIES = ["edit", "bash", "subagent"] as const;

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

function mentions(record: TraceRecord, tag: string): boolean {
  return (
    JSON.stringify(record.view ?? []).includes(tag) ||
    (typeof record.prompt === "string" && record.prompt.includes(tag))
  );
}

function requestsCarrying(trace: TraceRecord[], tag: string): TraceRecord[] {
  return trace.filter(
    (record) => record.event === "provider_call" && mentions(record, tag),
  );
}

function directoryCarrying(
  trace: TraceRecord[],
  tag: string,
): TraceRecord | undefined {
  return trace.find(
    (record) =>
      record.event === "before_agent_start" &&
      record.child === true &&
      mentions(record, tag),
  );
}

function requestFaceCheck(input: {
  id: string;
  title: string;
  requests: TraceRecord[];
  accepts: (declared: string[]) => boolean;
}): CheckInput {
  const faces = input.requests.map((record) => strings(record.tools));
  const distinct = faces.filter(
    (face, index) =>
      faces.findIndex((other) => other.join(",") === face.join(",")) === index,
  );
  return {
    id: input.id,
    title: input.title,
    status: faces.length > 0 && faces.every((face) => input.accepts(face)),
    detail: `requests=${faces.length} faces=${JSON.stringify(distinct)}`,
    evidence: "trace.jsonl",
  };
}

export const nestedSubagent: ScenarioDefinition = {
  id: "nested-subagent",
  title: "两级 SDK 嵌套委派按各自 config 权限裁剪活动工具",
  risk: "子会话沿用宿主默认工具集或把上一层的禁用项传给下一层，注册目录与活动集混为一谈",
  async run(ctx) {
    await ctx.pi.state();
    const step = await ctx.pi.prompt(MARKERS.nested, SUBAGENT_TIMEOUT_MS);
    const trace = ctx.pi.trace();

    const subagentResults = trace.filter(
      (record) => record.event === "tool_result" && record.tool === "subagent",
    );
    ctx.checks.add({
      id: "both_levels_returned",
      title: "两级 subagent 调用都成功返回",
      status:
        subagentResults.length === 2 &&
        subagentResults.every((result) => result.isError !== true),
      detail: `results=${subagentResults.length} errors=${subagentResults.filter((result) => result.isError === true).length}`,
      evidence: "trace.jsonl",
    });

    const finalText = step.assistantTexts[step.assistantTexts.length - 1] ?? "";
    ctx.checks.add({
      id: "parent_final_text",
      title: "主会话最终文本携带第二层子会话的回复",
      status: finalText.includes(NESTED_CHILD_REPLY),
      detail: `text=${JSON.stringify(finalText).slice(0, 240)}`,
      evidence: "rpc.jsonl",
    });

    const delegated = trace
      .filter(
        (record) => record.event === "tool_call" && record.tool === "subagent",
      )
      .map((record) => (typeof record.agent === "string" ? record.agent : ""));
    ctx.checks.add({
      id: "delegation_chain",
      title: "委派链是主会话 → beaver → spider",
      status: delegated.includes("beaver") && delegated.includes("spider"),
      detail: `agents=${JSON.stringify(delegated)}`,
      evidence: "trace.jsonl",
    });

    ctx.checks.add(
      requestFaceCheck({
        id: "main_request_face",
        title: "主会话的每个模型请求都声明了 fetch 与 subagent",
        requests: requestsCarrying(trace, MARKERS.nested),
        accepts: (declared) =>
          declared.includes("fetch") && declared.includes("subagent"),
      }),
    );
    ctx.checks.add(
      requestFaceCheck({
        id: "beaver_request_face",
        title:
          "beaver 的每个模型请求都未声明自身 deny 的 fetch，仍声明 subagent",
        requests: requestsCarrying(trace, NEST_LEVEL2_TAG),
        accepts: (declared) =>
          BEAVER_DENIES.every((tool) => !declared.includes(tool)) &&
          declared.includes("subagent"),
      }),
    );
    ctx.checks.add(
      requestFaceCheck({
        id: "spider_request_face",
        title: "spider 的每个模型请求都声明了 fetch，且不含自身 deny 的工具",
        requests: requestsCarrying(trace, SPIDER_PROMPT_TAG),
        accepts: (declared) =>
          declared.includes("fetch") &&
          SPIDER_DENIES.every((tool) => !declared.includes(tool)),
      }),
    );

    const beaverRegistered = strings(
      directoryCarrying(trace, NEST_LEVEL2_TAG)?.toolNames,
    );
    ctx.checks.add({
      id: "beaver_registered_directory",
      title: "beaver 子会话的注册目录仍含自身 deny 的 fetch",
      status: BEAVER_DENIES.every((tool) => beaverRegistered.includes(tool)),
      detail: `registered=${JSON.stringify(beaverRegistered)}`,
      evidence: "trace.jsonl",
    });
    const spiderRegistered = strings(
      directoryCarrying(trace, SPIDER_PROMPT_TAG)?.toolNames,
    );
    ctx.checks.add({
      id: "spider_registered_directory",
      title: "spider 子会话的注册目录仍含自身 deny 的 edit/bash/subagent",
      status: SPIDER_DENIES.every((tool) => spiderRegistered.includes(tool)),
      detail: `registered=${JSON.stringify(spiderRegistered)}`,
      evidence: "trace.jsonl",
    });
  },
};
