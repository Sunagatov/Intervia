import type { Change, Fields, State } from "./model.ts";
export type Session = {
  csrf: string;
  identity: string;
  authenticated: boolean;
  owner: boolean;
  google: boolean;
  password: boolean;
};
let session: Session;
const lifetime = new AbortController();

function endSession(notify = false) {
  if (lifetime.signal.aborted) return;
  lifetime.abort();
  if (notify) {
    try {
      localStorage.setItem("intervia.signout", crypto.randomUUID());
    } catch {
      /* Session checks still run when storage is disabled. */
    }
  }
  window.dispatchEvent(new Event("intervia:expired"));
}

export async function checkSession() {
  const next: Session = await (await request("/api/session")).json();
  if (!next.authenticated || next.identity !== session.identity) {
    endSession();
    throw new RequestError(401);
  }
}

export function watchSession() {
  let current: symbol | undefined;
  let retry: ReturnType<typeof setTimeout>;
  const check = async () => {
    if (document.hidden) {
      // A response started before this tab was hidden cannot authorize its next view.
      current = undefined;
      document.documentElement.classList.add("checking-session");
      return;
    }
    if (current || lifetime.signal.aborted) return;
    const checkId = Symbol();
    current = checkId;
    clearTimeout(retry);
    try {
      await checkSession();
      if (current === checkId && !document.hidden)
        document.documentElement.classList.remove("checking-session");
    } catch (e) {
      if (current === checkId && !lifetime.signal.aborted) {
        document.documentElement.classList.add("checking-session");
        retry = setTimeout(
          check,
          e instanceof RequestError && e.retryAfter
            ? e.retryAfter * 1000
            : 5000,
        );
      }
    } finally {
      if (current === checkId) current = undefined;
    }
  };
  const signedOut = (e: StorageEvent) => {
    if (e.key === "intervia.signout") endSession();
  };
  if (document.hidden) void check();
  const timer = setInterval(check, 60000);
  window.addEventListener("storage", signedOut);
  window.addEventListener("focus", check);
  document.addEventListener("visibilitychange", check);
  return () => {
    current = undefined;
    clearInterval(timer);
    clearTimeout(retry);
    window.removeEventListener("storage", signedOut);
    window.removeEventListener("focus", check);
    document.removeEventListener("visibilitychange", check);
  };
}
export class RequestError extends Error {
  status: number;
  retryAfter: number;
  constructor(status: number, retryAfter: string | null = null) {
    super(String(status));
    this.status = status;
    const seconds = Number(retryAfter);
    this.retryAfter = status === 429 ? 60 : 0;
    if (
      (status === 429 || status === 503) &&
      Number.isSafeInteger(seconds) &&
      seconds > 0 &&
      seconds <= 3600
    ) {
      this.retryAfter = seconds;
    }
  }
}
async function request(
  path: string,
  body?: string | URLSearchParams,
  minimal = false,
) {
  const headers: Record<string, string> = {};
  if (minimal) headers.Prefer = "return=minimal";
  if (session?.authenticated) headers["X-Intervia-Session"] = session.identity;
  if (body !== undefined) headers["X-CSRF-TOKEN"] = session.csrf;
  if (typeof body === "string") headers["Content-Type"] = "application/json";
  const res = await fetch(path, {
    method: body === undefined ? "GET" : "POST",
    headers,
    body,
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(20000)]),
  });
  if (session?.authenticated && (res.status === 401 || res.status === 403))
    endSession();
  if (!res.ok)
    throw new RequestError(res.status, res.headers.get("Retry-After"));
  return res;
}
export async function identify(): Promise<Session> {
  session = await (await request("/api/session")).json();
  return session;
}
export async function login(form: HTMLFormElement) {
  const value = (field: string) =>
    (form.elements.namedItem(field) as HTMLInputElement).value;
  await request(
    "/login",
    new URLSearchParams({
      username: value("email"),
      password: value("password"),
    }),
  );
  return identify();
}
export async function logout() {
  await request("/logout", new URLSearchParams());
  endSession(true);
}
export async function eraseAccount(confirmation: string, revision: number) {
  await request(
    "/api/account/delete",
    JSON.stringify({ confirmation, revision }),
  );
  endSession(true);
}
export async function personalData() {
  return (await request("/api/account/export")).blob();
}
type SaveResult = State | Pick<State, "revision" | "prefs">;

