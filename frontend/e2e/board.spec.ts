import { test, expect, type Page, type BrowserContext } from "@playwright/test";
const unique = () => crypto.randomUUID().slice(0, 8);
const owner = "board@example.test";
async function signIn(p: Page) {
  await p.goto("/");
  await p.locator("[name=email]").fill(owner);
  await p.locator("[name=password]").fill(process.env.TEST_PASSWORD!);
  await p.getByRole("button", { name: "Sign in" }).click();
  await expect(p.locator("#rows")).toBeVisible();
}

// Keep one disposable owner session in memory per worker so quick UI tests
// stay below the sign-in limit. Each test still opens a fresh browser context.
let workspaceCookies:
  Awaited<ReturnType<BrowserContext["cookies"]>> | undefined;
async function openWorkspace(p: Page) {
  if (!workspaceCookies) {
    await signIn(p);
    workspaceCookies = await p.context().cookies();
    return;
  }
  await p.context().addCookies(workspaceCookies);
  await p.goto("/");
  await expect(p.locator("#rows")).toBeVisible();
}

async function idle(p: Page) {
  await p.waitForTimeout(500);
  await p.waitForLoadState("networkidle");
}
// The disposable owner also runs imports. Fast workers can exhaust the
// six bulk writes per minute before the final fixture is created.
async function seedBoard(
  p: Page,
  options: Parameters<Page["request"]["post"]>[1],
) {
  let response = await p.request.post("/api/board", options);
  if (response.status() === 429) {
    const delay = Number(response.headers()["retry-after"]);
    expect(Number.isInteger(delay) && delay > 0 && delay <= 60).toBe(true);
    test.setTimeout(test.info().timeout + delay * 1000);
    await p.waitForTimeout(delay * 1000);
    response = await p.request.post("/api/board", options);
  }
  expect(response.status()).toBe(200);
}

async function chooseLayout(p: Page, layout: "Classic" | "Split view") {
  const target = p.locator(layout === "Classic" ? ".board" : ".split-board");
  if (await target.isVisible()) return;
  if (await p.locator("#burger").isVisible())
    await p.locator("#burger").click();
  await p.getByRole("button", { name: "Settings", exact: true }).click();
  await p
    .getByRole("group", { name: "Interview layout" })
    .getByRole("button", { name: layout })
    .click();
  await p.locator(".top .brand").click();
  await expect(target).toBeVisible();
  await idle(p);
}

