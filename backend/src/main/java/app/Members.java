package app;

import java.util.*;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnWebApplication;
import org.springframework.dao.DuplicateKeyException;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.security.core.Authentication;
import org.springframework.security.core.authority.SimpleGrantedAuthority;
import org.springframework.security.oauth2.core.OAuth2AuthenticationException;
import org.springframework.security.oauth2.core.oidc.OidcIdToken;
import org.springframework.security.oauth2.core.oidc.user.DefaultOidcUser;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;

@RestController
@ConditionalOnWebApplication
@RequestMapping("/api/admin/members")
class Members {
  private final JdbcTemplate db;
  private final String ownerEmail;
  private final UUID ownerId;

  Members(
      JdbcTemplate db, @Value("${OWNER_EMAIL}") String email, @Value("${OWNER_ID}") UUID ownerId) {
    this.db = db;
    this.ownerEmail = Rules.normal(email);
    this.ownerId = ownerId;
  }

  record Member(String email, boolean enabled, boolean joined) {}

  record Grant(String email, Boolean enabled) {}

  @GetMapping
  @org.springframework.transaction.annotation.Transactional
  public List<Member> list() {
    db.queryForObject("select set_config('intervia.moderator','on',true)", String.class);
    return db.query(
        "select email, access_id is not null, google_subject is not null from tracker_member order"
            + " by email",
        (rs, i) -> new Member(rs.getString(1), rs.getBoolean(2), rs.getBoolean(3)));
  }

  @PostMapping
  @org.springframework.transaction.annotation.Transactional
  List<Member> change(@RequestBody Grant grant) {
    String email = grant.email() == null ? "" : Rules.normal(grant.email());
    if (email.equals(ownerEmail)
        || grant.enabled() == null
        || email.length() > 254
        || !email.matches("[a-z0-9._%+\\-]+@[a-z0-9.\\-]+\\.[a-z]{2,}"))
      throw new ResponseStatusException(HttpStatus.UNPROCESSABLE_CONTENT);
    db.queryForObject("select set_config('intervia.moderator','on',true)", String.class);
    if (grant.enabled()) {
      db.update(
          """
          insert into tracker_member(email) values (?)
          on conflict(email) do update set access_id=gen_random_uuid()
          where tracker_member.access_id is null
          """,
          email);
    } else {
      db.update("update tracker_member set access_id=null where email=?", email);
    }
    return list();
  }

  // Re-enabling access issues a new grant. Old sessions stay revoked.
  private static final class Principal extends DefaultOidcUser {
    final UUID access;

    Principal(OidcIdToken token, UUID access) {
      super(List.of(new SimpleGrantedAuthority("ROLE_MEMBER")), token);
      this.access = access;
    }
  }

  @org.springframework.transaction.annotation.Transactional
  public DefaultOidcUser signIn(OidcIdToken token) {
    String email = Rules.normal(token.getEmail());
    String domain = token.getClaimAsString("hd");
    // Google must still be authoritative for the verified address.
    if (email.equals(ownerEmail)
        || (!email.endsWith("@gmail.com")
            && (domain == null || domain.isBlank() || !email.endsWith("@" + Rules.normal(domain)))))
      throw new OAuth2AuthenticationException("access_denied");
    try {
      db.queryForObject("select set_config('intervia.login_email',?,true)", String.class, email);
      var grants =
          db.queryForList(
              """
              update tracker_member set google_subject=?
              where email=? and access_id is not null and workspace_id<>?
                and (google_subject is null or google_subject=?)
              returning access_id
              """,
              UUID.class,
              token.getSubject(),
              email,
              ownerId,
              token.getSubject());
      if (grants.size() == 1) return new Principal(token, grants.getFirst());
    } catch (DuplicateKeyException conflict) {
      // A subject can only be bound to one invitation.
    }
    throw new OAuth2AuthenticationException("access_denied");
  }

  record Workspace(UUID id, UUID grant) {}

  Optional<Workspace> workspace(Authentication user) {
    if (Access.isOwner(user)) return Optional.of(new Workspace(ownerId, null));
    if (user == null || !user.isAuthenticated() || !(user.getPrincipal() instanceof Principal p))
      return Optional.empty();
    return Optional.ofNullable(
            db.queryForObject(
                "select intervia.active_workspace(?,?)", UUID.class, p.access, p.getSubject()))
        .filter(id -> !id.equals(ownerId))
        .map(id -> new Workspace(id, p.access));
  }

  boolean sharedLogo(Authentication user, String key) {
    if (user == null || !user.isAuthenticated() || !(user.getPrincipal() instanceof Principal p))
      return false;
    return Boolean.TRUE.equals(
        db.queryForObject(
            """
            select intervia.active_workspace(?,?)<>?
              and exists(select from catalogue where details->>'logoKey'=?)
            """,
            Boolean.class,
            p.access,
            p.getSubject(),
            ownerId,
            key));
  }
}
