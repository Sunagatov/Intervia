package app;

import static app.Rules.*;

import java.util.*;
import org.springframework.dao.EmptyResultDataAccessException;
import org.springframework.jdbc.core.JdbcTemplate;
import tools.jackson.databind.json.JsonMapper;

// One request, inside Board's locked workspace transaction.
final class EntryChanges {
  private final JdbcTemplate db;
  private final JsonMapper json;
  private final UUID owner;
  private final boolean admin;
  private final Map<UUID, Entry> entries = new HashMap<>();
  private final Map<String, List<String>> vocab;
  private final Map<UUID, String> catalogue = new HashMap<>();
  private final Set<String> approvedNames = new HashSet<>();
  private final Map<UUID, List<Entry>> applications = new HashMap<>();

  private record Insert(
      UUID id, String kind, UUID parent, Map<String, String> fields, int pos, UUID catalog) {}

  private record Links(UUID id, List<UUID> contacts) {}

  private final List<Insert> inserts = new ArrayList<>();
  private final List<Object[]> updates = new ArrayList<>();
  private final List<Object[]> submissions = new ArrayList<>();
  private final List<Links> contactLinks = new ArrayList<>();
  private int nextPosition;

  EntryChanges(
      JdbcTemplate db,
      JsonMapper json,
      UUID owner,
      boolean admin,
      List<Entry> initial,
      Map<String, List<String>> vocab) {
    this.db = db;
    this.json = json;
    this.owner = owner;
    this.admin = admin;
    initial.forEach(e -> entries.put(e.id(), e));
    this.vocab = vocab;
  }

  void apply(List<Command> commands) {
    // The lock serialises writers, so a batch can allocate its positions in order.
    if (commands.stream().anyMatch(c -> "create".equals(c.action())))
      nextPosition =
          db.queryForObject(
              "select coalesce(max(position),-1)+1 from entry where owner=?", Integer.class, owner);
    if (commands.stream().anyMatch(this::needsCatalogue)) {
      db.query(
          "select id,name from catalogue",
          rs -> {
            String name = rs.getString(2);
            catalogue.put(rs.getObject(1, UUID.class), name);
            approvedNames.add(normal(name));
          });
    }
    // Merge decisions use the original applications, never earlier rows of this import.
    if (commands.stream().anyMatch(c -> "merge".equals(c.action()))) {
      for (Entry e : entries.values()) {
        if (!"application".equals(e.kind())) continue;
        applications.computeIfAbsent(e.parent(), k -> new ArrayList<>()).add(e);
      }
    }
    commands.forEach(this::save);
    flush();
  }

  // Preserve parent-before-child order and write dependent rows only after their entries.
  // The caller holds the workspace lock and commits all batches in one transaction.
  private void flush() {
    if (!inserts.isEmpty())
      db.update(
          """
          insert into entry(owner,id,kind,parent,fields,position,catalog_id)
          select ?,id,kind,parent,fields,pos,catalog
          from jsonb_to_recordset(?::jsonb)
            as rows(id uuid,kind text,parent uuid,fields jsonb,pos int,catalog uuid)
          """,
          owner,
          json.writeValueAsString(inserts));
    if (!updates.isEmpty())
      db.batchUpdate("update entry set fields=?::jsonb where owner=? and id=?", updates);
    if (!submissions.isEmpty())
      db.batchUpdate(
          """
          insert into submission(owner,company_id,proposed_name,state) values(?,?,?,'pending')
          on conflict(owner,company_id) do update set proposed_name=excluded.proposed_name,
          state='pending', reviewed_at=null, review_id=gen_random_uuid()
          """,
          submissions);
    if (!contactLinks.isEmpty())
      db.update(
          """
          insert into contact_link(owner,record_id,contact_id)
          select ?,id,unnest(contacts) from jsonb_to_recordset(?::jsonb) as links(id uuid,contacts uuid[])
          """,
          owner,
          json.writeValueAsString(contactLinks));
  }

  private Entry existing(UUID id) {
    var entry = entries.get(id);
    if (entry == null) throw new EmptyResultDataAccessException(1);
    return entry;
  }

  private boolean needsCatalogue(Command c) {
    if ("create".equals(c.action())) return c.catalog() != null || "company".equals(c.kind());
    return existing(c.id()).catalog() != null;
  }

