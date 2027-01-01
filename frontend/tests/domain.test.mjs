import test from "node:test";
import assert from "node:assert/strict";
import { parse, preview, report, changes, csvCell } from "../src/csv.ts";
import {
  view,
  upcoming,
  london,
  isGmailThread,
  moveVisible,
} from "../src/model.ts";
const rows = [
  { id: "c", kind: "company", fields: { name: "ABC", status: "Watching" } },
  {
    id: "a",
    parent: "c",
    kind: "application",
    fields: {
      name: "QA",
      jobId: "12",
      priority: "High",
      salaryMax: "50000",
      currency: "GBP",
      status: "Applied",
      date: "2025-12-31",
    },
  },
  {
    id: "s",
    parent: "a",
    kind: "stage",
    fields: {
      name: "Interview",
      date: "2026-07-01",
      time: "12:30",
      questions: "Дизайн",
      status: "Scheduled",
    },
  },
  {
    id: "h",
    parent: "a",
    kind: "stage",
    fields: {
      name: "Private",
      hidden: "true",
      status: "Scheduled",
      date: "2027-01-01",
    },
  },
  {
    id: "b",
    parent: "c",
    kind: "application",
    fields: { name: "Second", status: "Closed by employer" },
  },
  {
    id: "t",
    parent: "b",
    kind: "stage",
    fields: { name: "Later", date: "2027-01-01", status: "Scheduled" },
  },
].map((r) => ({ ...r, links: [] }));
const state = { rows, vocab: {}, catalogue: [] };
test("application details, interview format, filtering and CSV exchange", () => {
  const records = structuredClone(rows);
  const role = {
    team: "Money Movement",
    department: "Payments",
    grade: "L5",
    referralPerson: "Remy Taylor",
    gmailThread:
      "https://mail.google.com/mail/u/?authuser=user%40example.test#all/19a23456789abcd0",
  };
  Object.assign(records[1].fields, role);
  records[2].fields.interviewFormat = "Video call";
  const data = { ...state, rows: records };
  const filters = { ...role, interviewFormat: "Video call" };
  assert.deepEqual(
    view(data, filters).visible.map((r) => r.id),
    ["c", "a", "s"],
  );
  for (const key of [
    "grade",
    "department",
    "team",
    "referralPerson",
    "interviewFormat",
  ])
    assert.equal(
      view(data, { ...filters, [key]: "Missing" }).visible.length,
      0,
    );
  const csv = report(records);
  const [header, ...body] = parse(csv);
  assert.ok(body.every((r) => r.length === header.length));
  assert.equal(body[2][header.indexOf("Interview format")], "Video call");
  const imported = preview(csv, data).rows[0];
  assert.equal(imported.error || "", "");
  for (const [k, v] of Object.entries(role))
    assert.equal(imported.fields[k], v);
});
test("only Gmail conversation URLs can be opened or imported", () => {
  assert.ok(
    isGmailThread(
      "https://mail.google.com/mail/u/0/#inbox/FMfcgzQabcdefghijkl",
    ),
  );
  for (const url of [
    "javascript:alert(1)",
    "https://mail.google.com.evil.test/mail/u/0/#inbox/1234567890",
    "https://mail.google.com/mail/u/0/#inbox",
    "https://mail.google.com/mail/../foo#all/1234567890",
  ]) {
    assert.equal(isGmailThread(url), false);
    assert.ok(
      preview("Company,Position,Gmail thread\nA,B," + url, state).rows[0].error,
    );
  }
});
test("combined filters preserve ancestors and respect currency", () => {
  const p = {
    query: "дизайн",
    priority: "High",
    year: "2026",
    stage: "Interview",
    salary: "45000",
  };
  assert.deepEqual(
    view(state, p).visible.map((r) => r.id),
    ["c", "a", "s"],
  );
  assert.equal(view(state, { ...p, currency: "USD" }).visible.length, 0);
  assert.equal(view(state, { query: "Private" }).visible.length, 0);
  assert.equal(
    view(state, { query: "Private", hidden: "1" }).visible.length,
    3,
  );
});
test("London summer, winter and date only", () => {
  assert.equal(london(new Date("2026-07-01T11:30:00Z")), "2026-07-01 12:30");
  assert.equal(london(new Date("2026-12-01T11:30:00Z")), "2026-12-01 11:30");
  assert.equal(
    upcoming({ date: "2026-07-01", status: "Scheduled" }, "2026-07-01 23:59"),
    true,
  );
});
test("upcoming excludes past, terminal and hidden rounds", () => {
  const p = { quick: "Upcoming interviews" };
  assert.deepEqual(
    view(state, p, "2026-07-01 12:29").counts,
    [2, 1, 1, 0, 0, 1],
  );
  assert.equal(view(state, p, "2026-07-01 12:31").visible.length, 0);
  assert.equal(
    view(state, { ...p, hidden: "1" }, "2026-07-01 12:31").visible.length,
    3,
  );
});
test("strict CSV quoting and headers", () => {
  assert.deepEqual(parse('\uFEFF"A","Б,В"\r\n"line\n2","a""b"'), [
    ["A", "Б,В"],
    ["line\n2", 'a"b'],
  ]);
  for (const text of [
    '"oops',
    'a"b',
    '"hello"x',
    "Company,company,position",
    "Company,",
    "Position,Company,",
  ])
    assert.throws(() => preview(text, state));
});
test("review duplicate, repeated and malformed applications", () => {
  const p = preview(
    "company,Position,Job ID,Date,Type\nABC,QA,12,,Application\nABC,QA,12,,Application\nZ,Q,,2026-02-29,Application\nZ,Q,,,Stage",
    state,
  );
  assert.equal(p.excluded, 1);
  assert.equal(p.rows[0].match.id, "a");
  assert.equal(p.rows[1].match, undefined);
  assert.equal(p.rows[2].error, "Invalid date");
  assert.equal(changes(p.rows, state).length, 0);
  p.rows[0].action = "merge";
  p.rows[1].action = "create";
  assert.deepEqual(
    changes(p.rows, state).map((c) => c.action),
    ["merge", "create"],
  );
});
test("report includes hidden rows and guards formulas", () => {
  for (const v of ["=cmd", "+cmd", " -cmd", "@x", "\t=4", "\rfoo", "\nfoo"])
    assert.equal(csvCell(v)[1], "'");
  const text = report(rows);
  assert.equal(text[0], "\uFEFF");
  assert.equal(parse(text).length, 7);
  assert.match(text, /Private/);
});
test("directory links unique employer aliases and deduplicates stage contacts", async () => {
  const { directory } = await import("../src/relationships.ts");
  const row = (id, kind, fields = {}, parent, links = []) => ({
    id,
    kind,
    fields: { name: id, ...fields },
    parent,
    links,
  });
  const state = {
    rows: [
      row("c1", "company", { aliases: "Former; Ambiguous" }),
      row("other", "company", { aliases: "Ambiguous" }),
      row("one", "contact", { company: " former " }),
      row("two", "contact", { company: "Ambiguous" }),
      row("role", "application", {}, "c1", ["one"]),
      row("step", "stage", {}, "role", ["one", "two"]),
    ],
    catalogue: [{ id: "public", name: "Shared", details: {} }],
    vocab: { terminal: ["Archived"] },
  };
  const data = directory(state);
  assert.equal(data.employers.get("one").id, "c1");
  assert.equal(data.employers.has("two"), false);
  assert.deepEqual(
    data.contacts.map((contact) => contact.id),
    ["one", "two"],
  );
  assert.equal(data.jobs.get("one").length, 1);
  assert.equal(data.jobs.get("two")[0].id, "role");
  assert.equal(data.catalogue.length, 3);
  assert.ok(data.closed.has("Archived"));
});

