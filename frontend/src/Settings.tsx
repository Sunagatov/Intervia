import { useRef, useState } from "react";
import {
  UserRoundCog,
  Trash2,
  ShieldCheck,
  Sun,
  Columns2,
  Globe,
  Clock,
  ChevronRight,
  ChevronDown,
  SquareCheck,
  Layers,
  Factory,
  Tag,
  Download,
  Upload,
  LogOut,
  type LucideIcon,
} from "lucide-react";
import {
  norm,
  closedStatuses,
  unique,
  type State,
  type Fields,
  type Commit,
} from "./model";
import { appStatuses, types, industries } from "./words";
import { PolicyLinks, useT } from "./ui";
import { downloadFile } from "./download";
import { personalData, eraseAccount } from "./transport";
import { Members } from "./Members";
import { LibraryDialog } from "./LibraryDialog";

const groups = [
  {
    key: "statuses",
    label: "Application statuses",
    icon: SquareCheck,
    color: "lavender",
    defaults: appStatuses,
  },
  {
    key: "types",
    label: "Stage types",
    icon: Layers,
    color: "sky",
    defaults: types,
  },
  {
    key: "industries",
    label: "Industries",
    icon: Factory,
    color: "orange",
    defaults: industries,
  },
  {
    key: "categories",
    label: "Categories",
    icon: Tag,
    color: "pink",
    defaults: [],
  },
];

function Options({
  group,
  vocab,
  commit,
  close,
}: {
  group: (typeof groups)[number];
  vocab: State["vocab"];
  commit: Commit;
  close: () => void;
}) {
  const t = useT();
  const [error, fail] = useState(""),
    [busy, setBusy] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  const options = unique([...group.defaults, ...(vocab[group.key] || [])]);
  const closed = closedStatuses(vocab);
  return (
    <LibraryDialog title={group.label} close={close} busy={busy}>
      <div className="options" ref={list}>
        {options.map((val) => (
          <div className="line decision" key={val}>
            {t(val)}
            {group.key === "statuses" && closed.has(val) && (
              <small>{t("Closed")}</small>
            )}
          </div>
        ))}
      </div>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          const form = e.currentTarget,
            data = new FormData(form),
            name = String(data.get("name")).trim();
          if (!name) return fail("Enter a name.");
          if (options.some((x) => norm(x) === norm(name)))
            return fail("That name is already in use.");
          setBusy(true);
          const ok = await commit([
            {
              action: "vocab",
              kind: group.key,
              fields: { name, closed: String(data.has("closed")) },
            },
          ]);
          setBusy(false);
          if (ok) {
            fail("");
            form.reset();
            requestAnimationFrame(() =>
              list.current?.lastElementChild?.scrollIntoView({
                block: "nearest",
              }),
            );
          }
        }}
      >
        <div className="addValue">
          <input
            type="text"
            name="name"
            required
            disabled={busy}
            maxLength={100}
            aria-label={t("New value")}
            placeholder={t("New value")}
            onChange={() => fail("")}
          />
          <button className="btn primary" disabled={busy}>
            {t("Add")}
          </button>
        </div>
        {group.key === "statuses" && (
          <label className="terminal">
            <input type="checkbox" name="closed" disabled={busy} />
            {t("Treat this status as closed?")}
          </label>
        )}
        {error && <p role="alert">{t(error)}</p>}
      </form>
    </LibraryDialog>
  );
}

