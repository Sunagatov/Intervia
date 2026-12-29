import { createPortal } from "react-dom";
import { createRoot } from "react-dom/client";
import { useState, useEffect, useRef } from "react";
import "./style.css";
import { Board } from "./Board";
import { Editor } from "./Editor";
import { Exchange } from "./Exchange";
import { Icon, Button, DrawerHost, I18n, PolicyLinks, useT } from "./ui";
import { AlertHost, useModal } from "./LibraryDialog";
import { Directory } from "./Directory";
import { useCooldown, waitMessage } from "./useCooldown";
import { Settings } from "./Settings";
import "./library.css";
import {
  type Session,
  watchSession,
  identify,
  read,
  login,
  logout,
  Writer,
  RequestError,
} from "./transport";
import {
  translate,
  tree,
  type Fields,
  type Row,
  type State,
  type Edit,
  type Commit,
} from "./model";
const pages = {
  board: "Interviews",
  catalogue: "Companies",
  contacts: "Contacts",
  settings: "Settings",
};
type Page = keyof typeof pages;
const icons = {
  board: "board",
  catalogue: "building",
  contacts: "users",
  settings: "settings",
};
const media = matchMedia("(max-width:900px)");
function Brand() {
  return (
    <>
      <span className="brandmark" aria-hidden="true">
        <svg viewBox="0 0 24 24">
          <path d="M5 19V5h5v14zM14 19v-9h5v9M14 5h5" />
        </svg>
      </span>
      <strong>
        intervia<span style={{ color: "var(--accent)" }}>.</span>
      </strong>
    </>
  );
}
function SignIn({
  session,
  open,
}: {
  session: Session;
  open: (session: Session) => Promise<void>;
}) {
  const [wait, cooldown] = useCooldown();
  const [error, setError] = useState(
      new URLSearchParams(location.search).has("denied")
        ? "Google sign-in failed. Please try again."
        : "",
    ),
    [busy, setBusy] = useState(false);
  const lang = navigator.language.split("-")[0];
  const t = translate(lang);
  return (
    <main className="auth">
      <article className="pagecard">
        <div className="brand">
          <Brand />
        </div>
        <p className="auth-intro">
          {t(
            "Track applications, interviews and contacts in your private workspace.",
          )}
        </p>
        <h1>{t("Sign in")}</h1>
        {session.google && (
          <>
            <a className="btn google" href="/oauth2/authorization/google">
              <svg viewBox="0 0 18 18" aria-hidden="true">
                <path
                  fill="#4285F4"
                  d="M17.64 9.205c0-.638-.057-1.252-.164-1.841H9v3.481h4.844a4.14 4.14 0 0 1-1.796 2.716v2.259h2.909c1.702-1.567 2.683-3.875 2.683-6.615Z"
                />
                <path
                  fill="#34A853"
                  d="M9 18c2.43 0 4.467-.806 5.957-2.18l-2.91-2.259c-.805.54-1.836.86-3.047.86-2.344 0-4.328-1.584-5.036-3.711H.957v2.332A9 9 0 0 0 9 18Z"
                />
                <path
                  fill="#FBBC05"
                  d="M3.964 10.71A5.41 5.41 0 0 1 3.682 9c0-.593.102-1.17.282-1.71V4.958H.957A9 9 0 0 0 0 9c0 1.452.348 2.827.957 4.042Z"
                />
                <path
                  fill="#EA4335"
                  d="M9 3.58c1.321 0 2.507.454 3.44 1.345l2.58-2.582C13.463.892 11.426 0 9 0A9 9 0 0 0 .957 4.958L3.964 7.29C4.672 5.163 6.656 3.58 9 3.58Z"
                />
              </svg>
              {t("Continue with Google")}
            </a>
            <p className="signup-note">{t("Access is by invitation only.")}</p>
            {session.password && (
              <div className="auth-divider">{t("Administrator password")}</div>
            )}
          </>
        )}
        {session.password && (
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              if (wait || busy) return;
              setBusy(true);
              try {
                const signedIn = await login(e.currentTarget);
                if (signedIn.authenticated) await open(signedIn);
                else setError("Sign-in denied.");
              } catch (e) {
                if (e instanceof RequestError && e.retryAfter) {
                  setError("");
                  cooldown(e.retryAfter);
                } else setError("Sign-in denied.");
              } finally {
                setBusy(false);
              }
            }}
          >
            <label className="field">
              {t("Email")}
              <input
                autoComplete="username"
                type="email"
                required
                name="email"
              />
            </label>
            <label className="field">
              {t("Password")}
              <input
                type="password"
                required
                autoComplete="current-password"
                name="password"
              />
            </label>
            <button
              type="submit"
              className="btn primary"
              disabled={busy || wait > 0}
            >
              {t("Sign in")}
            </button>
          </form>
        )}
        {wait > 0 ? (
          <p role="status">{waitMessage(t, wait)}</p>
        ) : (
          error && <p role="alert">{t(error)}</p>
        )}
        <PolicyLinks lang={lang} />
      </article>
    </main>
  );
}
function saveError(status: number) {
  switch (status) {
    case 404:
    case 409:
      return "Another session changed the board. Copy your edits, reload and check what was saved before trying again.";
    case 401:
    case 403:
      return "Session expired. Sign in again.";
    case 429:
      return "Your changes are waiting to be saved.";
    case 413:
      return "This batch is too large. Split it into smaller groups.";
    case 400:
    case 422:
      return "Invalid or duplicate record. Check your changes.";
    case 425:
      return "Wait for saving to finish.";
    default:
      return "Save not confirmed. Retry sends the same request.";
  }
}