  private void save(Command c) {
    boolean create = "create".equals(c.action());
    Entry old = create ? null : existing(c.id());
    check(!create || !entries.containsKey(c.id()), "Duplicate identifier");
    String kind = create ? c.kind() : old.kind();
    UUID parent = create ? c.parent() : old.parent();
    if ("profile".equals(c.action()))
      check(
          "company".equals(kind)
              && c.links() == null
              && !c.fields().isEmpty()
              && Set.of("name", "aliases", "website", "careers", "industry", "logoKey")
                  .containsAll(c.fields().keySet()),
          "Invalid company profile");
    if ("merge".equals(c.action()))
      check(
          "application".equals(kind) && parent.equals(c.parent()) && c.links() == null,
          "Invalid merge");
    if (parent != null) {
      Entry p = existing(parent);
      check(
          ("company".equals(p.kind()) && "application".equals(kind))
              || ("application".equals(p.kind()) && "stage".equals(kind)),
          "Invalid parent");
    } else check(Set.of("company", "contact").contains(kind), "Missing parent");
    Map<String, String> values = create ? new HashMap<>() : new HashMap<>(old.fields());
    if ("merge".equals(c.action())) {
      mergeApplication(old, c, values);
    } else {
      values.putAll(c.fields());
    }
    if (!create
        && !c.fields().containsKey("notesHtml")
        && !Objects.equals(old.fields().get("notes"), values.get("notes")))
      values.remove("notesHtml");
    UUID catalog = create ? c.catalog() : old.catalog();
    if (catalog != null) {
      String name = catalogue.get(catalog);
      if (name == null) throw new NoSuchElementException("Unknown company");
      check(kind.equals("company") && name.equals(values.get("name")), "Use the catalogue name");
    } else if (create && kind.equals("company")) {
      check(
          !approvedNames.contains(normal(values.getOrDefault("name", ""))),
          "Choose the approved company");
    }
    validate(kind, values, vocab);
    if (catalog != null && admin && c.fields().containsKey("logoKey")) {
      db.update(
          """
          update catalogue set details=case when ?='' then details-'logoKey'
            else jsonb_set(details,'{logoKey}',to_jsonb(?::text)) end where id=?
          """,
          values.get("logoKey"),
          values.get("logoKey"),
          catalog);
    }
    List<UUID> previousLinks = create ? List.of() : old.links();
    List<UUID> links = c.links() == null ? previousLinks : c.links();
    check(links.isEmpty() || Set.of("application", "stage").contains(kind), "Invalid contacts");
    for (UUID id : links) check(existing(id).kind().equals("contact"), "Invalid contact");
    if (catalog != null && !admin) values.remove("logoKey");
    if (create) inserts.add(new Insert(c.id(), kind, parent, values, nextPosition++, catalog));
    else updates.add(new Object[] {json.writeValueAsString(values), owner, c.id()});
    if ("company".equals(kind) && catalog == null) updateSubmission(c, old, values.get("name"));
    if (c.links() != null && !Set.copyOf(previousLinks).equals(Set.copyOf(links)))
      replaceLinks(c.id(), previousLinks, links);
    entries.put(c.id(), new Entry(c.id(), kind, parent, values, links, catalog, null));
  }

  private void updateSubmission(Command c, Entry old, String name) {
    boolean pending = old != null && "pending".equals(old.review());
    boolean renamed = old != null && !name.equals(old.fields().get("name"));
    boolean submit = c.propose() == null ? pending : c.propose();
    if (!submit && pending) {
      db.update(
          "delete from submission where owner=? and company_id=? and state='pending'",
          owner,
          c.id());
    } else if (submit && (!pending || renamed)) {
      submissions.add(new Object[] {owner, c.id(), name});
    }
  }

  private void replaceLinks(UUID id, List<UUID> previousLinks, List<UUID> links) {
    if (!previousLinks.isEmpty())
      db.update("delete from contact_link where owner=? and record_id=?", owner, id);
    if (!links.isEmpty()) contactLinks.add(new Links(id, links));
  }

  private static final Set<String> IMPORT_FIELDS =
      Set.of(
          "name",
          "status",
          "priority",
          "jobId",
          "date",
          "notes",
          "department",
          "team",
          "grade",
          "referralPerson",
          "gmailThread");

  // Spreadsheet exports can use non-breaking spaces for visually empty cells.
  // Ignore those cells without stripping whitespace from actual notes.
  private static boolean hasText(String value) {
    return value != null
        && value.codePoints()
            .anyMatch(c -> !Character.isWhitespace(c) && !Character.isSpaceChar(c) && c != 0xfeff);
  }

  private void mergeApplication(Entry old, Command c, Map<String, String> values) {
    check(
        IMPORT_FIELDS.containsAll(c.fields().keySet())
            && (hasText(c.fields().get("name")) || hasText(c.fields().get("jobId"))),
        "Invalid import field");
    var matches =
        applications.get(old.parent()).stream()
            .filter(e -> matches(e.fields(), c.fields()))
            .limit(2)
            .toList();
    check(matches.size() == 1 && matches.getFirst().id().equals(c.id()), "Ambiguous merge");
    c.fields()
        .forEach(
            (key, value) -> {
              if (hasText(value)) values.put(key, value);
            });
  }

  private boolean matches(Map<String, String> a, Map<String, String> b) {
    String key =
        hasText(a.get("jobId")) && hasText(b.get("jobId")) ? "jobId" : "name";
    return normal(a.get(key)).equals(normal(b.getOrDefault(key, "")));
  }
}
