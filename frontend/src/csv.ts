import {
  tree,
  isGmailThread,
  norm,
  priorities,
  type Fields,
  type State,
  type Change,
  type Row,
} from "./model.ts";
import { companyIndex } from "./relationships.ts";
import { appStatuses } from "./words.ts";
export function parse(text: string) {
  const rows: string[][] = [];
  let row: string[] = [],
    cell = "",
    quoted = false,
    closed = false;
  text = text.replace(/^\uFEFF/, "");
  function push() {
    row.push(cell);
    cell = "";
    closed = false;
  }
  function end() {
    push();
    if (row.some((s) => s.trim())) rows.push(row);
    row = [];
  }
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') {
        cell += '"';
        i++;
      } else {
        quoted = false;
        closed = true;
      }
      continue;
    }
    if (c === ",") push();
    else if (c === "\r" || c === "\n") {
      end();
      if (c === "\r" && text[i + 1] === "\n") i++;
    } else if (closed || (c === '"' && cell))
      throw new Error("Malformed CSV quotes");
    else if (c === '"') quoted = true;
    else cell += c;
  }
  if (quoted) throw new Error("Malformed CSV quotes");
  end();
  return rows;
}
export type Candidate = {
  line: number;
  company: string;
  alias?: string;
  fields: Fields;
  duplicate: boolean;
  match?: Row;
  action: "skip" | "create" | "merge";
  error?: string;
};
function validateRow(company: string, f: Fields, state: State) {
  const date = new Date(f.date + "T00:00:00Z");
  if (
    company.includes("\0") ||
    Object.values(f).some((value) => value.includes("\0"))
  )
    return "Invalid text";
  if (Object.values(f).some((value) => value.length > 100000))
    return "Field exceeds 100,000 characters";
  if (!company || !f.name || company.length > 250 || f.name.length > 250)
    return "Check company and position";
  if (
    f.status &&
    ![...appStatuses, ...(state.vocab.statuses || [])].includes(f.status)
  )
    return "Invalid status";
  if (f.priority && !priorities.includes(f.priority)) return "Invalid priority";
  if (f.gmailThread && !isGmailThread(f.gmailThread))
    return "Paste a Gmail conversation link.";
  if (
    f.date &&
    (!Number.isFinite(+date) ||
      date.toISOString().slice(0, 10) !== f.date ||
      f.date.startsWith("0000"))
  )
    return "Invalid date";
  return "";
}
// A missing job ID falls back to the title. Null marks a key shared by
// multiple applications or already seen in the file, so it cannot be merged.
function applicationIndex() {
  const entries = new Map<string, Row | null>();
  function keys(company: string, f: Fields) {
    const title = norm(f.name),
      job = norm(f.jobId);
    return {
      title: JSON.stringify([company, "title", title]),
      noJob: JSON.stringify([company, "noJob", title]),
      job: job && JSON.stringify([company, "job", job]),
    };
  }
  return {
    add(company: string, f: Fields, row: Row | null) {
      const { title, noJob, job } = keys(company, f);
      for (const key of [title, job || noJob])
        entries.set(key, entries.has(key) ? null : row);
    },
    find(company: string, f: Fields) {
      const { title, noJob, job } = keys(company, f);
      if (!job) return entries.get(title);
      if (!entries.has(noJob)) return entries.get(job);
      return entries.has(job) ? null : entries.get(noJob);
    },
  };
}

