import java.time.YearMonth;
import org.json.*;

// One request from start to finish against the stand-ins, and what it leaves
// on disk. It starts with 500 spent and 7 requests this month.
class Exchange {

  static final long MOST = 1000000;
  // What is spent afterwards if the amount set aside is released, or kept.
  static final long RELEASED = 500;
  static final long KEPT = 500 + MOST;
  // Costs 600,000 on Opus.
  static final String GOOD = answer(Shell.OPUS, 100, 10);

  static String answer(String model, long in, long out) {
    return (
      "{\"type\":\"message\",\"content\":[],\"stop_reason\":\"end_turn\"," +
      "\"model\":\"" +
      model +
      "\",\"usage\":{\"inference_geo\":\"global\",\"input_tokens\":" +
      in +
      ",\"output_tokens\":" +
      out +
      "}}"
    );
  }

  // An error as the shell writes it: with no message unless one is harmless.
  static String error(String type) {
    return error(type, "\"\"");
  }

  // The message as JSON text, so that a test can choose how it is escaped.
  static String error(String type, String message) {
    return (
      "{\"type\":\"error\",\"error\":{\"type\":\"" +
      type +
      "\",\"message\":" +
      message +
      "}}"
    );
  }

  static StandIns.Disk disk() {
    return new StandIns.Disk()
      .with("month", YearMonth.now().toString())
      .with("spent", 500L)
      .with("requests", 7L)
      .with("budget", 2000000L);
  }

  // Sent, and answered like this.
  static String answered(String name, int status, String answer, long spent)
    throws Exception {
    StandIns.Fault none = StandIns.Fault.NONE;
    return run(name, disk(), none, status, answer, null, spent, 8);
  }

  // Sent, and ended like this without an answer the page can have.
  static void ended(String name, StandIns.Fault fault, int status, String text)
    throws Exception {
    run(name, disk(), fault, status, text, "failed", KEPT, 8);
  }

  // Returns the body the page gets, or null.
  static String run(
    String name,
    StandIns.Disk disk,
    StandIns.Fault fault,
    int status,
    String answer,
    String refusal,
    long spent,
    long requests
  ) throws Exception {
    StandIns.events.clear();
    Shell.Reply reply = null;
    try {
      reply = Shell.converse(
        new StandIns.Connection(fault, status, answer),
        disk.open(),
        Shell.OPUS,
        MOST
      );
    } catch (StandIns.Killed e) {}
    boolean killed = fault == StandIns.Fault.KILLED;
    Check.that(name + ": process ended", reply == null, killed);
    if (reply != null) {
      Check.that(name + ": refusal", reply.refusal, refusal);
      if (refusal == null) Check.that(name + ": status", reply.status, status);
    }
    Check.that(name + ": spent on disk", disk.get("spent"), spent);
    Check.that(name + ": requests on disk", disk.get("requests"), requests);
    int body = StandIns.events.indexOf("body");
    int written = StandIns.events.indexOf("disk");
    if (body >= 0) Check.that(
      name + ": set aside on disk before the body went out",
      written >= 0 && written < body,
      true
    );
    return reply == null ? null : reply.body;
  }

  static JSONObject errorIn(String body) throws JSONException {
    return new JSONObject(body).getJSONObject("error");
  }
}
