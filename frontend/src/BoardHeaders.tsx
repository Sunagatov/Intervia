import { ListTree, PanelTop } from "lucide-react";
import type { Fields, Row } from "./model";
import { Badge, Icon, Logo, useT } from "./ui";

export function HeaderSwitch({
  grouped,
  change,
}: {
  grouped: boolean;
  change: (fields: Fields) => void;
}) {
  const t = useT();
  return (
    <div className="header-switch" role="group" aria-label={t("Board headers")}>
      <button
        type="button"
        aria-pressed={!grouped}
        title={t("Keep the company and role in view while scrolling")}
        onClick={() => grouped && change({ headers: "smart" })}
      >
        <PanelTop aria-hidden="true" />
        {t("Smart")}
      </button>
      <button
        type="button"
        aria-pressed={grouped}
        title={t("Indent headers by company, application and stage")}
        onClick={() => !grouped && change({ headers: "grouped" })}
      >
        <ListTree aria-hidden="true" />
        {t("Grouped")}
      </button>
    </div>
  );
}

export function progress(stages: Row[]) {
  const done = stages.filter((s) => s.fields.status === "Completed").length;
  return {
    count: done + "/" + stages.length,
    percent: (100 * done) / stages.length,
  };
}

export function Progress({ count, percent }: ReturnType<typeof progress>) {
  return (
    <span className="progress">
      <span className="bar">
        <i style={{ width: percent + "%" }} />
      </span>
      {count}
    </span>
  );
}

// A return to a parent's siblings starts a new run with its own column labels.
export function headerGroups(rows: Row[]) {
  const groups: Row[][] = [];
  for (const row of rows) {
    const last = groups.at(-1);
    if (last && last[0].kind === row.kind && last[0].parent === row.parent)
      last.push(row);
    else groups.push([row]);
  }
  return groups;
}

export function BoardHeader({
  first,
  byId,
  childrenOf,
  prefs,
}: {
  first: Row;
  byId: Map<string, Row>;
  childrenOf: (id: string) => Row[];
  prefs: Fields;
}) {
  const t = useT();
  const parent = first.parent ? byId.get(first.parent) : undefined;
  const role = parent?.kind === "application" ? parent : undefined;
  const company = role?.parent ? byId.get(role.parent) : parent;
  const stage = first.kind === "stage";
  const grouped = prefs.headers === "grouped";
  const showTrail = !grouped && company;
  const stages =
    showTrail && role && !prefs.noResult ? childrenOf(role.id) : [];
  return (
    <div
      className={showTrail ? "section-heading with-trail" : "section-heading"}
      aria-hidden="true"
    >
      {showTrail && (
        <div className="board-trail">
          <Logo row={company} />
          <strong title={company.fields.name}>{company.fields.name}</strong>
          <Badge status={company.fields.status} />
          {role && (
            <>
              <Icon name="chevron" />
              <Icon name="brief" />
              <strong title={role.fields.name}>{role.fields.name}</strong>
              <Badge status={role.fields.status} />
              {stages.length > 0 && <Progress {...progress(stages)} />}
            </>
          )}
        </div>
      )}
      <div className="row head" data-level={first.kind}>
        <div>
          {grouped && parent && <Icon name={stage ? "chat" : "brief"} />}
          {t(stage ? "Interview stage" : parent ? "Application" : "Company")}
        </div>
        <div>{t("Status")}</div>
        {!prefs.noDate && (
          <div>
            {t(
              stage
                ? "Date & time"
                : parent
                  ? "Location / date"
                  : "Applications",
            )}
          </div>
        )}
        {!prefs.noResult && <div>{t(stage ? "Result" : "Progress")}</div>}
      </div>
    </div>
  );
}