function SaveRetry({ writer, retry }: { writer: Writer; retry: () => void }) {
  const [wait] = useCooldown(writer.retryAfter);
  const t = useT();
  return (
    <>
      {wait > 0 && <span>{waitMessage(t, wait)}</span>}
      <Button label="Retry" disabled={wait > 0} click={retry} />
    </>
  );
}

function DeleteConfirmation({
  deleting,
  rows,
  commit,
  close,
  onDeleted,
}: {
  deleting: Row;
  rows: Row[];
  commit: Commit;
  close: () => void;
  onDeleted: () => void;
}) {
  const t = useT();
  const dialog = useModal();
  const [busy, setBusy] = useState(false);
  const { get } = tree(rows);
  const apps = deleting.kind === "company" ? get(deleting.id) : [];
  const stages =
    deleting.kind === "application"
      ? get(deleting.id)
      : apps.flatMap((a) => get(a.id));
  return (
    <dialog
      ref={dialog}
      aria-busy={busy}
      aria-labelledby="delete-title"
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) close();
      }}
    >
      <h3 id="delete-title">
        {t("Delete")} {deleting.fields.name}?
      </h3>
      <p>
        {t("Private applications")}: {apps.length} · {t("Stages")}:{" "}
        {stages.length}
      </p>
      <div className="actions-pair">
        <button
          type="button"
          className="btn"
          autoFocus
          disabled={busy}
          onClick={close}
        >
          {t("Cancel")}
        </button>
        <Button
          label="Delete"
          style="danger"
          disabled={busy}
          click={async () => {
            setBusy(true);
            const deleted = await commit([
              {
                action: "delete",
                id: deleting.id,
                applications: apps.length,
                stages: stages.length,
              },
            ]);
            close();
            if (deleted) onDeleted();
          }}
        />
      </div>
    </dialog>
  );
}

