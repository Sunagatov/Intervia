package app;

import static app.RateLimits.Feature.*;

import jakarta.servlet.*;
import jakarta.servlet.http.*;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import org.springframework.security.core.Authentication;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.security.oauth2.core.oidc.user.OidcUser;
import org.springframework.web.filter.OncePerRequestFilter;

// Runs after CSRF validation, before password/OAuth handlers or controller binding.
final class RateLimitFilter extends OncePerRequestFilter {
  private final RateLimits limits;

  RateLimitFilter(RateLimits limits) {
    this.limits = limits;
  }

  private static String account(Authentication auth) {
    if (Access.isOwner(auth)) return "owner";
    if (auth != null && auth.isAuthenticated() && auth.getPrincipal() instanceof OidcUser user)
      return "google:" + user.getSubject();
    return null;
  }

  @Override
  protected void doFilterInternal(
      HttpServletRequest req, HttpServletResponse res, FilterChain chain)
      throws ServletException, IOException {
    String path = req.getServletPath();
    var session = req.getSession(false);
    String expected = req.getHeader("X-Intervia-Session");
    if (session != null && System.currentTimeMillis() - session.getCreationTime() >= 28_800_000L) {
      session.invalidate();
      SecurityContextHolder.clearContext();
      session = null;
    }
    if (expected != null
        && (session == null || !expected.equals(session.getAttribute("identity")))) {
      res.setStatus(401);
      return;
    }
    boolean post = req.getMethod().equals("POST");
    // The trusted edge replaces forwarded headers. Never use a raw client-supplied IP.
    String key = req.getRemoteAddr();
    RateLimits.Feature feature = null;
    if (post && path.equals("/login")) feature = PASSWORD;
    else if (path.startsWith("/oauth2/authorization/")) feature = GOOGLE_START;
    else if (path.startsWith("/login/oauth2/code/")) feature = GOOGLE_CALLBACK;
    else if (path.equals("/api/health")) {
      // Keep the container's loopback readiness probe independent of public traffic.
      if (!key.equals("127.0.0.1") && !key.equals("::1")) feature = HEALTH;
    } else if (path.startsWith("/api/")) {
      var auth = SecurityContextHolder.getContext().getAuthentication();
      String account = account(auth);
      if (account != null) key = account;
      if (path.equals("/api/session")) feature = SESSION;
      else if (account != null) {
        if (path.equals("/api/account/export")) feature = EXPORT;
        else if (path.equals("/api/account/delete")) feature = DELETE_ACCOUNT;
        else if (path.equals("/api/board")) feature = post ? BOARD_WRITE : BOARD_READ;
        else if (path.startsWith("/api/logos/")) feature = LOGO;
        else if (path.equals("/api/admin/members") && Access.isOwner(auth))
          feature = post ? MEMBERS_WRITE : MEMBERS_READ;
      }
    }
    if (feature != null && !limits.allow(feature, key, res)) {
      if (feature == GOOGLE_START || feature == GOOGLE_CALLBACK) {
        res.setContentType("text/plain;charset=UTF-8");
        res.getWriter()
            .write(
                "Too many sign-in requests. Return to Intervia and try again in "
                    + res.getHeader("Retry-After")
                    + " seconds.");
      }
      return;
    }
    if (feature == PASSWORD) {
      String password = req.getParameter("password");
      if (password == null || password.getBytes(StandardCharsets.UTF_8).length > 72) {
        res.setStatus(401);
        return;
      }
    }
    chain.doFilter(req, res);
  }
}