async function add(p: Page, name: string) {
  await p.locator("#search").fill("");
  await p.locator(".add-company").click();
  await p.locator("#f-name").fill(name);
  await p.getByRole("button", { name: "Create" }).click();
  await expect(p.locator("#drawer")).toHaveCount(0);
}
async function action(p: Page, name: string) {
  await p.locator("#menu").getByRole("menuitem", { name, exact: true }).click();
}
test("authentication, CSRF and logout", async ({ page: p }) => {
  expect((await p.request.get("/api/board")).status()).toBe(401);
  await p.goto("/");
  await p.locator("[name=email]").fill("other@example.test");
  await p.locator("[name=password]").fill("invalid");
  await p.locator("form button").click();
  await expect(p.getByRole("alert")).toBeVisible();
  let sessionReads = 0;
  p.on("request", (req) => {
    if (req.url().endsWith("/api/session")) sessionReads++;
  });
  await signIn(p);
  // Fetch the anonymous token, then refresh it once after password sign-in.
  expect(sessionReads).toBe(2);
  expect((await p.request.post("/api/board", { data: {} })).status()).toBe(403);
  const res = await p.request.get("/api/board");
  expect(res.headers()["cache-control"]).toContain("no-store");
  await p.locator("#nav button").last().click();
  await p.getByText("Sign out", { exact: true }).click();
  await p
    .locator("dialog")
    .getByRole("button", { name: "Sign out", exact: true })
    .click();
  await expect(p.locator("[name=password]")).toBeVisible();
  expect((await p.request.get("/api/board")).status()).toBe(401);
});
test("split view defaults for existing headers and keeps repeated applications distinct", async ({
  page: p,
}) => {
  await openWorkspace(p);
  const { csrf } = await (await p.request.get("/api/session")).json();
  const { revision } = await (await p.request.get("/api/board")).json();
  const company = crypto.randomUUID(),
    other = crypto.randomUUID();
  const roles = [crypto.randomUUID(), crypto.randomUUID()];
  const name = "Studio " + unique();
  const panel = "Panel " + unique();
  await seedBoard(p, {
    headers: { "X-CSRF-TOKEN": csrf },
    data: {
      revision,
      request: crypto.randomUUID(),
      commands: [
        {
          action: "create",
          kind: "company",
          id: company,
          fields: { name, status: "Active" },
        },
        {
          action: "create",
          kind: "company",
          id: other,
          fields: { name: name + " East", status: "Active" },
        },
        ...roles.map((id) => ({
          action: "create",
          kind: "application",
          parent: company,
          id,
          fields: { name: "Engineer", status: "Applied" },
        })),
        ...Array.from({ length: 22 }, (_, i) => ({
          action: "create",
          kind: "stage",
          id: crypto.randomUUID(),
          parent: roles[i === 21 ? 1 : 0],
          fields: {
            name: panel + " " + i,
            status: "Completed",
            result: "Passed",
          },
        })),
      ],
    },
  });
  const fresh = await (await p.request.get("/api/board")).json();
  const legacy = await p.request.post("/api/board", {
    headers: { "X-CSRF-TOKEN": csrf },
    data: {
      revision: fresh.revision,
      request: crypto.randomUUID(),
      commands: [{ action: "prefs", fields: { headers: "grouped" } }],
    },
  });
  expect(legacy.status()).toBe(200);
  await p.reload();
  await expect(p.locator(".split-board")).toBeVisible();
  const search = p.locator("#search");
  await search.fill(name);
  const choices = p.locator(".company-choice");
  await expect(choices).toHaveCount(2);
  await choices.first().press("Enter");
  await expect(p.locator(".selected-heading .company-name")).toBeFocused();
  await expect(p.locator(".row.application")).toHaveCount(2);
  await expect(p.locator(".row.stage")).toHaveCount(21);
  await expect(p.locator(".progress")).toHaveText(["21/21", "1/1"]);
  const heads = p.locator(".split-apps .split-head");
  expect((await heads.first().boundingBox())!.y).toBe(
    (await p.locator(".company-list .split-head").boundingBox())!.y,
  );
  await p.locator(".row.stage").nth(13).scrollIntoViewIfNeeded();
  const footer = p.getByRole("contentinfo");
  await expect(footer).not.toBeInViewport({ ratio: 0.01 });
  await expect(
    footer.getByRole("link", { name: "Send feedback" }),
  ).toHaveAttribute("href", /^mailto:[^?]+\?subject=Intervia%20feedback$/);
  await expect(heads.first()).toBeInViewport({ ratio: 1 });
  await expect(heads.last()).toBeInViewport({ ratio: 1 });
  expect((await heads.last().boundingBox())!.y).toBeGreaterThan(
    (await heads.first().boundingBox())!.y,
  );
  const applications = p.locator(".split-apps");
  await applications.evaluate((pane) => (pane.scrollTop = pane.scrollHeight));
  await applications.hover();
  await p.mouse.wheel(0, 500);
  await expect(footer).toBeInViewport({ ratio: 0.99 });
  await expect(p.locator(".top .brand")).toBeInViewport({ ratio: 1 });
  const bar = (await p.locator(".top").boundingBox())!;
  await search.focus();
  expect((await search.boundingBox())!.y).toBeGreaterThanOrEqual(
    bar.y + bar.height,
  );
  await p.evaluate(() => window.scrollTo(0, 0));
  await expect(footer).not.toBeInViewport({ ratio: 0.01 });
  await p.locator(".application .toggle").first().click();
  await p.locator(".application .toggle").last().click();
  await expect(p.locator(".row.stage")).toHaveCount(1);
  await expect(p.locator(".row.stage")).toContainText(panel + " 21");
  await choices.last().click();
  await expect(p.locator(".row.stage")).toHaveCount(0);
  await expect(p.getByText("No applications yet")).toBeVisible();
  await p.getByRole("button", { name: "Add application", exact: true }).click();
  await p.locator("#f-name").fill("Designer");
  await p.getByRole("button", { name: "Create", exact: true }).click();
  await expect(p.locator(".row.application")).toHaveCount(1);
  await p.locator(".application .toggle").click();
  await p.getByRole("button", { name: "Add stage", exact: true }).click();
  await p.locator("#f-name").fill("Design review");
  await p.locator("#f-date").fill("2030-05-01");
  await p.locator("#f-time").fill("14:30");
  await p.locator("#f-status").selectOption("Completed");
  await p.getByRole("button", { name: "Create", exact: true }).click();
  await expect(p.locator(".row.stage")).toContainText("Design review");
  await search.fill(panel + " 21");
  await expect(choices).toHaveCount(1);
  await expect(p.locator(".row.stage")).toHaveCount(1);
  await p.setViewportSize({ width: 390, height: 844 });
  await choices.first().click();
  await expect(p.locator(".row.stage")).toBeVisible();
  await expect(footer).not.toBeInViewport({ ratio: 0.01 });
  await footer.scrollIntoViewIfNeeded();
  await expect(footer).toBeInViewport({ ratio: 1 });
  await p.locator("#burger").click();
  await expect(footer).toHaveJSProperty("inert", true);
  await p.keyboard.press("Escape");
  await expect(footer).toHaveJSProperty("inert", false);
  await p.evaluate(() => window.scrollTo(0, 0));
  await p.getByRole("button", { name: "Back to companies" }).click();
  await expect(choices.first()).toBeFocused();
  await search.fill("");
  const searchBox = p.locator(".search");
  const { x, y, height } = (await searchBox.boundingBox())!;
  await chooseLayout(p, "Classic");
  expect(await searchBox.boundingBox()).toMatchObject({ x, y, height });
  await p.reload();
  await expect(
    p.getByRole("button", { name: "Grouped", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await p.getByRole("button", { name: "Smart", exact: true }).click();
  await chooseLayout(p, "Split view");
  await p.reload();
  await expect(p.locator(".split-board")).toBeVisible();

  await p.setViewportSize({ width: 1440, height: 900 });
  await p.locator("#nav button").nth(1).click();
  await p.locator(".query input").fill(name + " East");
  await p.locator(".entry").click();
  await expect(p.locator(".profile h3 span")).toHaveText(["1", "1"]);
  await expect(p.locator(".schedule")).toContainText("1 May 2030");
  await expect(p.locator(".schedule small")).toHaveText("14:30");
});

test("hierarchy, keyboard, save on close, duplicate, drag, filters, deletion counts", async ({
  page: p,
}) => {
  await openWorkspace(p);
  await chooseLayout(p, "Classic");
  const name = "Example " + unique();
  await add(p, name);
  const company = p.locator(".row.company").filter({ hasText: name });
  await expect(company).toHaveAttribute("data-tone", "purple");
  await company.locator(".record-name").click();
  await p.locator("#f-status").selectOption("Cooldown");
  await p.keyboard.press("Escape");
  await expect(company).toHaveAttribute("data-tone", "orange");
  await expect(company.locator(".badge")).toHaveText("Cooldown");
  await company.focus();
  await p.keyboard.press("Shift+F10");
  await expect(p.locator("#menu button").first()).toBeFocused();
  await p.keyboard.press("Escape");
  await expect(company).toBeFocused();
  await company.click({ button: "right" });
  await action(p, "Add application");
  await p.locator("#f-name").fill(name + " engineer");
  const details = {
    department: "Engineering",
    team: "Quality Systems",
    grade: "L5",
    referralPerson: "Remy Taylor",
    gmailThread: "https://mail.google.com/mail/u/0/#inbox/FMfcgzQabcdefghijkl",
  };
  for (const [key, value] of Object.entries(details))
    await p.locator("#f-" + key).fill(value);
  await p.locator("#f-status").selectOption("In progress");
  await p.getByText("Create", { exact: true }).click();
  const role = p.locator(".row.application").filter({ hasText: name });
  await expect(role).toHaveAttribute("data-tone", "blue");
  await expect(role.locator(".badge")).toHaveText("In progress");
  await p.mouse.move(0, 0);
  await expect
    .poll(async () => {
      const colors = await Promise.all(
        [company, role].map((row) =>
          row.evaluate((el) => getComputedStyle(el).backgroundColor),
        ),
      );
      return new Set(colors).size;
    })
    .toBe(2);
  await role.locator(".row-actions button").click();
  await action(p, "Add stage");
  await p.locator("#f-name").fill("Live coding " + name);
  await p.locator("#f-status").selectOption("Scheduled");
  await p.getByText("Create", { exact: true }).click();
  await expect(p.locator(".editor-error")).not.toBeEmpty();
  await p.locator("#f-date").fill("2030-05-01");
  await p.locator("#f-time").fill("14:30");
  await p.locator("#f-duration").fill("45");
  await p.locator("#f-interviewFormat").selectOption("Video call");
  await p.getByText("Create", { exact: true }).click();
  const stages = p.locator(".row.stage").filter({ hasText: name });
  await expect(stages.first()).not.toHaveAttribute("data-tone");
  await expect(stages.first()).toContainText("14:30");
  await p.setViewportSize({ width: 390, height: 844 });
  await expect(stages.first().locator(".mobilemeta")).toContainText(
    "14:30 · 45 min",
  );
  await p.setViewportSize({ width: 1280, height: 800 });
  await stages.first().click();
  await p.locator("#f-questions").fill("опрос " + name);
  await p.keyboard.press("Escape");
  await expect(p.locator("#drawer")).toHaveCount(0);
  await stages.first().locator(".row-actions button").click();
  await action(p, "Duplicate stage");
  await expect(stages).toHaveCount(2);
  await stages.last().evaluate((el) => el.scrollIntoView({ block: "center" }));
  await expect(stages.first()).toBeInViewport();
  await expect(stages.last()).toBeInViewport();
  const first = await stages.first().getAttribute("data-record-id");
  await stages.first().dragTo(stages.last());
  await expect(stages.last()).toHaveAttribute("data-record-id", first!);
  await p.locator("#search").fill("опрос " + name);
  await expect(stages).toHaveCount(2);
  await company.locator(".cell-status").click();
  await expect(stages).toHaveCount(0);
  await idle(p);
  await p.reload();
  await expect(company).toBeVisible();
  await expect(stages).toHaveCount(0);
  await company.press("Enter");
  await expect(stages).toHaveCount(2);
  await role.locator(".record-name").click();
  for (const [key, value] of Object.entries(details))
    await expect(p.locator("#f-" + key)).toHaveValue(value);
  await expect(p.getByRole("link", { name: "Open in Gmail" })).toHaveAttribute(
    "href",
    details.gmailThread,
  );
  await p.keyboard.press("Escape");
  await stages.first().click();
  await expect(p.locator("#f-interviewFormat")).toHaveValue("Video call");
  await p.keyboard.press("Escape");
  await p.locator("#search").fill("");
  await company.locator(".row-actions button").click();
  await action(p, "Delete");
  await expect(p.locator("dialog")).toContainText(
    "Private applications: 1 · Stages: 2",
  );
  await expect(p.locator("dialog button").first()).toBeFocused();
  await p.keyboard.press("Escape");
  await expect(company).toBeVisible();
  await company.locator(".row-actions button").click();
  await action(p, "Delete");
  await p.locator("dialog").getByText("Delete", { exact: true }).click();
  await expect(company).toHaveCount(0);
});
test("debounce, recover lost response, invalid input and competing session", async ({
  page: p,
  browser,
}) => {
  await openWorkspace(p);
  await chooseLayout(p, "Classic");
  const name = "Retry " + unique();
  await add(p, name);
  const row = p.locator(".company").filter({ hasText: name });
  await row.locator(".record-name").click();
  await p.locator("#f-website").fill("bad");
  await expect(p.locator(".editor-error")).not.toBeEmpty();
  let writes = 0;
  await p.route("**/api/board", async (route) => {
    if (route.request().method() === "POST" && ++writes === 1) {
      await route.fetch();
      await route.abort();
    } else await route.continue();
  });
  await p.locator("#f-website").fill("https://example.test");
  await p.locator("#f-industry").fill("Finance");
  await expect(p.getByRole("alert")).toContainText(
    "Save not confirmed. Retry sends the same request.",
  );
  await p.getByText("Retry", { exact: true }).click();
  await expect(row).toContainText("Finance");
  expect(writes).toBe(2);
  await p.keyboard.press("Escape");
  await expect(p.locator("#drawer")).toHaveCount(0);
  const other = await browser.newPage({ baseURL: "http://127.0.0.1:18084" });
  await signIn(other);
  await other.locator(".record-name").filter({ hasText: name }).click();
  await expect(other.locator("#f-website")).toHaveValue("https://example.test");
  await other.locator("#f-industry").fill("Health");
  await expect(
    other.locator(".company").filter({ hasText: name }),
  ).toContainText("Health");
  await row.locator(".record-name").click();
  await p.locator("#f-industry").fill("Stale");
  await expect(p.getByRole("alert")).toContainText("Another session");
  await expect(p.locator("#f-industry")).toHaveValue("Stale");
  await other.close();
});
test("review, import and report", async ({ page: p }) => {
  await openWorkspace(p);
  await p.locator("#nav button").last().click();
  await p.getByText("Import CSV", { exact: true }).click();
  const name = "Import " + unique();
  await p.locator("#csvFile").setInputFiles({
    name: "test.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(
      "Company,Position,Notes\n" +
        name +
        ",Engineer,=1+2\n" +
        name +
        ",Engineer,Again",
    ),
  });
  await expect(p.locator(".preview")).toHaveCount(2);
  const submit = p.getByLabel("Submit new company names for review");
  await expect(submit).not.toBeChecked();
  await submit.check();
  await expect(p.locator("details li")).toHaveText(name);
  await submit.uncheck();
  await expect(p.locator(".preview select").last()).toHaveValue("skip");
  p.once("dialog", (d) => d.accept());
  await p.getByText("Confirm import", { exact: true }).click();
  await expect(p.locator("#drawerBody")).toContainText("Created 1");
  const imported = (await (await p.request.get("/api/board")).json()).rows.find(
    (r: { fields: { name: string } }) => r.fields.name === name,
  );
  expect(imported.review).toBeNull();
  await p.keyboard.press("Escape");
  await p.getByText("Export CSV", { exact: true }).click();
  const download = p.waitForEvent("download");
  await p.getByText("Download CSV").click();
  const stream = await (await download).createReadStream();
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  expect(Buffer.concat(chunks).toString()).toContain("'=1+2");
});
test("touch navigation, persistent dark theme and Russian", async ({
  browser,
}) => {
  const p = await browser.newPage({
    viewport: { width: 320, height: 810 },
    hasTouch: true,
    baseURL: "http://127.0.0.1:18084",
  });
  await openWorkspace(p);
  await chooseLayout(p, "Classic");
  const filters = p.getByRole("button", { name: "Filters", exact: true });
  await filters.tap();
  const labels = p.locator("#filters label");
  await expect(labels.first()).toBeVisible();
  expect(
    await labels.evaluateAll((items) =>
      items.every((item) => item.scrollWidth <= item.clientWidth),
    ),
  ).toBe(true);
  await filters.tap();
  await p.locator("#burger").tap();
  if (
    !(await p.locator("body").evaluate((el) => el.classList.contains("dark")))
  )
    await p.locator("#theme").tap();
  await p.locator("#nav button").last().tap();
  await p.locator("#lang").selectOption("ru");
  await idle(p);
  await p.reload();
  await expect(p.locator("body")).toHaveClass(/dark/);
  await expect(p.getByRole("tree", { name: "Собеседования" })).toBeVisible();
  const footer = p.getByRole("contentinfo");
  await expect(footer.getByText("Приватность")).toHaveAttribute(
    "href",
    "/privacy.html#ru",
  );
  await expect(footer.getByText("Условия")).toHaveAttribute(
    "href",
    "/terms.html#ru",
  );
  await expect(p.locator(".top .brand")).toHaveText("intervia.");
  await expect(p.locator(".top h1")).toHaveCount(0);
  await expect(p.locator("#burger")).toHaveAttribute("aria-expanded", "false");
  const home = await p.locator(".top .brand").boundingBox();
  const menu = await p.locator("#burger").boundingBox();
  expect(home!.x).toBeLessThan(24);
  expect(menu!.x + menu!.width).toBeGreaterThan(296);
  await p.locator("#burger").tap();
  await expect(p.locator("#burger")).toHaveAttribute("aria-expanded", "true");
  await p.locator("#nav button").nth(1).tap();
  await expect(p.locator(".pageheading h1")).toContainText("Компании");
  await p.locator(".top .brand").tap();
  await expect(p.locator("#rows")).toBeVisible();
  expect(
    await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
  ).toBe(true);
  await p.locator("#burger").tap();
  await p.locator("#theme").tap();
  await p.locator("#nav button").last().tap();
  await p.locator("#lang").selectOption("en");
  await idle(p);
  await p.close();
});
test("private company profiles preserve aliases, use local logos and fall back safely", async ({
  page: p,
}) => {
  const key = "b".repeat(64);
  const path = "/api/logos/" + key;
  expect((await p.request.get(path)).status()).toBe(401);
  await openWorkspace(p);
  await chooseLayout(p, "Classic");
  expect((await p.request.get(path)).status()).toBe(404);
  const name = "Company " + unique();
  await add(p, name);
  const row = p.locator(".row.company").filter({ hasText: name });
  const id = await row.getAttribute("data-record-id");
  const session = await (await p.request.get("/api/session")).json();
  const board = await (await p.request.get("/api/board")).json();
  const alias = "Former " + unique();
  const update = await p.request.post("/api/board", {
    headers: { "X-CSRF-TOKEN": session.csrf },
    data: {
      request: crypto.randomUUID(),
      revision: board.revision,
      commands: [
        {
          action: "profile",
          id,
          fields: {
            aliases: alias,
            logoKey: key,
            website: "https://example.org/",
            careers: "https://example.org/jobs",
          },
        },
      ],
    },
  });
  expect(update.status()).toBe(200);
  await p.reload();
  await p.locator("#search").fill(alias);
  await expect(row.locator(".logo")).toHaveText("CO");
  await row.locator(".row-actions button").click();
  await action(p, "Open details");
  await expect(p.locator("#drawer .company-links a")).toHaveCount(2);
  await expect(p.locator("#drawer .company-links a").last()).toHaveAttribute(
    "href",
    "https://example.org/jobs",
  );
  await expect(p.locator("#drawer .company-links a").first()).toHaveAttribute(
    "rel",
    "noopener noreferrer",
  );
  await expect(p.locator("#f-aliases")).toHaveValue(alias);
});

test("Invite-only Google sign-in appears only when configured", async ({
  page,
}) => {
  await page.goto("/");
  const google = page.getByRole("link", { name: "Continue with Google" });
  await expect(page.locator("[name=password]")).toBeVisible();
  await expect(google).toHaveCount(0);
  await page.route("**/api/session", async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      json: { ...(await response.json()), google: true },
    });
  });
  await page.setViewportSize({ width: 320, height: 660 });
  await page.goto("/?denied");
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  await expect(google).toHaveAttribute("href", "/oauth2/authorization/google");
  await expect(google).toBeVisible();
  await expect(google.locator("svg")).toHaveCSS("stroke", "none");
  for (const input of await page.locator(".auth input").all()) {
    expect(
      await input.evaluate((el) => getComputedStyle(el).borderColor),
    ).toEqual(
      await page
        .locator(".auth .pagecard")
        .evaluate((el) => getComputedStyle(el).borderColor),
    );
  }
  await expect(page.getByText(/Access is by invitation only/)).toBeVisible();
  await expect(page.getByRole("alert")).toHaveText(
    "Google sign-in failed. Please try again.",
  );
  await expect(page.locator("[name=password]")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    320,
  );
});
test("search, linked profiles, review, preferences and mobile back", async ({
  page: p,
}) => {
  await openWorkspace(p);
  await chooseLayout(p, "Classic");
  const company = "Studio " + unique(),
    contact = "Rey " + unique(),
    job = "Engineer " + unique();
  await add(p, company);
  await p.locator("#nav button").nth(2).click();
  const button = (name: string) => p.getByRole("button", { name, exact: true });
  await button("New contact").click();
  await p.locator("#f-name").fill(contact);
  await p.locator("#f-company").fill(company);
  await p.locator("#f-email").fill("rey@example.test");
  await button("Create").click();
  const heading = p.locator(".profile h2");
  await expect(heading).toHaveText(contact);
  await p.locator("button.property").click();
  await expect(heading).toHaveText(company);
  await expect(p.locator(".profile h3 span")).toHaveText(["0"]);
  await expect(p.getByRole("heading", { name: "Contacts" })).toHaveCount(0);
  await expect(p.locator(".profile")).not.toContainText(contact);
  await p.locator(".review").click();
  const row = p.locator(".decision").filter({ hasText: company });
  await row.getByText(/approve/i).click();
  await row.getByText("Undo").click();
  await expect(p.locator("dialog footer .primary")).toBeDisabled();
  await row.getByText(/approve/i).click();
  await p.locator("dialog footer .primary").click();
  await expect(p.locator("dialog")).toHaveCount(0);
  await button("Filter").click();
  await button("Approved").click();
  await p.locator(".query input").fill(company);
  await expect(p.locator(".entry")).toHaveCount(1);
  await p.locator(".top .brand").click();
  await p
    .locator(".row.company")
    .filter({ hasText: company })
    .locator(".row-actions button")
    .click();
  await action(p, "Add application");
  await p.locator("#f-name").fill(job);
  await p.locator("#links").selectOption({ label: contact + " · " + company });
  await button("Create").click();
  await expect(p.locator("#drawer")).toHaveCount(0);
  await p.locator("#nav button").nth(2).click();
  await p.keyboard.press("/");
  await p.keyboard.type(contact);
  const search = p.locator(".query input");
  await expect(search).toHaveValue(contact);
  await expect(heading).toHaveText(contact);
  await expect(p.locator(".job")).toContainText(job);
  await p.locator(".job").click();
  await expect(p.locator("#f-name")).toHaveValue(job);
  await p.keyboard.press("Escape");
  await p.setViewportSize({ width: 390, height: 844 });
  await p.locator("#burger").click();
  await p.locator("#nav button").nth(2).click();
  await p.locator(".query input").fill(contact);
  await p.locator(".entry").click();
  await p.locator("button.property").click();
  await expect(heading).toHaveText(company);
  await button("Back").click();
  await expect(heading).toHaveText(contact);
  await button("Back").click();
  await expect(p.locator(".query input")).toHaveValue(contact);
  await expect(p.locator(".entry")).toBeFocused();
  await p.locator(".entry").click();
  await expect(heading).toHaveText(contact);
  await p.keyboard.press("Control+k");
  await p.keyboard.type("Rey");
  await expect(search).toBeFocused();
  await expect(search).toHaveValue("Rey");
  await p.locator("#burger").click();
  await p.locator("#nav button").last().click();
  await button("Dark").click();
  await expect(p.locator("body")).toHaveClass(/dark/);
  await button("System").click();
  await button("Application statuses").click();
  const status = "Archived " + unique();
  await p.locator("dialog [name=name]").fill(status);
  await p.locator("dialog [name=closed]").check();
  await button("Add").click();
  await expect(p.locator(".options")).toContainText(status);
  await p.keyboard.press("Escape");
  await idle(p);
  const board = await (await p.request.get("/api/board")).json();
  expect(board.prefs.theme).toBe("system");
  expect(board.vocab.terminal).toContain(status);
  expect(
    board.catalogue.find((c: { name: string }) => c.name === company)?.details,
  ).toEqual({});
});

