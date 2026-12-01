/** Two-phase publish: `prepare` builds the payload, `publish` ships it. */
export interface Publisher<Prepared, Publication> {
  prepare(): Promise<Prepared>;
  publish(prepared: Prepared): Publication | Promise<Publication>;
}

/** Runs `prepare` then `publish` and returns the publication. */
export async function runPublisher<Prepared, Publication>(
  publisher: Publisher<Prepared, Publication>,
): Promise<Publication> {
  const prepared = await publisher.prepare();
  return await publisher.publish(prepared);
}
