package app;

import static app.Rules.*;

import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.*;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnWebApplication;
import org.springframework.dao.*;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.*;
import tools.jackson.core.type.TypeReference;
import tools.jackson.databind.json.JsonMapper;

record Entry(
    UUID id,
    String kind,
    UUID parent,
    Map<String, String> fields,
    List<UUID> links,
    UUID catalog,
    String review) {}

record Canonical(UUID id, String name, Map<String, String> details) {}

record Proposal(UUID id, String name) {}

sealed interface SaveResult permits State, Preferences {}

record Preferences(long revision, Map<String, String> prefs) implements SaveResult {}

record State(
    long revision,
    Map<String, String> prefs,
    Map<String, List<String>> vocab,
    List<Entry> rows,
    List<Canonical> catalogue,
    List<Proposal> proposals)
    implements SaveResult {}

record Command(
    String action,
    UUID id,
    String kind,
    UUID parent,
    Map<String, String> fields,
    List<UUID> links,
    UUID catalog,
    List<UUID> order,
    Integer applications,
    Integer stages,
    Boolean propose) {
  boolean review() {
    return "approve".equals(action) || "reject".equals(action);
  }

  // PostgreSQL text and jsonb cannot store an embedded NUL.
  private static boolean validText(String text) {
    return text != null && text.indexOf(0) < 0;
  }

  void validateInput() {
    check(action != null, "Missing action");
    if (!"prefs".equals(action) && !"vocab".equals(action)) check(id != null, "Missing identifier");
    if ("create".equals(action) || "vocab".equals(action)) check(kind != null, "Missing kind");
    if (Set.of("create", "edit", "merge", "profile", "prefs", "vocab").contains(action))
      check(
          fields != null
              && fields.entrySet().stream()
                  .allMatch(e -> validText(e.getKey()) && validText(e.getValue())),
          "Invalid fields");
    if (links != null)
      check(
          links.stream().noneMatch(Objects::isNull) && new HashSet<>(links).size() == links.size(),
          "Invalid contacts");
  }
}

record Change(UUID request, long revision, List<Command> commands) {
  void validateInput() {
    check(request != null && commands != null && !commands.isEmpty(), "Missing change");
    var ids = new HashSet<UUID>();
    for (var command : commands) {
      check(command != null, "Missing command");
      command.validateInput();
      if (commands.size() == 1) return;
      boolean compatible =
          switch (commands.getFirst().action()) {
            case "profile" -> "profile".equals(command.action());
            case "approve", "reject" -> command.review();
            case "create", "merge" -> Set.of("create", "merge").contains(command.action());
            default -> false;
          };
      check(compatible && ids.add(command.id()), "Invalid batch");
    }
  }
}

@Service
@ConditionalOnWebApplication
class Board {
  private final JdbcTemplate db;
  private final JsonMapper json;

  private final UUID admin;

  Board(JdbcTemplate db, JsonMapper json, @Value("${OWNER_ID}") UUID admin) {
    this.admin = admin;
    this.db = db;
    this.json = json;
  }

  private Map<String, String> fields(String value) {
    return json.readValue(value, new TypeReference<Map<String, String>>() {});
  }

  private Entry row(ResultSet rs, int ignored) throws SQLException {
    var ids = (UUID[]) rs.getArray("links").getArray();
    var data = fields(rs.getString("fields"));
    String logo = rs.getString("shared_logo");
    if (logo != null) data.put("logoKey", logo);
    return new Entry(
        rs.getObject("id", UUID.class),
        rs.getString("kind"),
        rs.getObject("parent", UUID.class),
        data,
        List.of(ids),
        rs.getObject("catalog_id", UUID.class),
        rs.getString("state"));
  }

  // SET LOCAL lasts only for this transaction, including on pooled connections.
  private void scope(UUID workspace, boolean moderator) {
    db.queryForMap(
        "select set_config('intervia.workspace',?,true) as id,"
            + " set_config('intervia.moderator',?,true) as moderator",
        workspace.toString(),
        moderator ? "on" : "off");
  }

