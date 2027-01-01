import org.json.*;

// Nothing that could be part of the key reaches the page. Of an answer that is
// not a success it gets the shell's own words: the type, and Anthropic's
// message only when that is harmless.
class ErrorTest {

  // As long as a real key and of the same characters, and plainly not one.
  static final String KEY = "sk-ant-" + "MadeUp_".repeat(14);

  // Every character as a JSON escape.
  private static String escaped(String text) {
    StringBuilder out = new StringBuilder();
    for (char c : text.toCharArray()) out.append(
      String.format("\\u%04x", (int) c)
    );
    return out.toString();
  }

  private static final String KIND = "invalid_request_error";

  private static void shows(String name, String message) throws Exception {
    JSONObject error = Exchange.errorIn(
      Exchange.answered(
        name,
        400,
        Exchange.error(KIND, JSONObject.quote(message)),
        Exchange.RELEASED
      )
    );
    Check.that(name + ": shown whole", error.get("message"), message);
    Check.that(name + ": its type", error.get("type"), KIND);
  }

  // The message as JSON text.
  private static void hides(String name, String message) throws Exception {
    Check.that(
      name + ": left out",
      Exchange.answered(
        name,
        400,
        Exchange.error(KIND, message),
        Exchange.RELEASED
      ),
      Exchange.error(KIND)
    );
  }

  static void body() throws Exception {
    // A server that quotes the key everywhere it can.
    for (int status : new int[] {
      400,
      401,
      402,
      403,
      404,
      413,
      429,
      302,
      408,
      409,
      418,
      422,
      499,
      500,
      503,
      504,
      529,
    }) for (String type : ReleaseTest.REJECTIONS) {
      String name = status + " " + type + " quoting the key";
      String echo =
        "{\"type\":\"error\",\"error\":{\"type\":\"" +
        type +
        "\",\"message\":\"bad key " +
        KEY +
        "\"},\"request_id\":\"" +
        KEY +
        "\",\"headers\":\"x-api-key: " +
        KEY +
        "\"}";
      Check.that(
        name + ": the shell's words",
        Exchange.answered(
          name,
          status,
          echo,
          ReleaseTest.REJECTED.contains(status)
            ? Exchange.RELEASED
            : Exchange.KEPT
        ),
        Exchange.error(type)
      );
    }
    for (String type : new String[] {
      "timeout_error",
      "api_error",
      "overloaded_error",
      "conflict_error",
      "new_error",
    }) Check.that(
      type + " is passed on",
      Exchange.answered(type, 400, Exchange.error(type), Exchange.KEPT),
      Exchange.error(type)
    );
    // Not an error of Anthropic's kind, so neither are its words.
    for (String answer : new String[] {
      "",
      "<html>",
      "[]",
      "{\"type\":\"error\"}",
      "{\"type\":\"error\",\"error\":\"x\"}",
      "{\"type\":\"error\",\"error\":{\"type\":5}}",
      "{\"type\":\"message\",\"error\":{\"type\":\"rate_limit_error\"}}",
      Exchange.error("rate_limit_error") + "x",
      Exchange.error("Rate_Limit"),
      Exchange.error("sk-ant-x"),
      Exchange.error("a".repeat(41)),
      Exchange.error("a\\\"b"),
      Exchange.error("Bad", "\"hello\""),
    }) Check.that(
      "the general type for " + answer,
      Exchange.answered("429 " + answer, 429, answer, Exchange.KEPT),
      Exchange.error("api_error")
    );
  }

  static void message() throws Exception {
    String regain = " You will regain access on 2027-02-01 at 00:00 UTC.";
    shows(
      "no credit",
      "Your credit balance is too low to access the Anthropic API. " +
        "Please go to Plans & Billing to upgrade or purchase credits."
    );
    shows(
      "the workspace's limit",
      "You have reached your specified workspace API usage limits." + regain
    );
    shows(
      "the organisation's limit",
      "You have reached your specified API usage limits." + regain
    );
    shows(
      "Anthropic's own limit",
      "You have reached your API usage limits: your organization has crossed " +
        "its monthly API usage threshold, set based on your organization's " +
        "API tier." +
        regain
    );
    shows("every mark allowed", "a.,:;'\"()/%$&?!+=_- 9");
    shows("300 characters", "word ".repeat(60));
    shows("runs of 19", "a".repeat(19) + "." + "b".repeat(19));

    String first = KEY.substring(0, 50);
    String second = KEY.substring(50);
    for (String[] m : new String[][] {
      { "the key", KEY },
      { "the key in halves", first + " " + second },
      { "its second half", second },
      { "the key in a sentence", "invalid x-api-key: " + KEY + ", check it." },
      { "the key in quotes", "got '" + KEY + "'" },
      { "the key escaped", escaped(KEY) },
      { "escaped in a sentence", "invalid key " + escaped(KEY) + "." },
      { "its start", "a key starts sk-ant" },
      { "its start in capitals", "SK-ANT" },
      { "its start, partly escaped", "s\\u006b-ant" },
      { "its start, with a hidden character", "sk\\u200b-ant" },
      { "a run of 20", "a".repeat(20) },
      { "301 characters", "word ".repeat(60) + "x" },
      { "a new line", "one\\ntwo" },
      { "a tab", "one\\ttwo" },
      { "a tag", "<b>hi</b>" },
      { "a tag escaped", "\\u003cb\\u003ehi" },
      { "an accent", "caf\\u00e9" },
      { "wide letters", "\\uff53\\uff4b" },
      { "a backslash", "a\\\\b" },
    }) hides(m[0], "\"" + m[1] + "\"");
    for (String json : new String[] {
      "5",
      "null",
      "[\"hi\"]",
      "{\"a\":\"hi\"}",
    }) hides("a message of " + json, json);
    Check.that(
      "a server error's message is shown too",
      Exchange.answered(
        "529 with a message",
        529,
        Exchange.error("overloaded_error", "\"Overloaded\""),
        Exchange.KEPT
      ),
      Exchange.error("overloaded_error", "\"Overloaded\"")
    );
  }

  static void requestId() throws Exception {
    Check.that("a request id", Shell.requestId("req_MadeUp1"), "req_MadeUp1");
    for (String id : new String[] {
      null,
      "",
      "req_",
      KEY,
      "req_a b",
      "req_" + "a".repeat(65),
    }) Check.that("no request id in " + id, Shell.requestId(id), "");
  }

  static void run() throws Exception {
    body();
    message();
    requestId();
  }
}
