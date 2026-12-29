package app;

import static java.nio.charset.StandardCharsets.UTF_8;
import static org.junit.jupiter.api.Assertions.*;

import com.nimbusds.jose.*;
import com.nimbusds.jose.crypto.RSASSASigner;
import com.nimbusds.jose.jwk.*;
import com.nimbusds.jose.jwk.gen.RSAKeyGenerator;
import com.nimbusds.jwt.*;
import com.sun.net.httpserver.*;
import java.io.IOException;
import java.net.*;
import java.net.http.*;
import java.nio.file.*;
import java.security.MessageDigest;
import java.time.Instant;
import java.util.*;
import org.junit.jupiter.api.*;
import org.junit.jupiter.api.condition.EnabledIfEnvironmentVariable;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;
import org.springframework.test.context.*;
import tools.jackson.databind.*;
import tools.jackson.databind.json.JsonMapper;

// Run the actual code exchange against a loopback token endpoint and fresh signing keys.
// No Google credentials or interactive browser are required.
@SpringBootTest(
    webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT,
    properties = {
      "server.address=127.0.0.1",
      "server.port=0",
      "SECURE_COOKIE=false",
      "spring.datasource.url=${TEST_DB_URL}",
      "spring.datasource.username=${TEST_DB_USER}",
      "spring.datasource.password=${TEST_DB_PASSWORD}",
      "spring.liquibase.enabled=true",
      "OWNER_EMAIL=owner@example.test",
      "OWNER_ID=44444444-4444-4444-8444-444444444444",
      "GOOGLE_SUBJECT=owner-id",
      "GOOGLE_CLIENT_ID=synthetic",
      "GOOGLE_CLIENT_SECRET=synthetic",
      "ORIGIN=https://app.example.test"
    })
@ActiveProfiles("google")
@EnabledIfEnvironmentVariable(
    named = "TEST_DB_URL",
    matches = "jdbc:postgresql://(localhost|127[.]0[.]0[.]1):[0-9]+/intervia_test")
class GoogleLoginTest {
  static final JsonMapper JSON = new JsonMapper();
  static final String CALLBACK = "/login/oauth2/code/google";
  static HttpServer provider;
  static RSAKey key;
  @org.junit.jupiter.api.io.TempDir static Path logos;
  static volatile String token;
  static volatile String challenge;
  @LocalServerPort int port;

  @DynamicPropertySource
  static void provider(DynamicPropertyRegistry properties) throws Exception {
    properties.add("LOGO_DIRECTORY", () -> logos.toString());
    key = new RSAKeyGenerator(2048).keyID("synthetic").generate();
    provider = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    provider.createContext("/keys", e -> respond(e, new JWKSet(key.toPublicJWK()).toString()));
    provider.createContext(
        "/token",
        e -> {
          var form = query(new String(e.getRequestBody().readAllBytes(), UTF_8));
          try {
            var hash =
                MessageDigest.getInstance("SHA-256")
                    .digest(form.get("code_verifier").getBytes(UTF_8));
            if (!challenge.equals(Base64.getUrlEncoder().withoutPadding().encodeToString(hash)))
              throw new IllegalArgumentException("PKCE mismatch");
            respond(
                e,
                JSON.writeValueAsString(
                    Map.of(
                        "access_token",
                        "temporary",
                        "token_type",
                        "Bearer",
                        "expires_in",
                        300,
                        "id_token",
                        token)));
          } catch (Exception ex) {
            e.sendResponseHeaders(400, -1);
            e.close();
          }
        });
    provider.start();
    String root = "http://127.0.0.1:" + provider.getAddress().getPort();
    String prefix = "spring.security.oauth2.client.provider.google.";
    properties.add(prefix + "token-uri", () -> root + "/token");
    properties.add(prefix + "jwk-set-uri", () -> root + "/keys");
  }

  @AfterAll
  static void stop() {
    if (provider != null) provider.stop(0);
  }

  static void respond(HttpExchange exchange, String body) throws IOException {
    try (exchange) {
      exchange.getResponseHeaders().set("Content-Type", "application/json");
      byte[] bytes = body.getBytes(UTF_8);
      exchange.sendResponseHeaders(200, bytes.length);
      exchange.getResponseBody().write(bytes);
    }
  }

