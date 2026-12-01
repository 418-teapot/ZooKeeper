import { log } from "../utils/logger.js";
import {
  buildPlanReference,
  findPlanByStatus,
  updatePlanStatus,
  writePlan,
} from "./plan.js";

/** Host operations that move a plan into a fresh session. */
export interface HandoffTarget {
  create(ctx: HandoffContext): Promise<HandoffSession>;
  installAgent(session: HandoffSession): void | Promise<void>;
  deliver(session: HandoffSession, planReference: string): Promise<void>;
  focus(session: HandoffSession): void | Promise<void>;
}

/** Input of `create`: the source session, title and target agent. */
export interface HandoffContext {
  parentage: string;
  title: string;
  agent: string;
}

/** Created session handle passed back to the target operations. */
export interface HandoffSession {
  id: string;
  agent: string;
  parentage: string;
}

/** Throws when no plan is "planning-done"; marks the plan "executing". */
export async function executeHandoff(opts: {
  handoffTarget: HandoffTarget;
  agent: string;
  sessionID: string;
  directory: string;
}): Promise<void> {
  const { handoffTarget, agent, sessionID, directory } = opts;

  const plan = findPlanByStatus(directory, "planning-done");

  if (!plan) {
    throw new Error(
      `No plan with status "planning-done" found for session ` +
        `${sessionID.slice(0, 8)}…. ` +
        "Create a plan with mola first, then run /go.",
    );
  }

  log.info({
    hook: "go-command",
    event: "plan_found",
    sessionId: sessionID,
    path: plan.path,
    slug: plan.slug,
  });

  const session = await handoffTarget.create({
    parentage: sessionID,
    title: `Execute: ${plan.slug}`,
    agent,
  });
  log.info({
    hook: "go-command",
    event: "session_created",
    sessionId: sessionID,
    newSessionID: session.id,
  });

  await handoffTarget.installAgent(session);

  const planReference = buildPlanReference(plan.path);
  await handoffTarget.deliver(session, planReference);
  log.info({
    hook: "go-command",
    event: "prompt_injected",
    sessionId: sessionID,
    newSessionID: session.id,
  });

  const updatedContent = updatePlanStatus(plan.content, "executing");
  writePlan(plan.path, updatedContent);
  log.info({
    hook: "go-command",
    event: "status_updated",
    sessionId: sessionID,
    path: plan.path,
    newStatus: "executing",
  });

  await handoffTarget.focus(session);
}
