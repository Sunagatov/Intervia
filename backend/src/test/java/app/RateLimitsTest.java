package app;

import static app.RateLimits.Feature.*;
import static java.util.concurrent.TimeUnit.*;
import static org.junit.jupiter.api.Assertions.*;

import java.util.*;
import java.util.concurrent.atomic.AtomicLong;
import java.util.stream.IntStream;
import org.junit.jupiter.api.Test;
import org.springframework.mock.web.*;
import org.springframework.security.authentication.UsernamePasswordAuthenticationToken;
import org.springframework.security.core.authority.SimpleGrantedAuthority;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.security.oauth2.core.oidc.OidcIdToken;
import org.springframework.security.oauth2.core.oidc.user.DefaultOidcUser;

class RateLimitsTest {
  private final AtomicLong now = new AtomicLong();
  private final RateLimits limits = new RateLimits(now::get);
  private final RateLimitFilter filter = new RateLimitFilter(limits);

  @Test
  void rollingWindowRoundsUpAndDoesNotExtendOnRejection() {
    now.set(MILLISECONDS.toNanos(59900));
    var response = new MockHttpServletResponse();
    assertTrue(limits.allow(PASSWORD, "a", response));
    now.addAndGet(MILLISECONDS.toNanos(200));
    for (int i = 1; i < 8; i++) assertTrue(limits.allow(PASSWORD, "a", response));
    assertFalse(limits.allow(PASSWORD, "a", response));
    assertEquals("60", response.getHeader("Retry-After"));
    now.addAndGet(MILLISECONDS.toNanos(59799));
    assertFalse(limits.allow(PASSWORD, "a", response));
    assertEquals("1", response.getHeader("Retry-After"));
    now.addAndGet(MILLISECONDS.toNanos(1));
    assertTrue(limits.allow(PASSWORD, "a", response));
    assertFalse(limits.allow(PASSWORD, "a", response));
    now.addAndGet(SECONDS.toNanos(60));
    assertTrue(limits.allow(PASSWORD, "a", response));
  }

  @Test
  void totalCapCountsOnlyAcceptedRequestsAndExpires() {
    var response = new MockHttpServletResponse();
    for (int i = 0; i < 100; i++) assertEquals(i < 8, limits.allow(PASSWORD, "one", response));
    for (int i = 8; i < 50; i++) assertTrue(limits.allow(PASSWORD, "client" + i, response));
    assertFalse(limits.allow(PASSWORD, "new", response));
    assertTrue(limits.allow(GOOGLE_START, "new", response));
    now.addAndGet(SECONDS.toNanos(60));
    assertTrue(limits.allow(PASSWORD, "new", response));
  }

  @Test
  void concurrentRequestsShareOneBudget() {
    assertEquals(
        6,
        IntStream.range(0, 150)
            .parallel()
            .filter(i -> limits.allow(BULK, "workspace", new MockHttpServletResponse()))
            .count());
  }

  private MockHttpServletResponse call(String method, String path, String ip, String account)
      throws Exception {
    var req = new MockHttpServletRequest(method, path);
    req.setServletPath(path);
    req.setRemoteAddr(ip);
    req.setParameter("password", "fixture");
    var res = new MockHttpServletResponse();
    try {
      if (account != null) {
        boolean owner = account.startsWith("admin");
        var roles = List.of(new SimpleGrantedAuthority(owner ? "ROLE_OWNER" : "ROLE_MEMBER"));
        Object principal =
            account.equals("admin-password")
                ? account
                : new DefaultOidcUser(
                    roles, OidcIdToken.withTokenValue("test").subject(account).build());
        SecurityContextHolder.getContext()
            .setAuthentication(
                UsernamePasswordAuthenticationToken.authenticated(principal, null, roles));
      }
      filter.doFilter(req, res, (request, response) -> res.setStatus(204));
      return res;
    } finally {
      SecurityContextHolder.clearContext();
    }
  }

  @Test
  void ownerSessionsShareBudgetsButAccountFeaturesAndPeersAreIndependent() throws Exception {
    for (int i = 0; i < 60; i++)
      assertEquals(204, call("GET", "/api/board", "source", "admin-password").getStatus());
    var blocked = call("HEAD", "/api/board", "different", "admin-google");
    assertEquals(429, blocked.getStatus());
    assertEquals("60", blocked.getHeader("Retry-After"));
    assertEquals("no-store", blocked.getHeader("Cache-Control"));
    assertEquals(204, call("POST", "/api/board", "source", "admin-google").getStatus());
    assertEquals(204, call("GET", "/api/board", "source", "member1").getStatus());
    for (int i = 0; i < 1500; i++)
      assertEquals(204, call("GET", "/api/logos/" + i, "source", "member1").getStatus());
    assertEquals(429, call("GET", "/api/logos/other", "changed", "member1").getStatus());
    assertEquals(204, call("GET", "/api/logos/other", "source", "member2").getStatus());
    assertEquals(204, call("POST", "/api/board", "source", "member1").getStatus());
  }

  @Test
  void publicRoutesAreIndependentAndDoNotStarveReadinessOrLogout() throws Exception {
    var paths =
        Map.of(
            "/login",
            8,
            "/oauth2/authorization/google",
            30,
            "/login/oauth2/code/google",
            30,
            "/api/session",
            120,
            "/api/health",
            60);
    for (var path : paths.keySet()) {
      String method = path.equals("/login") ? "POST" : "GET";
      for (int i = 0; i < paths.get(path); i++)
        assertEquals(204, call(method, path, "source", null).getStatus());
      assertEquals(429, call(method, path, "source", null).getStatus());
      assertEquals(204, call(method, path, "another", null).getStatus());
    }
    for (int i = 0; i < 65; i++)
      assertEquals(204, call("GET", "/api/health", "127.0.0.1", null).getStatus());
    assertEquals(204, call("POST", "/logout", "source", "admin-password").getStatus());
  }

  @Test
  void adminActionsDoNotBlockMembershipChecksOrConsumeBoardWrites() throws Exception {
    String path = "/api/admin/members";
    for (int i = 0; i < 20; i++)
      assertEquals(204, call("POST", path, "source", "admin-password").getStatus());
    assertEquals(429, call("POST", path, "source", "admin-google").getStatus());
    assertEquals(204, call("GET", path, "source", "admin-password").getStatus());
    assertEquals(204, call("POST", "/api/board", "source", "admin-password").getStatus());
  }

  @Test
  void classifiesServerCommandsRatherThanTrustingAClientLabel() {
    assertEquals(PREFERENCES, RateLimits.batch(List.of(command("prefs"))));
    assertEquals(REVIEW, RateLimits.batch(List.of(command("approve"), command("reject"))));
    assertEquals(BULK, RateLimits.batch(List.of(command("merge"))));
    assertEquals(BULK, RateLimits.batch(List.of(command("profile"))));
    assertEquals(BULK, RateLimits.batch(List.of(command("create"), command("create"))));
    assertNull(RateLimits.batch(List.of(command("create"))));
    assertNull(RateLimits.batch(List.of(command("edit"))));
  }

  private Command command(String action) {
    return new Command(action, null, null, null, null, null, null, null, null, null, null);
  }
}
