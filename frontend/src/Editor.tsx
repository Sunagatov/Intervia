import { useEffect, useRef, useState } from "react";
import DOMPurify from "dompurify";
import { Button, Drawer, Logo, CompanyLinks, useT } from "./ui";
import {
  priorities,
  interviewFormats,
  isGmailThread,
  sources,
  unique,
  tree,
  norm,
  type Edit,
  type Commit,
  type State,
  type Row,
  type Fields,
} from "./model";
import {
  types,
  industries,
  results,
  companyStatuses,
  appStatuses,
  stageStatuses,
} from "./words";

const clean = (html: string) =>
  DOMPurify.sanitize(html, {
    ALLOWED_TAGS: [
      "strong",
      "b",
      "i",
      "em",
      "br",
      "p",
      "div",
      "ul",
      "ol",
      "li",
      "h3",
      "blockquote",
    ],
    ALLOWED_ATTR: [],
  });
const titles = {
  company: "New company",
  application: "New application",
  stage: "New stage",
  contact: "New contact",
};
export function Editor({
  owner,
  spec,
  state,
  commit,
  close,
  remove,
  created,
}: {
  owner: boolean;
  spec: Edit;
  state: State;
  commit: Commit;
  close: () => void;
  remove: (r: Row) => void;
  created: (e: Edit) => void;
}) {
  const { row, kind, parent } = spec,
    t = useT(),
    { get, byId } = tree(state.rows);
  const [catalog, setCatalog] = useState(
    spec.canonical || state.catalogue.find((c) => c.id === row?.catalog),
  );
  const f: Fields =
    row?.fields || (catalog ? { ...catalog.details, name: catalog.name } : {});
  const form = useRef<HTMLFormElement>(null),
    rich = useRef<HTMLDivElement>(null),
    changed = useRef(new Set<string>());
  const [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const [thread, setThread] = useState(f.gmailThread || "");
  const lastReferral = useRef(f.referralPerson);
  const timer = useRef<number>(0),
    sequence = useRef(0),
    inflight = useRef<Promise<boolean> | null>(null);
  const [initial] = useState(() => ({
    __html: f.notesHtml ? clean(f.notesHtml) : "",
  }));
  useEffect(() => {
    if (rich.current && !f.notesHtml) rich.current.innerText = f.notes || "";
    const unload = (e: BeforeUnloadEvent) => {
      if (changed.current.size) {
        e.preventDefault();
      }
    };
    window.addEventListener("beforeunload", unload);
    return () => {
      clearTimeout(timer.current);
      window.removeEventListener("beforeunload", unload);
    };
  }, [catalog]);
  async function submit(): Promise<boolean> {
    const el = form.current!;
    if (!el.checkValidity()) {
      setError("Check the highlighted fields.");
      return false;
    }
    const data = new FormData(el),
      links = data.getAll("links").map(String);
    data.delete("links");
    const propose =
      kind === "company" && !catalog ? data.has("propose") : undefined;
    data.delete("propose");
    const fields = Object.fromEntries(data) as Fields;
    if (
      fields.referralPerson?.trim() &&
      fields.referralPerson !== lastReferral.current
    ) {
      const matches = contacts.filter(
        (c) => norm(c.fields.name) === norm(fields.referralPerson),
      );
      if (matches.length === 1 && !links.includes(matches[0].id)) {
        links.push(matches[0].id);
        changed.current.add("links");
        const option = el.querySelector<HTMLOptionElement>(
          `#links option[value="${matches[0].id}"]`,
        );
        if (option) option.selected = true;
      }
    }
    if (!row || changed.current.has("notes")) {
      fields.notesHtml = clean(rich.current!.innerHTML);
      fields.notes = rich.current!.innerText;
    }
    const fail = (e: string) => {
      setError(e);
      return false;
    };
    if (!fields.name.trim()) return fail("Enter a name.");
    if (fields.gmailThread && !isGmailThread(fields.gmailThread))
      return fail("Paste a Gmail conversation link.");
    if (
      kind === "company" &&
      get("company").some(
        (c) => c.id !== row?.id && norm(c.fields.name) === norm(fields.name),
      )
    )
      return fail("This company is already on your board.");
    if (
      kind === "application" &&
      fields.salaryMin &&
      fields.salaryMax &&
      Number(fields.salaryMin) > Number(fields.salaryMax)
    )
      return fail("Minimum exceeds maximum.");
    for (const key of ["website", "careers", "url", "meeting", "linkedin"])
      if (fields[key] && !/^https?:\/\//i.test(fields[key]))
        return fail("Use HTTP or HTTPS links.");
    if (
      kind === "stage" &&
      !fields.date &&
      (fields.time || ["Scheduled", "Rescheduled"].includes(fields.status))
    )
      return fail("Enter a date.");
    // Existing records are patches. Defaults, browser-normalised text and
    // unedited contact selections must not replace data on the server.
    if (row) {
      for (const key of Object.keys(fields))
        if (!changed.current.has(key)) delete fields[key];
    } else setBusy(true);
    const seq = sequence.current;
    const id = row?.id || crypto.randomUUID();
    const ok = await commit([
      {
        action: row ? "edit" : "create",
        kind,
        id,
        parent: parent?.id,
        fields,
        links: !row || changed.current.has("links") ? links : undefined,
        catalog: catalog?.id,
        propose,
      },
    ]);
    if (seq === sequence.current) {
      if (ok) {
        if ("referralPerson" in fields)
          lastReferral.current = fields.referralPerson;
        changed.current.clear();
      }
      setError(ok ? "" : "Check name, links, date, London time and currency.");
    }
    setBusy(false);
    if (ok && !row) {
      created(spec);
      spec.onCreated?.(id);
      close();
    }
    return ok;
  }
  function flush() {
    clearTimeout(timer.current);
    return (inflight.current ??= submit());
  }
  function schedule(key: string) {
    changed.current.add(key);
    if (key === "notes") changed.current.add("notesHtml");
    if (key === "salaryMin" || key === "salaryMax")
      changed.current.add("currency");
    sequence.current++;
    inflight.current = null;
    clearTimeout(timer.current);
    if (row) timer.current = window.setTimeout(flush, 350);
  }
  async function leave() {
    if (busy) return;
    if (changed.current.size) {
      if (!row) {
        if (!confirm(t("Discard this new record?"))) return;
      } else {
        const seq = sequence.current;
        const ok = await flush();
        if (
          seq !== sequence.current ||
          (!ok && !confirm(t("Discard invalid edits?")))
        )
          return;
      }
    }
    close();
  }
  function field(
    label: string,
    key: string,
    type = "text",
    full = false,
    defaultValue = "",
    choices?: string[],
  ) {
    const numeric = type === "number";
    return (
      <div className={"field " + (full ? "full" : "")}>
        <label htmlFor={"f-" + key}>{t(label)}</label>
        <input
          id={"f-" + key}
          type={type}
          name={key}
          defaultValue={f[key] ?? defaultValue}
          required={key === "name"}
          readOnly={key === "name" && !!catalog}
          list={choices ? key + "-choices" : undefined}
          min={numeric ? (key === "duration" ? 1 : 0) : undefined}
          step={numeric ? (key === "duration" ? 1 : 0.01) : undefined}
          maxLength={key === "name" ? 250 : key === "aliases" ? 500 : 100000}
        />
        {choices && (
          <datalist id={key + "-choices"}>
            {unique(choices).map((o) => (
              <option key={o} value={o}>
                {t(o)}
              </option>
            ))}
          </datalist>
        )}
      </div>
    );
  }
  function select(
    label: string,
    key: string,
    options: string[],
    fallback = "",
  ) {
    return (
      <div className="field">
        <label htmlFor={"f-" + key}>{t(label)}</label>
        <select
          name={key}
          id={"f-" + key}
          required={key === "status"}
          defaultValue={f[key] ?? (row ? "" : fallback)}
        >
          <option value="">—</option>
          {unique([...options, f[key]]).map((o) => (
            <option key={o} value={o}>
              {t(o)}
            </option>
          ))}
        </select>
      </div>
    );
  }
  function area(label: string, key: string) {
    return (
      <div className="field full">
        <label htmlFor={"f-" + key}>{t(label)}</label>
        <textarea
          id={"f-" + key}
          name={key}
          maxLength={100000}
          defaultValue={f[key]}
        />
      </div>
    );
  }
  const contacts = get("contact");
  const suggestions = (key: string) =>
    state.rows
      .filter((r) => r.kind === "application")
      .map((r) => r.fields[key])
      .filter(Boolean);
  const people = contacts.length > 0 && (
    <div className="field full">
      <label htmlFor="links">
        {t(kind === "stage" ? "Interview contacts" : "Application contacts")}
      </label>
      <select id="links" name="links" multiple defaultValue={row?.links || []}>
        {contacts.map((c) => (
          <option key={c.id} value={c.id}>
            {c.fields.name}
            {c.fields.company ? " · " + c.fields.company : ""}
          </option>
        ))}
      </select>
    </div>
  );
  let catChoices: State["catalogue"] = [];
  if (kind === "company" && !row) {
    const used = new Set(get("company").map((r) => r.catalog));
    catChoices = state.catalogue.filter((c) => !used.has(c.id));
  }
  const notes = (
    <div className="field full">
      <label>{t("Notes")}</label>
      <div className="rich">
        <div className="rich-toolbar">
          {["bold", "italic", "insertUnorderedList", "formatBlock"].map(
            (cmd, i) => (
              <button
                key={cmd}
                type="button"
                onMouseDown={(e) => e.preventDefault()}
                aria-label={t(["Bold", "Italic", "List", "Heading"][i])}
                onClick={() => {
                  rich.current!.focus();
                  document.execCommand(cmd, false, i === 3 ? "h3" : undefined);
                  schedule("notes");
                }}
              >
                {
                  [
                    <b key="bold">B</b>,
                    <i key="italic">I</i>,
                    "☷ " + t("List"),
                    "H3",
                  ][i]
                }
              </button>
            ),
          )}
        </div>
        <div
          id="richNotes"
          ref={rich}
          role="textbox"
          tabIndex={0}
          aria-multiline="true"
          aria-label={t("Notes")}
          contentEditable={!busy}
          className="editable"
          dangerouslySetInnerHTML={initial}
          onPaste={(e) => {
            e.preventDefault();
            document.execCommand(
              "insertText",
              false,
              e.clipboardData.getData("text/plain"),
            );
          }}
          onDrop={(e) => e.preventDefault()}
        />
      </div>
    </div>
  );
  return (
    <Drawer
      label={
        kind === "stage"
          ? "Recruitment stage"
          : kind === "contact"
            ? "Contacts"
            : kind
      }
      title={row?.fields.name || t(titles[kind])}
      close={leave}
      error={error}
      footer={
        <>
          <div>
            {row && (
              <Button
                label="Delete"
                style="danger"
                icon="trash"
                click={() => {
                  if (
                    !changed.current.size ||
                    confirm(t("Discard edits before deleting?"))
                  ) {
                    clearTimeout(timer.current);
                    remove(row);
                  }
                }}
              />
            )}
          </div>
          <div className="actions-pair">
            <Button
              label={row ? "Close" : "Cancel"}
              click={leave}
              disabled={busy}
            />
            {!row && (
              <Button
                label="Create"
                icon="plus"
                style="primary"
                click={() => void submit()}
                disabled={busy}
              />
            )}
          </div>
        </>
      }
    >
      <form
        className="form"
        id="editForm"
        inert={busy}
        key={catalog?.id}
        ref={form}
        onSubmit={(e) => {
          e.preventDefault();
          if (busy) return;
          if (!row) void submit();
          else if (changed.current.size) void flush();
        }}
        onInput={(e) => {
          const target = e.target as HTMLInputElement;
          if (target.name) schedule(target.name);
          else if (rich.current?.contains(target)) schedule("notes");
        }}
      >
        {kind === "company" && (
          <>
            {!row && (
              <>
                {catChoices.length > 0 && (
                  <div className="field full">
                    <label>
                      {t("Company catalogue")}
                      <select
                        id="catalogSelect"
                        value={catalog?.id || ""}
                        onChange={(e) => {
                          if (
                            !changed.current.size ||
                            confirm(t("Discard this new record?"))
                          ) {
                            changed.current.clear();
                            setError("");
                            setCatalog(
                              catChoices.find((c) => c.id === e.target.value),
                            );
                          }
                        }}
                      >
                        <option value="">{t("New company")}</option>
                        {catChoices.map((o) => (
                          <option key={o.id} value={o.id}>
                            {o.name}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                )}
              </>
            )}
            {row && (
              <div className="company-profile full">
                <Logo row={row} />
                <CompanyLinks row={row} />
              </div>
            )}
            {field("Company name", "name", "text", true)}
            {!catalog && (
              <label className="notice field full sharing-choice">
                <span>
                  <input
                    type="checkbox"
                    name="propose"
                    defaultChecked={row ? row.review === "pending" : owner}
                  />{" "}
                  {t("Submit this name for review")}
                </span>
                <small>
                  {t(
                    "Off keeps the name private. If submitted, the administrator can share the name and logo with members. Your other details stay private.",
                  )}
                </small>
              </label>
            )}
            {select("Status", "status", companyStatuses, "Watching")}
            {field(
              "Industry",
              "industry",
              "text",
              false,
              row ? "" : "Technology",
              [...industries, ...(state.vocab.industries || [])],
            )}
            {field("Website", "website", "url")}
            {field("Careers page", "careers", "url")}
            {field("Company size", "size")}
            {select("Interest level", "interest", priorities)}
            {field("Expected compensation", "compensation")}
            {field("Cooldown until", "cooldown", "date")}
            {notes}
            {field(
              "Category",
              "category",
              "text",
              false,
              "",
              state.vocab.categories || [],
            )}
            {field("Also known as", "aliases")}
            {field("Logo initials", "logo")}
          </>
        )}
        {kind === "application" && (
          <>
            <div className="notice field full">
              {parent?.fields.name} · {t("Application")}
            </div>
            {field("Position", "name", "text", true)}
            {select(
              "Status",
              "status",
              [...appStatuses, ...(state.vocab.statuses || [])],
              "Interested",
            )}
            {field("Job ID", "jobId")}
            {field("Application date", "date", "date")}
            {field(
              "Department",
              "department",
              "text",
              false,
              "",
              suggestions("department"),
            )}
            {field("Team", "team", "text", false, "", suggestions("team"))}
            {field("Grade", "grade", "text", false, "", suggestions("grade"))}
            {select("Priority", "priority", priorities, "Medium")}
            {field("Location", "location")}
            {select("Working arrangement", "arrangement", [
              "Remote",
              "Hybrid",
              "On-site",
            ])}
            {select("Employment type", "employment", [
              "Permanent",
              "Contract",
              "Internship",
              "Other",
            ])}
            {select("Application source", "source", sources)}
            {field("Referral person", "referralPerson", "text", true, "", [
              ...contacts.map((c) => c.fields.name),
              ...suggestions("referralPerson"),
            ])}
            {field("Job URL", "url", "url", true)}
            <div className="field full">
              <div className="company-links">
                <label htmlFor="f-gmailThread">{t("Gmail thread")}</label>
                {isGmailThread(thread) && (
                  <a href={thread} target="_blank" rel="noopener noreferrer">
                    {t("Open in Gmail")} ↗
                  </a>
                )}
              </div>
              <input
                id="f-gmailThread"
                name="gmailThread"
                type="url"
                value={thread}
                placeholder="https://mail.google.com/mail/…"
                onChange={(e) => setThread(e.target.value.trim())}
              />
            </div>
            {field("Salary minimum", "salaryMin", "number")}
            {field("Salary maximum", "salaryMax", "number")}
            {field("Currency", "currency", "text", false, "GBP")}
            {field("Recruiter", "recruiter")}
            {field("CV version", "cv", "text", true)}
            {area("Job description", "description")}
            {notes}
            {people}
          </>
        )}
        {kind === "stage" && (
          <>
            <div className="notice field full">
              {byId.get(parent?.parent || "")?.fields.name} /{" "}
              {parent?.fields.name}
            </div>
            {field("Stage type", "name", "text", true, "", [
              ...types,
              ...(state.vocab.types || []),
              ...state.rows
                .filter((r) => r.kind === "stage")
                .map((r) => r.fields.name),
            ])}
            {select("Status", "status", stageStatuses, "Not scheduled")}
            {select("Result", "result", results, "Pending")}
            {field("Date", "date", "date")}
            {field("Time", "time", "time")}
            {field("Duration (minutes)", "duration", "number")}
            {select("Interview format", "interviewFormat", interviewFormats)}
            {select(
              "Personal score (1–10)",
              "score",
              Array.from({ length: 10 }, (_, i) => String(i + 1)),
            )}
            {field("Interviewer(s)", "interviewers", "text", true)}
            {field("Meeting link", "meeting", "url", true)}
            {area("Interview description", "description")}
            {notes}
            <div className="form-section">{t("Interview review")}</div>
            {area("Questions asked", "questions")}
            {area("Tasks", "tasks")}
            {area("Your answers", "answers")}
            {area("Interviewer feedback", "feedback")}
            {area("Personal feedback", "personalFeedback")}
            {people}
          </>
        )}
        {kind === "contact" && (
          <>
            {field("Name", "name", "text", true)}
            {field(
              "Company",
              "company",
              "text",
              false,
              "",
              get("company").map((c) => c.fields.name),
            )}
            {field("Position", "position")}
            {field("Email", "email", "email")}
            {field("Telephone", "phone", "tel")}
            {field("LinkedIn", "linkedin", "url")}
            {field("Telegram", "telegram")}
            {area("Relationship history", "history")}
            {notes}
          </>
        )}
      </form>
    </Drawer>
  );
}
