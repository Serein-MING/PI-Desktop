import type { IagentAccount, IagentHostCall, IagentSession } from "./account.ts";
import { IagentHttpError } from "./account.ts";
import type { IagentGroup } from "./catalog.ts";
import { validId } from "./catalog.ts";

type Purpose = "chat" | "media";
type Key = {
  id: number;
  name: string;
  group_id?: number;
  group?: { id: number };
  key?: string;
  status: string;
  expires_at?: string | null;
  quota?: number;
  quota_used?: number;
};
type KeyPage = { items: Key[]; pages?: number; total?: number; page_size?: number };
type Binding = { id?: number; creating?: boolean };

function unavailable() {
  return new Error("The Raymond workspace key is unavailable. Check its status and quota on Raymond.");
}

function unknownCreation() {
  return new Error("Raymond could not confirm key creation. Check the existing workspace keys on Raymond.");
}

function usable(key: Key, now: number): key is Key & { key: string } {
  return key.status === "active" && typeof key.key === "string" && Boolean(key.key.trim()) &&
    (!key.expires_at || Date.parse(key.expires_at) > now) &&
    (!(typeof key.quota === "number" && key.quota > 0) || (key.quota_used ?? 0) < key.quota);
}

export function createIagentWorkspaceKeys(account: IagentAccount, call: IagentHostCall, now: () => number) {
  const pending = new Map<string, { session: IagentSession; promise: Promise<string> }>();

  return {
    resolve(session: IagentSession, group: IagentGroup, purpose: Purpose, verifyGroup: () => Promise<void>): Promise<string> {
      account.assertSession(session);
      const idempotencyKey = `iagent-workspace-v1-${session.user.id}-${group.id}-${purpose}`;
      const previous = pending.get(idempotencyKey);
      if (previous?.session === session) return previous.promise;
      const promise = (async () => {
        if (previous) await previous.promise.catch(() => undefined);
        const secretRef = `iagent:workspace:${session.user.id}:${group.id}:${purpose}`;
        const { value } = await call<{ value?: string }>("secrets.getForRuntime", { secretRef });
        const saved = value ? JSON.parse(value) as Binding : {};
        const savedId = validId(saved.id) ? saved.id : undefined;
        const name = purpose === "chat" ? "聊天" : "创意工坊";
        const persist = async (binding: Binding) => {
          account.assertSession(session);
          await call("secrets.set", { secretRef, value: JSON.stringify(binding) });
          account.assertSession(session);
        };
        const belongs = (key: Key) => validId(key?.id) && (key.group_id ?? key.group?.id) === group.id && key.name === name;
        const remember = async (entry: Key) => {
          if (entry.id !== savedId || saved.creating) await persist({ id: entry.id });
          if (!usable(entry, now())) throw unavailable();
          return entry.key;
        };
        let bindingMissing = false;
        if (savedId !== undefined) {
          try {
            const key = await account.authenticated<Key>(session, `/api/v1/keys/${savedId}`);
            if (belongs(key) && key.id === savedId && usable(key, now())) return remember(key);
          } catch (error) {
            if (!(error instanceof IagentHttpError) || ![403, 404].includes(error.status)) throw error;
            bindingMissing = error.status === 404;
          }
        }
        const matches: Key[] = [];
        let pages = 1;
        for (let page = 1; page <= pages; page++) {
          const result = await account.authenticated<KeyPage>(session, `/api/v1/keys?page=${page}&page_size=100&group_id=${group.id}`);
          if (!Array.isArray(result?.items)) throw new Error("Invalid Raymond workspace key list");
          const pageSize = validId(result.page_size) ? result.page_size : 100;
          pages = Math.max(pages, validId(result.pages) ? result.pages : 1, Math.ceil((result.total ?? 0) / pageSize));
          if (!Number.isSafeInteger(pages) || pages > 1000 || !result.items.length && (pages > 1 || (result.total ?? 0) > 0)) {
            throw new Error("Incomplete Raymond workspace key list");
          }
          if (bindingMissing && result.items.some((key) => key?.id === savedId)) bindingMissing = false;
          matches.push(...result.items.filter(belongs));
        }
        matches.sort((left, right) => left.id - right.id);
        const active = matches.find((key) => usable(key, now()));
        if (active) return remember(active);
        if (matches[0]) return remember(matches[0]);
        if (saved.creating) throw unknownCreation();
        if (savedId !== undefined && !bindingMissing) throw unavailable();
        await verifyGroup();
        const previousBinding = savedId === undefined ? {} : { id: savedId };
        // A replacement has one stable request identity across retries and devices.
        // Reusing the first-creation identity can replay the deleted key.
        const creationKey = savedId === undefined ? idempotencyKey : `${idempotencyKey}-replace-${savedId}`;
        await persist({ ...previousBinding, creating: true });
        let created: Key;
        try {
          created = await account.authenticated<Key>(session, "/api/v1/keys", { name, group_id: group.id }, creationKey);
        } catch (error) {
          if (error instanceof IagentHttpError && [400, 401, 403, 404, 422].includes(error.status)) {
            await persist(previousBinding);
            throw error;
          }
          throw unknownCreation();
        }
        if (!belongs(created) || created.id === savedId) throw unknownCreation();
        return remember(created);
      })();
      pending.set(idempotencyKey, { session, promise });
      void promise.finally(() => {
        if (pending.get(idempotencyKey)?.promise === promise) pending.delete(idempotencyKey);
      }).catch(() => undefined);
      return promise;
    },
  };
}
