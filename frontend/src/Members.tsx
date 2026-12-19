import { useEffect, useState } from "react";
import { LibraryDialog } from "./LibraryDialog";
import { useCooldown, waitMessage } from "./useCooldown";
import { members, RequestError, type Member } from "./transport";
import { useT } from "./ui";

export function Members({ close }: { close: () => void }) {
  const t = useT();
  const [wait, cooldown] = useCooldown();
  const [attempt, reload] = useState(0);
  const [list, setList] = useState<Member[]>(),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const [email, setEmail] = useState("");
  useEffect(() => {
    let active = true;
    members().then(
      (data) => {
        if (active) setList(data);
      },
      (e: unknown) => {
        if (!active) return;
        if (e instanceof RequestError) cooldown(e.retryAfter);
        setError("Could not load access settings.");
      },
    );
    return () => {
      active = false;
    };
  }, [attempt, cooldown]);
  async function change(address: string, enabled: boolean) {
    if (
      busy ||
      wait > 0 ||
      (!enabled &&
        !confirm(t("Revoke access and keep this tracker?") + " " + address))
    )
      return;
    setBusy(true);
    setError("");
    try {
      setList(await members({ email: address, enabled }));
      setEmail("");
    } catch (e) {
      if (e instanceof RequestError && e.retryAfter) cooldown(e.retryAfter);
      else setError("Access change failed. Check the address and reload.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <LibraryDialog title="Member access" close={close} busy={busy}>
      <p>
        {t(
          "Only approved Google accounts can sign in. Use a Gmail or Google Workspace address. No email is sent.",
        )}
      </p>
      <form
        className="addValue"
        onSubmit={(e) => {
          e.preventDefault();
          void change(email.trim(), true);
        }}
      >
        <input
          type="email"
          required
          maxLength={254}
          placeholder={t("Google account email")}
          aria-label={t("Google account email")}
          value={email}
          disabled={busy || !list}
          onChange={(e) => setEmail(e.target.value)}
        />
        <button
          type="submit"
          className="btn primary"
          disabled={busy || wait > 0 || !list || !email.trim()}
        >
          {t("Allow")}
        </button>
      </form>
      {wait > 0 ? (
        <p role="status">{waitMessage(t, wait)}</p>
      ) : (
        error && (
          <p role="alert">
            {t(error)}{" "}
            {!list && (
              <button
                type="button"
                className="btn"
                onClick={() => {
                  setError("");
                  reload((n) => n + 1);
                }}
              >
                {t("Retry")}
              </button>
            )}
          </p>
        )
      )}
      {list?.length === 0 && <p>{t("Only you have access.")}</p>}
      <div className="options">
        {list?.map((m) => (
          <div key={m.email} className="line decision">
            <b>
              {m.email}
              <small className="member-status">
                {t(!m.enabled ? "Revoked" : m.joined ? "Active" : "Invited")}
              </small>
            </b>
            <button
              className={m.enabled ? "btn danger" : "btn lilac"}
              disabled={busy || wait > 0}
              onClick={() => void change(m.email, !m.enabled)}
            >
              {t(m.enabled ? "Revoke" : "Restore access")}
            </button>
          </div>
        ))}
      </div>
    </LibraryDialog>
  );
}