test("all sections keep navigation and workspace controls aligned at every width", async ({
  page: p,
}) => {
  // An older account may still have the desktop sidebar saved as collapsed.
  await p.route("**/api/board", async (route) => {
    const response = await route.fetch();
    const board = await response.json();
    await route.fulfill({
      response,
      json: {
        ...board,
        prefs: { ...board.prefs, folded: "1", layout: "split", filters: "" },
      },
    });
  });
  await openWorkspace(p);
  await p.evaluate(async () => {
    await document.fonts.ready;
  });
  const menu = p.locator("#burger");
  const sidebar = p.locator("#sidebar");
  const header = () =>
    p.locator(".top .brandmark, .top strong, #burger").evaluateAll((elements) =>
      elements.map((el) => {
        const { x, y, width, height } = el.getBoundingClientRect();
        const { fontSize, fontWeight, color } = getComputedStyle(el);
        return { x, y, width, height, fontSize, fontWeight, color };
      }),
    );
  const workspace = () =>
    p.locator(".workspace-panel").evaluate((panel) => {
      const { x, y, width } = panel.getBoundingClientRect();
      const title = panel
        .querySelector(".pageheading h1")!
        .getBoundingClientRect();
      const search = panel.querySelector(".search")?.getBoundingClientRect();
      return {
        panel: [x, y, width],
        title: [title.x, title.y],
        search: search && [search.x, search.y, search.height],
      };
    });
  for (const width of [1440, 2560, 1200, 1199, 901, 900, 390, 320]) {
    await p.setViewportSize({ width, height: 844 });
    const compact = width <= 900;
    await expect(menu).toHaveCount(compact ? 1 : 0);
    await expect(sidebar).toBeVisible({ visible: !compact });
    await p.locator(".top .brand").click();
    await expect(p.locator("#rows")).toBeVisible();
    const baseline = await header();
    const layout = await workspace();
    expect(layout.search).toBeDefined();
    if (!compact) {
      const [x, , panelWidth] = layout.panel;
      expect(x - (await sidebar.boundingBox())!.width).toBe(19);
      expect(width - x - panelWidth).toBe(19);
    }
    expect(baseline).toHaveLength(compact ? 3 : 2);
    expect(baseline[0].x).toBeLessThanOrEqual(24);
    if (compact)
      expect(baseline[2].x + baseline[2].width).toBeGreaterThan(width - 24);
    for (const index of [1, 2, 3, 0]) {
      if (compact) await menu.click();
      const link = p.locator("#nav button").nth(index);
      await link.click();
      await expect(link).toHaveAttribute("aria-current", "page");
      await expect(sidebar).toBeVisible({ visible: !compact });
      expect(await header()).toEqual(baseline);
      expect(await workspace()).toEqual({
        ...layout,
        search: index === 3 ? undefined : layout.search,
      });
      expect(await p.evaluate(() => document.documentElement.scrollWidth)).toBe(
        width,
      );
    }
  }
  await menu.click();
  await p.setViewportSize({ width: 1280, height: 800 });
  await expect(menu).toHaveCount(0);
  await expect(sidebar).toBeVisible();
  await expect(p.locator("main")).not.toHaveAttribute("inert");
});