function Workspace({ initial, owner }: { initial: State; owner: boolean }) {
  const [state, setState] = useState(initial),
    [prefs, setPrefs] = useState(initial.prefs),
    [page, setPage] = useState<Page>("board");
  const p = useRef(prefs);
  useEffect(watchSession, []);
  const [error, setError] = useState(0),
    [writer] = useState(
      () =>
        new Writer(
          initial.revision,
          (fresh) =>
            setState((old) => ("rows" in fresh ? fresh : { ...old, ...fresh })),
          setError,
        ),
    );
  const [edit, setEdit] = useState<Edit>(),
    [exchange, setExchange] = useState(""),
    [narrow, setNarrow] = useState(media.matches),
    [mobile, setMobile] = useState(false);
  const [navigation, setNavigation] = useState(0);
  const [systemDark, setSystemDark] = useState(
    () => matchMedia("(prefers-color-scheme:dark)").matches,
  );
  useEffect(() => {
    const scheme = matchMedia("(prefers-color-scheme:dark)");
    const apply = () => setSystemDark(scheme.matches);
    scheme.addEventListener("change", apply);
    return () => scheme.removeEventListener("change", apply);
  }, []);
  const theme =
    prefs.theme === "dark" ||
    ((!prefs.theme || prefs.theme === "system") && systemDark);
  const menuButton = useRef<HTMLButtonElement>(null);
  const [alertHost, setAlertHost] = useState<HTMLDialogElement | null>(null);
  const [drawerHost, setDrawerHost] = useState<HTMLElement | null>(null);
  const [deleting, setDeleting] = useState<Row>();
  const t = translate(prefs.lang);
  function change(f: Fields) {
    p.current = { ...p.current, ...f };
    setPrefs(p.current);
    writer.preferences(p.current);
  }
  useEffect(() => {
    const reset = () => {
      setNarrow(media.matches);
      setMobile(false);
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key === "Escape" && mobile) {
        setMobile(false);
        menuButton.current?.focus();
      }
    };
    const unload = (e: BeforeUnloadEvent) => {
      if (writer.pending) {
        e.preventDefault();
      }
    };
    media.addEventListener("change", reset);
    window.addEventListener("keydown", esc);
    window.addEventListener("beforeunload", unload);
    return () => {
      media.removeEventListener("change", reset);
      window.removeEventListener("keydown", esc);
      window.removeEventListener("beforeunload", unload);
    };
  }, [writer, mobile]);
  useEffect(() => {
    document.documentElement.lang = prefs.lang || "en";
    document.body.classList.toggle("dark", theme);
  }, [prefs.lang, theme]);
  function nav(key: Page) {
    setPage(key);
    setNavigation((n) => n + 1);
    setMobile(false);
    window.scrollTo(0, 0);
  }
  function created(e: Edit) {
    if (e.parent) {
      const open = new Set(
        (p.current.expanded || "").split(",").filter(Boolean),
      );
      open.add(e.parent.id);
      if (e.parent.parent) open.add(e.parent.parent);
      change({ expanded: [...open].join(",") });
    }
  }
  const commit = writer.send;
  return (
    <I18n.Provider value={t}>
      <div className="shell">
        <header className="top">
          <button
            type="button"
            className="brand"
            onClick={() => nav("board")}
            aria-label={t("Intervia home")}
          >
            <Brand />
          </button>
          {narrow && (
            <button
              type="button"
              ref={menuButton}
              id="burger"
              className="iconbtn burger"
              aria-label={t(mobile ? "Close menu" : "Toggle sidebar")}
              aria-expanded={mobile}
              aria-controls="sidebar"
              onClick={() => setMobile(!mobile)}
            >
              <Icon name={mobile ? "x" : "menu"} />
            </button>
          )}
        </header>
        <aside className={"side " + (mobile ? "open" : "")} id="sidebar">
          <nav className="nav" id="nav">
            {(Object.keys(pages) as Page[]).map((k) => (
              <button
                type="button"
                key={k}
                className={k === page ? "active" : ""}
                aria-current={k === page ? "page" : undefined}
                onClick={() => nav(k)}
              >
                <Icon name={icons[k]} />
                <span>{t(pages[k])}</span>
              </button>
            ))}
          </nav>
          <div className="spacer" />
          <button
            type="button"
            id="theme"
            className="theme-toggle"
            onClick={() => change({ theme: theme ? "light" : "dark" })}
          >
            <Icon name={theme ? "sun" : "moon"} />
            {t(theme ? "Light mode" : "Dark mode")}
          </button>
        </aside>
        <button
          type="button"
          aria-hidden="true"
          tabIndex={-1}
          className={"nav-backdrop " + (mobile ? "show" : "")}
          onClick={() => setMobile(false)}
        />
        <main className="main" inert={mobile}>
          <div
            className={page === "board" ? "content" : "content library"}
            id="content"
          >
            <AlertHost.Provider value={setAlertHost}>
              {page === "board" ? (
                <Board
                  state={state}
                  p={prefs}
                  commit={commit}
                  change={change}
                  edit={setEdit}
                  remove={setDeleting}
                />
              ) : page === "settings" ? (
                <Settings
                  owner={owner}
                  state={state}
                  prefs={prefs}
                  change={change}
                  exchange={setExchange}
                  commit={commit}
                  pending={() => writer.pending}
                  signout={async () => {
                    if (!writer.pending)
                      try {
                        await logout();
                      } catch {
                        setError(401);
                      }
                    else if (!writer.blocked) setError(425);
                  }}
                />
              ) : (
                <Directory
                  key={navigation}
                  page={page}
                  setPage={setPage}
                  state={state}
                  edit={setEdit}
                  commit={commit}
                  owner={owner}
                />
              )}
            </AlertHost.Provider>
          </div>
        </main>
      </div>
      <DrawerHost.Provider value={setDrawerHost}>
        {edit && (
          <Editor
            owner={owner}
            spec={edit}
            state={state}
            commit={commit}
            close={() => setEdit(undefined)}
            remove={setDeleting}
            created={created}
          />
        )}
        {exchange && (
          <Exchange
            pending={() => writer.pending}
            mode={exchange}
            state={state}
            commit={commit}
            close={() => setExchange("")}
            print={() => {
              setExchange("");
              nav("board");
              setTimeout(() => window.print(), 150);
            }}
          />
        )}
      </DrawerHost.Provider>
      {deleting && (
        <AlertHost.Provider value={setAlertHost}>
          <DeleteConfirmation
            deleting={deleting}
            rows={state.rows}
            commit={commit}
            close={() => setDeleting(undefined)}
            onDeleted={() => setEdit(undefined)}
          />
        </AlertHost.Provider>
      )}
      {!!error &&
        createPortal(
          <div className="failure" role="alert">
            {t(saveError(error))}
            {writer.blocked ? (
              <>
                {writer.retryable && (
                  <SaveRetry
                    writer={writer}
                    retry={() => {
                      setError(0);
                      writer.retry();
                    }}
                  />
                )}
                {error !== 429 && (
                  <Button label="Reload" click={() => location.reload()} />
                )}
              </>
            ) : (
              <Button label="Close" click={() => setError(0)} />
            )}
          </div>,
          alertHost ?? drawerHost ?? document.body,
        )}
    </I18n.Provider>
  );
}
const root = createRoot(document.getElementById("root")!);
window.addEventListener(
  "intervia:expired",
  () => {
    root.unmount();
    location.replace("/");
  },
  { once: true },
);
function LoadFailure({ delay }: { delay: number }) {
  const [wait] = useCooldown(delay);
  const t = translate(navigator.language.split("-")[0]);
  return (
    <main className="auth">
      <button
        type="button"
        className="btn"
        disabled={wait > 0}
        onClick={() => void start()}
      >
        {wait > 0
          ? waitMessage(t, wait)
          : t(delay ? "Retry" : "Connection failed. Retry")}
      </button>
    </main>
  );
}

async function start(known?: Session) {
  try {
    const session = known ?? (await identify());
    if (session.authenticated)
      root.render(<Workspace initial={await read()} owner={session.owner} />);
    else root.render(<SignIn session={session} open={start} />);
  } catch (e) {
    root.render(
      <LoadFailure
        key={Date.now()}
        delay={e instanceof RequestError ? e.retryAfter : 0}
      />,
    );
  }
}
window.addEventListener("pageshow", (event) => {
  if (event.persisted) location.reload();
});
await start();
