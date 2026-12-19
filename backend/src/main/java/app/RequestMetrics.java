package app;

import com.zaxxer.hikari.HikariDataSource;
import jakarta.servlet.*;
import jakarta.servlet.http.*;
import java.io.IOException;
import java.util.*;
import java.util.concurrent.TimeUnit;
import org.slf4j.LoggerFactory;
import org.springframework.boot.autoconfigure.condition.ConditionalOnWebApplication;
import org.springframework.scheduling.annotation.*;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;

// Emit aggregates only. Never record identities, URLs, query strings, headers or bodies.
@Component
@EnableScheduling
@ConditionalOnWebApplication
final class RequestMetrics extends OncePerRequestFilter {
  private static final long[] BUCKETS = {25, 50, 100, 250, 500, 1000, 2000, 5000, 10000};
  private final Map<String, Stats> stats = new HashMap<>();
  private final HikariDataSource pool;

  RequestMetrics(HikariDataSource pool) {
    this.pool = pool;
  }

  static final class Stats {
    final long[] buckets = new long[BUCKETS.length + 1];
    long requests, limited, errors;

    void add(long millis, int status) {
      requests++;
      if (status == 429) limited++;
      if (status >= 500) errors++;
      int i = 0;
      while (i < BUCKETS.length && millis > BUCKETS[i]) i++;
      buckets[i]++;
    }

    String p95() {
      long count = 0;
      for (int i = 0; i < BUCKETS.length; i++) {
        count += buckets[i];
        if (count * 100 >= requests * 95) return Long.toString(BUCKETS[i]);
      }
      return ">10000";
    }
  }

  protected void doFilterInternal(
      HttpServletRequest req, HttpServletResponse res, FilterChain chain)
      throws IOException, ServletException {
    String path = req.getServletPath();
    String group =
        switch (path) {
          case "/login", "/oauth2/authorization/google", "/login/oauth2/code/google" -> "signin";
          case "/api/board" -> req.getMethod().equals("POST") ? "save" : "load";
          case "/api/session" -> "session";
          case "/api/admin/members" -> "members";
          case "/api/account/export", "/api/account/delete" -> "account";
          default -> path.startsWith("/api/logos/") ? "logo" : null;
        };
    if (group == null) {
      chain.doFilter(req, res);
      return;
    }
    long start = System.nanoTime();
    boolean done = false;
    try {
      chain.doFilter(req, res);
      done = true;
    } finally {
      long ms = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - start);
      synchronized (stats) {
        stats.computeIfAbsent(group, ignored -> new Stats()).add(ms, done ? res.getStatus() : 500);
      }
    }
  }

  @Scheduled(fixedDelay = 60000, initialDelay = 60000)
  void report() {
    Map<String, Stats> sample;
    synchronized (stats) {
      sample = new HashMap<>(stats);
      stats.clear();
    }
    var poolInfo = pool.getHikariPoolMXBean();
    var log = LoggerFactory.getLogger(RequestMetrics.class);
    sample.forEach(
        (operation, s) ->
            log.info(
                "intervia_http operation={} requests={} p95_bucket_ms={} limited={} errors={}"
                    + " pool_active={} pool_waiting={}",
                operation,
                s.requests,
                s.p95(),
                s.limited,
                s.errors,
                poolInfo == null ? 0 : poolInfo.getActiveConnections(),
                poolInfo == null ? 0 : poolInfo.getThreadsAwaitingConnection()));
  }
}