test("one review saves mixed decisions once and can retry inside the modal", async ({
  page: p,
}) => {
  await openWorkspace(p);
  const first = "Publish " + unique(),
    second = "Keep private " + unique();
  await add(p, first);
  await add(p, second);
  await p.locator("#nav button").nth(1).click();
  await p.locator(".review").click();
  const decisions = p.locator(".decision");
  await decisions
    .filter({ hasText: first })
    .getByText(/approve/i)
    .click();
  await decisions
    .filter({ hasText: second })
    .getByText(/reject/i)
    .click();
  const before = await (await p.request.get("/api/board")).json();
  const sent: string[] = [];
  await p.route("**/api/board", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    sent.push(route.request().postData()!);
    if (sent.length === 1) {
      await route.fetch();
      return route.abort();
    }
    return route.continue();
  });
  await p.locator("dialog footer .primary").click();
  await p
    .getByRole("dialog")
    .getByRole("button", { name: "Retry", exact: true })
    .click({ timeout: 6000 });
  await expect(p.locator("dialog")).toHaveCount(0);
  expect(sent).toHaveLength(2);
  expect(sent[0]).toBe(sent[1]);
  const after = await (await p.request.get("/api/board")).json();
  expect(after.revision).toBe(before.revision + 1);
  expect(after.catalogue.map((c: { name: string }) => c.name)).toContain(first);
  expect(after.catalogue.map((c: { name: string }) => c.name)).not.toContain(
    second,
  );
});

