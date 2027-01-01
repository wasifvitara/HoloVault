import java.util.Arrays;
import java.util.List;

// Once the body starts to go out, what was set aside stays spent unless the
// answer shows that it cost something else, or that Anthropic turned it away.
class ReleaseTest {

  static final List<Integer> REJECTED = Arrays.asList(
    400,
    401,
    402,
    403,
    404,
    413,
    429
  );
  static final String[] REJECTIONS = {
    "invalid_request_error",
    "authentication_error",
    "billing_error",
    "permission_error",
    "not_found_error",
    "request_too_large",
    "rate_limit_error",
  };

  static void run() throws Exception {
    String good = Exchange.GOOD;
    long kept = Exchange.KEPT;
    Check.that(
      "a good answer passes as it came",
      Exchange.answered("answered", 200, good, 500 + 600000),
      good
    );

    // Nothing was sent, so nothing is counted.
    Exchange.run(
      "no connection",
      Exchange.disk(),
      StandIns.Fault.NO_CONNECTION,
      200,
      good,
      "offline",
      500,
      7
    );
    Exchange.run(
      "no TLS",
      Exchange.disk(),
      StandIns.Fault.NO_TLS,
      200,
      good,
      "failed",
      500,
      7
    );
    StandIns.Disk full = Exchange.disk();
    full.full = true;
    Exchange.run(
      "a full disk",
      full,
      StandIns.Fault.NONE,
      200,
      good,
      "failed",
      500,
      7
    );
    Check.that(
      "a full disk: nothing was sent",
      StandIns.events.contains("body"),
      false
    );
    Exchange.run(
      "no room in the budget",
      Exchange.disk().with("budget", kept - 1),
      StandIns.Fault.NONE,
      200,
      good,
      "budget",
      500,
      7
    );
    Check.that(
      "no room in the budget: nothing was sent",
      StandIns.events.contains("body"),
      false
    );

    // Sent, and never properly answered.
    Exchange.ended("dropped", StandIns.Fault.DROPPED_SENDING, 200, good);
    Exchange.ended("timed out", StandIns.Fault.TIMED_OUT, 200, good);
    Exchange.ended("cut off", StandIns.Fault.CUT_OFF, 200, good);
    Exchange.ended(
      "a rejection cut off",
      StandIns.Fault.CUT_OFF,
      429,
      Exchange.error("rate_limit_error")
    );
    Exchange.ended(
      "an answer too long to read",
      StandIns.Fault.NONE,
      200,
      good + " ".repeat(1 << 20)
    );
    Exchange.run(
      "the process killed",
      Exchange.disk(),
      StandIns.Fault.KILLED,
      200,
      good,
      null,
      kept,
      8
    );

    // Answered, without saying what it cost.
    String opus = "{\"model\":\"claude-opus-5-6\"}";
    Exchange.answered("no usage", 200, opus, kept);
    Exchange.answered("not JSON", 200, "<html>", kept);
    Exchange.answered("a redirect", 302, "", kept);
    Exchange.answered(
      "an error that claims success",
      200,
      Exchange.error("invalid_request_error"),
      kept
    );
    Exchange.answered(
      "usage of nothing, on something that is not a message",
      200,
      "{\"model\":\"claude-opus-5-6\"," +
        "\"usage\":{\"input_tokens\":0,\"output_tokens\":0}}",
      kept
    );
    Exchange.answered(
      "a message that says it used nothing",
      200,
      Exchange.answer(Shell.OPUS, 0, 0),
      kept
    );
    // Another model: the higher of its cost and what was set aside.
    Exchange.answered(
      "another model, small",
      200,
      Exchange.answer("x", 1, 1),
      kept
    );
    Exchange.answered(
      "another model, large",
      200,
      Exchange.answer("x", 100, 10),
      500 + 2400000
    );

    // Released only when the status and the type both say rejected.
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
    }) for (String type : REJECTIONS) Exchange.answered(
      status + " " + type,
      status,
      Exchange.error(type),
      REJECTED.contains(status) ? Exchange.RELEASED : kept
    );
    for (int status : REJECTED) for (String type : new String[] {
      "timeout_error",
      "api_error",
      "overloaded_error",
      "conflict_error",
      "new_error",
    }) Exchange.answered(
      status + " " + type,
      status,
      Exchange.error(type),
      kept
    );
    Exchange.answered(
      "408 timeout_error",
      408,
      Exchange.error("timeout_error"),
      kept
    );
    Exchange.answered("413 as a web page", 413, "<html>", kept);
  }
}
