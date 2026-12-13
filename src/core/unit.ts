import type { QuestionChannel } from "./ask.js";
import type { DelegationJudgeContribution } from "./gate.js";
import type { WorkPermit } from "./lifecycle/index.js";
import type { SettledContribution } from "./loop/settle.js";
import type { Capabilities } from "./ports/index.js";
import type { SelectionFacts } from "./selection.js";

/** Name of one selection fact a unit may read. */
export type SelectionFactKey = keyof SelectionFacts;

/** Facts a unit declared in uses, narrowed to those keys. */
export type UnitUses<U extends readonly SelectionFactKey[]> = Pick<
  SelectionFacts,
  U[number]
>;

/** Tool call and arguments as seen after execution. */
export interface AfterExecInput {
  tool: string;
  sessionID: string;
  callID: string;
  args?: Record<string, unknown>;
}

/** Mutable tool output that after hooks may rewrite. */
export interface AfterExecOutput {
  output?: string;
}

/** Argument schema; only description is exposed for hooks to edit. */
export interface ToolArgDefinition {
  description?: string;
  [key: string]: unknown;
}

/** Mutable tool definition handed to definition hooks. */
export interface ToolDefinitionView {
  name: string;
  description?: string;
  args?: Record<string, ToolArgDefinition>;
}

/** Slash command invocation, including the raw argument string. */
export interface CommandInput {
  command: string;
  sessionID: string;
  arguments: string;
  messages?: unknown;
}

/** Mutable message list that transform hooks may rewrite. */
export interface TransformOutput {
  messages: unknown;
}

/** Hook that rewrites tool output after execution. */
export interface AfterExecContribution {
  name: string;
  handle(input: AfterExecInput, output: AfterExecOutput): void | Promise<void>;
}

/** Hook that rewrites the message list before the host sends it. */
export interface TransformContribution {
  name: string;
  handle(
    output: TransformOutput,
    sessionID?: string,
    permit?: WorkPermit,
  ): void | Promise<void>;
}

/** Text part that a completion hook fills. */
export interface TextCompleteInput {
  sessionID: string;
  messageID: string;
  partID: string;
}

/** Mutable text that completion hooks may rewrite. */
export interface TextCompleteOutput {
  text: string;
}

/** Hook that rewrites outgoing text before it reaches the host. */
export interface TextCompleteContribution {
  name: string;
  handle(
    input: TextCompleteInput,
    output: TextCompleteOutput,
  ): void | Promise<void>;
}

/** Hook that edits a tool definition before the host registers it. */
export interface ToolDefinitionContribution {
  name: string;
  handle(view: ToolDefinitionView): void | Promise<void>;
}

/** Value a tool returns; data carries the host-specific payload. */
export interface ToolResult {
  text: string;
  data?: unknown;
}

/** Per-call handles: session, abort signal, permit, and UI channels. */
export interface ToolCallContext {
  sessionID: string;
  callID?: string;
  signal: AbortSignal;
  permit?: WorkPermit;
  notifyChanged?(): void;
  questionChannel?: QuestionChannel;
}

/** Tool offered to the host; execute receives the raw arguments. */
export interface ToolContribution {
  name: string;
  description: string;
  args?: Record<string, unknown>;
  required?: string[];
  execute(args: unknown, call: ToolCallContext): Promise<ToolResult>;
}

/** Tool body without a name; the owning unit supplies the name. */
export type ToolDefinition = Omit<ToolContribution, "name">;

/** Slash command a unit registers with the host. */
export interface CommandContribution {
  name: string;
  description: string;
  replacesSession?: boolean;
  handle(input: CommandInput, permit?: WorkPermit): Promise<void>;
}

/** Agent prompt a unit contributes. */
export interface AgentContribution {
  name: string;
  description?: string;
  prompt: string;
}

/** Skill a unit exposes by name. */
export interface SkillContribution {
  name: string;
}

/** Agent contributions, one entry per agent the unit adds. */
export interface AgentUnitContributions {
  kind: "agent";
  agents: AgentContribution[];
}

/** Skill contributions; each entry names one skill. */
export interface SkillUnitContributions {
  kind: "skill";
  skills: SkillContribution[];
}

/** Hook slots; defineHook fills each slot the unit leaves out. */
export interface HookUnitContributions {
  kind: "hook";
  afterExec: AfterExecContribution[];
  transform: TransformContribution[];
  textComplete: TextCompleteContribution[];
  toolDefinition: ToolDefinitionContribution[];
  delegation: DelegationJudgeContribution[];
  onSettled: SettledContribution[];
}

/** Tool contributions, one entry per declared tool. */
export interface ToolUnitContributions {
  kind: "tool";
  tools: ToolContribution[];
}