test("closing twice during autosave sends one patch and preserves unrelated data", async ({
  page: p,
}) => {
  await openWorkspace(p);
  await chooseLayout(p, "Classic");
  const name = "Patch " + unique();
  await add(p, name);
  const company = p.locator(".row.company").filter({ hasText: name });
  await company.locator(".record-name").click();
  const edits: { fields: Record<string, string>; links?: string[] }[] = [];
  let release!: () => void;
  const delayed = new Promise<void>((resolve) => {
    release = resolve;
  });
  await p.route("**/api/board", async (route) => {
    const req = route.request();
    if (req.method() === "POST") {
      const cmd = req.postDataJSON().commands[0];
      if (cmd.action === "edit") {
        edits.push(cmd);
        if (edits.length === 1) await delayed;
      }
    }
    await route.continue();
  });
  await p.locator("#f-industry").fill("Healthcare");
  await p.keyboard.press("Escape");
  await expect.poll(() => edits.length).toBe(1);
  await p.keyboard.press("Escape");
  release();
  await expect(p.locator("#drawer")).toHaveCount(0);
  await expect(company).toContainText("Healthcare");
  await p.waitForLoadState("networkidle");
  expect(edits).toHaveLength(1);
  expect(edits[0].fields).toEqual({ industry: "Healthcare" });
  expect(edits[0]).not.toHaveProperty("links");
  await company.locator(".record-name").click();
  await p.locator("#richNotes").fill("Keep these notes");
  await expect.poll(() => edits.length).toBe(2);
  await p.locator("#f-industry").fill("Finance");
  await expect(company).toContainText("Finance");
  await p.locator("#f-industry").fill("Healthcare");
  await p.keyboard.press("Escape");
  await expect(p.locator("#drawer")).toHaveCount(0);
  expect(edits.at(-1)?.fields).toEqual({ industry: "Healthcare" });
  await p.reload();
  await expect(company).toContainText("Healthcare");
  await company.locator(".record-name").click();
  await expect(p.locator("#richNotes")).toHaveText("Keep these notes");
});

