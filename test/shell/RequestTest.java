import java.nio.file.Files;
import java.nio.file.Path;
import org.json.*;

// The shell sends the one request this app makes, and refuses anything else.
class RequestTest {

  // The smallest body that is accepted. Each test changes one thing in it.
  static JSONObject smallest() throws JSONException {
    return new JSONObject(
      "{\"model\":\"claude-haiku-5-5\",\"max_tokens\":2048,\"system\":\"s\"," +
        "\"messages\":[{\"role\":\"user\",\"content\":[" +
        "{\"type\":\"image\",\"source\":{\"type\":\"base64\"," +
        "\"media_type\":\"image/jpeg\",\"data\":\"/9j/\"}}," +
        "{\"type\":\"text\",\"text\":\"t\"}]}]," +
        "\"output_config\":{\"effort\":\"low\"," +
        "\"format\":{\"type\":\"json_schema\",\"schema\":{}}}}"
    );
  }

  static JSONObject message(JSONObject b) throws JSONException {
    return b.getJSONArray("messages").getJSONObject(0);
  }

  static JSONArray blocks(JSONObject b) throws JSONException {
    return message(b).getJSONArray("content");
  }

  static JSONObject image(JSONObject b) throws JSONException {
    return blocks(b).getJSONObject(0);
  }

  static JSONObject words(JSONObject b) throws JSONException {
    return blocks(b).getJSONObject(1);
  }

  static JSONObject source(JSONObject b) throws JSONException {
    return image(b).getJSONObject("source");
  }

  static JSONObject config(JSONObject b) throws JSONException {
    return b.getJSONObject("output_config");
  }

  static JSONObject format(JSONObject b) throws JSONException {
    return config(b).getJSONObject("format");
  }

  // Exactly this many characters of JSON.
  static JSONObject schema(int length, String fill) throws JSONException {
    return new JSONObject().put("a", fill.repeat(length - "{'a':''}".length()));
  }

  private interface Change {
    void to(JSONObject body) throws JSONException;
  }

  private static void accepts(String name, Change change) throws Exception {
    JSONObject b = smallest();
    change.to(b);
    Check.that("accepts " + name, Shell.checked(b.toString()) != null, true);
  }

  private static void refuses(String name, Change change) throws Exception {
    JSONObject b = smallest();
    change.to(b);
    Check.that("refuses " + name, Shell.checked(b.toString()) != null, false);
  }

  // Requests as the page's own code and Anthropic's SDK build them, written
  // by test/shell.mjs just before this runs.
  static String fromPage(Path page, String model) throws Exception {
    return Files.readString(page.resolve(model + ".json"));
  }

  static void page(Path page, String[] offered, String version)
    throws Exception {
    Check.that(
      "the version is the one the page's SDK sends",
      Shell.constant("CLAUDE_VERSION"),
      version
    );
    for (String model : offered) {
      String sent = fromPage(page, model);
      JSONObject b = Shell.checked(sent);
      Check.that("accepts the page's own request, " + model, b != null, true);
      if (b != null) Check.that(
        "and sends it unchanged in meaning, " + model,
        b.toString(),
        new JSONObject(sent).toString()
      );
    }
  }

  static void shape() throws Exception {
    accepts("the smallest", b -> {});
    for (String name : new String[] {
      "model",
      "max_tokens",
      "system",
      "messages",
      "output_config",
    }) refuses("a body without " + name, b -> b.remove(name));
    // Each of these could add a charge that is not counted.
    for (String name : new String[] {
      "tools",
      "stream",
      "speed",
      "service_tier",
      "inference_geo",
      "thinking",
      "metadata",
      "cache_control",
      "fallbacks",
      "x",
    }) refuses("a body with " + name, b -> b.put(name, "default"));
    refuses("fallbacks as a list", b ->
      b.put(
        "fallbacks",
        new JSONArray().put(new JSONObject().put("model", "claude-opus-5"))
      )
    );
    for (Object model : new Object[] {
      "claude-haiku-4-5",
      "claude-haiku-5-5-x",
      "claude-fable-5-2",
      "",
      5,
      JSONObject.NULL,
    }) refuses("model " + model, b -> b.put("model", model));
    for (int tokens : new int[] { 1, 8192 }) accepts(
      "max_tokens " + tokens,
      b -> b.put("max_tokens", tokens)
    );
    for (Object tokens : new Object[] { 0, -1, 8193, 1.5, "9", 1L << 40 }) {
      refuses("max_tokens " + tokens, b -> b.put("max_tokens", tokens));
    }
    accepts("system of 4,000", b -> b.put("system", "s".repeat(4000)));
    refuses("system of 4,001", b -> b.put("system", "s".repeat(4001)));
    refuses("an empty system", b -> b.put("system", ""));
    refuses("system as a list", b -> b.put("system", new JSONArray()));
    refuses("system as null", b -> b.put("system", JSONObject.NULL));
  }

