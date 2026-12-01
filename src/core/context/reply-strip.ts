const REPLY_REF_PREFIX = /^\[m\d+\] /;

/** Removes the leading [mN] refs copied into a reply. */
export function stripLineStartRefs(text: string): string {
  let result = text;
  while (REPLY_REF_PREFIX.test(result)) {
    result = result.replace(REPLY_REF_PREFIX, "");
  }
  return result;
}