/** Command contributions, one entry per declared command. */
export interface CommandUnitContributions {
  kind: "command";
  commands: CommandContribution[];
}

/** Everything one unit adds to the host, tagged by kind. */
export type UnitContributions =
  | AgentUnitContributions
  | SkillUnitContributions
  | HookUnitContributions
  | ToolUnitContributions
  | CommandUnitContributions;

function completeHookContributions(
  partial: Partial<Omit<HookUnitContributions, "kind">>,
): HookUnitContributions {
  return {
    kind: "hook",
    afterExec: [],
    transform: [],
    textComplete: [],
    toolDefinition: [],
    delegation: [],
    onSettled: [],
    ...partial,
  };
}

/** Unit type; it fixes the profile category and the contribution shape. */
export type UnitKind = "agent" | "skill" | "hook" | "tool" | "command";

/** Cross-unit reference; kind disambiguates units that share a name. */
export interface UnitRef {
  readonly kind: UnitKind;
  readonly name: string;
}

/** Name of one host capability a unit may require or accept. */
export type CapabilityKey = keyof Capabilities;

/** Agent unit; needs gate selection and create returns one agent. */
export interface AgentUnitDescriptor {
  name: string;
  kind: "agent";
  needs: readonly CapabilityKey[];
  wants: readonly CapabilityKey[];
  uses: readonly SelectionFactKey[];
  readonly requires: readonly UnitRef[];
  create(
    caps: Partial<Capabilities>,
    facts: SelectionFacts,
  ): AgentUnitContributions;
}

/** Skill unit; needs gate selection and create returns skill names. */
export interface SkillUnitDescriptor {
  name: string;
  kind: "skill";
  needs: readonly CapabilityKey[];
  wants: readonly CapabilityKey[];
  uses: readonly SelectionFactKey[];
  readonly requires: readonly UnitRef[];
  create(
    caps: Partial<Capabilities>,
    facts: SelectionFacts,
  ): SkillUnitContributions;
}

/** Hook unit; create returns partial hooks that defineHook completes. */
export interface HookUnitDescriptor {
  name: string;
  kind: "hook";
  needs: readonly CapabilityKey[];
  wants: readonly CapabilityKey[];
  uses: readonly SelectionFactKey[];
  readonly requires: readonly UnitRef[];
  create(
    caps: Partial<Capabilities>,
    facts: SelectionFacts,
  ): HookUnitContributions;
}

/** Tool unit; the unit name becomes the tool name. */
export interface ToolUnitDescriptor {
  name: string;
  kind: "tool";
  needs: readonly CapabilityKey[];
  wants: readonly CapabilityKey[];
  uses: readonly SelectionFactKey[];
  readonly requires: readonly UnitRef[];
  create(
    caps: Partial<Capabilities>,
    facts: SelectionFacts,
  ): ToolUnitContributions;
}

/** Command unit; create returns the commands it registers. */
export interface CommandUnitDescriptor {
  name: string;
  kind: "command";
  needs: readonly CapabilityKey[];
  wants: readonly CapabilityKey[];
  uses: readonly SelectionFactKey[];
  readonly requires: readonly UnitRef[];
  create(
    caps: Partial<Capabilities>,
    facts: SelectionFacts,
  ): CommandUnitContributions;
}

/** Any registered unit, narrowed by kind. */
export type UnitDescriptor =
  | AgentUnitDescriptor
  | SkillUnitDescriptor
  | HookUnitDescriptor
  | ToolUnitDescriptor
  | CommandUnitDescriptor;

/** Capabilities passed to create: needs required, wants optional. */
export type UnitCaps<
  N extends readonly CapabilityKey[],
  W extends readonly CapabilityKey[],
> = Required<Pick<Capabilities, N[number]>> &
  Partial<Pick<Capabilities, W[number]>>;

function defineUnit<
  K extends UnitKind,
  const N extends readonly CapabilityKey[],
  const W extends readonly CapabilityKey[],
  const U extends readonly SelectionFactKey[],
  R,
>(
  kind: K,
  d: {
    name: string;
    needs: N;
    wants?: W;
    uses?: U;
    requires?: readonly UnitRef[];
    create(caps: UnitCaps<N, W>, uses: UnitUses<U>): R;
  },
): {
  name: string;
  kind: K;
  needs: readonly CapabilityKey[];
  wants: readonly CapabilityKey[];
  uses: readonly SelectionFactKey[];
  readonly requires: readonly UnitRef[];
  create(caps: Partial<Capabilities>, facts: SelectionFacts): R;
} {
  const uses: readonly SelectionFactKey[] = d.uses ?? [];
  return {
    name: d.name,
    kind,
    needs: d.needs,
    wants: d.wants ?? [],
    uses,
    requires: d.requires ?? [],
    create(caps, facts) {
      return d.create(
        caps as UnitCaps<N, W>,
        projectFacts(facts, uses) as UnitUses<U>,
      );
    },
  };
}

