package app;

import static java.util.concurrent.TimeUnit.SECONDS;

import jakarta.servlet.http.HttpServletResponse;
import java.util.*;
import java.util.function.LongSupplier;

// Rolling 60-second windows for this single application instance. Only admitted
// requests consume the service budget, which also bounds the number of stored keys.
final class RateLimits {
  enum Feature {
    PASSWORD(8, 50),
    GOOGLE_START(30, 240),
    GOOGLE_CALLBACK(30, 240),
    SESSION(120, 1800),
    HEALTH(60, 600),
    BOARD_READ(60, 600),
    BOARD_WRITE(180, 900),
    PREFERENCES(120, 600),
    BULK(6, 60),
    REVIEW(30, 30),
    LOGO(1500, 12000),
    EXPORT(6, 60),
    DELETE_ACCOUNT(5, 30),
    MEMBERS_READ(60, 60),
    MEMBERS_WRITE(20, 20);
    final int perClient, total;

    Feature(int perClient, int total) {
      this.perClient = perClient;
      this.total = total;
    }
  }

  private final LongSupplier ticker;
  private final Map<Feature, Window> windows = new EnumMap<>(Feature.class);

  RateLimits(LongSupplier ticker) {
    this.ticker = ticker;
    for (Feature feature : Feature.values()) windows.put(feature, new Window());
  }

  // All submissions also pass BOARD_WRITE before parsing. A one-row create is
  // indistinguishable from an ordinary edit. The server determines the category.
  static Feature batch(List<Command> commands) {
    if (commands == null || commands.isEmpty() || commands.getFirst() == null) return null;
    Command first = commands.getFirst();
    if (first.review()) return Feature.REVIEW;
    if ("prefs".equals(first.action())) return Feature.PREFERENCES;
    if (commands.size() > 1 || "profile".equals(first.action()) || "merge".equals(first.action()))
      return Feature.BULK;
    return null;
  }

  boolean allow(Feature feature, String key, HttpServletResponse response) {
    long wait = windows.get(feature).acquire(feature, key);
    if (wait == 0) return true;
    response.setStatus(429);
    response.setHeader("Retry-After", Long.toString(wait));
    response.setHeader("Cache-Control", "no-store");
    return false;
  }

  private record Hit(String key, long time) {}

  private final class Window {
    private final Deque<Hit> all = new ArrayDeque<>();
    private final Map<String, Deque<Long>> clients = new HashMap<>();

    synchronized long acquire(Feature feature, String key) {
      long now = ticker.getAsLong();
      long minute = SECONDS.toNanos(60);
      while (!all.isEmpty() && now - all.getFirst().time() >= minute) {
        String expired = all.removeFirst().key();
        var times = clients.get(expired);
        times.removeFirst();
        if (times.isEmpty()) clients.remove(expired);
      }
      var times = clients.get(key);
      long wait = 0;
      if (all.size() >= feature.total) wait = minute - (now - all.getFirst().time());
      if (times != null && times.size() >= feature.perClient)
        wait = Math.max(wait, minute - (now - times.getFirst()));
      if (wait > 0) return Math.ceilDiv(wait, SECONDS.toNanos(1));
      clients.computeIfAbsent(key, ignored -> new ArrayDeque<>()).addLast(now);
      all.addLast(new Hit(key, now));
      return 0;
    }
  }
}