  @Transactional
  public void eraseMember(UUID workspace, long expectedRevision) {
    check(!workspace.equals(admin), "Cannot remove the administrator");
    scope(workspace, false);
    if (db.queryForObject(
            "select revision from workspace where owner=? for update", Long.class, workspace)
        != expectedRevision) throw new OptimisticLockingFailureException("Reload");
    check(
        db.update(
                "delete from tracker_member where workspace_id=? and access_id is not null",
                workspace)
            == 1,
        "Inactive account");
    db.update("delete from entry where owner=?", workspace);
    db.update("delete from receipt where owner=?", workspace);
    check(
        db.update("delete from workspace where owner=?", workspace) == 1, "Workspace unavailable");
  }

  // All writes lock the same workspace. The shared lock keeps the snapshot
  // consistent while allowing simultaneous readers, including on first login.
  @Transactional
  public State read(UUID owner) {
    scope(owner, owner.equals(admin));
    String sql = "select * from workspace where owner=? for share";
    var workspace = db.queryForList(sql, owner);
    if (!workspace.isEmpty()) return snapshot(owner, workspace.getFirst());
    db.update("insert into workspace(owner) values (?) on conflict do nothing", owner);
    return snapshot(owner, db.queryForMap(sql, owner));
  }

  private State snapshot(UUID owner, Map<String, Object> state) {
    Map<String, List<String>> vocab =
        json.readValue(state.get("vocabulary").toString(), new TypeReference<>() {});
    var rows =
        db.query(
            """
            select e.*, s.state, c.details->>'logoKey' as shared_logo, coalesce(l.links,'{}'::uuid[]) as links
            from entry e left join submission s on s.owner=e.owner and s.company_id=e.id
            left join catalogue c on e.catalog_id=c.id
            left join (select owner,record_id,array_agg(contact_id order by contact_id) links
              from contact_link where owner=? group by owner,record_id) l
              on l.owner=e.owner and l.record_id=e.id
            where e.owner=? order by position,e.id
            """,
            this::row,
            owner,
            owner);
    var catalogue =
        db.query(
            "select id,name,jsonb_strip_nulls(jsonb_build_object('logoKey',details->>'logoKey')) as"
                + " details from catalogue order by name",
            (r, i) ->
                new Canonical(
                    r.getObject("id", UUID.class),
                    r.getString("name"),
                    fields(r.getString("details"))));
    return new State(
        (long) state.get("revision"),
        fields(state.get("preferences").toString()),
        vocab,
        rows,
        catalogue,
        owner.equals(admin)
            ? db.query(
                """
                select s.review_id,s.proposed_name from submission s
                join tracker_member m on m.workspace_id=s.owner
                where s.state='pending' and m.access_id is not null
                order by s.proposed_name,s.review_id
                """,
                (r, i) -> new Proposal(r.getObject(1, UUID.class), r.getString(2)))
            : List.of());
  }

  // One locked revision covers hierarchy, relationship updates and preference writes.
  @Transactional
  public State write(UUID owner, Change change) {
    return (State) write(owner, change, false);
  }

  @Transactional
  public SaveResult write(UUID owner, Change change, boolean minimal) {
    change.validateInput();
    scope(owner, owner.equals(admin));
    boolean preferencesOnly = minimal && "prefs".equals(change.commands().getFirst().action());
    var workspace = db.queryForMap("select * from workspace where owner=? for update", owner);
    long revision = (long) workspace.get("revision");
    if (db.update(
            "insert into receipt(owner,request_id) values(?,?) on conflict do nothing",
            owner,
            change.request())
        == 0) {
      if (revision != change.revision() + 1) throw new OptimisticLockingFailureException("Reload");
      return result(owner, workspace, preferencesOnly);
    }
    if (change.revision() != revision) throw new OptimisticLockingFailureException("Reload");
    Command first = change.commands().getFirst();
    if ("prefs".equals(first.action())) {
      String preferences = json.writeValueAsString(first.fields());
      check(first.fields().size() <= 32 && preferences.length() <= 500000, "Invalid preferences");
      workspace =
          db.queryForMap(
              "update workspace set preferences=?::jsonb, revision=revision+1 where owner=?"
                  + " returning *",
              preferences,
              owner);
    } else {
      apply(owner, snapshot(owner, workspace), change.commands());
      workspace =
          db.queryForMap(
              "update workspace set revision=revision+1 where owner=? returning *", owner);
    }
    db.update("delete from receipt where owner=? and applied_at<now()-interval '7 days'", owner);
    return result(owner, workspace, preferencesOnly);
  }

