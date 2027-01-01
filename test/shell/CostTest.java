import java.nio.charset.StandardCharsets;
import org.json.*;

// What is set aside is never less than a request can cost, and what an answer
// cost is read from it or not at all.
class CostTest {

  private static final long MOST = 77;

  private static long tenthMore(long cost) {
    return cost + (cost + 9) / 10;
  }

  // The page must not offer a model the shell would only know at its top rate.
  static void prices(String[] offered) throws Exception {
    Check.that("the page offers models", offered.length > 0, true);
    for (String model : offered) Check.that(
      "there is a price for " + model,
      Shell.prices().containsKey(model),
      true
    );
    long[] other = (long[]) Shell.constant("OTHER_PRICE");
    for (String model : Shell.prices().keySet()) {
      long[] price = Shell.prices().get(model);
      Check.that("four prices for " + model, price.length, 4);
      for (int j = 0; j < 4; j++) Check.that(
        "an unknown model costs more than " + model + ", price " + j,
        other[j] > price[j] && price[j] > 0,
        true
      );
    }
  }

  static void bound() throws Exception {
    JSONObject small = Shell.checked(RequestTest.smallest().toString());
    int bytes = small.toString().length();
    int image = JSONObject.quote("/9j/").length();
    Check.that(
      "a token a byte, the image, the allowance and the answer",
      Shell.most(small),
      tenthMore((bytes - image + 4784 + 2048) * 100L + 2048 * 500)
    );
    JSONObject photo = RequestTest.smallest();
    RequestTest.source(photo).put("data", "a/+b".repeat(500000));
    Check.that(
      "an image counts the same whatever its size",
      Shell.most(Shell.checked(photo.toString())),
      Shell.most(small)
    );

    // Every limit reached at once, each with the characters that take the
    // most bytes: a control character is six, and a schema is measured after
    // it is escaped, where the euro sign is three.
    String data = "/".repeat(4000000);
    JSONObject b = RequestTest.smallest();
    b.put("max_tokens", 8192).put("system", "\u0001".repeat(4000));
    RequestTest.words(b).put("text", "\u0001".repeat(500));
    RequestTest.source(b).put("data", data);
    RequestTest.config(b).put("effort", "medium");
    RequestTest.format(b).put("schema", RequestTest.schema(8000, "\u20ac"));
    JSONObject largest = Shell.checked(b.toString());
    Check.that("the largest prompt is accepted", largest != null, true);
    long in =
      largest.toString().getBytes(StandardCharsets.UTF_8).length -
      JSONObject.quote(data).length() +
      4784 +
      2048;
    Check.that("it stays far under a long prompt", in < 60000, true);
    Check.that(
      "so it is priced as a short one",
      Shell.most(largest),
      tenthMore(in * 100 + 8192 * 500)
    );
  }

  // All of an answer but its model and its usage.
  private static final String MESSAGE =
    "{\"type\":\"message\",\"content\":[],\"stop_reason\":\"end_turn\",";

  private static String usage(String model, String usage) {
    return MESSAGE + "\"model\":\"" + model + "\",\"usage\":{" + usage + "}}";
  }

  private static final String GLOBAL = "\"inference_geo\":\"global\",";
  private static final String TOKENS =
    "\"input_tokens\":1000,\"output_tokens\":100";

  private static void costs(String name, String answer, String asked, long cost)
    throws Exception {
    Check.that(name, Shell.cost(answer, asked, MOST), cost);
  }

  static void answers() throws Exception {
    String opus = Shell.OPUS;
    String haiku = Shell.HAIKU;
    costs("Opus", usage(opus, GLOBAL + TOKENS), opus, 6000000);
    costs(
      "Sonnet",
      usage(Shell.SONNET, GLOBAL + TOKENS),
      Shell.SONNET,
      3000000
    );
    costs("Haiku", usage(haiku, GLOBAL + TOKENS), haiku, 150000);
    costs(
      "Haiku, a prompt of 100,000",
      usage(haiku, GLOBAL + "\"input_tokens\":100000,\"output_tokens\":10"),
      haiku,
      10005000
    );
    costs(
      "Haiku, a prompt of 100,001",
      usage(haiku, GLOBAL + "\"input_tokens\":100001,\"output_tokens\":10"),
      haiku,
      50025500
    );
    costs(
      "what came from the cache is part of the prompt's length",
      usage(
        haiku,
        GLOBAL +
          "\"input_tokens\":99000,\"cache_read_input_tokens\":1001," +
          "\"output_tokens\":10"
      ),
      haiku,
      50025500
    );
    costs(
      "a cache write costs double, a read the input price",
      usage(
        opus,
        GLOBAL +
          TOKENS +
          ",\"cache_creation_input_tokens\":10,\"cache_read_input_tokens\":5"
      ),
      opus,
      6100000
    );
    costs(
      "no cache counts",
      usage(
        opus,
        GLOBAL +
          TOKENS +
          ",\"cache_creation_input_tokens\":null," +
          "\"cache_read_input_tokens\":null"
      ),
      opus,
      6000000
    );
    costs(
      "the totals count, not a list of attempts",
      usage(opus, GLOBAL + TOKENS + ",\"iterations\":[{\"input_tokens\":9}]"),
      opus,
      6000000
    );
    costs(
      "an answer's text cannot pose as its usage",
      usage(opus, GLOBAL + TOKENS).replace(
        "[]",
        "[{\"text\":\"{\\\"output_tokens\\\":999999}\"}]"
      ),
      opus,
      6000000
    );
    costs(
      "another model is charged at the top rate",
      usage("claude-haiku-4-5", GLOBAL + TOKENS),
      haiku,
      24000000
    );
    for (String model : new String[] { "x", Shell.SONNET }) Check.that(
      "a model not asked, never under what was set aside: " + model,
      Shell.cost(
        usage(model, GLOBAL + "\"input_tokens\":1,\"output_tokens\":0"),
        opus,
        50000
      ),
      50000L
    );
    costs(
      "one token in all is enough, and it may be from the cache",
      usage(
        opus,
        GLOBAL +
          "\"input_tokens\":0,\"cache_read_input_tokens\":1," +
          "\"output_tokens\":0"
      ),
      opus,
      4000
    );
  }

