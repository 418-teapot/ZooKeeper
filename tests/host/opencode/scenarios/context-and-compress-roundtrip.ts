import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  createOpenCodeHost,
  promptAndWaitSettled,
  readZooSessionState,
  type ScenarioDefinition,
} from "../harness/runtime.js";

const TARGET_MARKER_1 = "TARGET-MARKER-1";
const TARGET_MARKER_2 = "TARGET-MARKER-2";
const SUMMARY_TEXT = "SUMMARY-MARKER: target file read folded into summary";
const FILLER_TURNS = 12;

function buildTargetFileContent(): string {
  const lines = [`[${TARGET_MARKER_1}] header line for context compression`];
  for (let i = 1; i <= 110; i++) {
    lines.push(
      `line-${String(i).padStart(3, "0")}: payload data segment for exceeding compress token threshold cleanly.`,
    );
  }
  lines.push(`[${TARGET_MARKER_2}] footer line for context restoration`);
  return `${lines.join("\n")}\n`;
}

function buildFillerReply(turn: number): string {
  const chunk = `filler-turn-${turn}-abcdefghijklmnopqrstuvwxyz0123456789 `;
  return chunk.repeat(180);
}

function messageTexts(
  messages: ReadonlyArray<{ role: string; content: unknown }>,
): string[] {
  const out: string[] = [];
  for (const msg of messages) {
    if (typeof msg.content === "string") {
      out.push(msg.content);
    } else if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (
          part &&
          typeof part === "object" &&
          typeof (part as { text?: unknown }).text === "string"
        ) {
          out.push((part as { text: string }).text);
        }
      }
    }
  }
  return out;
}

function findRefForMarker(
  messages: ReadonlyArray<{ role: string; content: unknown }>,
  marker: string,
): string | undefined {
  for (const text of messageTexts(messages)) {
    if (!text.includes(marker)) continue;
    const match = /\[(m\d+)\]\s/.exec(text);
    if (match?.[1]) return match[1];
  }
  return undefined;
}