  private SaveResult result(UUID owner, Map<String, Object> workspace, boolean preferencesOnly) {
    if (preferencesOnly)
      return new Preferences(
          (long) workspace.get("revision"), fields(workspace.get("preferences").toString()));
    return snapshot(owner, workspace);
  }

  private void apply(UUID owner, State state, List<Command> commands) {
    var entries = new LinkedHashMap<UUID, Entry>();
    state.rows().forEach(e -> entries.put(e.id(), e));
    if (commands.getFirst().review()) {
      var own = commands.stream().filter(c -> !"proposal".equals(c.kind())).toList();
      for (Command c : own)
        check("pending".equals(existing(entries, c.id()).review()), "Already reviewed");
      if (!own.isEmpty()) review(owner, own);
      if (own.size() != commands.size()) {
        check(owner.equals(admin), "Only the administrator can review submissions");
        reviewMembers(commands);
      }
      return;
    }
    for (Command c : commands) {
      switch (c.action()) {
        case "profile" -> {
          Entry company = existing(entries, c.id());
          check(
              "company".equals(company.kind())
                  && c.links() == null
                  && !c.fields().isEmpty()
                  && Set.of("name", "aliases", "website", "careers", "industry", "logoKey")
                      .containsAll(c.fields().keySet()),
              "Invalid company profile");
          save(owner, state, entries, c);
        }
        case "vocab" -> addOption(owner, state, c);
        case "create", "edit", "merge" -> save(owner, state, entries, c);
        case "order" -> reorder(owner, entries, c);
        case "delete" -> delete(owner, entries, c);
        default -> throw new IllegalArgumentException("Unsupported change");
      }
    }
  }

  private void addOption(UUID owner, State state, Command c) {
    String group = c.kind(), value = c.fields().getOrDefault("name", "").strip();
    check(
        Set.of("statuses", "types", "categories", "industries").contains(group)
            && !value.isBlank()
            && value.length() <= 100,
        "Invalid option");
    var list = state.vocab().computeIfAbsent(group, k -> new ArrayList<>());
    check(list.stream().noneMatch(value::equalsIgnoreCase), "Already exists");
    if ("statuses".equals(group)) {
      check(APPLICATION.stream().noneMatch(value::equalsIgnoreCase), "Already exists");
      if ("true".equals(c.fields().get("closed")))
        state.vocab().computeIfAbsent("terminal", k -> new ArrayList<>()).add(value);
    }
    list.add(value);
    db.update(
        "update workspace set vocabulary=?::jsonb where owner=?",
        json.writeValueAsString(state.vocab()),
        owner);
  }

  private void reorder(UUID owner, Map<UUID, Entry> entries, Command c) {
    Entry target = existing(entries, c.id());
    var siblings =
        entries.values().stream()
            .filter(
                e -> Objects.equals(e.parent(), target.parent()) && e.kind().equals(target.kind()))
            .map(Entry::id)
            .toList();
    check(
        c.order() != null
            && c.order().size() == siblings.size()
            && new HashSet<>(c.order()).containsAll(siblings),
        "Invalid order");

    db.update(
        """
        update entry e set position = ordered.position - 1
        from unnest(?::uuid[]) with ordinality as ordered(id,position)
        where e.owner=? and e.id=ordered.id and e.position<>ordered.position-1
        """,
        c.order().toArray(UUID[]::new),
        owner);
  }

  private void delete(UUID owner, Map<UUID, Entry> entries, Command c) {
    Entry target = existing(entries, c.id());
    var children =
        entries.values().stream()
            .filter(e -> target.id().equals(e.parent()) && e.kind().equals("application"))
            .map(Entry::id)
            .collect(java.util.stream.Collectors.toSet());
    long stages =
        entries.values().stream()
            .filter(
                e ->
                    e.kind().equals("stage")
                        && (target.id().equals(e.parent()) || children.contains(e.parent())))
            .count();
    check(
        Objects.equals(c.applications(), children.size())
            && Objects.equals(c.stages(), (int) stages),
        "Confirm affected records");
    db.update("delete from entry where owner=? and id=?", owner, target.id());
  }

