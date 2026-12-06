type RemoteSessionMutation = { assertCurrent(): void; idempotentId?: string };
const remoteMutations = new WeakMap<object, RemoteSessionMutation>();

/** The invoke handler shares object identity only with trusted Electron Main callers. */
export function remoteSessionMutation<T extends object>(input: T, authority: RemoteSessionMutation): T {
  remoteMutations.set(input, authority);
  return input;
}

export function remoteSessionMutationFor(input: unknown): RemoteSessionMutation | undefined {
  return input && typeof input === "object" ? remoteMutations.get(input) : undefined;
}