test("a stale save releases a settings dialog and keeps reload available after closing", async ({
  page: p,
}) => {
  await openWorkspace(p);
  await p.locator("#nav button").last().click();
  await p.getByRole("button", { name: /Application statuses/ }).click();
  const option = p.locator("dialog [name=name]");
  const draft = "Unsaved " + unique();
  await option.fill(draft);
  await p.route("**/api/board", (route) => route.fulfill({ status: 409 }));
  await p.getByRole("button", { name: "Add", exact: true }).click();
  await expect(p.locator("dialog .failure")).toContainText("Another session");
  await expect(option).toBeEnabled();
  await expect(option).toHaveValue(draft);
  await p.keyboard.press("Escape");
  await expect(p.locator("dialog")).toHaveCount(0);
  await expect(
    p.getByRole("button", { name: "Reload", exact: true }),
  ).toBeVisible();
});

test("moving in filtered results skips unrelated companies and respects name sorting", async ({
  page: p,
}) => {
  await openWorkspace(p);
  await chooseLayout(p, "Classic");
  const group = "Shown " + unique();
  const names = [group + " A", "Filtered out " + unique(), group + " B"];
  for (const name of names) await add(p, name);
  const search = p.locator("#search");
  const companies = p.locator(".row.company");
  await search.fill(group);
  await expect(companies).toHaveCount(2);
  await companies.first().click({ button: "right" });
  await action(p, "Move down");
  await expect(companies.first()).toContainText(names[2]);
  await search.fill("");
  const lastThree = p.locator(".row.company .record-name strong");
  await expect
    .poll(async () => (await lastThree.allTextContents()).slice(-3))
    .toEqual([...names].reverse());
  await p.getByRole("button", { name: "Filters", exact: true }).click();
  await p.locator("#filters").getByLabel("Sort").selectOption("name");
  await companies.filter({ hasText: names[2] }).click({ button: "right" });
  await expect(p.locator("#menu")).toBeVisible();
  await expect(p.locator("#menu")).not.toContainText("Move");
  await p.keyboard.press("Escape");
  await p.locator("#filters").getByLabel("Sort").selectOption("manual");
  await p.getByRole("button", { name: "Filters", exact: true }).click();
  await idle(p);
});

test("administrator can allow, revoke and restore access without sending mail", async ({
  page: p,
}) => {
  await openWorkspace(p);
  await p.locator("#nav button").last().click();
  await p.getByRole("button", { name: "Member access" }).click();
  const dialog = p.getByRole("dialog");
  const address = "invite" + unique() + "@gmail.com";
  await dialog.getByLabel("Google account email").fill(address);
  await dialog.getByRole("button", { name: "Allow", exact: true }).click();
  const row = dialog.locator(".decision").filter({ hasText: address });
  await expect(row).toContainText("Invited");
  p.once("dialog", (d) => d.accept());
  await row.getByText("Revoke", { exact: true }).click();
  await expect(row).toContainText("Revoked");
  await row.getByText("Restore access").click();
  await expect(row).toContainText("Invited");
  await p.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});

test("member navigation hides access management and moderation", async ({
  page: p,
}) => {
  await openWorkspace(p);
  await p.route("**/api/session", async (route) => {
    const res = await route.fetch();
    await route.fulfill({
      response: res,
      json: { ...(await res.json()), owner: false, authenticated: true },
    });
  });
  await p.reload();
  await p.locator("#nav button").nth(1).click();
  await expect(p.locator(".directoryList")).toBeVisible();
  await expect(p.locator(".review")).toHaveCount(0);
  await p.locator("#nav button").last().click();
  await expect(p.getByText("Sign out", { exact: true })).toBeVisible();
  await expect(p.getByText("Member access", { exact: true })).toHaveCount(0);
});

test("a throttled save waits for Retry-After and retries the original change once", async ({
  page: p,
}) => {
  await openWorkspace(p);
  const sent: string[] = [];
  await p.route("**/api/board", async (route) => {
    const req = route.request();
    if (req.method() !== "POST") return route.continue();
    sent.push(req.postData()!);
    if (sent.length === 1)
      return route.fulfill({ status: 429, headers: { "Retry-After": "2" } });
    return route.continue();
  });
  await p.locator("#theme").click();
  const message = p.getByRole("alert");
  await expect(message).toContainText("Your changes are waiting to be saved.");
  await expect(message).toContainText("Try again in");
  const retry = message.getByRole("button", { name: "Retry", exact: true });
  await expect(retry).toBeDisabled();
  await expect(retry).toBeEnabled({ timeout: 6000 });
  expect(sent).toHaveLength(1);
  const saved = p.waitForResponse(
    (r) =>
      r.url().endsWith("/api/board") &&
      r.request().method() === "POST" &&
      r.status() === 200,
  );
  await retry.click();
  await saved;
  await expect(message).toHaveCount(0);
  expect(sent).toHaveLength(2);
  expect(sent[1]).toEqual(sent[0]);
});

