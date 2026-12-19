import { useState } from "react";
import { norm, type Commit, type Row } from "./model";
import { LibraryDialog } from "./LibraryDialog";
import { Avatar } from "./Profile";
import { useT } from "./ui";

export function Review({
  pending,
  commit,
  close,
}: {
  pending: Row[];
  commit: Commit;
  close: () => void;
}) {
  const t = useT();
  const [choices, setChoices] = useState<Record<string, "approve" | "reject">>(
    {},
  );
  const [saving, setSaving] = useState(false),
    [error, setError] = useState(false),
    [query, search] = useState("");
  const visible = pending.filter((r) =>
    norm(r.fields.name).includes(norm(query)),
  );
  const selected = pending.filter((r) => choices[r.id]);
  async function save() {
    setSaving(true);
    setError(false);
    const decisions = selected.map(({ id, review }) => ({
      id,
      kind: review === "proposal" ? "proposal" : undefined,
      action: choices[id],
    }));
    if (await commit(decisions)) close();
    else {
      setSaving(false);
      setError(true);
    }
  }
  return (
    <LibraryDialog title="Company names" close={close} busy={saving}>
      <p>
        {t(
          "Approval shares the company name and any administrator-provided logo. Tracker details stay private.",
        )}
      </p>
      {pending.length > 0 ? (
        <input
          type="text"
          value={query}
          placeholder={t("Search companies")}
          aria-label={t("Search companies")}
          onChange={(e) => search(e.target.value)}
        />
      ) : (
        <p>{t("All caught up")}</p>
      )}
      {visible.length > 1 && (
        <button
          type="button"
          className="btn"
          disabled={saving}
          onClick={() => {
            const next = { ...choices };
            for (const row of visible) next[row.id] ??= "approve";
            setChoices(next);
          }}
        >
          {t("Approve remaining visible names")}
        </button>
      )}
      <div className="options">
        {!visible.length && pending.length > 0 && <p>{t("No matches")}</p>}
        {visible.map((row) => (
          <div className="line decision" key={row.id}>
            <Avatar row={row} />
            <b>
              {row.fields.name}
              {row.review === "proposal" && (
                <small className="member-status">
                  {t("Member submission")}
                </small>
              )}
            </b>
            {choices[row.id] ? (
              <>
                <small>
                  {t(choices[row.id] === "approve" ? "Approve" : "Reject")}
                </small>
                <button
                  className="btn"
                  disabled={saving}
                  onClick={() => {
                    const next = { ...choices };
                    delete next[row.id];
                    setChoices(next);
                  }}
                >
                  {t("Undo")}
                </button>
              </>
            ) : (
              (["reject", "approve"] as const).map((action) => (
                <button
                  key={action}
                  className={
                    "btn " + (action === "approve" ? "lilac" : "danger")
                  }
                  disabled={saving}
                  onClick={() => setChoices({ ...choices, [row.id]: action })}
                >
                  {t(action === "approve" ? "Approve" : "Reject")}
                </button>
              ))
            )}
          </div>
        ))}
      </div>
      {error && (
        <p role="alert">
          {t("No decisions were saved. Check the pending names.")}
        </p>
      )}
      <footer>
        <button className="btn" disabled={saving} onClick={close}>
          {t("Cancel")}
        </button>
        <button
          className="btn primary"
          disabled={saving || !selected.length}
          onClick={save}
        >
          {t("Save decisions")} ({selected.length})
        </button>
      </footer>
    </LibraryDialog>
  );
}
