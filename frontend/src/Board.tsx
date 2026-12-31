import {
  useState,
  useMemo,
  useRef,
  useLayoutEffect,
  useEffect,
  type MouseEvent,
  type KeyboardEvent,
} from "react";
import {
  BoardHeader,
  HeaderSwitch,
  Progress,
  progress,
  headerGroups,
} from "./BoardHeaders";
import { SplitBoard } from "./SplitBoard";
import { UserRound, Video } from "lucide-react";
import { Icon, Button, Badge, Logo, useT } from "./ui";
import {
  tree,
  tabs,
  filterKeys,
  moveVisible,
  view,
  london,
  sources,
  interviewFormats,
  unique,
  priorities,
  type Row,
  type Fields,
  type State,
  type Edit,
  type Commit,
} from "./model";
import {
  tone,
  companyStatuses,
  appStatuses,
  stageStatuses,
  industries,
  types,
} from "./words";
type Action = [string, string, () => void];
type Menu = {
  actions: Action[];
  target: HTMLElement;
  x?: number;
  y?: number;
  keyboard: boolean;
};
function Popup({ menu, close }: { menu: Menu; close: () => void }) {
  const t = useT(),
    ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const box = ref.current!,
      r = menu.target.getBoundingClientRect();
    box.style.left =
      Math.max(
        8,
        Math.min(
          menu.x ?? r.right - box.offsetWidth,
          innerWidth - box.offsetWidth - 8,
        ),
      ) + "px";
    box.style.top =
      Math.max(
        8,
        Math.min(menu.y ?? r.bottom + 5, innerHeight - box.offsetHeight - 8),
      ) + "px";
    if (menu.keyboard) box.querySelector("button")?.focus();
    const outside = (e: PointerEvent) => {
      if (!box.contains(e.target as Node)) close();
    };
    const dismiss = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        close();
      }
    };
    window.addEventListener("pointerdown", outside);
    window.addEventListener("keydown", dismiss);
    return () => {
      window.removeEventListener("pointerdown", outside);
      window.removeEventListener("keydown", dismiss);
    };
  }, [menu, close]);
  return (
    <div
      id="menu"
      role="menu"
      tabIndex={-1}
      className="menu show"
      ref={ref}
      onKeyDown={(e) => {
        const list = [...e.currentTarget.querySelectorAll("button")];
        if (["ArrowDown", "ArrowUp"].includes(e.key)) {
          e.preventDefault();
          list[
            (list.indexOf(e.target as HTMLButtonElement) +
              (e.key === "ArrowDown" ? 1 : -1) +
              list.length) %
              list.length
          ].focus();
        }
      }}
    >
      {menu.actions.map(([label, icon, run]) => (
        <button
          type="button"
          key={label}
          role="menuitem"
          onClick={() => {
            close();
            run();
          }}
        >
          <Icon name={icon} />
          {t(label)}
        </button>
      ))}
    </div>
  );
}
function StageIcon({ name, split }: { name: string; split: boolean }) {
  if (/coding|technical|assessment/i.test(name)) return <Icon name="code" />;
  if (/design/i.test(name)) return <Icon name="layers" />;
  if (/offer/i.test(name)) return <Icon name="brief" />;
  if (split && /recruiter/i.test(name)) return <UserRound />;
  if (split && /prep call|mock interview/i.test(name)) return <Video />;
  return <Icon name="chat" />;
}

