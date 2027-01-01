import android.content.SharedPreferences;
import java.lang.reflect.Field;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.nio.charset.StandardCharsets;
import java.util.Map;
import javax.net.ssl.HttpsURLConnection;
import org.json.*;

// The shell's own code, reached from outside. What decides about money and
// about what may be sent is in private static methods of Main, which touch
// nothing of Android but the preferences and the connection they are handed.
// So the real compiled class runs here, on a computer: reflection opens the
// methods, and nothing in Main has to be made public or copied for a test.
//
// org.json is Android's own, compiled from the SDK's sources, because the one
// in android.jar is only an outline that throws. The two things handed in are
// in StandIns.java, which says what makes them faithful.
//
// Not covered, because it needs a phone: the keystore, the dialogs and when
// they close, the real preferences file, the real network and TLS. Android's
// regular expressions come from another library than the computer's.
class Shell {

  static final String OPUS = "claude-opus-5-6";
  static final String SONNET = "claude-sonnet-5-6";
  static final String HAIKU = "claude-haiku-5-5";
  static final String[] MODELS = { OPUS, SONNET, HAIKU };

  private static Class<?> main() throws Exception {
    return Class.forName("app.holovault.personal.Main");
  }

  private static Object call(String name, Class<?>[] types, Object... with)
    throws Exception {
    Method m = main().getDeclaredMethod(name, types);
    m.setAccessible(true);
    try {
      return m.invoke(null, with);
    } catch (InvocationTargetException e) {
      if (e.getCause() instanceof Error) throw (Error) e.getCause();
      throw (Exception) e.getCause();
    }
  }

  private static Class<?>[] types(Class<?>... types) {
    return types;
  }

  static Object constant(String name) throws Exception {
    Field f = main().getDeclaredField(name);
    f.setAccessible(true);
    return f.get(null);
  }

  @SuppressWarnings("unchecked")
  static Map<String, long[]> prices() throws Exception {
    return (Map<String, long[]>) constant("PRICES");
  }

  // The checked body, or null if it is refused. The shell takes text that is
  // not JSON for a refusal too, one step further out.
  static JSONObject checked(String body) throws Exception {
    try {
      return (JSONObject) call("checked", types(String.class), body);
    } catch (JSONException e) {
      return null;
    }
  }

  // What is set aside for a checked body, sized as the shell sizes it.
  static long most(JSONObject body) throws Exception {
    int bytes = body.toString().getBytes(StandardCharsets.UTF_8).length;
    return (Long) call("most", types(JSONObject.class, int.class), body, bytes);
  }

  static long cost(String answer, String asked, long most) throws Exception {
    return (Long) call(
      "cost",
      types(String.class, String.class, long.class),
      answer,
      asked,
      most
    );
  }

  static String month(SharedPreferences p) throws Exception {
    return (String) call("month", types(SharedPreferences.class), p);
  }

  static long spent(SharedPreferences p, String month) throws Exception {
    return (Long) call(
      "spent",
      types(SharedPreferences.class, String.class),
      p,
      month
    );
  }

  static long budget(SharedPreferences p) throws Exception {
    return (Long) call("budget", types(SharedPreferences.class), p);
  }

  static boolean storeBudget(SharedPreferences p, long budget)
    throws Exception {
    return (Boolean) call(
      "storeBudget",
      types(SharedPreferences.class, long.class),
      p,
      budget
    );
  }

  static boolean affordable(SharedPreferences p, long most) throws Exception {
    return (Boolean) call(
      "affordable",
      types(SharedPreferences.class, long.class),
      p,
      most
    );
  }

  // Null if it was set aside, otherwise why not.
  static String setAside(SharedPreferences p, String month, long most)
    throws Exception {
    return (String) call(
      "setAside",
      types(SharedPreferences.class, String.class, long.class),
      p,
      month,
      most
    );
  }

  static void settle(SharedPreferences p, String month, long most, long cost)
    throws Exception {
    call(
      "settle",
      types(SharedPreferences.class, String.class, long.class, long.class),
      p,
      month,
      most,
      cost
    );
  }

  static String requestId(String id) throws Exception {
    return (String) call("requestId", types(String.class), id);
  }

  static String dollars(long nano) throws Exception {
    return (String) call("dollars", types(long.class), nano);
  }

  // One whole exchange: connect, set aside, send, read, settle.
  static Reply converse(
    HttpsURLConnection c,
    SharedPreferences p,
    String model,
    long most
  ) throws Exception {
    return new Reply(
      call(
        "converse",
        types(
          HttpsURLConnection.class,
          SharedPreferences.class,
          byte[].class,
          String.class,
          long.class
        ),
        c,
        p,
        new byte[9],
        model,
        most
      )
    );
  }

  // What the shell is about to tell the page.
  static class Reply {

    final String refusal;
    final int status;
    final String body;

    private Reply(Object reply) throws Exception {
      refusal = (String) field(reply, "refusal");
      status = (Integer) field(reply, "status");
      body = (String) field(reply, "body");
    }

    private static Object field(Object o, String name) throws Exception {
      Field f = o.getClass().getDeclaredField(name);
      f.setAccessible(true);
      return f.get(o);
    }
  }
}