  static void messages() throws Exception {
    refuses("no message", b -> b.put("messages", new JSONArray()));
    refuses("two messages", b ->
      b.getJSONArray("messages").put(message(smallest()))
    );
    refuses("a message from the assistant", b ->
      message(b).put("role", "assistant")
    );
    refuses("another name in the message", b -> message(b).put("x", 1));
    refuses("content as text", b -> message(b).put("content", "hi"));
    refuses("content as a number", b -> message(b).put("content", 5));
    refuses("an image alone", b -> blocks(b).remove(1));
    refuses("text alone", b -> blocks(b).remove(0));
    refuses("text before the image", b ->
      message(b).put("content", new JSONArray().put(words(b)).put(image(b)))
    );
    refuses("three blocks", b -> blocks(b).put(words(smallest())));
    refuses("two images", b -> blocks(b).put(1, image(smallest())));
    refuses("an empty block", b -> blocks(b).put(1, JSONObject.NULL));
    refuses("a document", b -> image(b).put("type", "document"));
    refuses("a cache marker on the text", b ->
      words(b).put("cache_control", new JSONObject().put("ttl", "1h"))
    );
    refuses("a cache marker on the image", b ->
      image(b).put("cache_control", new JSONObject())
    );
    accepts("text of 500", b -> words(b).put("text", "t".repeat(500)));
    refuses("text of 501", b -> words(b).put("text", "t".repeat(501)));
    refuses("empty text", b -> words(b).put("text", ""));
  }

  static void photo() throws Exception {
    refuses("a PNG", b -> source(b).put("media_type", "image/png"));
    refuses("a link", b -> source(b).put("type", "url"));
    refuses("another name in the source", b -> source(b).put("url", "x"));
    for (String data : new String[] { "abcd", "abc=", "ab==", "+/+/" }) accepts(
      "data " + data,
      b -> source(b).put("data", data)
    );
    for (String data : new String[] {
      "",
      "a",
      "ab",
      "abc",
      "ab=c",
      "a===",
      "====",
      "ab c",
      "ab\n=",
      "ab-_",
      "abcdA",
      "ab\u00e9=",
      "https://x.y/z",
    }) refuses("data [" + data + "]", b -> source(b).put("data", data));
    String largest = "A".repeat(5000000);
    accepts("data of 5,000,000", b -> source(b).put("data", largest));
    refuses("data of 5,000,004", b -> source(b).put("data", largest + "AAAA"));
  }

  static void output() throws Exception {
    for (String effort : new String[] {
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    }) accepts("effort " + effort, b -> config(b).put("effort", effort));
    for (Object effort : new Object[] { "", "LOW", "none", 1 }) refuses(
      "effort [" + effort + "]",
      b -> config(b).put("effort", effort)
    );
    refuses("no effort", b -> config(b).remove("effort"));
    refuses("no format", b -> config(b).remove("format"));
    refuses("a task budget", b -> config(b).put("task_budget", 1));
    refuses("another format", b -> format(b).put("type", "x"));
    refuses("another name in the format", b -> format(b).put("x", 1));
    refuses("a schema as text", b -> format(b).put("schema", "x"));
    accepts("a schema of 8,000", b ->
      format(b).put("schema", schema(8000, "x"))
    );
    refuses("a schema of 8,001", b ->
      format(b).put("schema", schema(8001, "x"))
    );
  }

  static void text() throws Exception {
    String body = smallest().toString();
    for (String json : new String[] {
      "",
      "[]",
      "null",
      body + "x",
      body.substring(1),
      body.substring(0, body.length() - 1),
    }) Check.that("refuses what is not one object", Shell.checked(json), null);
    // Two readers could each take a different one, so only one may go out.
    String one = "\"max_tokens\":2048";
    JSONObject b = Shell.checked(
      body.replace(one, "\"max_tokens\":9999," + one)
    );
    Check.that(
      "a name given twice is sent once",
      b == null || !b.toString().contains("9999"),
      true
    );
  }

  static void run() throws Exception {
    shape();
    messages();
    photo();
    output();
    text();
  }
}
