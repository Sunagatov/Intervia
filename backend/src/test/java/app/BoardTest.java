package app;

import static java.util.UUID.randomUUID;
import static org.junit.jupiter.api.Assertions.*;

import java.util.*;
import java.util.concurrent.*;
import java.util.stream.*;
import org.junit.jupiter.api.*;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.dao.*;
import org.springframework.jdbc.core.JdbcTemplate;

@SpringBootTest(
    properties = {
      "spring.datasource.url=${TEST_DB_URL}",
      "spring.datasource.username=${TEST_DB_USER}",
      "spring.datasource.password=${TEST_DB_PASSWORD}",
      "spring.liquibase.enabled=true",
      "OWNER_EMAIL=owner@example.test",
      "OWNER_ID=22222222-2222-4444-8888-777777777777",
      "OWNER_HASH=$2a$12$aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    })
@EnabledIfEnvironmentVariable(
    named = "TEST_DB_URL",
    matches = "jdbc:postgresql://(localhost|127[.]0[.]0[.]1):[0-9]+/intervia_test")
class BoardTest {
  @Autowired Board board;
  @Autowired JdbcTemplate db;
  Members.Workspace a, b;
  UUID co = randomUUID(), app = randomUUID(), stage = randomUUID();

  Command cmd(String action, UUID id, String kind, UUID parent, Map<String, String> fields) {
    return new Command(
        action, id, kind, parent, fields, null, null, null, null, null, Boolean.TRUE);
  }

  Command company() {
    return cmd(
        "create",
        co,
        "company",
        null,
        Map.of("name", "Fiction " + co, "status", "Watching", "notes", "confidential"));
  }

  Command role(UUID id) {
    return cmd(
        "create",
        id,
        "application",
        co,
        Map.of("name", "Developer", "jobId", "repeat", "status", "Interested"));
  }

  Command round(UUID id) {
    return cmd(
        "create",
        id,
        "stage",
        app,
        Map.of("name", "Live coding", "status", "Not scheduled", "result", "Pending"));
  }

  State apply(Members.Workspace owner, Command... changes) {
    return board.write(
        owner, new Change(randomUUID(), board.read(owner).revision(), List.of(changes)));
  }

  private Members.Workspace member() {
    return db.queryForObject(
        "insert into tracker_member(email) values (?) returning workspace_id,access_id",
        (r, i) -> new Members.Workspace(r.getObject(1, UUID.class), r.getObject(2, UUID.class)),
        randomUUID() + "@example.test");
  }

  @BeforeEach
  void init() {
    a = member();
    b = member();
    board.read(a);
    board.read(b);
  }

  @Test
  void profilesAreAtomicPrivateAndPreserveHistory() {
    var other = randomUUID();
    var before =
        apply(
            a,
            company(),
            role(app),
            round(stage),
            cmd("create", other, "company", null, Map.of("name", "Another", "status", "Active")));
    var update =
        cmd(
            "profile",
            co,
            null,
            null,
            Map.of(
                "name",
                "New name",
                "aliases",
                "Old name",
                "website",
                "https://example.org",
                "logoKey",
                "a".repeat(64)));
    for (var bad :
        List.of(
            cmd("profile", other, null, null, Map.of("logoKey", "../bad")),
            cmd("profile", other, null, null, Map.of("status", "Closed")),
            cmd("profile", other, null, null, Map.of("careers", "javascript:alert(1)")),
            cmd("profile", app, null, null, Map.of("name", "changed")),
            cmd("edit", other, null, null, Map.of("status", "Closed")),
            update)) {
      assertThrows(IllegalArgumentException.class, () -> apply(a, update, bad));
      assertEquals(before, board.read(a));
    }
    assertThrows(EmptyResultDataAccessException.class, () -> apply(b, update));
    var after = apply(a, update, cmd("profile", other, null, null, Map.of("industry", "Energy")));
    assertEquals(before.revision() + 1, after.revision());
    assertEquals("confidential", after.rows().get(0).fields().get("notes"));
    assertEquals("New name", after.rows().get(0).fields().get("name"));
    assertEquals(before.rows().subList(1, 3), after.rows().subList(1, 3));
    assertEquals(before.catalogue(), after.catalogue());
  }

  @Test
  void pendingApprovalAndPrivateCascade() {
    apply(a, company());
    assertFalse(board.read(b).catalogue().stream().anyMatch(e -> e.name().contains(co.toString())));
    apply(a, role(app), role(randomUUID()), round(stage));
    apply(a, cmd("approve", co, null, null, null));
    var approved =
        board.read(b).catalogue().stream()
            .filter(e -> e.name().contains(co.toString()))
            .findFirst()
            .orElseThrow();
    assertTrue(approved.details().isEmpty());
    assertThrows(
        IllegalArgumentException.class,
        () -> apply(a, new Command("delete", co, null, null, null, null, null, null, 2, 0, null)));
    assertEquals(4, board.read(a).rows().size());
    apply(a, new Command("delete", co, null, null, null, null, null, null, 2, 1, null));
    assertEquals(0, board.read(a).rows().size());
    assertTrue(board.read(a).catalogue().contains(approved));
  }

  @Test
  void ownerIsolationAndContactKeys() {
    apply(a, company(), role(app), round(stage));
    assertTrue(board.read(b).rows().isEmpty());
    for (String action : List.of("edit", "merge", "delete", "approve", "order"))
      assertThrows(
          EmptyResultDataAccessException.class,
          () -> apply(b, cmd(action, co, null, null, Map.of())));
    assertThrows(EmptyResultDataAccessException.class, () -> apply(b, role(randomUUID())));
    UUID contact = randomUUID();
    apply(b, cmd("create", contact, "contact", null, Map.of("name", "Private")));
    assertThrows(
        EmptyResultDataAccessException.class,
        () ->
            apply(
                a,
                new Command(
                    "edit",
                    stage,
                    null,
                    null,
                    Map.of(),
                    List.of(contact),
                    null,
                    null,
                    null,
                    null,
                    null)));
    assertThrows(
        DataIntegrityViolationException.class,
        () ->
            db.update(
                "insert into contact_link(owner,record_id,contact_id) values(?,?,?)",
                a.id(),
                app,
                contact));
    assertThrows(
        DataIntegrityViolationException.class,
        () -> db.update("update entry set parent=? where owner=? and id=?", co, a.id(), stage));
  }

  @Test
  void reorderingRootsAndConfirmingDeletionStayWithinOneWorkspace() {
    UUID second = randomUUID(), person = randomUUID(), other = randomUUID();
    var next = cmd("create", second, "company", null, Map.of("name", "Second", "status", "Active"));
    var contact = cmd("create", person, "contact", null, Map.of("name", "Private"));
    var before = apply(a, company(), next, contact, role(app), role(other), round(stage));
    // The primary key includes the workspace. Another member can use the same record IDs.
    var separate = apply(b, company(), role(app), round(stage), round(randomUUID()));
    var badOrder =
        new Command(
            "order", co, null, null, null, null, null, List.of(co, person), null, null, null);
    assertThrows(IllegalArgumentException.class, () -> apply(a, badOrder));
    assertEquals(before, board.read(a));
    var sorted =
        apply(
            a,
            new Command(
                "order", co, null, null, null, null, null, List.of(second, co), null, null, null));
    assertEquals(second, sorted.rows().getFirst().id());
    var stale = new Command("delete", app, null, null, null, null, null, null, 0, 2, null);
    assertThrows(IllegalArgumentException.class, () -> apply(a, stale));
    assertEquals(sorted, board.read(a));
    var remaining =
        apply(a, new Command("delete", app, null, null, null, null, null, null, 0, 1, null));
    assertEquals(
        Set.of(co, second, person, other),
        remaining.rows().stream().map(Entry::id).collect(Collectors.toSet()));
    assertEquals(separate, board.read(b));
  }

  @Test
  void atomicBatchAndReorder() {
    assertThrows(
        IllegalArgumentException.class,
        () ->
            apply(
                a,
                company(),
                role(app),
                cmd(
                    "create",
                    stage,
                    "stage",
                    app,
                    Map.of("name", "Assessment", "status", "Scheduled"))));
    assertTrue(board.read(a).rows().isEmpty());
    var second = randomUUID();
    apply(a, company(), role(app), round(stage), round(second));
    apply(
        a,
        new Command(
            "order",
            stage,
            null,
            null,
            null,
            null,
            null,
            List.of(second, stage),
            null,
            null,
            null));
    assertEquals(
        second,
        board.read(a).rows().stream()
            .filter(e -> e.kind().equals("stage"))
            .findFirst()
            .orElseThrow()
            .id());
    assertThrows(
        IllegalArgumentException.class,
        () ->
            apply(
                a,
                new Command(
                    "order",
                    stage,
                    null,
                    null,
                    null,
                    null,
                    null,
                    List.of(second, app),
                    null,
                    null,
                    null)));
  }

  @Test
  void importRollsBackOnDuplicateAndRetriesWithPrivateLinksAndProposals() {
    var person = randomUUID();
    var contact = cmd("create", person, "contact", null, Map.of("name", "Recruiter"));
    var linked =
        new Command(
            "create",
            app,
            "application",
            co,
            role(app).fields(),
            List.of(person),
            null,
            null,
            null,
            null,
            null);
    var duplicate = cmd("create", randomUUID(), "company", null, company().fields());
    var request = randomUUID();
    var invalid =
        new Change(request, 0, List.of(company(), contact, linked, round(stage), duplicate));
    var before = board.read(a);
    assertThrows(DataIntegrityViolationException.class, () -> board.write(a, invalid));
    assertEquals(before, board.read(a));

    var valid = new Change(request, 0, List.of(company(), contact, linked, round(stage)));
    var saved = board.write(a, valid);
    assertEquals("pending", saved.rows().getFirst().review());
    assertEquals(List.of(person), saved.rows().get(2).links());
    assertEquals(app, saved.rows().getLast().parent());
    assertEquals(saved, board.write(a, valid));
    // Different workspaces can reuse client-generated record IDs.
    var other = apply(b, company(), role(app));
    assertTrue(other.rows().get(1).links().isEmpty());
    assertEquals(saved, board.read(a));
  }

  @Test
  void mixedImportUsesOriginalMatchesAndAppendsAfterGaps() {
    apply(a, company(), role(app));
    // A pre-existing gap must not change the relative order of new rows.
    db.update("update entry set position=70 where owner=? and id=?", a.id(), app);
    var second = randomUUID();
    var another = randomUUID();
    var merge = cmd("merge", app, null, co, Map.of("jobId", "repeat", "team", "Red"));
    var batch = new Change(randomUUID(), 1, List.of(role(second), merge, role(another)));
    State saved = board.write(a, batch);
    assertEquals(List.of(co, app, second, another), saved.rows().stream().map(Entry::id).toList());
    assertEquals("Red", saved.rows().get(1).fields().get("team"));
    assertFalse(saved.rows().get(2).fields().containsKey("team"));
    assertEquals(saved, board.write(a, batch));
    assertThrows(IllegalArgumentException.class, () -> apply(a, merge));
    assertEquals(saved, board.read(a));
  }

  @Test
  void mergesCheckEveryAffectedCompanyAndKeepOtherApplicationsSeparate() {
    var other = randomUUID();
    var second = randomUUID();
    apply(
        a,
        company(),
        role(app),
        cmd("create", other, "company", null, Map.of("name", "Other", "status", "Watching")),
        cmd("create", second, "application", other, role(app).fields()));
    var firstMerge = cmd("merge", app, null, co, Map.of("jobId", "repeat", "team", "Red"));
    var otherMerge = cmd("merge", second, null, other, Map.of("jobId", "repeat", "team", "Blue"));
    var saved = apply(a, firstMerge, otherMerge);
    assertEquals("Red", saved.rows().get(1).fields().get("team"));
    assertEquals("Blue", saved.rows().getLast().fields().get("team"));
    assertThrows(
        IllegalArgumentException.class,
        () -> apply(a, cmd("merge", app, null, other, otherMerge.fields())));
    apply(a, role(randomUUID()));
    var before = board.read(a);
    assertThrows(IllegalArgumentException.class, () -> apply(a, otherMerge, firstMerge));
    assertEquals(before, board.read(a));
  }

  @Test
  void competingEditsAndLostAcknowledgement() throws Exception {
    Change original = new Change(randomUUID(), 0, List.of(company()));
    board.write(a, original);
    assertEquals(1, board.write(a, original).rows().size());
    try (var executor = Executors.newFixedThreadPool(2)) {
      var tasks =
          IntStream.range(0, 2)
              .mapToObj(
                  i ->
                      executor.submit(
                          () -> {
                            try {
                              board.write(
                                  a,
                                  new Change(
                                      randomUUID(),
                                      1,
                                      List.of(
                                          cmd(
                                              "edit",
                                              co,
                                              null,
                                              null,
                                              Map.of("notes", "version " + i)))));
                              return 1;
                            } catch (OptimisticLockingFailureException e) {
                              return 0;
                            }
                          }))
              .toList();
      assertEquals(1, tasks.getFirst().get() + tasks.getLast().get());
    }
    assertEquals(2, board.read(a).revision());
  }

  @Test
  void preserveFormattingUntilThePlainTextChanges() {
    apply(a, company(), role(app));
    var rich =
        cmd("edit", app, null, null, Map.of("notes", "Keep this", "notesHtml", "<b>Keep</b> this"));
    for (String action : List.of("merge", "edit")) {
      apply(a, rich);
      var unchanged =
          apply(
              a,
              cmd(
                  action,
                  app,
                  null,
                  co,
                  Map.of("name", "Developer", "notes", "Keep this", "team", "Data")));
      assertEquals("<b>Keep</b> this", unchanged.rows().getLast().fields().get("notesHtml"));
      var changed =
          apply(a, cmd(action, app, null, co, Map.of("name", "Developer", "notes", "New text")));
      assertFalse(changed.rows().getLast().fields().containsKey("notesHtml"));
      assertEquals("New text", changed.rows().getLast().fields().get("notes"));
    }
  }

  @Test
  void blankSpreadsheetCellsCannotEraseRichNotes() {
    apply(a, company(), role(app));
    apply(
        a,
        cmd("edit", app, null, null, Map.of("notes", "Keep", "notesHtml", "<b>Keep</b>")));
    var merged =
        apply(
            a,
            cmd(
                "merge",
                app,
                null,
                co,
                Map.of("name", "Developer", "notes", " \u00a0\u202f ", "team", "Data")));
    var fields = merged.rows().getLast().fields();
    assertEquals("Data", fields.get("team"));
    assertEquals("Keep", fields.get("notes"));
    assertEquals("<b>Keep</b>", fields.get("notesHtml"));
  }

  @Test
  void rejectUnsupportedTextBeforeDatabaseWrites() {
    for (var invalid :
        List.of(
            cmd("prefs", null, null, null, Map.of("query", "X\0Y")),
            cmd("edit", co, null, null, Map.of("notes", "X\0Y")))) {
      assertThrows(IllegalArgumentException.class, () -> apply(a, invalid));
    }
    assertEquals(0, board.read(a).revision());
  }

  @Test
  void explicitMergePreservesEmptyValues() {
    apply(a, company(), role(app), round(stage));
    var merge =
        cmd(
            "merge",
            app,
            "application",
            co,
            Map.of("name", "Developer", "status", "Applied", "notes", ""));
    apply(a, merge);
    var partial = apply(a, cmd("merge", app, null, co, Map.of("jobId", "repeat", "team", "Data")));
    assertEquals("Developer", partial.rows().get(1).fields().get("name"));
    assertEquals("Data", partial.rows().get(1).fields().get("team"));
    assertEquals(3, board.read(a).rows().size());
    apply(a, role(randomUUID()));
    assertThrows(IllegalArgumentException.class, () -> apply(a, merge));
  }

  @Test
  void sixTimedRoundsAndVocabulary() {
    apply(a, company(), role(app));
    for (int i = 0; i < 6; i++)
      apply(
          a,
          cmd(
              "create",
              randomUUID(),
              "stage",
              app,
              Map.of(
                  "name",
                  "Technical interview",
                  "date",
                  "2026-10-25",
                  "time",
                  "1" + i + ":30",
                  "status",
                  "Completed",
                  "result",
                  "Pending",
                  "score",
                  "7",
                  "duration",
                  "40")));
    apply(a, cmd("vocab", null, "statuses", null, Map.of("name", "Paused")));
    apply(a, cmd("edit", app, null, null, Map.of("status", "Paused")));
    assertTrue(board.read(b).vocab().isEmpty());
    assertEquals(
        6,
        board.read(a).rows().stream()
            .filter(e -> "Pending".equals(e.fields().get("result")))
            .count());
  }

  @Test
  void reviewDecisionsAreAtomicAndReplaySafe() {
    UUID other = randomUUID();
    var before =
        apply(
            a,
            company(),
            cmd(
                "create",
                other,
                "company",
                null,
                Map.of("name", "Second " + other, "status", "Watching")));
    var approve = cmd("approve", co, null, null, null);
    var reject = cmd("reject", other, null, null, null);
    for (var invalid : List.of(approve, cmd("reject", co, null, null, null), role(app))) {
      assertThrows(IllegalArgumentException.class, () -> apply(a, approve, invalid));
      assertEquals(before, board.read(a));
    }
    var change = new Change(randomUUID(), before.revision(), List.of(approve, reject));
    var after = board.write(a, change);
    assertEquals(before.revision() + 1, after.revision());
    assertEquals(
        List.of("approved", "rejected"), after.rows().stream().map(Entry::review).toList());
    assertEquals(before.catalogue().size() + 1, after.catalogue().size());
    assertEquals(after, board.write(a, change));
    assertThrows(IllegalArgumentException.class, () -> apply(a, approve, reject));
    assertEquals(after, board.read(a));
  }

  @Test
  void malformedChangesLeaveNoReceiptOrRevisionBehind() {
    var invalid = new HashMap<String, String>();
    invalid.put("query", null);
    var before = board.read(a);
    var request = randomUUID();
    for (var bad :
        Arrays.asList(
            null,
            cmd(null, co, null, null, null),
            cmd("prefs", null, null, null, invalid),
            cmd("vocab", null, null, null, Map.of()),
            cmd("create", co, null, null, Map.of()),
            cmd("create", co, "company", null, null))) {
      assertThrows(
          IllegalArgumentException.class,
          () -> board.write(a, new Change(request, 0, Collections.singletonList(bad))));
      assertEquals(before, board.read(a));
    }
    var prefs = Map.of("query", "latest");
    var change = new Change(request, 0, List.of(cmd("prefs", null, null, null, prefs)));
    assertEquals(prefs, board.write(a, change).prefs());
    assertEquals(1, board.write(a, change).revision());
  }

  @Test
  void oneImportCannotOverwriteTheSameApplicationTwice() {
    var before = apply(a, company(), role(app));
    var merge = cmd("merge", app, null, co, Map.of("name", "Developer", "notes", "Updated"));
    assertThrows(IllegalArgumentException.class, () -> apply(a, merge, merge));
    assertEquals(before, board.read(a));
  }

  @Test
  void staleGrantCannotReadWriteOrRecreateAWorkspace() {
    var original = apply(a, company());
    UUID replacement = randomUUID();
    db.update("update tracker_member set access_id=? where workspace_id=?", replacement, a.id());
    var denied = org.springframework.security.access.AccessDeniedException.class;
    assertThrows(denied, () -> board.read(a));
    assertThrows(
        denied,
        () -> board.write(a, new Change(randomUUID(), original.revision(), List.of(role(app)))));
    var current = new Members.Workspace(a.id(), replacement);
    assertEquals(original, board.read(current));
    board.eraseMember(current, original.revision());
    assertThrows(denied, () -> board.read(current));
    assertEquals(
        0,
        db.queryForObject("select count(*) from workspace where owner=?", Integer.class, a.id()));
  }

  @Test
  void concurrentFirstReadsSeeTheSameEmptyWorkspace() throws Exception {
    var fresh = member();
    try (var executor = Executors.newFixedThreadPool(2)) {
      var start = new CyclicBarrier(2);
      Callable<State> read =
          () -> {
            start.await(5, TimeUnit.SECONDS);
            return board.read(fresh);
          };
      var first = executor.submit(read);
      var second = executor.submit(read);
      assertEquals(first.get(10, TimeUnit.SECONDS), second.get(10, TimeUnit.SECONDS));
    }
  }

  @Test
  void reviewReusesAnExistingNameAndKeepsPrivateFieldsEditable() {
    apply(a, company());
    var name = company().fields().get("name");
    var id = randomUUID();
    db.update("insert into catalogue(id,name) values(?,?)", id, name.toUpperCase(Locale.ROOT));
    var result = apply(a, cmd("approve", co, null, null, null));
    assertEquals(id, result.rows().getFirst().catalog());
    var updated = apply(a, cmd("edit", co, null, null, Map.of("industry", "Travel")));
    assertEquals("Travel", updated.rows().getFirst().fields().get("industry"));
    assertEquals("confidential", updated.rows().getFirst().fields().get("notes"));
    assertTrue(
        updated.catalogue().stream()
            .filter(c -> c.id().equals(id))
            .findFirst()
            .orElseThrow()
            .details()
            .isEmpty());
  }

  @Test
  void editingLinkedStageKeepsItsParentAndPrivateContacts() {
    var person = randomUUID();
    apply(
        a,
        company(),
        role(app),
        round(stage),
        cmd("create", person, "contact", null, Map.of("name", "Private")));
    apply(
        a,
        new Command(
            "edit", stage, null, null, Map.of(), List.of(person), null, null, null, null, null));
    var saved = apply(a, cmd("edit", stage, null, null, Map.of("notes", "Follow up")));
    var edited = saved.rows().get(2);
    assertEquals(app, edited.parent());
    assertEquals(List.of(person), edited.links());
    assertEquals("Follow up", edited.fields().get("notes"));
    assertEquals(4, saved.rows().size());
    apply(b, company(), role(app), round(stage));
    assertThrows(
        EmptyResultDataAccessException.class,
        () ->
            apply(
                b,
                new Command(
                    "edit",
                    stage,
                    null,
                    null,
                    Map.of(),
                    List.of(person),
                    null,
                    null,
                    null,
                    null,
                    null)));
    assertEquals(saved, board.read(a));
  }

  @Test
  void replacingContactLinksIsScopedAndRejectsDuplicateIds() {
    var p1 = randomUUID();
    var p2 = randomUUID();
    apply(
        a,
        company(),
        role(app),
        cmd("create", p1, "contact", null, Map.of("name", "One")),
        cmd("create", p2, "contact", null, Map.of("name", "Two")));
    java.util.function.Function<List<UUID>, Command> link =
        ids -> new Command("edit", app, null, null, Map.of(), ids, null, null, null, null, null);
    var before = apply(a, link.apply(List.of(p1, p2)));
    assertEquals(Set.of(p1, p2), Set.copyOf(before.rows().get(1).links()));
    assertThrows(IllegalArgumentException.class, () -> apply(a, link.apply(List.of(p2, p2))));
    assertEquals(before, board.read(a));
    assertEquals(List.of(p2), apply(a, link.apply(List.of(p2))).rows().get(1).links());
    assertTrue(apply(a, link.apply(List.of())).rows().get(1).links().isEmpty());
  }
}