export const contextAndCompressRoundtrip: ScenarioDefinition = {
  id: "context-and-compress-roundtrip",
  title: "真实 context hook、compress 折叠与 decompress 原文恢复往返",
  risk: "context hook 未修改发送给模型的请求，或 compress/decompress 状态未反映在后续请求与 ZooRpc",
  async run(ctx) {
    const targetPath = join(ctx.directory, "target-context.txt");
    writeFileSync(targetPath, buildTargetFileContent(), "utf8");

    const host = await createOpenCodeHost({ directory: ctx.directory });
    try {
      const session = await host.oc.session.create({
        location: { directory: ctx.directory },
        agent: "dolphin",
        title: "context-compress-roundtrip",
      });

      let phase: "read-target" | "filler" | "roundtrip" = "read-target";
      let readDone = false;
      let currentFiller = 0;
      let roundtripStep = 0;
      let targetRefObserved: string | undefined;
      let afterCompressTexts: string[] = [];
      let afterDecompressTexts: string[] = [];
      let foldedDuringCompress: number | undefined;
      let foldedAfterDecompress: number | undefined;

      ctx.mockLlm.setResponder(async (req) => {
        if (phase === "read-target") {
          if (!readDone) {
            readDone = true;
            return {
              type: "tool_calls",
              calls: [
                {
                  id: "call_read_target",
                  name: "read",
                  arguments: { path: "target-context.txt" },
                },
              ],
            };
          }
          return { type: "text", text: "Target file read." };
        }

        if (phase === "filler") {
          return { type: "text", text: buildFillerReply(currentFiller) };
        }

        roundtripStep += 1;
        if (roundtripStep === 1) {
          targetRefObserved = findRefForMarker(req.messages, TARGET_MARKER_1);
          if (!targetRefObserved) {
            return {
              type: "text",
              text: "ERROR: missing [mN] ref for target marker",
            };
          }
          return {
            type: "tool_calls",
            calls: [
              {
                id: "call_compress_target",
                name: "compress",
                arguments: {
                  ranges: [
                    {
                      fromRef: targetRefObserved,
                      toRef: targetRefObserved,
                      title: "Target file read",
                      summary: SUMMARY_TEXT,
                    },
                  ],
                },
              },
            ],
          };
        }

        if (roundtripStep === 2) {
          afterCompressTexts = messageTexts(req.messages);
          const state = await readZooSessionState(
            host.zoo,
            session.id,
            ctx.directory,
          );
          foldedDuringCompress = state.foldedCount;
          return {
            type: "tool_calls",
            calls: [
              {
                id: "call_decompress_target",
                name: "decompress",
                arguments: { blockId: "b1" },
              },
            ],
          };
        }

        afterDecompressTexts = messageTexts(req.messages);
        const state = await readZooSessionState(
          host.zoo,
          session.id,
          ctx.directory,
        );
        foldedAfterDecompress = state.foldedCount;
        return { type: "text", text: "Compress and decompress complete." };
      });

      await promptAndWaitSettled(host.oc, host.collector, {
        sessionID: session.id,
        text: "请读取 target-context.txt",
      });

      phase = "filler";
      for (let i = 1; i <= FILLER_TURNS; i++) {
        currentFiller = i;
        await promptAndWaitSettled(host.oc, host.collector, {
          sessionID: session.id,
          text: `填充上下文历史轮次 ${i}`,
        });
      }

      phase = "roundtrip";
      const settled = await promptAndWaitSettled(host.oc, host.collector, {
        sessionID: session.id,
        text: "请先 compress 目标读取记录，再 decompress 恢复原文",
        timeoutMs: 20_000,
      });

      ctx.checks.add({
        id: "context_hook_injected_refs",
        title: "session.hook('context') 为请求消息注入了 [mN] 行号",
        status:
          settled.type === "session.execution.succeeded" &&
          targetRefObserved !== undefined &&
          /^m\d+$/.test(targetRefObserved),
        detail: `settled=${settled.type} targetRef=${JSON.stringify(targetRefObserved)}`,
        evidence: "mock-llm request.messages",
      });

      const hasFoldedBlock = afterCompressTexts.some(
        (t) => t.includes("[Block b1") && t.includes(SUMMARY_TEXT),
      );
      const hidesTargetMarkers = afterCompressTexts.every(
        (t) => !t.includes(TARGET_MARKER_1) && !t.includes(TARGET_MARKER_2),
      );
      ctx.checks.add({
        id: "compress_folded_in_next_request",
        title: "compress 后后续请求携带折叠摘要且隐藏原文，foldedCount=1",
        status:
          hasFoldedBlock && hidesTargetMarkers && foldedDuringCompress === 1,
        detail: `hasFoldedBlock=${hasFoldedBlock} hidesTargetMarkers=${hidesTargetMarkers} foldedDuringCompress=${foldedDuringCompress}`,
        evidence: ["mock-llm request.messages", "ZooRpc.getSessionState"],
      });

      const restoredMarkers =
        afterDecompressTexts.some((t) => t.includes(TARGET_MARKER_1)) &&
        afterDecompressTexts.some((t) => t.includes(TARGET_MARKER_2));
      const blockRemoved = afterDecompressTexts.every(
        (t) => !t.includes("[Block b1"),
      );
      ctx.checks.add({
        id: "decompress_restored_in_next_request",
        title: "decompress 后后续请求恢复原文且移除块标签，foldedCount=0",
        status: restoredMarkers && blockRemoved && foldedAfterDecompress === 0,
        detail: `restoredMarkers=${restoredMarkers} blockRemoved=${blockRemoved} foldedAfterDecompress=${foldedAfterDecompress}`,
        evidence: ["mock-llm request.messages", "ZooRpc.getSessionState"],
      });
    } finally {
      await host.dispose();
    }
  },
};