function projectFacts(
  facts: SelectionFacts,
  uses: readonly SelectionFactKey[],
): Record<string, unknown> {
  const projected: Record<string, unknown> = {};
  for (const key of uses) {
    projected[key] = facts[key];
  }
  return projected;
}

/** Prompt an agent unit builds once selection succeeds. */
export interface AgentDefinition {
  description?: string;
  prompt: string;
}

/** Declares an agent unit; the unit name is shared with the agent. */
export function defineAgent<
  const N extends readonly CapabilityKey[],
  const W extends readonly CapabilityKey[] = [],
  const U extends readonly SelectionFactKey[] = [],
>(d: {
  name: string;
  needs: N;
  wants?: W;
  uses?: U;
  requires?: readonly UnitRef[];
  create(caps: UnitCaps<N, W>, uses: UnitUses<U>): AgentDefinition;
}): AgentUnitDescriptor {
  return defineUnit("agent", {
    name: d.name,
    needs: d.needs,
    wants: d.wants,
    uses: d.uses,
    requires: d.requires,
    create(caps, uses) {
      const { description, prompt } = d.create(caps, uses);
      return {
        kind: "agent" as const,
        agents: [
          {
            name: d.name,
            ...(description !== undefined ? { description } : {}),
            prompt,
          },
        ],
      };
    },
  });
}

/** Declares an agent unit with a fixed prompt and no needs. */
export function definePromptAgent(
  name: string,
  prompt: string,
  description?: string,
): AgentUnitDescriptor {
  return defineAgent({
    name,
    needs: [],
    create() {
      return {
        ...(description !== undefined ? { description } : {}),
        prompt,
      };
    },
  });
}

/** Declares a skill unit that contributes skill names. */
export function defineSkill<
  const N extends readonly CapabilityKey[],
  const W extends readonly CapabilityKey[] = [],
  const U extends readonly SelectionFactKey[] = [],
>(d: {
  name: string;
  needs: N;
  wants?: W;
  uses?: U;
  requires?: readonly UnitRef[];
  create(caps: UnitCaps<N, W>, uses: UnitUses<U>): SkillUnitContributions;
}): SkillUnitDescriptor {
  return defineUnit("skill", d);
}

/** Declares a hook unit; omitted hook slots become empty arrays. */
export function defineHook<
  const N extends readonly CapabilityKey[],
  const W extends readonly CapabilityKey[] = [],
  const U extends readonly SelectionFactKey[] = [],
>(d: {
  name: string;
  needs: N;
  wants?: W;
  uses?: U;
  requires?: readonly UnitRef[];
  create(
    caps: UnitCaps<N, W>,
    uses: UnitUses<U>,
  ): Partial<Omit<HookUnitContributions, "kind">>;
}): HookUnitDescriptor {
  return defineUnit("hook", {
    name: d.name,
    needs: d.needs,
    wants: d.wants,
    uses: d.uses,
    requires: d.requires,
    create(caps, uses) {
      return completeHookContributions(d.create(caps, uses));
    },
  });
}

/** Declares a tool unit; the unit name becomes the tool name. */
export function defineTool<
  const N extends readonly CapabilityKey[],
  const W extends readonly CapabilityKey[] = [],
  const U extends readonly SelectionFactKey[] = [],
>(d: {
  name: string;
  needs: N;
  wants?: W;
  uses?: U;
  requires?: readonly UnitRef[];
  create(caps: UnitCaps<N, W>, uses: UnitUses<U>): ToolDefinition;
}): ToolUnitDescriptor {
  return defineUnit("tool", {
    name: d.name,
    needs: d.needs,
    wants: d.wants,
    uses: d.uses,
    requires: d.requires,
    create(caps, uses) {
      return {
        kind: "tool" as const,
        tools: [{ name: d.name, ...d.create(caps, uses) }],
      };
    },
  });
}

/** Declares a command unit; create decides the commands it adds. */
export function defineCommand<
  const N extends readonly CapabilityKey[],
  const W extends readonly CapabilityKey[] = [],
  const U extends readonly SelectionFactKey[] = [],
>(d: {
  name: string;
  needs: N;
  wants?: W;
  uses?: U;
  requires?: readonly UnitRef[];
  create(caps: UnitCaps<N, W>, uses: UnitUses<U>): CommandUnitContributions;
}): CommandUnitDescriptor {
  return defineUnit("command", d);
}