test("member controls keep the entered address while throttled", async ({
  page: p,
}) => {
  await openWorkspace(p);
  await p.locator("#nav button").last().click();
  await p.getByRole("button", { name: "Member access" }).click();
  const dialog = p.getByRole("dialog");
  const input = dialog.getByLabel("Google account email");
  const address = "limited" + unique() + "@gmail.com";
  await input.fill(address);
  let writes = 0;
  await p.route("**/api/admin/members", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    writes++;
    return route.fulfill({ status: 429, headers: { "Retry-After": "2" } });
  });
  const allow = dialog.getByRole("button", { name: "Allow", exact: true });
  await allow.click();
  await expect(dialog.getByRole("status")).toContainText("Try again in");
  await expect(allow).toBeDisabled();
  await expect(allow).toBeEnabled({ timeout: 6000 });
  await expect(input).toHaveValue(address);
  expect(writes).toBe(1);
});

test("a successful sign-out clears private rows across tabs", async ({
  page: p,
}) => {
  await signIn(p);
  await chooseLayout(p, "Classic");
  const marker = "Synthetic " + unique();
  await add(p, marker);
  const other = await p.context().newPage();
  await other.goto("/");
  await expect(
    other.locator(".row.company").filter({ hasText: marker }),
  ).toBeVisible();
  await p.bringToFront();
  await p.locator("#nav button").last().click();
  await p.getByText("Sign out", { exact: true }).click();
  await p
    .locator("dialog")
    .getByRole("button", { name: "Sign out", exact: true })
    .click();
  await expect(p.locator("[name=password]")).toBeVisible();
  await other.bringToFront();
  await expect(other.locator("[name=password]")).toBeVisible();
  await expect(other.getByText(marker)).toHaveCount(0);
  expect((await other.request.get("/api/board")).status()).toBe(401);
});

test("account export includes private records but excludes the moderation queue", async ({
  page: p,
}) => {
  await signIn(p);
  await p.locator("#nav button").last().click();
  await p.getByText("Privacy and personal data", { exact: true }).click();
  await expect(p.getByText("Delete my account")).toHaveCount(0);
  const dialog = p.getByRole("dialog");
  await expect(dialog.getByText(/no automatic expiry date/)).toBeVisible();
  await expect(
    dialog.getByRole("link", { name: "Privacy policy" }),
  ).toHaveAttribute("href", "/privacy.html");
  const download = p.waitForEvent("download");
  await p.getByRole("button", { name: "Download my data" }).click();
  const stream = await (await download).createReadStream();
  const data = [];
  for await (const c of stream) data.push(c);
  const exported = JSON.parse(Buffer.concat(data).toString());
  const board = await (await p.request.get("/api/board")).json();
  expect(exported.rows).toEqual(board.rows);
  expect(exported.prefs).toEqual(board.prefs);
  expect(exported.proposals).toBeUndefined();
  expect(exported.email).toBe(owner);
});

test("CSV sharing requires consent for the exact names in the final selection", async ({
  page: p,
}) => {
  await openWorkspace(p);
  await p.locator("#nav button").last().click();
  await p.getByText("Import CSV", { exact: true }).click();
  const first = "First " + unique(),
    second = "Private " + unique();
  await p.locator("#csvFile").setInputFiles({
    name: "selection.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(
      `Company,Position\n${first},Analyst\n${second},Designer`,
    ),
  });
  const choice = p.locator(".preview select").last();
  await choice.selectOption("skip");
  const share = p.getByLabel("Submit new company names for review");
  await share.check();
  await expect(p.locator("details li")).toHaveText(first);
  await choice.selectOption("create");
  await expect(share).not.toBeChecked({ timeout: 1500 });
  p.once("dialog", (d) => d.accept());
  await p.getByText("Confirm import", { exact: true }).click();
  await expect(p.locator("#drawerBody")).toContainText("Created 2");
  const board = await (await p.request.get("/api/board")).json();
  const imported = board.rows.filter((r: { fields: { name: string } }) =>
    [first, second].includes(r.fields.name),
  );
  expect(imported).toHaveLength(2);
  for (const row of imported) expect(row.review).toBeNull();
});

test("Public policies work in both languages without opening the tracker", async ({
  page,
}) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await page.goto("/");
  await expect(page.getByText(/Track applications, interviews/)).toBeVisible();
  await expect(page.getByRole("contentinfo")).not.toBeInViewport({
    ratio: 0.01,
  });
  for (const [name, path] of [
    ["Privacy policy", "/privacy.html"],
    ["Terms of use", "/terms.html"],
  ]) {
    const link = page.getByRole("contentinfo").getByRole("link", { name });
    await expect(link).toHaveAttribute("href", path);
    const popup = page.waitForEvent("popup");
    await link.click();
    const policy = await popup;
    await expect(policy.getByRole("heading", { level: 1 })).toHaveText(name);
    await expect(
      policy.getByRole("link", { name: "Zufar Sunagatov" }),
    ).toHaveAttribute("href", /^mailto:/);
    const contact = await policy
      .locator("#en a[href^='mailto:']")
      .getAttribute("href");
    await expect(
      page.getByRole("link", { name: "Send feedback" }),
    ).toHaveAttribute("href", contact + "?subject=Intervia%20feedback");
    await policy.getByRole("link", { name: "Русский" }).click();
    await expect(policy.locator("#ru h1")).toBeVisible();
    await expect(policy.locator("#en")).toBeHidden();
    await expect(policy.locator("#ru footer a").last()).toHaveAttribute(
      "href",
      /#ru$/,
    );
    await policy.close();
  }
  for (const url of ["/api/board", "/api/account/export", "/api/admin/members"])
    expect((await page.request.get(url)).status()).toBe(401);
});