test("end date alone excludes missing and cleared dates, including stages", () => {
  const data = structuredClone(state);
  data.rows[4].fields.date = "";
  data.rows[2].fields.date = "";
  const until = { to: "2025-12-31" };
  assert.deepEqual(
    view(data, until).visible.map((r) => r.id),
    ["c", "a", "s"],
  );
  assert.deepEqual(view(data, { ...until, stage: "Interview" }).visible, []);
  assert.deepEqual(view(data, { to: "2025-12-30" }).visible, []);
});

test("CSV uses the same unambiguous employer names as Contacts", () => {
  const data = structuredClone(state);
  data.rows[0].fields.aliases = "Former; Both | Other";
  data.rows.push({
    id: "other",
    kind: "company",
    fields: { name: "Other", aliases: "Both" },
    links: [],
  });
  const { rows } = preview(
    "Company,Position,Job ID\nformer,QA,12\nABC,QA,12\nFORMER,Designer,25\nBoth,Role,\nOther,Role,",
    data,
  );
  assert.equal(rows[0].match.id, "a");
  assert.equal(rows[1].match, undefined);
  assert.equal(rows[1].action, "skip");
  assert.ok(rows[3].error);
  rows[0].action = "merge";
  assert.deepEqual(
    changes(rows, data).map((c) => [c.action, c.parent]),
    [
      ["merge", "c"],
      ["create", "c"],
      ["create", "other"],
    ],
  );
});

test("preview flags invalid fields before a batch is sent", () => {
  const { rows } = preview(
    "Company,Position,Notes\nA,Role," + "n".repeat(100001) + "\nA,Other,Valid",
    state,
  );
  assert.ok(rows[0].error);
  assert.equal(changes(rows, state).length, 2);
  assert.equal(
    isGmailThread("https://mail.google.com/mail/u/../#all/1234567890"),
    false,
  );
});

test("two CSV records cannot merge into a single role with a blank job ID", () => {
  const data = structuredClone(state);
  delete data.rows[1].fields.jobId;
  const { rows } = preview(
    "Company,Position,Job ID\nABC,QA,45\nABC,QA,46",
    data,
  );
  assert.equal(rows[0].match.id, "a");
  assert.equal(rows[1].action, "skip");
  assert.equal(rows[1].match, undefined);
});