export function Board({
  state,
  p,
  change,
  commit,
  edit,
  remove,
}: {
  state: State;
  p: Fields;
  change: (f: Fields) => void;
  commit: Commit;
  edit: (e: Edit) => void;
  remove: (r: Row) => void;
}) {
  const t = useT(),
    [menu, setMenu] = useState<Menu>(),
    drag = useRef<Row | null>(null);
  const [now, setNow] = useState(() => london());
  useEffect(() => {
    const id = setInterval(() => setNow(london()), 60000);
    return () => clearInterval(id);
  }, []);
  const { get, byId, visible, active, shown, counts } = useMemo(
    () => view(state, p, now),
    [state, p, now],
  );
  const split = p.layout !== "classic";
  const [selection, setSelection] = useState<{
    id?: string;
    expanded?: Set<string>;
  }>({});
  const matches = useMemo(
    () => (split ? tree(visible).get : get),
    [visible, split, get],
  );
  const companies = split ? matches("company") : [];
  const selected = companies.find((row) => row.id === selection.id);
  const company = selected ?? companies[0];
  const applications = company ? matches(company.id) : [];
  const available = split
    ? applications.map((r) => r.id)
    : visible.filter((r) => r.kind !== "stage").map((r) => r.id);
  const first = applications.find((row) => matches(row.id).length);
  const savedOpen = selected ? selection.expanded : undefined;
  const open = split
    ? (savedOpen ?? new Set(first ? [first.id] : []))
    : new Set((p.expanded || "").split(",").filter(Boolean));
  function expand(ids: string[], show: boolean) {
    const next = new Set(open);
    ids.forEach((id) => (show ? next.add(id) : next.delete(id)));
    if (split) setSelection({ id: company?.id, expanded: next });
    else change({ expanded: [...next].join(",") });
  }
  const toggle = (id: string) => expand([id], !open.has(id));
  const editRow = (r: Row) =>
    edit({ kind: r.kind, row: r, parent: byId.get(r.parent || "") });
  const collapse = available.some((id) => open.has(id));
  const viewMenu: Action[] = [
    [
      collapse ? "Collapse all" : "Expand all",
      "expand",
      () => expand(available, !collapse),
    ],
    [
      p.hidden ? "Hide hidden" : "Show hidden",
      p.hidden ? "eyeoff" : "eye",
      () => change({ hidden: p.hidden ? "" : "1" }),
    ],
    [
      p.noDate ? "Show date & time" : "Hide date & time",
      "columns",
      () => change({ noDate: p.noDate ? "" : "1" }),
    ],
    [
      p.noResult ? "Show result / progress" : "Hide result / progress",
      "columns",
      () => change({ noResult: p.noResult ? "" : "1" }),
    ],
  ];
  function filter(key: string, value: string) {
    if (split) {
      setSelection({});
      change({ [key]: value });
      return;
    }
    const next = { ...p, [key]: value };
    const expanded = view(state, next, now)
      .visible.filter((r) => r.kind !== "stage")
      .map((r) => r.id)
      .join(",");
    change({ [key]: value, expanded });
  }
  function select(label: string, k: string, choices: string[]) {
    return (
      <label>
        {t(label)}
        <select value={p[k] || ""} onChange={(e) => filter(k, e.target.value)}>
          <option value="">{t("All")}</option>
          {unique([...choices, p[k]]).map((s) => (
            <option key={s} value={s}>
              {[
                "company",
                "position",
                "location",
                "department",
                "team",
                "grade",
                "referralPerson",
              ].includes(k)
                ? s
                : t(s)}
            </option>
          ))}
        </select>
      </label>
    );
  }
  const vals = (kind: string, key: string) =>
    unique(
      state.rows.filter((r) => r.kind === kind).map((r) => r.fields[key]),
    ).sort((a, b) => a.localeCompare(b));
  const chronological = p.quick === tabs[2];
  function movable(row: Row) {
    if (
      (row.kind === "company" && p.sort === "name") ||
      (row.kind === "stage" && chronological)
    )
      return [];
    return visible.filter(
      (other) =>
        other.kind === row.kind &&
        other.parent === row.parent &&
        (other.fields.pinned === "true") === (row.fields.pinned === "true"),
    );
  }
  function move(row: Row, target: Row) {
    const order = moveVisible(
      get(row.parent || row.kind),
      movable(row),
      row.id,
      target.id,
    );
    if (order) void commit([{ action: "order", id: row.id, order }]);
  }
  function addStage(parent: Row) {
    edit({
      kind: "stage",
      parent,
      onCreated: split ? () => expand([parent.id], true) : undefined,
    });
  }
  function context(
    e: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>,
    r: Row,
  ) {
    e.preventDefault();
    e.stopPropagation();
    const { fields: f, kind, id } = r;
    const flip = (key: string) =>
      void commit([
        {
          action: "edit",
          id,
          fields: { [key]: f[key] === "true" ? "false" : "true" },
        },
      ]);
    const siblings = movable(r),
      at = siblings.indexOf(r);
    const actions: Action[] = [["Open details", "edit", () => editRow(r)]];
    if (kind === "company")
      actions.push(
        [
          "Add application",
          "plus",
          () =>
            edit({
              kind: "application",
              parent: r,
              onCreated:
                split && company?.id !== r.id
                  ? () => setSelection({ id: r.id })
                  : undefined,
            }),
        ],
        [
          f.pinned === "true" ? "Unpin company" : "Pin company",
          "pin",
          () => flip("pinned"),
        ],
      );
    if (kind === "application")
      actions.push(["Add stage", "plus", () => addStage(r)]);
    if (kind === "stage")
      actions.push([
        "Duplicate stage",
        "copy",
        () =>
          void commit([
            {
              action: "create",
              id: crypto.randomUUID(),
              kind,
              parent: r.parent,
              fields: f,
              links: r.links,
            },
          ]),
      ]);
    actions.push([
      f.hidden === "true" ? "Show" : "Hide",
      f.hidden === "true" ? "eye" : "eyeoff",
      () => flip("hidden"),
    ]);
    if (at > 0)
      actions.push(["Move up", "up", () => move(r, siblings[at - 1])]);
    if (at >= 0 && at < siblings.length - 1)
      actions.push(["Move down", "down", () => move(r, siblings[at + 1])]);
    actions.push(["Delete", "trash", () => remove(r)]);
    const point =
      "clientX" in e && e.type === "contextmenu"
        ? { x: e.clientX, y: e.clientY }
        : {};
    setMenu({
      target: e.currentTarget,
      actions,
      keyboard: e.type === "keydown" || e.detail === 0,
      ...point,
    });
  }
  const dateFormat = new Intl.DateTimeFormat(
    p.lang === "ru" ? "ru-RU" : "en-GB",
    { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" },
  );
  const childrenOf = (id: string) => get(id).filter(shown);
  function renderRow(r: Row) {
    const { kind, id, fields: f } = r,
      isCompany = kind === "company",
      stage = kind === "stage",
      expanded = open.has(id);
    const children = childrenOf(id);
    const ongoing = isCompany ? children.filter(active).length : 0;
    const applications =
      children.length +
      " " +
      t(children.length === 1 ? "application" : "applications");
    const date = f.date ? dateFormat.format(new Date(f.date)) : "—";
    const schedule = stage
      ? [f.time, f.duration && f.duration + " " + t("min")]
          .filter(Boolean)
          .join(" · ")
      : "";
    const toggleBtn = (
      <button
        type="button"
        className={"toggle " + (expanded ? "open" : "")}
        onClick={() => toggle(id)}
        aria-expanded={expanded}
        aria-label={t(expanded ? "Collapse" : "Expand")}
      >
        <Icon name="chevron" />
      </button>
    );
    const sub = isCompany
      ? [t(f.industry || "Other"), p.noDate && applications]
          .filter(Boolean)
          .join(" · ")
      : split
        ? !stage && f.location
        : stage
          ? t(f.interviewFormat || "")
          : [p.noDate && f.location, f.jobId, f.grade, f.department, f.team]
              .filter(Boolean)
              .join(" · ");
    const title = (
      <button
        type="button"
        className="titlewrap record-name"
        onClick={() => editRow(r)}
        title={t("Open details")}
      >
        <strong>{stage ? t(f.name) : f.name}</strong>
        {sub && <small>{sub}</small>}
      </button>
    );
    const completion =
      kind === "application" && children.length ? progress(children) : null;
    const activity = ongoing ? ongoing + " " + t("active") : "";
    const result = stage ? (
      <Badge status={f.result} />
    ) : completion ? (
      <Progress {...completion} />
    ) : (
      activity || "—"
    );
    const detail = isCompany ? applications : stage ? date : f.location;
    const secondLine = stage ? schedule : !isCompany && f.date ? date : "";
    const outcome = stage
      ? t(f.result || "")
      : completion
        ? completion.count + " " + t("stages")
        : activity;
    const showDate = !p.noDate && (!split || stage);
    const meta = [
      !stage && showDate && detail,
      !isCompany && showDate && f.date && date,
      showDate && schedule,
      !p.noResult && outcome,
    ]
      .filter(Boolean)
      .join(" · ");
    const activate = () => (stage ? editRow(r) : toggle(id));
    return (
      <div
        key={id}
        className={"row " + kind + (f.hidden === "true" ? " hiddenrow" : "")}
        role="treeitem"
        aria-level={split ? (stage ? 2 : 1) : isCompany ? 1 : stage ? 3 : 2}
        tabIndex={0}
        data-record-id={id}
        data-tone={stage ? undefined : tone(f.status)}
        aria-expanded={stage ? undefined : expanded}
        onClick={(e) => {
          if (!(e.target as Element).closest("button")) activate();
        }}
        onContextMenu={(e) => context(e, r)}
        onKeyDown={(e) => {
          if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10"))
            context(e, r);
          else if (
            e.target === e.currentTarget &&
            ["Enter", " "].includes(e.key)
          ) {
            e.preventDefault();
            activate();
          }
        }}
        draggable={stage && !chronological}
        onDragStart={(e) => {
          if (!stage || chronological) return;
          drag.current = r;
          e.dataTransfer.setData("text/plain", id);
          e.currentTarget.classList.add("dragging");
        }}
        onDragEnd={(e) => {
          drag.current = null;
          e.currentTarget.classList.remove("dragging");
        }}
        onDragOver={(e) => {
          if (stage && drag.current?.parent === r.parent) {
            e.preventDefault();
            e.currentTarget.classList.add("dropmark");
          }
        }}
        onDragLeave={(e) => e.currentTarget.classList.remove("dropmark")}
        onDrop={(e) => {
          e.preventDefault();
          e.currentTarget.classList.remove("dropmark");
          if (stage && drag.current?.parent === r.parent && drag.current)
            move(drag.current, r);
        }}
      >
        <div className="name">
          {isCompany ? (
            <>
              {toggleBtn}
              <Logo row={r} />
              {title}
            </>
          ) : (
            <div className="indent">
              {!split && <i className="tree" />}
              {!stage && toggleBtn}
              {(!split || stage) && (
                <span className="stageicon">
                  {stage ? (
                    <StageIcon name={f.name} split={split} />
                  ) : (
                    <Icon name="brief" />
                  )}
                </span>
              )}
              {title}
            </div>
          )}
        </div>
        <div className="cell-status">
          <Badge status={f.status} />
        </div>
        {showDate && (
          <div className="date cell-date">
            {detail || "—"}
            {secondLine && <span className="date-clock">{secondLine}</span>}
          </div>
        )}
        <div
          className={"muted cell-result" + (p.noResult ? " col-hidden" : "")}
        >
          {result}
        </div>
        <div className="row-actions">
          {isCompany && f.pinned === "true" && (
            <span className="pinned-marker" title={t("Pinned")}>
              <Icon name="pin" />
            </span>
          )}
          <button
            type="button"
            onClick={(e) => context(e, r)}
            aria-label={t("More")}
            title={t("More")}
          >
            <Icon name="more" />
          </button>
        </div>
        <div className="mobilemeta">{meta}</div>
      </div>
    );
  }
  const grouped = p.headers === "grouped";
  const cols = [
    "minmax(0,2.5fr)",
    "minmax(104px,1.2fr)",
    !p.noDate && "minmax(106px,1.15fr)",
    !p.noResult && "minmax(118px,.9fr)",
    "50px",
  ]
    .filter(Boolean)
    .join(" ");
  const rows = split
    ? []
    : visible.filter(
        (r) =>
          !r.parent ||
          (open.has(r.parent) &&
            (r.kind !== "stage" || open.has(byId.get(r.parent)!.parent!))),
      );
  const quickFilters = (
    <div className="tabs">
      {tabs.map((l, i) => (
        <button
          type="button"
          key={l}
          aria-pressed={(p.quick || "All") === l}
          title={t(
            l === "Upcoming interviews" ? "Upcoming stages" : "Applications",
          )}
          className={"tab " + ((p.quick || "All") === l ? "active" : "")}
          onClick={() => filter("quick", l)}
        >
          {t(l)} <span className="pillcount">{counts[i]}</span>
        </button>
      ))}
    </div>
  );
  const search = (
    <div className="search">
      <Icon name="search" />
      <input
        id="search"
        placeholder={
          split
            ? t("Search companies") + "…"
            : t("Search companies, roles, stages…")
        }
        aria-label={t("Search records")}
        value={p.query || ""}
        onChange={(e) => filter("query", e.target.value)}
      />
    </div>
  );
  const tools = (
    <>
      <button
        type="button"
        className="btn compact add-company"
        aria-label={t("New company")}
        title={t("New company")}
        onClick={() =>
          edit({
            kind: "company",
            onCreated: split ? (id) => setSelection({ id }) : undefined,
          })
        }
      >
        <Icon name="plus" />
      </button>
      <button
        type="button"
        className="btn compact"
        aria-label={t("View options")}
        title={t("View options")}
        onClick={(e) =>
          setMenu({
            target: e.currentTarget,
            actions: viewMenu,
            keyboard: !e.detail,
          })
        }
      >
        <Icon name="more" />
      </button>
    </>
  );
  const filters = p.filters && (
    <div className="filters" id="filters">
      {select("Company", "company", vals("company", "name"))}
      {select("Position", "position", vals("application", "name"))}
      {select("Status", "status", [
        ...companyStatuses,
        ...appStatuses,
        ...stageStatuses,
        ...(state.vocab.statuses || []),
      ])}
      {select("Industry", "industry", [
        ...industries,
        ...vals("company", "industry"),
      ])}
      {select("Priority", "priority", priorities)}
      {select(
        "Year",
        "year",
        unique(state.rows.map((r) => r.fields.date?.slice(0, 4))).sort((a, b) =>
          a.localeCompare(b),
        ),
      )}
      {select("Stage type", "stage", [...types, ...vals("stage", "name")])}
      {select("Interview format", "interviewFormat", interviewFormats)}
      {select("Location", "location", vals("application", "location"))}
      {select("Application source", "source", sources)}
      {select(
        "Referral person",
        "referralPerson",
        vals("application", "referralPerson"),
      )}
      {select("Department", "department", vals("application", "department"))}
      {select("Team", "team", vals("application", "team"))}
      {select("Grade", "grade", vals("application", "grade"))}
      <label>
        {t("Sort")}
        <select
          value={p.sort || "manual"}
          onChange={(e) => change({ sort: e.target.value })}
        >
          <option value="manual">{t("Manual order")}</option>
          <option value="name">{t("Company name")}</option>
        </select>
      </label>
      {["from", "to", "salary"].map((k, i) => (
        <label key={k}>
          {t(["From", "To", "Min salary"][i])}
          <input
            type={i === 2 ? "number" : "date"}
            min={i === 2 ? 0 : undefined}
            placeholder={i === 2 ? "GBP" : undefined}
            style={i === 2 ? { width: 100 } : undefined}
            value={p[k] || ""}
            onChange={(e) => filter(k, e.target.value)}
          />
        </label>
      ))}
      {p.salary && (
        <label>
          {t("Currency")}
          <select
            value={p.currency || "GBP"}
            onChange={(e) => filter("currency", e.target.value)}
          >
            {unique(["GBP", ...vals("application", "currency")]).map((s) => (
              <option key={s}>{s}</option>
            ))}
          </select>
        </label>
      )}
      <Button
        label="Reset"
        icon="x"
        click={() => {
          setSelection({});
          change(Object.fromEntries(filterKeys.map((k) => [k, ""])));
        }}
      />
    </div>
  );
  const empty = (
    <div className="empty">
      {t(
        state.rows.some((r) => r.kind === "company")
          ? "No matching records. Try clearing the filters."
          : "Use + to add your first company.",
      )}
    </div>
  );
  const toggleFilters = () => change({ filters: p.filters ? "" : "1" });
  return (
    <section className={split ? "split-board workspace-panel" : "board"}>
      {split ? (
        <>
          {p.filters && (
            <div className="split-filters">
              {quickFilters}
              {filters}
            </div>
          )}
          <SplitBoard
            selected={selected}
            select={(id) => setSelection({ id })}
            prefs={p}
            matches={matches}
            childrenOf={childrenOf}
            context={context}
            edit={edit}
            addStage={addStage}
            open={open}
            renderRow={renderRow}
            search={search}
            tools={tools}
            empty={empty}
            toggleFilters={toggleFilters}
          />
        </>
      ) : (
        <>
          {quickFilters}
          <div className="toolbar">
            {search}
            <Button label="Filters" icon="filter" click={toggleFilters} />
            <div className="right">
              <HeaderSwitch grouped={grouped} change={change} />
              {tools}
            </div>
          </div>
          {filters}
          <div
            className="table"
            data-headers={grouped ? "grouped" : "smart"}
            style={{ "--cols": cols } as React.CSSProperties}
          >
            <div
              id="rows"
              role="tree"
              tabIndex={-1}
              aria-label={t("Interviews")}
            >
              {rows.length
                ? headerGroups(rows).map((group) => (
                    <div
                      key={group[0].id}
                      className="board-section"
                      role="presentation"
                    >
                      <BoardHeader
                        first={group[0]}
                        byId={byId}
                        childrenOf={childrenOf}
                        prefs={p}
                      />
                      {group.map(renderRow)}
                    </div>
                  ))
                : empty}
            </div>
          </div>
        </>
      )}
      {menu && (
        <Popup
          menu={menu}
          close={() => {
            menu.target.focus({ preventScroll: true });
            setMenu(undefined);
          }}
        />
      )}
    </section>
  );
}