export function Settings({
  pending,
  owner,
  state,
  prefs,
  change,
  commit,
  exchange,
  signout,
}: {
  pending: () => boolean;
  owner: boolean;
  state: State;
  prefs: Fields;
  change: (f: Fields) => void;
  commit: Commit;
  exchange: (mode: string) => void;
  signout: () => void;
}) {
  const t = useT();
  const [privacy, setPrivacy] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [confirmation, setConfirmation] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function account(remove: boolean) {
    if (busy) return;
    if (pending()) return setError("Wait for saving to finish.");
    setBusy(true);
    setError("");
    try {
      if (remove) await eraseAccount(confirmation, state.revision);
      else downloadFile(await personalData(), "intervia.json");
    } catch {
      setError("Account action failed. Reload and try again.");
    } finally {
      setBusy(false);
    }
  }
  const [manage, setManage] = useState(false);
  const [group, setGroup] = useState<(typeof groups)[number]>(),
    [leaving, setLeaving] = useState(false);
  const row = (
    label: string,
    Icon: LucideIcon,
    color: string,
    onClick: () => void,
  ) => (
    <button
      key={label}
      className={"setting " + (color === "red" ? "red" : "")}
      onClick={onClick}
    >
      <span className={"seticon " + color}>
        <Icon />
      </span>
      <span>{t(label)}</span>
      <ChevronRight />
    </button>
  );
  return (
    <section className="prefs workspace-panel">
      <div className="pageheading">
        <h1>{t("Settings")}</h1>
      </div>
      <section className="settings-section">
        <h2>{t("General")}</h2>
        <div className="settingsgroup">
          <div className="setting appearance">
            <span className="seticon purple">
              <Sun />
            </span>
            <span>{t("Appearance")}</span>
            <div className="modes" role="group" aria-label={t("Appearance")}>
              {["System", "Light", "Dark"].map((mode) => (
                <button
                  key={mode}
                  aria-pressed={
                    (prefs.theme || "system") === mode.toLowerCase()
                  }
                  onClick={() => change({ theme: mode.toLowerCase() })}
                >
                  {t(mode)}
                </button>
              ))}
            </div>
          </div>
          <div className="setting appearance">
            <span className="seticon lavender">
              <Columns2 />
            </span>
            <span>{t("Interview layout")}</span>
            <div
              className="modes"
              role="group"
              aria-label={t("Interview layout")}
            >
              <button
                aria-pressed={prefs.layout !== "classic"}
                onClick={() => change({ layout: "split" })}
              >
                {t("Split view")}
              </button>
              <button
                aria-pressed={prefs.layout === "classic"}
                onClick={() => change({ layout: "classic" })}
              >
                {t("Classic")}
              </button>
            </div>
          </div>
          <label className="setting">
            <span className="seticon blue">
              <Globe />
            </span>
            <span>{t("Language")}</span>
            <span className="language">
              <select
                id="lang"
                aria-label={t("Language")}
                value={prefs.lang || "en"}
                onChange={(e) => change({ lang: e.target.value })}
              >
                <option value="en">English</option>
                <option value="ru">Русский</option>
              </select>
              <ChevronDown />
            </span>
          </label>
          <div className="setting">
            <span className="seticon mint">
              <Clock />
            </span>
            <span>{t("Time zone")}</span>
            <span className="zone">Europe/London</span>
          </div>
        </div>
      </section>
      <section className="settings-section">
        <h2>{t("Interview setup")}</h2>
        <div className="settingsgroup">
          {groups.map((g) => row(g.label, g.icon, g.color, () => setGroup(g)))}
        </div>
      </section>
      <section className="settings-section">
        <h2>{t("Data & account")}</h2>
        <div className="settingsgroup">
          {row("Import CSV", Download, "sky", () => exchange("import"))}
          {row("Export CSV", Upload, "lavender", () => exchange("export"))}
          {owner &&
            row("Member access", UserRoundCog, "purple", () => setManage(true))}
          {row("Privacy and personal data", ShieldCheck, "sky", () => {
            setError("");
            setPrivacy(true);
          })}
          {row("Sign out", LogOut, "red", () => setLeaving(true))}
        </div>
      </section>
      {privacy && (
        <LibraryDialog
          title="Privacy and personal data"
          close={() => setPrivacy(false)}
          busy={busy}
        >
          <p>
            {t(
              "Your applications, stages, contacts, notes and settings are private. Members see approved company names and logos. Only submitted names enter the administrator’s review queue.",
            )}
          </p>
          <p>
            {t(
              "Revoking access keeps your tracker. Deleting your account removes your live tracker. Shared companies remain. The daily cleanup removes access and review events older than 90 days.",
            )}
          </p>
          <p>
            {t(
              "The JSON file includes your complete tracker and settings, including hidden records. Keep it private.",
            )}
          </p>
          <p>
            {t(
              "Encrypted backups may contain earlier copies of your data. They have no automatic expiry date.",
            )}
          </p>
          <PolicyLinks lang={prefs.lang || "en"} />
          <button
            type="button"
            className="btn primary"
            disabled={busy}
            onClick={() => void account(false)}
          >
            {t("Download my data")}
          </button>
          {!owner && (
            <button
              type="button"
              className="btn danger"
              disabled={busy}
              onClick={() => {
                setPrivacy(false);
                setDeleting(true);
                setConfirmation("");
                setError("");
              }}
            >
              <Trash2 size={16} />
              {t("Delete my account")}
            </button>
          )}
          {error && <p role="alert">{t(error)}</p>}
        </LibraryDialog>
      )}
      {deleting && !owner && (
        <LibraryDialog
          title="Delete my account"
          close={() => setDeleting(false)}
          busy={busy}
        >
          <p>
            {t(
              "This removes your live tracker and sign-in access. Shared company names and logos remain. Download your data first.",
            )}
          </p>
          <p>
            {t(
              "Encrypted backups may contain earlier copies of your data. They have no automatic expiry date.",
            )}
          </p>
          <label className="field">
            {t("Type DELETE to confirm")}
            <input
              autoComplete="off"
              disabled={busy}
              value={confirmation}
              onChange={(e) => setConfirmation(e.target.value)}
            />
          </label>
          {error && <p role="alert">{t(error)}</p>}
          <footer>
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={() => setDeleting(false)}
            >
              {t("Cancel")}
            </button>
            <button
              type="button"
              className="btn danger"
              disabled={busy || confirmation !== "DELETE"}
              onClick={() => void account(true)}
            >
              {t("Delete my account")}
            </button>
          </footer>
        </LibraryDialog>
      )}
      {manage && owner && <Members close={() => setManage(false)} />}
      {group && (
        <Options
          group={group}
          vocab={state.vocab}
          commit={commit}
          close={() => setGroup(undefined)}
        />
      )}
      {leaving && (
        <LibraryDialog title="Sign out" close={() => setLeaving(false)}>
          <p>{t("Sign out of Intervia?")}</p>
          <footer>
            <button className="btn" onClick={() => setLeaving(false)}>
              {t("Cancel")}
            </button>
            <button
              className="btn primary"
              onClick={() => {
                setLeaving(false);
                signout();
              }}
            >
              {t("Sign out")}
            </button>
          </footer>
        </LibraryDialog>
      )}
    </section>
  );
}
