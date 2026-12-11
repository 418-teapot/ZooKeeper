import type {
  AskDialogComponent,
  AskDialogOutcome,
  AskDialogThemeLike,
  AskDialogTuiLike,
} from "../../src/adapters/pi/tui/ask-dialog.js";
import { makeTheme, stubTui } from "./theme.js";

export function fakeTui(): AskDialogTuiLike {
  return { ...stubTui(), terminal: { rows: 24, columns: 80 } };
}

export function fakeTheme(): AskDialogThemeLike {
  return makeTheme({ fg: (_color, text) => text });
}

export function formHarness(): {
  custom(factory: unknown, options: unknown): unknown;
  component(): AskDialogComponent | undefined;
  resolve(outcome: AskDialogOutcome | undefined): void;
} {
  let mounted: AskDialogComponent | undefined;
  let resolver: ((outcome: AskDialogOutcome | undefined) => void) | undefined;
  return {
    custom(factory, _options) {
      const pending = new Promise<AskDialogOutcome | undefined>((resolve) => {
        resolver = resolve;
      });
      mounted = (
        factory as (
          tui: unknown,
          theme: unknown,
          keybindings: unknown,
          done: (outcome: AskDialogOutcome) => void,
        ) => AskDialogComponent
      )(fakeTui(), fakeTheme(), {}, (outcome) => resolver?.(outcome));
      return pending;
    },
    component: () => mounted,
    resolve: (outcome) => resolver?.(outcome),
  };
}
