import { defineHook } from "../../core/unit.js";
import { decide } from "./decide.js";

/** Registry unit of the todo continuation loop and its wake cap. */
export const unit = defineHook({
  name: "todo-continuation",
  needs: ["continuationConfig"],
  wants: ["todoSource"],
  create(caps) {
    const maxWakes = caps.continuationConfig.maxWakes;
    const source = caps.todoSource;
    return {
      onSettled: [
        {
          name: "todoContinuation",
          maxWakes,
          handle: async (input) => {
            const tasks = source ? await source(input.sessionID) : [];
            return decide(tasks);
          },
        },
      ],
    };
  },
});
