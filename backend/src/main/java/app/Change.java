package app;

import static app.Rules.check;

import java.util.*;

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

  boolean requiresAdmin() {
    return review()
        || "profile".equals(action)
        || (fields != null && fields.containsKey("logoKey"));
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
