package app;

import jakarta.servlet.http.HttpServletResponse;
import java.util.*;
import org.springframework.dao.*;
import org.springframework.http.*;
import org.springframework.jdbc.CannotGetJdbcConnectionException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.security.core.Authentication;
import org.springframework.transaction.CannotCreateTransactionException;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;

@org.springframework.boot.autoconfigure.condition.ConditionalOnWebApplication
@RestController
@RequestMapping("/api")
class Api {
  private final Board board;
  private final JdbcTemplate db;
  private final Members members;
  private final RateLimits limits;

  Api(Board board, JdbcTemplate db, Members members, RateLimits limits) {
    this.limits = limits;
    this.board = board;
    this.db = db;
    this.members = members;
  }

  private Members.Workspace workspace(Authentication session) {
    return members
        .workspace(session)
        .orElseThrow(() -> new ResponseStatusException(HttpStatus.FORBIDDEN));
  }

  @GetMapping("/health")
  Map<String, String> health() {
    db.queryForList("select revision from workspace limit 0");
    return Map.of("status", "ok");
  }

  @GetMapping("/board")
  State get(Authentication user) {
    return board.read(workspace(user));
  }

  @GetMapping("/account/export")
  ResponseEntity<?> export(Authentication user) {
    var state = board.read(workspace(user));
    String email =
        user.getPrincipal()
                instanceof org.springframework.security.oauth2.core.oidc.user.OidcUser google
            ? google.getEmail()
            : user.getName();
    // Exclude other people's moderation requests and unlinked directory companies.
    var linked = new HashSet<UUID>();
    for (var row : state.rows()) if (row.catalog() != null) linked.add(row.catalog());
    return ResponseEntity.ok()
        .cacheControl(CacheControl.noStore())
        .header("Content-Disposition", "attachment; filename=intervia.json")
        .body(
            Map.of(
                "format",
                "intervia-1",
                "email",
                email,
                "role",
                Access.isOwner(user) ? "administrator" : "member",
                "revision",
                state.revision(),
                "rows",
                state.rows(),
                "prefs",
                state.prefs(),
                "vocab",
                state.vocab(),
                "companies",
                state.catalogue().stream().filter(c -> linked.contains(c.id())).toList()));
  }

  record Erase(String confirmation, Long revision) {}

  @PostMapping("/account/delete")
  @ResponseStatus(HttpStatus.NO_CONTENT)
  void delete(
      Authentication user,
      @RequestBody Erase erase,
      jakarta.servlet.http.HttpServletRequest request)
      throws jakarta.servlet.ServletException {
    if (Access.isOwner(user)) throw new ResponseStatusException(HttpStatus.FORBIDDEN);
    if (!"DELETE".equals(erase.confirmation()) || erase.revision() == null)
      throw new ResponseStatusException(HttpStatus.UNPROCESSABLE_CONTENT);
    try {
      board.eraseMember(workspace(user), erase.revision());
    } catch (OptimisticLockingFailureException
        | EmptyResultDataAccessException
        | IllegalArgumentException e) {
      throw new ResponseStatusException(HttpStatus.CONFLICT);
    }
    request.logout();
  }

  @PostMapping("/board")
  SaveResult post(
      Authentication user,
      @RequestBody Change change,
      HttpServletResponse response,
      @RequestHeader(value = "Prefer", defaultValue = "") String prefer) {
    try {
      if (change.commands() != null && change.commands().size() > 2000)
        throw new ResponseStatusException(HttpStatus.CONTENT_TOO_LARGE);
      var workspace = workspace(user);
      if (!Access.isOwner(user)
          && change.commands() != null
          && change.commands().stream().filter(Objects::nonNull).anyMatch(Command::requiresAdmin))
        throw new ResponseStatusException(HttpStatus.FORBIDDEN);
      var feature = RateLimits.batch(change.commands());
      if (feature != null && !limits.allow(feature, workspace.id().toString(), response))
        return null;
      return board.write(workspace, change, "return=minimal".equals(prefer));
    } catch (OptimisticLockingFailureException e) {
      throw new ResponseStatusException(HttpStatus.CONFLICT);
    } catch (EmptyResultDataAccessException | NoSuchElementException e) {
      throw new ResponseStatusException(HttpStatus.NOT_FOUND);
    } catch (IllegalArgumentException | DataIntegrityViolationException e) {
      throw new ResponseStatusException(HttpStatus.UNPROCESSABLE_CONTENT);
    }
  }
}

@RestControllerAdvice
class DatabaseAvailability {
  @ExceptionHandler({
    CannotGetJdbcConnectionException.class,
    CannotCreateTransactionException.class
  })
  ResponseEntity<Void> unavailable() {
    return ResponseEntity.status(HttpStatus.SERVICE_UNAVAILABLE)
        .header(HttpHeaders.RETRY_AFTER, "5")
        .cacheControl(CacheControl.noStore())
        .build();
  }
}