  // Kept unless the answer says plainly that it ran anywhere.
  static void region() throws Exception {
    for (String where : new String[] {
      "",
      "\"inference_geo\":null,",
      "\"inference_geo\":\"us\",",
      "\"inference_geo\":\"not_available\",",
      "\"inference_geo\":\"Global\",",
      "\"inference_geo\":7,",
    }) costs(
      "a tenth more for [" + where + "]",
      usage(Shell.OPUS, where + TOKENS),
      Shell.OPUS,
      6600000
    );
  }

  // -1 means that the amount set aside stays.
  static void unclear() throws Exception {
    String whole = usage(Shell.OPUS, GLOBAL + TOKENS);
    for (String answer : new String[] {
      "",
      "[]",
      "null",
      "<html>",
      "data: " + whole,
      whole + "x",
      whole.substring(0, whole.length() - 1),
      MESSAGE + "\"model\":\"claude-opus-5-6\"}",
      MESSAGE + "\"usage\":{" + GLOBAL + TOKENS + "}}",
      // Successes that are not a complete answer of Claude's.
      "{\"model\":\"claude-opus-5-6\"," +
        "\"usage\":{\"input_tokens\":0,\"output_tokens\":0}}",
      whole.replace("\"type\":\"message\",", ""),
      whole.replace("\"message\"", "\"error\""),
      whole.replace("\"message\"", "null"),
      whole.replace("\"content\":[],", ""),
      whole.replace("[]", "null"),
      whole.replace("[]", "{}"),
      whole.replace("[]", "\"[]\""),
      whole.replace("\"stop_reason\":\"end_turn\",", ""),
      whole.replace("\"end_turn\"", "null"),
      whole.replace("\"end_turn\"", "\"\""),
      whole.replace("\"end_turn\"", "5"),
      // Only what is written as a whole number.
      usage(Shell.OPUS, "\"input_tokens\":5.0,\"output_tokens\":1"),
      usage(Shell.OPUS, "\"input_tokens\":1e3,\"output_tokens\":1"),
      // A photo cannot come to no tokens at all.
      usage(Shell.OPUS, GLOBAL + "\"input_tokens\":0,\"output_tokens\":0"),
      usage(Shell.OPUS, GLOBAL + "\"input_tokens\":0,\"output_tokens\":5"),
      usage(
        Shell.OPUS,
        "\"input_tokens\":0,\"cache_read_input_tokens\":0," +
          "\"cache_creation_input_tokens\":0,\"output_tokens\":5"
      ),
      usage(Shell.OPUS, "\"input_tokens\":5"),
      usage(Shell.OPUS, "\"output_tokens\":5"),
      usage(Shell.OPUS, "\"input_tokens\":-5,\"output_tokens\":1"),
      usage(Shell.OPUS, "\"input_tokens\":\"5\",\"output_tokens\":1"),
      usage(Shell.OPUS, "\"input_tokens\":9e18,\"output_tokens\":1"),
      usage(Shell.OPUS, "\"input_tokens\":1000000001,\"output_tokens\":1"),
      usage(Shell.OPUS, TOKENS + ",\"cache_read_input_tokens\":1.5"),
      usage(Shell.OPUS, TOKENS + ",\"cache_creation_input_tokens\":-1"),
    }) costs("no clear cost in " + answer, answer, Shell.OPUS, -1);
  }

  static void run(String[] offered) throws Exception {
    prices(offered);
    bound();
    answers();
    region();
    unclear();
  }
}
