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

  private Map<String, List<String>> vocabulary(Map<String, Object> state) {
    return json.readValue(state.get("vocabulary").toString(), new TypeReference<>() {});
  }

  // Use the (owner, record_id, contact_id) index. A full link aggregate can be
  // recomputed for every row before PostgreSQL has statistics for a new workspace.
  private static final String ROWS =
      """
      select e.id,e.kind,e.parent,e.fields,e.catalog_id,s.state,c.details->>'logoKey' as shared_logo,
        array(select contact_id from contact_link
          where owner=e.owner and record_id=e.id order by contact_id) as links
      from entry e left join submission s on s.owner=e.owner and s.company_id=e.id
      left join catalogue c on e.catalog_id=c.id
      where e.owner=?
      """;

  private List<Entry> rows(UUID owner) {
    return db.query(ROWS + " order by e.position,e.id", this::row, owner);
  }

  // A single edit leaves the parent fixed. Fetch only the entry and the
  // references needed for validation, including retained or replacement links.
  private List<Entry> editRows(UUID owner, Command edit) {
    return db.query(
        ROWS
            + """
            and (e.id=? or e.id=(select parent from entry where owner=? and id=?)
              or e.id in (select contact_id from contact_link where owner=? and record_id=?)
              or e.id=any(?::uuid[]))
            """,
        this::row,
        owner,
        edit.id(),
        owner,
        edit.id(),
        owner,
        edit.id(),
        edit.links() == null ? new UUID[0] : edit.links().toArray(UUID[]::new));
  }

  private State snapshot(UUID owner, Map<String, Object> state) {
    var rows = rows(owner);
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
        vocabulary(state),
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
      apply(owner, workspace, change.commands());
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

  private void apply(UUID owner, Map<String, Object> workspace, List<Command> commands) {
    var first = commands.getFirst();
    if ("vocab".equals(first.action())) {
      addOption(owner, vocabulary(workspace), first);
      return;
    }
    // A mutation needs private records, not the response's full catalogue and review queue.
    var entries = new LinkedHashMap<UUID, Entry>();
    var required = "edit".equals(first.action()) ? editRows(owner, first) : rows(owner);
    required.forEach(e -> entries.put(e.id(), e));
    if (first.review()) {
      var own = new LinkedHashMap<UUID, String>();
      var proposals = new LinkedHashMap<UUID, String>();
      for (Command c : commands) {
        if ("proposal".equals(c.kind())) proposals.put(c.id(), c.action());
        else {
          check("pending".equals(existing(entries, c.id()).review()), "Already reviewed");
          own.put(c.id(), c.action());
        }
      }
      if (!own.isEmpty()) review(owner, own);
      if (!proposals.isEmpty()) {
        check(owner.equals(admin), "Only the administrator can review submissions");
        reviewMembers(proposals);
      }
      return;
    }
    switch (first.action()) {
      case "order" -> reorder(owner, entries, first);
      case "delete" -> delete(owner, entries, first);
      case "create", "edit", "merge", "profile" ->
          new EntryChanges(db, json, owner, owner.equals(admin), entries, vocabulary(workspace))
              .apply(commands);
      default -> throw new IllegalArgumentException("Unsupported change");
    }
  }

  private void addOption(UUID owner, Map<String, List<String>> vocab, Command c) {
    String group = c.kind(), value = c.fields().getOrDefault("name", "").strip();
    check(
        Set.of("statuses", "types", "categories", "industries").contains(group)
            && !value.isBlank()
            && value.length() <= 100,
        "Invalid option");
    var list = vocab.computeIfAbsent(group, k -> new ArrayList<>());
    check(list.stream().noneMatch(value::equalsIgnoreCase), "Already exists");
    if ("statuses".equals(group)) {
      check(APPLICATION.stream().noneMatch(value::equalsIgnoreCase), "Already exists");
      if ("true".equals(c.fields().get("closed")))
        vocab.computeIfAbsent("terminal", k -> new ArrayList<>()).add(value);
    }
    list.add(value);
    db.update(
        "update workspace set vocabulary=?::jsonb where owner=?",
        json.writeValueAsString(vocab),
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

  static Entry existing(Map<UUID, Entry> entries, UUID id) {
    var entry = entries.get(id);
    if (entry == null) throw new EmptyResultDataAccessException(1);
    return entry;
  }

  // Opaque IDs change on rename. Lock affected workspaces before resolving
  // decisions so we cannot approve a different name than the one reviewed.
  private void reviewMembers(Map<UUID, String> actions) {
    var groups = new LinkedHashMap<UUID, List<UUID>>();
    var submissions =
        db.queryForList(
            """
            select s.owner,s.review_id from submission s
            join tracker_member m on m.workspace_id=s.owner
            where s.state='pending' and m.access_id is not null and s.review_id=any(?::uuid[])
            order by s.owner
            """,
            (Object) actions.keySet().toArray(UUID[]::new));
    check(submissions.size() == actions.size(), "Stale submission");
    for (var row : submissions) {
      UUID member = (UUID) row.get("owner");
      groups.computeIfAbsent(member, k -> new ArrayList<>()).add((UUID) row.get("review_id"));
    }
    groups.forEach(
        (member, group) -> {
          scope(member, true);
          db.queryForMap("select revision from workspace where owner=? for update", member);
          var locked =
              db.queryForList(
                  """
                  select s.review_id,s.company_id from submission s join tracker_member m on m.workspace_id=s.owner
                  where s.owner=? and s.state='pending' and m.access_id is not null and s.review_id=any(?::uuid[])
                  for update of s,m
                  """,
                  member,
                  group.toArray(UUID[]::new));
          check(locked.size() == group.size(), "Stale submission");
          var decisions = new LinkedHashMap<UUID, String>();
          for (var row : locked)
            decisions.put((UUID) row.get("company_id"), actions.get(row.get("review_id")));
          review(member, decisions);
          db.update("update workspace set revision=revision+1 where owner=?", member);
        });
    scope(admin, true);
  }

  private void review(UUID owner, Map<UUID, String> decisions) {
    UUID[] approved =
        decisions.entrySet().stream()
            .filter(c -> "approve".equals(c.getValue()))
            .map(Map.Entry::getKey)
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
        decisions.keySet().toArray(UUID[]::new));
  }
}