export function preview(text: string, state: State) {
  const [headers, ...lines] = parse(text);
  const keys = headers?.map(norm) || [];
  const columns = new Map(keys.map((key, i) => [key, i]));
  if (
    !keys.includes("company") ||
    !keys.includes("position") ||
    keys.some((k) => !k) ||
    columns.size !== keys.length
  )
    throw new Error("Check CSV headers");
  const { get } = tree(state.rows),
    companies = companyIndex(get("company"), state.catalogue),
    claimed = new Set<string>(),
    rows: Candidate[] = [],
    applications = applicationIndex();
  for (const company of get("company"))
    for (const role of get(company.id))
      applications.add(norm(company.fields.name), role.fields, role);
  let excluded = 0;
  for (const cells of lines) {
    const cell = (key: string) => cells[columns.get(key) ?? -1] || "";
    const val = (key: string) => cell(key).trim();
    const type = columns.has("type") ? norm(val("type")) : "application";
    const correctWidth = cells.length === keys.length;
    if (correctWidth && ["company", "stage", "contact"].includes(type)) {
      excluded++;
      continue;
    }
    const source = val("company"),
      target = companies.get(norm(source)),
      company = target?.fields.name || source,
      key = norm(company),
      f = {
        name: val("position"),
        status: val("status"),
        priority: val("priority"),
        date: val("date"),
        jobId: val("job id"),
        department: val("department"),
        team: val("team"),
        grade: val("grade"),
        referralPerson: val("referral person"),
        gmailThread: val("gmail thread"),
        notes: val("notes") ? cell("notes") : "",
      };
    const error = !correctWidth
      ? "Column count"
      : type !== "application"
        ? "Invalid record type"
        : target === null
          ? "Ambiguous company. Use its current name."
          : validateRow(company, f, state);
    const existing = error ? undefined : applications.find(key, f);
    const duplicate = existing !== undefined;
    const match = existing && !claimed.has(existing.id) ? existing : undefined;
    if (match) claimed.add(match.id);
    rows.push({
      line: rows.length + excluded + 2,
      company,
      alias: norm(source) !== key ? source : undefined,
      fields: f,
      duplicate,
      match,
      action: duplicate || error ? "skip" : "create",
      error,
    });
    if (!error) applications.add(key, f, null);
  }
  return { rows, excluded };
}
export function changes(rows: Candidate[], state: State) {
  const parents = new Map(
    tree(state.rows)
      .get("company")
      .map((r) => [norm(r.fields.name), r.id]),
  );
  const catalogue = new Map(state.catalogue.map((c) => [norm(c.name), c]));
  const commands: Change[] = [];
  for (const r of rows) {
    if (r.error || r.action === "skip" || (r.action === "merge" && !r.match))
      continue;
    const key = norm(r.company);
    if (!parents.has(key)) {
      const id = crypto.randomUUID(),
        canonical = catalogue.get(key);
      commands.push({
        action: "create",
        kind: "company",
        id,
        catalog: canonical?.id,
        fields: { name: canonical?.name || r.company, status: "Watching" },
      });
      parents.set(key, id);
    }
    const parent = parents.get(key)!;
    if (r.action === "merge" && r.match)
      commands.push({
        action: "merge",
        id: r.match.id,
        parent,
        fields: r.fields,
      });
    else
      commands.push({
        action: "create",
        kind: "application",
        id: crypto.randomUUID(),
        parent,
        fields: {
          ...r.fields,
          status: r.fields.status || "Interested",
          priority: r.fields.priority || "Medium",
        },
      });
  }
  return commands;
}
export function csvCell(value = "") {
  const safe = /^[\s\uFEFF]*[=+@-]|^[\t\r\n]/.test(value) ? "'" + value : value;
  return '"' + safe.replaceAll('"', '""') + '"';
}
// Report labels and their field keys in file order. Missing fields stay empty.
const reportColumns = {
  Type: "type",
  Company: "company",
  Position: "position",
  Stage: "stage",
  Status: "status",
  Date: "date",
  Time: "time",
  Result: "result",
  Priority: "priority",
  "Job ID": "jobId",
  Notes: "notes",
  Department: "department",
  Team: "team",
  Grade: "grade",
  "Referral person": "referralPerson",
  "Gmail thread": "gmailThread",
  "Interview format": "interviewFormat",
};
export function report(rows: Row[]) {
  const out = [Object.keys(reportColumns).map(csvCell).join(",")];
  const keys = Object.values(reportColumns);
  function write(fields: Fields) {
    out.push(keys.map((key) => csvCell(fields[key])).join(","));
  }
  const { get } = tree(rows);
  for (const { id, fields: c } of get("company")) {
    const company = c.name;
    write({ ...c, type: "Company", company });
    for (const a of get(id)) {
      const { name: position, jobId } = a.fields;
      write({ ...a.fields, type: "Application", company, position });
      for (const { fields: s } of get(a.id))
        write({ ...s, type: "Stage", company, position, jobId, stage: s.name });
    }
  }
  return "\uFEFF" + out.join("\r\n");
}
