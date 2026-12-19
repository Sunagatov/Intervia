package app;

import jakarta.servlet.http.HttpServletResponse;
import java.util.*;
import org.springframework.dao.*;
import org.springframework.http.*;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.security.core.Authentication;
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

  private UUID owner(Authentication session) {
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
    return board.read(owner(user));
  }

  @PostMapping("/board")
  State post(Authentication user, @RequestBody Change change, HttpServletResponse response) {
    try {
      if (change.commands() != null && change.commands().size() > 2000)
        throw new ResponseStatusException(HttpStatus.CONTENT_TOO_LARGE);
      var workspace = owner(user);
      if (!Access.isOwner(user)
          && change.commands() != null
          && change.commands().stream()
              .anyMatch(
                  c ->
                      c != null
                          && (c.review()
                              || "profile".equals(c.action())
                              || (c.fields() != null && c.fields().containsKey("logoKey")))))
        throw new ResponseStatusException(HttpStatus.FORBIDDEN);
      var feature = RateLimits.batch(change.commands());
      if (feature != null && !limits.allow(feature, workspace.toString(), response)) return null;
      return board.write(workspace, change);
    } catch (OptimisticLockingFailureException e) {
      throw new ResponseStatusException(HttpStatus.CONFLICT);
    } catch (EmptyResultDataAccessException | NoSuchElementException e) {
      throw new ResponseStatusException(HttpStatus.NOT_FOUND);
    } catch (IllegalArgumentException | DataIntegrityViolationException e) {
      throw new ResponseStatusException(HttpStatus.UNPROCESSABLE_CONTENT);
    }
  }
}