  static Map<String, String> query(String raw) {
    Map<String, String> result = new HashMap<>();
    for (String kv : raw.split("&")) {
      String[] parts = kv.split("=", 2);
      result.put(parts[0], URLDecoder.decode(parts[1], UTF_8));
    }
    return result;
  }

  class Browser implements AutoCloseable {
    final HttpClient http = HttpClient.newBuilder().cookieHandler(new CookieManager()).build();

    public void close() {
      http.close();
    }

    HttpResponse<String> request(String path, String body, String csrf, int expected)
        throws Exception {
      var req = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + path));
      if (body != null)
        req.header("Content-Type", "application/json")
            .header("X-CSRF-TOKEN", csrf)
            .POST(HttpRequest.BodyPublishers.ofString(body));
      var response = http.send(req.build(), HttpResponse.BodyHandlers.ofString());
      assertEquals(expected, response.statusCode(), path);
      return response;
    }

    JsonNode get(String path) throws Exception {
      return JSON.readTree(request(path, null, null, 200).body());
    }

    void post(String path, String body, int expected) throws Exception {
      request(path, body, get("/api/session").get("csrf").asString(), expected);
    }

    String redirect(String path) throws Exception {
      return request(path, null, null, 302).headers().firstValue("location").orElseThrow();
    }

    JsonNode write(String commands, int expected) throws Exception {
      long revision = get("/api/board").get("revision").asLong();
      var result =
          request(
              "/api/board",
              """
              {"request":"%s","revision":%d,"commands":[%s]}
              """
                  .formatted(UUID.randomUUID(), revision, commands),
              get("/api/session").get("csrf").asString(),
              expected);
      return expected == 200 ? JSON.readTree(result.body()) : null;
    }

    void grant(String email, boolean allow, int status) throws Exception {
      post(
          "/api/admin/members",
          JSON.writeValueAsString(Map.of("email", email, "enabled", allow)),
          status);
    }

    void login(String sub, String email, String failure) throws Exception {
      assertTrue(get("/api/session").get("google").asBoolean());
      URI dest = URI.create(redirect("/oauth2/authorization/google"));
      assertEquals("accounts.google.com", dest.getHost());
      var params = query(dest.getRawQuery());
      assertEquals("https://app.example.test" + CALLBACK, params.get("redirect_uri"));
      assertEquals(Set.of("openid", "email"), Set.of(params.get("scope").split(" ")));
      assertEquals("S256", params.get("code_challenge_method"));
      challenge = params.get("code_challenge");
      Instant now = Instant.now();
      var claims =
          new JWTClaimsSet.Builder()
              .issuer(GoogleAccounts.ISSUER)
              .subject(sub)
              .audience(failure.equals("audience") ? "another" : "synthetic")
              .issueTime(Date.from(now))
              .expirationTime(Date.from(now.plusSeconds(300)))
              .claim("nonce", failure.equals("nonce") ? "wrong" : params.get("nonce"))
              .claim("email", email)
              .claim("hd", email.endsWith("@work.test") ? "work.test" : null)
              .claim("email_verified", !failure.equals("unverified"))
              .build();
      var jwt =
          new SignedJWT(
              new JWSHeader.Builder(JWSAlgorithm.RS256).keyID("synthetic").build(), claims);
      jwt.sign(
          new RSASSASigner(
              failure.equals("signature") ? new RSAKeyGenerator(2048).generate() : key));
      token = jwt.serialize();
      String state = failure.equals("state") ? "wrong" : params.get("state");
      String target = redirect(CALLBACK + "?code=test&state=" + URLEncoder.encode(state, UTF_8));
      assertEquals(failure.isEmpty() ? "/" : "/?denied", target);
      assertEquals(failure.isEmpty(), get("/api/session").get("authenticated").asBoolean());
    }
  }

  private static JsonNode proposalNamed(JsonNode board, String name) {
    return board.get("proposals").values().stream()
        .filter(p -> p.get("name").asString().equals(name))
        .findFirst()
        .orElseThrow();
  }

  @Test
  void onlyOwnerCanOpenTheBoardAndLogoutRevokesAccess() throws Exception {
    try (var other = new Browser()) {
      other.login("unrelated-id", "other@example.test", "non-owner");
      other.request("/api/board", null, null, 401);
      other.request("/api/logos/" + "a".repeat(64), null, null, 401);
    }
    try (var owner = new Browser()) {
      owner.login("owner-id", "owner@example.test", "");
      assertTrue(owner.get("/api/session").get("owner").asBoolean());
      var board = owner.get("/api/board");
      assertTrue(board.has("rows"));
      owner.post(
          "/api/board",
          """
          {"request":"%s","revision":%d,"commands":[null]}
          """
              .formatted(UUID.randomUUID(), board.get("revision").asLong()),
          422);
      assertEquals(board, owner.get("/api/board"));
      owner.request("/api/board", "{}", "wrong", 403);
      owner.post("/logout", "", 204);
      owner.request("/api/board", null, null, 401);
    }
  }

  @Test
  void rejectsInvalidExchangeOrOwnerBinding() throws Exception {
    for (String failure :
        List.of(
            "unverified", "state", "nonce", "signature", "audience", "wrong-sub", "wrong-email")) {
      try (var browser = new Browser()) {
        browser.login(
            failure.equals("wrong-sub") ? "wrong" : "owner-id",
            failure.equals("wrong-email") ? "other@example.test" : "owner@example.test",
            failure);
        browser.request("/api/board", null, null, 401);
      }
    }
  }

  @Test
  void invitationsArePrivateBoundToTheGoogleSubjectAndRevocable() throws Exception {
    String id = UUID.randomUUID().toString(), email = "test" + id + "@gmail.com";
    try (var admin = new Browser();
        var member = new Browser();
        var stranger = new Browser()) {
      stranger.request("/api/admin/members", null, null, 401);
      stranger.login(id, email, "not-invited");
      admin.login("owner-id", "owner@example.test", "");
      admin.grant("OWNER@EXAMPLE.TEST", true, 422);
      admin.grant(email.toUpperCase(Locale.ROOT), true, 200);
      member.login(id, email, "");
      assertFalse(member.get("/api/session").get("owner").asBoolean());
      member.request("/api/admin/members", null, null, 403);
      member.grant("other@gmail.com", true, 403);
      stranger.login("another-subject", email, "wrong-sub");
      assertEquals(0, member.get("/api/board").get("rows").size());
      var prefs =
          member.write(
              """
              {"action":"prefs","fields":{"query":"private query"}}
              """,
              200);
      assertFalse(admin.get("/api/board").toString().contains("private query"));
      admin.grant(email, false, 200);
      assertFalse(member.get("/api/session").get("authenticated").asBoolean());
      member.request("/api/board", null, null, 403);
      stranger.login(id, email, "revoked");
      admin.grant(email, true, 200);
      member.request("/api/board", null, null, 403);
      stranger.login(id, email, "");
      assertEquals(prefs, stranger.get("/api/board"));
      admin.grant(email, false, 200);
    }
  }

  @Test
  void membersShareApprovedCompaniesAndLogosButNeverBoardData() throws Exception {
    String id = UUID.randomUUID().toString(),
        email = "member" + id + "@work.test",
        second = "other" + id + "@gmail.com";
    String title = "Brand " + id, suggestion = "Submitted " + id;
    UUID company = UUID.randomUUID(),
        privateCompany = UUID.randomUUID(),
        otherCompany = UUID.randomUUID();
    byte[] image =
        Base64.getDecoder().decode("UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA");
    String key = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(image));
    Files.write(logos.resolve(key + ".webp"), image);
    try (var admin = new Browser();
        var member = new Browser();
        var other = new Browser()) {
      admin.login("owner-id", "owner@example.test", "");
      admin.grant(email, true, 200);
      admin.grant(second, true, 200);
      member.login(id, email, "");
      other.login("other" + id, second, "");
      String create =
          """
          {"action":"create","kind":"company","propose":true,"id":"%s","fields":{"name":"%s","status":"Watching","notes":"admin notes","logoKey":"%s"}}
          """
              .formatted(company, title, key);
      member.write(create, 403);
      admin.write(create, 200);
      String approve =
          """
          {"action":"approve","id":"%s"}
          """
              .formatted(company);
      member.write(approve, 403);
      assertFalse(member.get("/api/board").toString().contains(title));
      admin.write(approve, 200);
      var shared = member.get("/api/board");
      assertFalse(shared.toString().contains("admin notes"));
      assertFalse(shared.toString().contains(company.toString()));
      var brand =
          shared.get("catalogue").values().stream()
              .filter(c -> c.get("name").asString().equals(title))
              .findFirst()
              .orElseThrow();
      assertEquals(key, brand.get("details").get("logoKey").asString());
      member.request("/api/logos/" + key, null, null, 200);
      member.request("/api/logos/" + "c".repeat(64), null, null, 403);
      var own =
          member.write(
              """
              {"action":"create","kind":"company","id":"%s","catalog":"%s","fields":{"name":"%s","status":"Active","notes":"member notes"}},
              {"action":"create","kind":"application","parent":"%s","id":"%s","fields":{"name":"Secret job","status":"Applied"}},
              {"action":"create","kind":"contact","id":"%s","fields":{"name":"Private contact"}}
              """
                  .formatted(
                      privateCompany,
                      brand.get("id").asString(),
                      title,
                      privateCompany,
                      UUID.randomUUID(),
                      UUID.randomUUID()),
              200);
      assertEquals(key, own.get("rows").get(0).get("fields").get("logoKey").asString());
      assertEquals(0, other.get("/api/board").get("rows").size());
      other.write(
          """
          {"action":"edit","id":"%s","fields":{"notes":"bad edit"}}
          """
              .formatted(privateCompany),
          404);
      admin.write(
          """
          {"action":"edit","id":"%s","fields":{"notes":"bad edit"}}
          """
              .formatted(privateCompany),
          404);
      member.write(
          """
          {"action":"profile","id":"%s","fields":{"industry":"Food"}}
          """
              .formatted(privateCompany),
          403);
      member.write(
          """
          {"action":"create","kind":"company","propose":true,"id":"%s","fields":{"name":"%s","status":"Active","notes":"private suggestion notes"}}
          """
              .formatted(otherCompany, suggestion),
          200);
      member.write(
          """
          {"action":"approve","id":"%s"}
          """
              .formatted(otherCompany),
          403);
      var adminBoard = admin.get("/api/board");
      for (String secret :
          List.of(
              "member notes",
              "Secret job",
              "Private contact",
              "private suggestion notes",
              otherCompany.toString(),
              email)) assertFalse(adminBoard.toString().contains(secret));
      assertFalse(other.get("/api/board").toString().contains(suggestion));
      String proposal = proposalNamed(adminBoard, suggestion).get("id").asString();
      String decision =
          """
          {"action":"approve","kind":"proposal","id":"%s"}
          """;
      member.write(
          """
          {"action":"edit","id":"%s","fields":{"name":"Updated %s"}}
          """
              .formatted(otherCompany, suggestion),
          200);
      admin.write(decision.formatted(proposal), 422);
      var fresh = proposalNamed(admin.get("/api/board"), "Updated " + suggestion);
      admin.write(decision.formatted(fresh.get("id").asString()), 200);
      assertTrue(other.get("/api/board").toString().contains("Updated " + suggestion));
      var mine = member.get("/api/board");
      assertTrue(mine.toString().contains("private suggestion notes"));
      assertTrue(mine.toString().contains("member notes"));
      assertEquals("approved", mine.get("rows").get(3).get("review").asString());
      admin.grant(email, false, 200);
      member.request("/api/logos/" + key, null, null, 403);
      admin.grant(second, false, 200);
    }
  }

  @Test
  void throttledBatchDoesNotAlterTheBoardOrBlockNormalSaves() throws Exception {
    String id = UUID.randomUUID().toString(), email = id + "@gmail.com";
    try (var admin = new Browser();
        var member = new Browser()) {
      admin.login("owner-id", "owner@example.test", "");
      admin.grant(email, true, 200);
      member.login(id, email, "");
      var initial = member.get("/api/board");
      String csrf = member.get("/api/session").get("csrf").asString();
      String entry =
          """
          {"action":"create","kind":"company","id":"%s","fields":{"name":"%s","status":"Watching"}}
          """;
      String body =
          """
          {"request":"%s","revision":%d,"commands":[%s,%s]}
          """
              .formatted(
                  UUID.randomUUID(),
                  initial.get("revision").asLong(),
                  entry.formatted(UUID.randomUUID(), "First"),
                  entry.formatted(UUID.randomUUID(), "Second"));
      for (int i = 0; i < 6; i++) member.request("/api/board", body, csrf, 200);
      var saved = member.get("/api/board");
      assertEquals(2, saved.get("rows").size());
      var throttled = member.request("/api/board", body, csrf, 429);
      long delay = Long.parseLong(throttled.headers().firstValue("Retry-After").orElseThrow());
      assertTrue(delay > 0 && delay <= 60);
      assertEquals(saved, member.get("/api/board"));
      String oversized =
          JSON.writeValueAsString(
              Map.of(
                  "request",
                  UUID.randomUUID(),
                  "revision",
                  1,
                  "commands",
                  Collections.nCopies(2001, Map.of("action", "create"))));
      member.request("/api/board", oversized, csrf, 413);
      assertEquals(saved, member.get("/api/board"));
      member.write(
          """
          {"action":"prefs","fields":{"theme":"dark"}}
          """,
          200);
      admin.grant(email, false, 200);
    }
  }

  @Test
  void privacyDeletionExportAndReducedPreferenceResponse() throws Exception {
    String id = UUID.randomUUID().toString(),
        email = id + "@gmail.com",
        name = "Confidential " + id;
    UUID company = UUID.randomUUID();
    try (var admin = new Browser();
        var member = new Browser()) {
      admin.login("owner-id", "owner@example.test", "");
      admin.grant(email, true, 200);
      member.login(id, email, "");
      var own =
          member.write(
              """
              {"action":"create","kind":"company","id":"%s","fields":{"name":"%s","status":"Watching"}},
              {"action":"create","kind":"application","id":"%s","parent":"%s","fields":{"name":"Analyst","status":"Applied"}}
              """
                  .formatted(company, name, UUID.randomUUID(), company),
              200);
      assertFalse(admin.get("/api/board").toString().contains(name));
      assertEquals(own.get("rows"), member.get("/api/account/export").get("rows"));
      member.write(
          """
          {"action":"edit","id":"%s","fields":{},"propose":true}
          """
              .formatted(company),
          200);
      assertTrue(admin.get("/api/board").get("proposals").toString().contains(name));
      assertFalse(admin.get("/api/account/export").toString().contains(name));
      var withdrawn =
          member.write(
              """
              {"action":"edit","id":"%s","fields":{},"propose":false}
              """
                  .formatted(company),
              200);
      assertFalse(admin.get("/api/board").toString().contains(name));
      var session = member.get("/api/session");
      String body =
          """
          {"request":"%s","revision":%d,"commands":[{"action":"prefs","fields":{"theme":"dark"}}]}
          """
              .formatted(UUID.randomUUID(), withdrawn.get("revision").asLong());
      var req =
          HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + port + "/api/board"))
              .header("Content-Type", "application/json")
              .header("X-CSRF-TOKEN", session.get("csrf").asString())
              .header("Prefer", "return=minimal")
              .POST(HttpRequest.BodyPublishers.ofString(body))
              .build();
      for (int i = 0; i < 2; i++) {
        var res = member.http.send(req, HttpResponse.BodyHandlers.ofString());
        assertEquals(200, res.statusCode());
        var saved = JSON.readTree(res.body());
        assertEquals(2, saved.size());
        assertEquals(4, saved.get("revision").asLong());
        assertEquals("dark", saved.get("prefs").get("theme").asString());
      }
      String endpoint = "/api/account/delete",
          confirmation =
              """
              {"confirmation":"DELETE","revision":4}
              """;
      admin.post(endpoint, confirmation, 403);
      member.post(endpoint, confirmation.replace("DELETE", "delete"), 422);
      member.post(endpoint, confirmation.replace("4", "2"), 409);
      assertEquals(2, member.get("/api/board").get("rows").size());
      member.post(endpoint, confirmation, 204);
      member.request("/api/board", null, null, 401);
      assertFalse(admin.get("/api/admin/members").toString().contains(email));
      admin.grant(email, true, 200);
      member.login(id, email, "");
      assertEquals(0, member.get("/api/board").get("rows").size());
      admin.grant(email, false, 200);
    }
  }

  @Test
  void saturatedPoolReturnsRetryDelayWithoutCommitting(
      @org.springframework.beans.factory.annotation.Autowired
          com.zaxxer.hikari.HikariDataSource pool)
      throws Exception {
    String id = UUID.randomUUID().toString(), email = id + "@gmail.com";
    try (var admin = new Browser();
        var member = new Browser()) {
      admin.login("owner-id", "owner@example.test", "");
      admin.grant(email, true, 200);
      member.login(id, email, "");
      var before = member.get("/api/board");
      String csrf = member.get("/api/session").get("csrf").asString();
      String change =
          """
          {"request":"%s","revision":0,"commands":[{"action":"prefs","fields":{"theme":"dark"}}]}
          """
              .formatted(UUID.randomUUID());
      var held = new ArrayList<java.sql.Connection>();
      try {
        for (int i = 0; i < pool.getMaximumPoolSize(); i++) held.add(pool.getConnection());
        var res = member.request("/api/board", change, csrf, 503);
        assertEquals("5", res.headers().firstValue("Retry-After").orElseThrow());
        assertTrue(res.body().isEmpty());
      } finally {
        for (var connection : held) connection.close();
      }
      assertEquals(before, member.get("/api/board"));
      member.request("/api/board", change, csrf, 200);
      assertEquals(1, member.get("/api/board").get("revision").asLong());
      admin.grant(email, false, 200);
    }
  }

  @Test
  void queuedRequestsCannotUseARestoredInvitation(
      @org.springframework.beans.factory.annotation.Autowired javax.sql.DataSource source)
      throws Exception {
    String id = UUID.randomUUID().toString(), email = id + "@gmail.com";
    try (var admin = new Browser();
        var member = new Browser();
        var executor = java.util.concurrent.Executors.newVirtualThreadPerTaskExecutor();
        var lock = source.getConnection()) {
      admin.login("owner-id", "owner@example.test", "");
      admin.grant(email, true, 200);
      member.login(id, email, "");
      var board = member.get("/api/board");
      String csrf = member.get("/api/session").get("csrf").asString();
      lock.setAutoCommit(false);
      try (var statement =
          lock.prepareStatement(
              "select 1 from workspace where owner=(select workspace_id from tracker_member where"
                  + " email=?) for update")) {
        statement.setString(1, email);
        assertTrue(statement.executeQuery().next());
      }
      var queued =
          executor.submit(
              () ->
                  member.request(
                      "/api/account/delete",
                      """
                      {"confirmation":"DELETE","revision":0}
                      """,
                      csrf,
                      403));
      // Wait for the actual lock conflict, not a scheduling delay.
      try (var waiting =
          lock.prepareStatement(
              "select exists(select from pg_stat_activity where"
                  + " pg_backend_pid()=any(pg_blocking_pids(pid)))")) {
        long deadline = System.nanoTime() + java.time.Duration.ofSeconds(10).toNanos();
        while (true) {
          try (var result = waiting.executeQuery()) {
            assertTrue(result.next());
            if (result.getBoolean(1)) break;
          }
          assertTrue(System.nanoTime() < deadline, "Request did not reach the workspace lock");
          Thread.sleep(20);
        }
        admin.grant(email, false, 200);
        admin.grant(email, true, 200);
      } finally {
        lock.rollback();
      }
      queued.get(10, java.util.concurrent.TimeUnit.SECONDS);
      member.request("/api/board", null, null, 403);
      try (var restored = new Browser()) {
        restored.login(id, email, "");
        assertEquals(board, restored.get("/api/board"));
      }
    }
  }
}