function isMap(value: unknown) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// A 2xx response can still be incomplete. Keep an unconfirmed write queued
// so the next attempt uses the original receipt and revision.
function validateBoard(data: SaveResult, minimal = false) {
  if (
    !Number.isSafeInteger(data?.revision) ||
    data.revision < 0 ||
    !isMap(data.prefs)
  )
    throw new Error("Invalid board response");
  if (minimal && !("rows" in data)) return;
  if (
    !("rows" in data) ||
    !Array.isArray(data.rows) ||
    !Array.isArray(data.catalogue) ||
    !Array.isArray(data.proposals) ||
    !isMap(data.vocab)
  )
    throw new Error("Incomplete board response");
}

export async function read(): Promise<State> {
  const board: State = await (await request("/api/board")).json();
  validateBoard(board);
  return board;
}

function save(revision: number, commands: Change[]) {
  const body = JSON.stringify({
    request: crypto.randomUUID(),
    revision,
    commands,
  });
  const minimal = commands[0]?.action === "prefs";
  return async (): Promise<SaveResult> => {
    const res = await request("/api/board", body, minimal);
    const result: SaveResult = await res.json();
    validateBoard(result, minimal);
    if (result.revision !== revision + 1)
      throw new Error("Unexpected save revision");
    return result;
  };
}

// Serialise commits, retry lost acknowledgements with the original request ID,
// and stop later writes at the failed revision until the user resolves it.
export class Writer {
  private queue: {
    commands: Change[];
    done?: (ok: boolean) => void;
    after?: () => void;
    submit?: () => Promise<SaveResult>;
  }[] = [];
  private running = false;
  private timer?: ReturnType<typeof setTimeout>;
  private failure = 0;
  retryAfter = 0;
  get blocked() {
    return this.failure !== 0;
  }
  get retryable() {
    return this.failure >= 500 || this.failure === 408 || this.failure === 429;
  }
  private revision: number;
  private readonly update: (s: SaveResult) => void;
  private readonly fail: (s: number) => void;
  constructor(
    revision: number,
    update: (s: SaveResult) => void,
    fail: (s: number) => void,
  ) {
    this.revision = revision;
    this.update = update;
    this.fail = fail;
  }
  get pending() {
    return this.queue.length > 0;
  }
  // Preferences are complete snapshots. Replace only an unsent one at the
  // tail so edits keep their order and a retry always reuses its original body.
  preferences(fields: Fields) {
    if (this.blocked && !this.retryable) return;
    const tail = this.queue.at(-1);
    if (tail && !tail.submit && tail.commands[0]?.action === "prefs")
      tail.commands[0].fields = fields;
    else this.queue.push({ commands: [{ action: "prefs", fields }] });
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.drain(), 200);
  }
  retry() {
    if (!this.retryable) return;
    this.failure = 0;
    void this.drain();
  }
  send = (commands: Change[], after?: () => void) =>
    new Promise<boolean>((done) => {
      if (this.blocked && !this.retryable) return done(false);
      this.queue.push({ commands, after, done });
      void this.drain();
    });
  private async drain() {
    clearTimeout(this.timer);
    if (this.blocked || this.running) return;
    this.running = true;
    while (this.queue.length) {
      const item = this.queue[0];
      item.submit ??= save(this.revision, item.commands);
      let fresh: SaveResult;
      try {
        fresh = await item.submit();
      } catch (e) {
        const status = e instanceof RequestError ? e.status : 500;
        if ([400, 413, 422].includes(status)) {
          this.queue.shift();
          item.done?.(false);
        } else {
          this.failure = status;
          this.retryAfter = e instanceof RequestError ? e.retryAfter : 0;
          // A stale workspace cannot be retried. Release pending forms
          // without running success callbacks or replaying their writes.
          if (!this.retryable)
            for (const pending of this.queue.splice(0)) pending.done?.(false);
        }
        this.fail(status);
        if (this.blocked) break;
        continue;
      }
      this.revision = fresh.revision;
      this.update(fresh);
      this.queue.shift();
      item.done?.(true);
      item.after?.();
    }
    this.running = false;
  }
}

export type Member = { email: string; enabled: boolean; joined: boolean };
export async function members(
  change?: Pick<Member, "email" | "enabled">,
): Promise<Member[]> {
  return (
    await request("/api/admin/members", change && JSON.stringify(change))
  ).json();
}
