import {
  Fragment,
  useRef,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import { ArrowLeft } from "lucide-react";
import { filterKeys, type Edit, type Fields, type Row } from "./model";
import { Badge, Button, Icon, Logo, useT } from "./ui";
import "./split.css";

type Props = {
  prefs: Fields;
  selected?: Row;
  select: (id?: string) => void;
  matches: (id: string) => Row[];
  childrenOf: (id: string) => Row[];
  context: (
    e: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>,
    row: Row,
  ) => void;
  edit: (e: Edit) => void;
  addStage: (row: Row) => void;
  open: Set<string>;
  renderRow: (row: Row) => ReactNode;
  search: ReactNode;
  tools: ReactNode;
  empty: ReactNode;
  toggleFilters: () => void;
};

function ApplicationList({
  company,
  prefs,
  matches,
  open,
  renderRow,
  addStage,
}: Pick<Props, "prefs" | "matches" | "open" | "renderRow" | "addStage"> & {
  company: Row;
}) {
  const t = useT();
  const roles = matches(company.id);
  if (!roles.length) return <p className="empty">{t("No applications yet")}</p>;
  return (
    <div
      className="split-apps"
      role="tree"
      aria-label={t("Applications")}
      data-date={!prefs.noDate}
      data-result={!prefs.noResult}
    >
      <div className="split-head" aria-hidden="true">
        <span>{t("Application")}</span>
        <span>{t("Status")}</span>
        {!prefs.noResult && <span>{t("Progress")}</span>}
      </div>
      {roles.map((role) => {
        const stages = matches(role.id);
        return (
          <Fragment key={role.id}>
            {renderRow(role)}
            {open.has(role.id) && (
              <div
                className="split-stages"
                role="group"
                aria-label={role.fields.name}
              >
                {stages.length ? (
                  <>
                    <div className="split-head" aria-hidden="true">
                      <span>{t("Interview stage")}</span>
                      <span>{t("Status")}</span>
                      {!prefs.noDate && <span>{t("Date & time")}</span>}
                      {!prefs.noResult && <span>{t("Result")}</span>}
                    </div>
                    {stages.map(renderRow)}
                  </>
                ) : (
                  <div className="split-empty">
                    {t("No stages yet")}
                    <Button
                      label="Add stage"
                      icon="plus"
                      click={() => addStage(role)}
                    />
                  </div>
                )}
              </div>
            )}
          </Fragment>
        );
      })}
    </div>
  );
}

export function SplitBoard(props: Props) {
  const {
    selected,
    matches,
    select,
    prefs,
    childrenOf,
    context,
    edit,
    tools,
    search,
    empty,
    toggleFilters,
  } = props;
  const t = useT();
  const companies = matches("company");
  const company = selected ?? companies[0];
  const lastChoice = useRef<HTMLButtonElement>(null);
  const back = useRef<HTMLButtonElement>(null);
  const title = useRef<HTMLButtonElement>(null);
  const filtered = filterKeys.some(
    (k) =>
      prefs[k] &&
      !["query", "currency"].includes(k) &&
      prefs[k] !== "All" &&
      prefs[k] !== "manual",
  );
  function count(row: Row) {
    const total = childrenOf(row.id).length;
    return total + " " + t(total === 1 ? "application" : "applications");
  }
  return (
    <div className="split-panes" id="rows" data-detail={!!selected}>
      <section className="company-pane" aria-label={t("Companies")}>
        <div className="pageheading">
          <h1>{t("Companies")}</h1>
          {tools}
        </div>
        <div className="searchbar company-search">
          {search}
          <button
            type="button"
            className="iconbtn"
            aria-label={t("Filters")}
            title={t("Filters")}
            data-filtered={filtered}
            aria-expanded={!!prefs.filters}
            onClick={toggleFilters}
          >
            <Icon name="filter" />
          </button>
        </div>
        <div className="company-list">
          <div className="split-head" aria-hidden="true">
            <span>{t("Company")}</span>
            <span>{t("Status")}</span>
          </div>
          {companies.length
            ? companies.map((row) => (
                <button
                  type="button"
                  key={row.id}
                  className="company-choice"
                  data-record-id={row.id}
                  data-hidden={row.fields.hidden === "true"}
                  aria-current={company === row ? "true" : undefined}
                  onContextMenu={(e) => context(e, row)}
                  onKeyDown={(e) => {
                    if (
                      e.key === "ContextMenu" ||
                      (e.shiftKey && e.key === "F10")
                    )
                      context(e, row);
                  }}
                  onClick={(e) => {
                    lastChoice.current = e.currentTarget;
                    select(row.id);
                    const keyboard = e.detail === 0;
                    requestAnimationFrame(() => {
                      if (back.current?.offsetWidth)
                        back.current.focus({ preventScroll: true });
                      else if (keyboard)
                        title.current?.focus({ preventScroll: true });
                    });
                  }}
                >
                  <Logo row={row} />
                  <span className="company-name">
                    <strong title={row.fields.name}>{row.fields.name}</strong>
                    <small>
                      {row.fields.pinned === "true" && <Icon name="pin" />}
                      {count(row)}
                    </small>
                  </span>
                  <span>
                    <Badge status={row.fields.status} />
                  </span>
                </button>
              ))
            : empty}
        </div>
      </section>
      {company && (
        <section
          className="application-pane"
          key={company.id}
          aria-label={company.fields.name}
        >
          <div className="selected-heading">
            <button
              type="button"
              ref={back}
              className="iconbtn back-to-companies"
              aria-label={t("Back to companies")}
              onClick={() => {
                select();
                requestAnimationFrame(() => lastChoice.current?.focus());
              }}
            >
              <ArrowLeft />
            </button>
            <Logo row={company} />
            <button
              className="company-name"
              ref={title}
              type="button"
              title={t("Open details")}
              onClick={() => edit({ kind: "company", row: company })}
            >
              <strong title={company.fields.name}>{company.fields.name}</strong>
              <small>{count(company)}</small>
            </button>
            <button
              type="button"
              className="iconbtn new-application"
              title={t("Add application")}
              aria-label={t("Add application")}
              onClick={() => edit({ kind: "application", parent: company })}
            >
              <Icon name="plus" />
            </button>
            <button
              type="button"
              className="iconbtn"
              aria-label={t("More")}
              title={t("More")}
              onClick={(e) => context(e, company)}
            >
              <Icon name="more" />
            </button>
          </div>
          <ApplicationList {...props} company={company} />
        </section>
      )}
    </div>
  );
}
