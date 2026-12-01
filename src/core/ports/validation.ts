import type { ValidationLimits } from "../validate.js";

/** Word limits applied when validating tool input. */
export interface ValidationPort {
  limits: ValidationLimits;
}