  private Entry existing(Map<UUID, Entry> entries, UUID id) {
    var entry = entries.get(id);
    if (entry == null) throw new EmptyResultDataAccessException(1);
    return entry;
  }

  private void save(UUID owner, State state, Map<UUID, Entry> entries, Command c) {
    boolean create = "create".equals(c.action());
    Entry old = create ? null : existing(entries, c.id());
    check(!create || !entries.containsKey(c.id()), "Duplicate identifier");
    String kind = create ? c.kind() : old.kind();
    UUID parent = create ? c.parent() : old.parent();
    if (parent != null) {
      Entry p = existing(entries, parent);
      check(
          ("company".equals(p.kind()) && "application".equals(kind))
              || ("application".equals(p.kind()) && "stage".equals(kind)),
          "Invalid parent");
    } else check(Set.of("company", "contact").contains(kind), "Missing parent");
    Map<String, String> values = create ? new HashMap<>() : new HashMap<>(old.fields());
    if ("merge".equals(c.action())) {
      mergeApplication(state, old, c, values);
    } else {
      values.putAll(c.fields());
    }
    if (!create
        && !c.fields().containsKey("notesHtml")
        && !Objects.equals(old.fields().get("notes"), values.get("notes")))
      values.remove("notesHtml");
    UUID catalog = create ? c.catalog() : old.catalog();
    if (catalog != null) {
      var company =
          state.catalogue().stream().filter(e -> e.id().equals(catalog)).findFirst().orElseThrow();
      check(
          kind.equals("company") && company.name().equals(values.get("name")),
          "Use the catalogue name");
    }
    validate(kind, values, state.vocab());
    if (catalog != null && owner.equals(admin) && c.fields().containsKey("logoKey")) {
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
    for (UUID id : links) check(existing(entries, id).kind().equals("contact"), "Invalid contact");
    if (catalog != null && !owner.equals(admin)) values.remove("logoKey");
    String body = json.writeValueAsString(values);
    if (create) {
      db.update(
          """
          insert into entry(owner,id,kind,parent,fields,position,catalog_id)
          values(?,?,?,?,?::jsonb,(select coalesce(max(position),-1)+1 from entry where owner=?),?)
          """,
          owner,
          c.id(),
          kind,
          parent,
          body,
          owner,
          catalog);
      if ("company".equals(kind) && catalog == null) {
        check(
            state.catalogue().stream()
                .noneMatch(a -> normal(a.name()).equals(normal(values.get("name")))),
            "Choose the approved company");
      }
    } else {
      db.update("update entry set fields=?::jsonb where owner=? and id=?", body, owner, c.id());
    }
    if ("company".equals(kind) && catalog == null) {
      boolean pending = !create && "pending".equals(old.review());
      boolean renamed = !create && !values.get("name").equals(old.fields().get("name"));
      boolean submit = c.propose() == null ? pending : c.propose();
      if (!submit && pending) {
        db.update(
            "delete from submission where owner=? and company_id=? and state='pending'",
            owner,
            c.id());
      } else if (submit && (!pending || renamed)) {
        db.update(
            """
            insert into submission(owner,company_id,proposed_name,state) values(?,?,?,'pending')
            on conflict(owner,company_id) do update set proposed_name=excluded.proposed_name,
            state='pending', reviewed_at=null, review_id=gen_random_uuid()
            """,
            owner,
            c.id(),
            values.get("name"));
      }
    }
    if (c.links() != null && !Set.copyOf(previousLinks).equals(Set.copyOf(links))) {
      if (!previousLinks.isEmpty())
        db.update("delete from contact_link where owner=? and record_id=?", owner, c.id());
      if (!links.isEmpty())
        db.update(
            "insert into contact_link(owner,record_id,contact_id) select ?,?,unnest(?::uuid[])",
            owner,
            c.id(),
            links.toArray(UUID[]::new));
    }
    entries.put(c.id(), new Entry(c.id(), kind, parent, values, links, catalog, null));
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

  private void mergeApplication(State state, Entry old, Command c, Map<String, String> values) {
    check(
        "application".equals(old.kind()) && old.parent().equals(c.parent()) && c.links() == null,
        "Invalid merge");
    check(
        IMPORT_FIELDS.containsAll(c.fields().keySet())
            && (!c.fields().getOrDefault("name", "").isBlank()
                || !c.fields().getOrDefault("jobId", "").isBlank()),
        "Invalid import field");
    var matches =
        state.rows().stream()
            .filter(e -> old.parent().equals(e.parent()) && matches(e.fields(), c.fields()))
            .limit(2)
            .toList();
    check(matches.size() == 1 && matches.getFirst().id().equals(c.id()), "Ambiguous merge");
    c.fields()
        .forEach(
            (key, value) -> {
              if (!value.isBlank()) values.put(key, value);
            });
  }

  private boolean matches(Map<String, String> a, Map<String, String> b) {
    String key =
        !a.getOrDefault("jobId", "").isBlank() && !b.getOrDefault("jobId", "").isBlank()
            ? "jobId"
            : "name";
    return normal(a.get(key)).equals(normal(b.getOrDefault(key, "")));
  }

  // Opaque IDs change on rename. Lock affected workspaces before resolving
  // decisions so we cannot approve a different name than the one reviewed.
  private void reviewMembers(List<Command> decisions) {
    var actions = new HashMap<UUID, String>();
    for (Command c : decisions) if ("proposal".equals(c.kind())) actions.put(c.id(), c.action());
    var groups = new LinkedHashMap<UUID, List<Command>>();
    var submissions =
        db.queryForList(
            """
            select s.owner,s.company_id,s.review_id from submission s
            join tracker_member m on m.workspace_id=s.owner
            where s.state='pending' and m.access_id is not null and s.review_id=any(?::uuid[])
            order by s.owner
            """,
            (Object) actions.keySet().toArray(UUID[]::new));
    check(submissions.size() == actions.size(), "Stale submission");
    for (var row : submissions) {
      UUID member = (UUID) row.get("owner");
      var decision =
          new Command(
              actions.get(row.get("review_id")),
              (UUID) row.get("company_id"),
              null,
              null,
              null,
              null,
              null,
              null,
              null,
              null,
              null);
      groups.computeIfAbsent(member, k -> new ArrayList<>()).add(decision);
    }
    groups.forEach(
        (member, group) -> {
          scope(member, true);
          db.queryForMap("select revision from workspace where owner=? for update", member);
          var locked =
              db.queryForList(
                  """
                  select s.review_id from submission s join tracker_member m on m.workspace_id=s.owner
                  where s.owner=? and s.state='pending' and m.access_id is not null and s.review_id=any(?::uuid[])
                  for update of s,m
                  """,
                  member,
                  actions.keySet().toArray(UUID[]::new));
          check(locked.size() == group.size(), "Stale submission");
          review(member, group);
          db.update("update workspace set revision=revision+1 where owner=?", member);
        });
    scope(admin, true);
  }

  private void review(UUID owner, List<Command> decisions) {
    UUID[] approved =
        decisions.stream()
            .filter(c -> "approve".equals(c.action()))
            .map(Command::id)
            .toArray(UUID[]::new);
    if (approved.length > 0) {
      // Only the administrator can supply a shared logo. Never copy private fields.
      db.update(
          """
          insert into catalogue(id,name,details)
          select gen_random_uuid(), fields->>'name',
            case when owner=? and fields->>'logoKey' ~ '^[0-9a-f]{64}$'
            then jsonb_build_object('logoKey',fields->>'logoKey') else '{}'::jsonb end
          from entry where owner=? and id=any(?::uuid[])
          on conflict (lower(trim(name))) do update set details=catalogue.details || excluded.details
          where jsonb_exists(excluded.details,'logoKey')
          """,
          admin,
          owner,
          approved);
      db.update(
          """
          update entry e set catalog_id=c.id, fields=jsonb_set(e.fields,'{name}',to_jsonb(c.name))
          from catalogue c where lower(trim(c.name))=lower(trim(e.fields->>'name'))
          and e.owner=? and e.id=any(?::uuid[])
          """,
          owner,
          approved);
    }
    db.update(
        """
        update submission set state=case when company_id=any(?::uuid[]) then 'approved' else 'rejected' end,
          reviewed_at=now()
        where owner=? and company_id=any(?::uuid[])
        """,
        approved,
        owner,
        decisions.stream().map(Command::id).toArray(UUID[]::new));
  }
}