test("stage search and status must match a stage inside the date range", () => {
  for (const filter of [{ query: "дизайн" }, { status: "Scheduled" }]) {
    assert.deepEqual(view(state, { ...filter, year: "2025" }).visible, []);
    assert.deepEqual(
      view(state, { ...filter, year: "2026" }).visible.map((r) => r.id),
      ["c", "a", "s"],
    );
  }
  assert.deepEqual(
    view(state, { query: "QA", year: "2025" }).visible.map((r) => r.id),
    ["c", "a", "s"],
  );
});

test("typed imports distinguish malformed rows from excluded report records", () => {
  const p = preview(
    "Type,Company,Position\nCompany,Example,\nStage,Example,QA\n,Example,QA\nApplicaton,Example,QA\nCompany,Example\nApplication,Example,QA",
    state,
  );
  assert.equal(p.excluded, 2);
  assert.deepEqual(
    p.rows.map((r) => r.error),
    ["Invalid record type", "Invalid record type", "Column count", ""],
  );
  assert.equal(changes(p.rows, state).length, 2);
});

test("import matching handles job IDs, missing IDs and ambiguous repeats in either order", () => {
  const data = structuredClone(state);
  data.rows.push({
    ...data.rows[1],
    id: "other",
    fields: { name: "QA", jobId: "13" },
  });
  const p = preview(
    "Company,Position,Job ID\nABC,QA,99\nABC,QA,13\nABC,Renamed,12\nABC,QA,\nABC,QA,100\nX,First,\nX,First,1\nY,First,1",
    data,
  );
  assert.deepEqual(
    p.rows.map((r) => r.match?.id || r.action),
    ["create", "other", "a", "skip", "skip", "create", "skip", "create"],
  );
  const ambiguous = preview("Company,Position\nABC,QA", data).rows[0];
  assert.equal(ambiguous.match, undefined);
  assert.equal(ambiguous.action, "skip");
});

test("preview rejects embedded NULs before they can fail a whole import", () => {
  const p = preview("Company,Position,Notes\nX,Y,one\0two\nX,Y,ok", state);
  assert.ok(p.rows[0].error);
  assert.equal(p.rows[1].action, "create");
  assert.equal(changes(p.rows, state).length, 2);
});

test("manual moves preserve filtered, hidden and pinned sibling positions", () => {
  const all = ["A", "Hidden", "B", "Pinned", "C"].map((id) => ({ id }));
  const visible = [all[0], all[2], all[4]];
  assert.deepEqual(moveVisible(all, visible, "A", "C"), [
    "B",
    "Hidden",
    "C",
    "Pinned",
    "A",
  ]);
  assert.deepEqual(moveVisible(all, visible, "C", "A"), [
    "C",
    "Hidden",
    "A",
    "Pinned",
    "B",
  ]);
  for (const id of ["Hidden", "Pinned", "A", "missing"])
    assert.equal(moveVisible(all, visible, "A", id), undefined);
});

test("search ignores internal flags, markup and logo keys but includes notes and contact names", () => {
  const data = structuredClone(state);
  Object.assign(data.rows[0].fields, {
    notes: "Remark",
    notesHtml: "<strong>Remark</strong>",
    logoKey: "fbab".repeat(16),
    pinned: "true",
  });
  data.rows.push({
    kind: "contact",
    id: "z",
    links: [],
    fields: { name: "Alex" },
  });
  data.rows[1].links.push("z");
  for (const query of ["remark", "Alex"])
    assert.ok(view(data, { query }).visible.length);
  for (const query of ["<strong>", "fbab", "true"])
    assert.deepEqual(view(data, { query }).visible, []);
});

test("current catalogue names outrank private aliases in imports and contacts", async () => {
  const { directory } = await import("../src/relationships.ts");
  const data = structuredClone(state);
  data.rows[0].fields.aliases = "Orbit; Former";
  data.rows.push({
    id: "person",
    kind: "contact",
    fields: { name: "Recruiter", company: "Orbit" },
    links: [],
  });
  data.catalogue.push({ id: "shared", name: "Orbit", details: {} });
  const file = "Company,Position,Job ID\nORBIT,QA,12\nFormer,Analyst,33";
  const { rows } = preview(file, data);
  assert.equal(rows[0].action, "create");
  assert.equal(rows[0].match, undefined);
  const [company, role, other] = changes(rows, data);
  assert.equal(company.catalog, "shared");
  assert.equal(role.parent, company.id);
  assert.equal(other.parent, "c");
  assert.equal(directory(data).employers.has("person"), false);

  data.rows.push({ ...company, links: [] });
  assert.equal(directory(data).employers.get("person").id, company.id);
  const repeated = changes(preview(file, data).rows, data);
  assert.equal(repeated.length, 2);
  assert.equal(repeated[0].parent, company.id);
});

test("spreadsheet spacing alone is empty but note text keeps its formatting", () => {
  const csv =
    'Company,Position,Notes\nABC,QA, \u00a0\u202f \nABC,Second,"  Keep\nthis  "';
  const { rows } = preview(csv, state);
  assert.equal(rows[0].fields.notes, "");
  assert.equal(rows[1].fields.notes, "  Keep\nthis  ");
});