test("keyboard retry stays inside the editor and deletion waits for acknowledgement", async ({
  page: p,
}) => {
  await openWorkspace(p);
  await chooseLayout(p, "Classic");
  const name = "Waiting " + unique();
  await add(p, name);
  const company = p.locator(".row.company").filter({ hasText: name });
  await company.locator(".record-name").click();
  const drawer = p.locator("#drawer");
  const edits: string[] = [];
  const deletes: string[] = [];
  await p.route("**/api/board", async (route) => {
    const req = route.request();
    if (req.method() !== "POST") return route.continue();
    const action = req.postDataJSON().commands[0].action;
    const requests =
      action === "edit" ? edits : action === "delete" ? deletes : null;
    if (requests) {
      requests.push(req.postData()!);
      if (requests.length === 1) return route.fulfill({ status: 503 });
    }
    return route.continue();
  });
  await p.locator("#f-industry").fill("Publishing");
  await expect(p.getByRole("alert")).toBeVisible();
  await drawer.locator(".drawer-footer").getByText("Close").press("Tab");
  const retry = drawer.getByRole("button", { name: "Retry" });
  await expect(retry).toBeFocused();
  await p.keyboard.press("Enter");
  await expect(company).toContainText("Publishing");
  expect(edits).toEqual([edits[0], edits[0]]);
  await drawer.getByText("Delete", { exact: true }).click();
  const dialog = p.locator("dialog");
  await dialog.getByText("Delete", { exact: true }).click();
  await expect(dialog.getByText("Retry", { exact: true })).toBeVisible();
  await p.keyboard.press("Escape");
  await expect(dialog.getByText("Delete", { exact: true })).toBeDisabled();
  await dialog.getByText("Retry", { exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(drawer).toHaveCount(0);
  await expect(company).toHaveCount(0);
  expect(deletes).toEqual([deletes[0], deletes[0]]);
});

test("a lost import response followed by another write never reports a rollback", async ({
  page: p,
}) => {
  await openWorkspace(p);
  const name = "Acknowledgement " + unique();
  await p.locator("#nav button").last().click();
  await p.getByText("Import CSV", { exact: true }).click();
  await p.locator("#csvFile").setInputFiles({
    name: "attempt.csv",
    mimeType: "text/csv",
    buffer: Buffer.from("Company,Position\n" + name + ",Engineer"),
  });
  const writes: string[] = [];
  await p.route("**/api/board", async (route) => {
    const req = route.request();
    if (req.method() !== "POST") return route.continue();
    writes.push(req.postData()!);
    if (writes.length !== 1) return route.continue();
    const saved = await route.fetch();
    expect(saved.status()).toBe(200);
    const { revision, prefs } = await saved.json();
    // Advance the revision independently before the original acknowledgement is lost.
    const next = await route.fetch({
      postData: {
        request: crypto.randomUUID(),
        revision,
        commands: [{ action: "prefs", fields: prefs }],
      },
    });
    expect(next.status()).toBe(200);
    await route.abort();
  });
  p.once("dialog", (d) => d.accept());
  await p.getByText("Confirm import", { exact: true }).click();
  await p.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(p.locator("#drawer .failure")).toContainText("Another session");
  expect(writes).toEqual([writes[0], writes[0]]);
  const { rows } = await (await p.request.get("/api/board")).json();
  const company = rows.find(
    (r: { fields: { name: string } }) => r.fields.name === name,
  );
  expect(
    rows.filter((r: { parent: string }) => r.parent === company.id),
  ).toHaveLength(1);
  await expect(p.locator("#drawer")).not.toContainText("No records changed");
  await expect(p.locator("#drawer .failure")).toContainText(
    "check what was saved",
  );
});

test("closing export cancels pending print and leaves a new import untouched", async ({
  page: p,
}) => {
  await openWorkspace(p);
  await p.locator("#nav button").last().click();
  await p.getByText("Export CSV", { exact: true }).click();
  const session = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await p.route(
    "**/api/session",
    async (route) => {
      const res = await route.fetch();
      session.resolve();
      await release.promise;
      await route.fulfill({ response: res });
    },
    { times: 1 },
  );
  await p.getByRole("button", { name: "Print / PDF" }).click();
  await session.promise;
  await p.keyboard.press("Escape");
  await p.getByText("Import CSV", { exact: true }).click();
  const input = p.locator("#csvFile");
  await expect(input).toBeVisible();
  const response = p.waitForResponse("**/api/session");
  release.resolve();
  await (await response).finished();
  await expect(input).toBeVisible();
  await input.setInputFiles({
    name: "draft.csv",
    mimeType: "text/csv",
    buffer: Buffer.from("Company,Position\nSample,Draft"),
  });
  await expect(p.locator(".preview")).toContainText("Draft");
});

test("board headings follow the active group and the chosen view survives reload", async ({
  page: p,
}) => {
  await openWorkspace(p);
  await chooseLayout(p, "Classic");
  const company = crypto.randomUUID();
  const role = crypto.randomUUID();
  const name = "Test studio " + unique();
  const { csrf } = await (await p.request.get("/api/session")).json();
  const { revision } = await (await p.request.get("/api/board")).json();
  await seedBoard(p, {
    headers: { "X-CSRF-TOKEN": csrf },
    data: {
      revision,
      request: crypto.randomUUID(),
      commands: [
        {
          action: "create",
          id: company,
          kind: "company",
          fields: { name, status: "Active" },
        },
        {
          action: "create",
          id: role,
          parent: company,
          kind: "application",
          fields: {
            name: "Test engineer",
            status: "In progress",
            location: "London",
          },
        },
        ...Array.from({ length: 24 }, (_, i) => ({
          action: "create",
          id: crypto.randomUUID(),
          parent: role,
          kind: "stage",
          fields: { name: "Round " + i, status: "Completed", result: "Passed" },
        })),
        {
          action: "create",
          id: crypto.randomUUID(),
          parent: company,
          kind: "application",
          fields: { name: "Designer", status: "Applied" },
        },
      ],
    },
  });
  await p.reload();
  await p.locator("#search").fill(name);
  const smart = p.getByRole("button", { name: "Smart", exact: true });
  const grouped = p.getByRole("button", { name: "Grouped", exact: true });
  await expect(smart).toHaveAttribute("aria-pressed", "true");
  await expect(p.locator(".head > div:first-child")).toHaveText([
    "Company",
    "Application",
    "Interview stage",
    "Application",
  ]);
  const trail = p.locator(".board-trail").filter({ hasText: "Test engineer" });
  const stageHead = p.locator('.head[data-level="stage"]');
  const scroll = () =>
    p
      .locator(".row.stage")
      .nth(10)
      .evaluate((el) => el.scrollIntoView({ block: "center" }));
  await expect(trail).not.toBeInViewport();
  await scroll();
  await expect(trail).toBeInViewport({ ratio: 1 });
  await expect(trail).toContainText(name);
  await expect(stageHead).toBeInViewport({ ratio: 1 });
  await expect(stageHead.locator("div")).toHaveText([
    "Interview stage",
    "Status",
    "Date & time",
    "Result",
  ]);
  await grouped.click();
  await idle(p);
  await p.reload();
  await expect(grouped).toHaveAttribute("aria-pressed", "true");
  await expect(p.locator("#search")).toHaveValue(name);
  await expect(p.locator(".board-trail")).toHaveCount(0);
  await scroll();
  await expect(stageHead).toBeInViewport({ ratio: 1 });
  const footer = p.getByRole("contentinfo");
  await footer.scrollIntoViewIfNeeded();
  const side = await p.locator("#sidebar").boundingBox();
  expect(side!.y + side!.height).toBeLessThanOrEqual(
    (await footer.boundingBox())!.y + 1,
  );
  await p.setViewportSize({ width: 390, height: 700 });
  await smart.click();
  await scroll();
  await expect(trail).toBeInViewport({ ratio: 1 });
  await expect(stageHead).toBeInViewport({ ratio: 1 });
  await p.locator("#search").fill("");
  await idle(p);
});
