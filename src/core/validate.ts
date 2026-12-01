const SECTION_HEADER_RE =
  /^\s*(?:[-–]\s+|#{1,6}\s+)?\*{0,2}(SUMMARY|CONTEXT|ACCEPTANCE)\*{0,2}(?:\s*[:：]\*{0,2}\s*|\s*[–-](?:\s+|$)|\s*$)(.*)$/im;

const LINE_REF_RE = /\bline\s+\d+\b/i;

const CHINESE_LINE_REF_RE = /行\s*\d+|第\s*\d+\s*行/;

const CODE_BLOCK_RE = /```/;

function extractSections(prompt: string): Record<string, string> {
  const sections: Record<string, string> = {};
  const lines = prompt.split("\n");

  let currentSection: string | null = null;
  let currentContent: string[] = [];

  for (const line of lines) {
    const match = line.match(SECTION_HEADER_RE);
    if (match) {
      if (currentSection) {
        sections[currentSection] = currentContent.join("\n").trim();
      }
      currentSection = match[1].toUpperCase();
      currentContent = [match[2]];
    } else {
      currentContent.push(line);
    }
  }

  if (currentSection) {
    sections[currentSection] = currentContent.join("\n").trim();
  }

  return sections;
}

function wordCount(text: string): number {
  return text.split(/\s+/).filter(Boolean).length;
}

function buildContextNudges(context: string): string[] {
  const nudges: string[] = [];

  if (CODE_BLOCK_RE.test(context)) {
    nudges.push(
      "CONTEXT contains code blocks — subagents can read files" +
        " themselves, consider describing the intent instead.",
    );
  }

  if (LINE_REF_RE.test(context) || CHINESE_LINE_REF_RE.test(context)) {
    nudges.push(
      "CONTEXT contains line references — lines change;" +
        " let subagents locate the exact code.",
    );
  }

  return nudges;
}

/** Word budgets; an omitted budget disables its warning. */
export interface ValidationLimits {
  contextWordLimit?: number;
  promptWordLimit?: number;
}

/** Checks a delegation prompt for required sections and budgets.
 * A missing section is an error; an exceeded budget is only a warning.
 */
export function validateSubagentPrompt(
  prompt: string,
  limits?: Partial<ValidationLimits>,
): {
  valid: boolean;
  errors: string[];
  warnings: string[];
  ctx_words: number;
  total_words: number;
} {
  const errors: string[] = [];
  const warnings: string[] = [];

  const contextWordLimit = limits?.contextWordLimit;
  const promptWordLimit = limits?.promptWordLimit;

  const sections = extractSections(prompt);
  const required = ["SUMMARY", "CONTEXT", "ACCEPTANCE"];

  for (const section of required) {
    if (!sections[section]) {
      errors.push(`Missing required section: ${section}`);
    }
  }

  if (!sections.CONTEXT) {
    return {
      valid: false,
      errors,
      warnings,
      ctx_words: 0,
      total_words: wordCount(prompt),
    };
  }

  const cw = wordCount(sections.CONTEXT);
  if (contextWordLimit !== undefined && cw > contextWordLimit) {
    warnings.push(
      `CONTEXT is ${cw} words — consider splitting into multiple` +
        " task() calls if subagent struggles with this much context.",
    );
  }

  const tw = wordCount(prompt);
  if (promptWordLimit !== undefined && tw > promptWordLimit) {
    warnings.push(
      `Total prompt is ${tw} words — subagents work best with` +
        " concise task descriptions.",
    );
  }

  warnings.push(...buildContextNudges(sections.CONTEXT));

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    ctx_words: cw,
    total_words: tw,
  };
}
