import { useState, useRef, useMemo } from "react";
import { downloadFile } from "./download";
import { checkSession } from "./transport";
import { Drawer, Button, useT } from "./ui";
import { preview, report, changes, type Candidate } from "./csv";
import { norm, type State, type Commit } from "./model";
export function Exchange({
  pending,
  state,
  commit,
  mode,
  close,
  print,
}: {
  pending: () => boolean;
  state: State;
  commit: Commit;
  mode: string;
  close: () => void;
  print: () => void;
}) {
  const t = useT(),
    [rows, setRows] = useState<Candidate[]>(),
    [excluded, setExcluded] = useState(0),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [result, setResult] = useState("");
  const selection = useRef(0);
  const [reviewedNames, setReviewedNames] = useState<string[]>([]);
  const names = useMemo(() => {
    const seen = new Set(state.catalogue.map((c) => norm(c.name)));
    for (const row of state.rows)
      if (row.kind === "company") seen.add(norm(row.fields.name));
    const result: string[] = [];
    for (const row of rows ?? []) {
      const key = norm(row.company);
      if (row.action === "create" && !row.error && !seen.has(key)) {
        seen.add(key);
        result.push(row.company);
      }
    }
    return result;
  }, [rows, state]);
  // Consent covers only the exact names the user saw, even after row choices change.
  const propose =
    names.length > 0 &&
    names.length === reviewedNames.length &&
    names.every((name, i) => name === reviewedNames[i]);

  async function authorized(action: () => void) {
    if (busy) return;
    if (pending()) return setError("Wait for saving to finish.");
    const current = ++selection.current;
    setBusy(true);
    setError("");
    try {
      await checkSession();
      if (current === selection.current) action();
    } catch {
      if (current === selection.current)
        setError("Could not verify your session. Try again.");
    } finally {
      if (current === selection.current) setBusy(false);
    }
  }
  function download() {
    downloadFile(
      new Blob([report(state.rows)], { type: "text/csv;charset=utf-8" }),
      "intervia.csv",
    );
  }
  async function load(file?: File) {
    const current = ++selection.current;
    setError("");
    setRows(undefined);
    setReviewedNames([]);
    if (!file) return;
    if (
      !file.name.toLowerCase().endsWith(".csv") ||
      file.size > 5 * 1024 * 1024
    ) {
      setError("Choose a CSV up to 5 MB.");
      return;
    }
    try {
      const buffer = await file.arrayBuffer();
      if (current !== selection.current) return;
      const next = preview(
        new TextDecoder("utf-8", { fatal: true }).decode(buffer),
        state,
      );
      setRows(next.rows);
      setExcluded(next.excluded);
    } catch (e) {
      if (current === selection.current)
        setError(
          e instanceof Error && !(e instanceof TypeError)
            ? e.message
            : "Invalid file",
        );
    }
  }
  if (mode === "export")
    return (
      <Drawer
        label="Data management"
        title={t("Export your board")}
        error={error}
        close={() => {
          selection.current++;
          close();
        }}
        footer={
          <>
            <Button
              label="Print / PDF"
              disabled={busy}
              click={() => void authorized(print)}
            />
            <Button
              label="Download CSV"
              disabled={busy}
              icon="download"
              style="primary"
              click={() => void authorized(download)}
            />
          </>
        }
      >
        <p>
          {t(
            "CSV includes hidden records. It is a report of selected fields, not a full backup.",
          )}
        </p>
        <p>
          {t(
            "Print uses the visible board, including filters and expanded rows.",
          )}
        </p>
      </Drawer>
    );
  const count = (action: string) =>
    rows?.filter((r) => r.action === action && !r.error).length || 0;
  const summary =
    t("Created") +
    " " +
    count("create") +
    " · " +
    t("Merged") +
    " " +
    count("merge") +
    " · " +
    t("Skipped") +
    " " +
    count("skip") +
    " · " +
    t("Invalid") +
    " " +
    (rows?.filter((r) => r.error).length || 0) +
    " · " +
    t("Excluded") +
    " " +
    excluded;
  async function submit() {
    if (!rows || busy) return;
    setError("");
    const commands = changes(rows, state);
    for (const command of commands)
      if (command.kind === "company" && !command.catalog)
        command.propose = propose;
    if (commands.length > 2000) {
      setError("This batch is too large. Split it into smaller groups.");
      return;
    }
    if (!commands.length || !confirm(t("Apply the reviewed changes?"))) return;
    setBusy(true);
    if (await commit(commands)) setResult(summary);
    setBusy(false);
  }
  return (
    <Drawer
      label="Data management"
      title={t("Import records")}
      close={() => {
        if (!busy) close();
      }}
      error={error}
      footer={
        <>
          <Button
            label={result ? "Close" : "Cancel"}
            click={close}
            disabled={busy}
          />
          {!result && (
            <Button
              style="primary"
              label="Confirm import"
              click={submit}
              disabled={busy || !(count("create") + count("merge"))}
            />
          )}
        </>
      }
    >
      {result ? (
        <output>{result}</output>
      ) : (
        <>
          <div className="notice">
            {t("Applications only. Required headers")} Company, Position.{" "}
            {t("Optional")} Status, Date (YYYY-MM-DD), Priority, Job ID, Notes,
            Department, Team, Grade, Referral person, Gmail thread. CSV · UTF-8
            · 5 MB.
          </div>
          <input
            id="csvFile"
            type="file"
            accept=".csv"
            disabled={busy}
            onChange={(e) => void load(e.target.files?.[0])}
          />
          {rows && (
            <>
              {names.length > 0 && (
                <div className="notice">
                  <label>
                    <input
                      type="checkbox"
                      checked={propose}
                      disabled={busy}
                      onChange={(e) =>
                        setReviewedNames(e.target.checked ? names : [])
                      }
                    />{" "}
                    {t("Submit new company names for review")}
                  </label>
                  <p>
                    {t(
                      "Off keeps the name private. If submitted, the administrator can share the name and logo with members. Your other details stay private.",
                    )}
                  </p>
                  <details open={propose}>
                    <summary>
                      {t(propose ? "Names to submit" : "Private names")} (
                      {names.length})
                    </summary>
                    <ul>
                      {names.map((name) => (
                        <li key={name}>{name}</li>
                      ))}
                    </ul>
                  </details>
                </div>
              )}
              <output>
                {t("Valid")} {rows.filter((r) => !r.error).length} ·{" "}
                {t("Duplicates")} {rows.filter((r) => r.duplicate).length} ·{" "}
                {t("Invalid")} {rows.filter((r) => r.error).length} ·{" "}
                {t("Excluded")} {excluded}
              </output>
              <p>
                {t(
                  "Merge replaces only the non-empty fields shown for one existing application.",
                )}
              </p>
              {rows.map((r, i) => (
                <div className="preview" key={r.line}>
                  <strong>
                    {r.alias && r.alias + " → "}
                    {r.company} · {r.fields.name}
                  </strong>{" "}
                  {r.duplicate && t("Duplicate")}
                  <p>{Object.values(r.fields).filter(Boolean).join(" · ")}</p>
                  {r.error ? (
                    <strong>{t(r.error)}</strong>
                  ) : (
                    <select
                      disabled={busy}
                      aria-label={r.company + " " + r.fields.name}
                      value={r.action}
                      onChange={(e) =>
                        setRows(
                          rows.map((x, j) =>
                            j === i
                              ? {
                                  ...x,
                                  action: e.target.value as Candidate["action"],
                                }
                              : x,
                          ),
                        )
                      }
                    >
                      <option value="skip">{t("Skip")}</option>
                      <option value="create">{t("Create")}</option>
                      {r.match && <option value="merge">{t("Merge")}</option>}
                    </select>
                  )}
                </div>
              ))}
            </>
          )}
        </>
      )}
    </Drawer>
  );
}
