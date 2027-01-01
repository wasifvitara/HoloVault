import android.content.SharedPreferences;
import java.io.*;
import java.lang.reflect.Proxy;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.security.cert.Certificate;
import java.util.*;
import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLHandshakeException;

// What the shell is handed in place of Android's own.
class StandIns {

  // What happened, in order: "connect", "disk" and "body".
  static final List<String> events = new ArrayList<>();

  // The preferences file. It is faithful in the three ways that matter to
  // money. open() reads only what was committed, so opening again is what a
  // new process would find. commit() changes memory first and returns false if
  // the disk then refuses, leaving memory changed, as Android's does. And
  // anything else, above all apply(), which may never reach the disk, is an
  // error, so the accounting cannot start to use it unnoticed.
  static class Disk {

    final Map<String, Object> stored = new HashMap<>();
    boolean full;

    Disk with(String name, Object value) {
      stored.put(name, value);
      return this;
    }

    Object get(String name) {
      return stored.get(name);
    }

    // Spent and requests, which are checked together.
    String total() {
      return get("spent") + "/" + get("requests");
    }

    SharedPreferences open() {
      Map<String, Object> memory = new HashMap<>(stored);
      return stand(SharedPreferences.class, (method, with) -> {
        if (method.startsWith("get")) return memory.getOrDefault(
          with[0],
          with[1]
        );
        if (method.equals("edit")) return edit(memory);
        throw new AssertionError("preferences: " + method);
      });
    }

    private SharedPreferences.Editor edit(Map<String, Object> memory) {
      Map<String, Object> changes = new HashMap<>();
      SharedPreferences.Editor[] self = { null };
      self[0] = stand(SharedPreferences.Editor.class, (method, with) -> {
        if (method.startsWith("put")) {
          changes.put((String) with[0], with[1]);
          return self[0];
        }
        if (!method.equals("commit")) throw new AssertionError(
          "editor: " + method
        );
        memory.putAll(changes);
        if (full) return false;
        stored.clear();
        stored.putAll(memory);
        events.add("disk");
        return true;
      });
      return self[0];
    }
  }

  private interface Answer {
    Object to(String method, Object[] with);
  }

  private static <T> T stand(Class<T> type, Answer answer) {
    return type.cast(
      Proxy.newProxyInstance(
        StandIns.class.getClassLoader(),
        new Class<?>[] { type },
        (self, method, with) -> answer.to(method.getName(), with)
      )
    );
  }

  // How an exchange goes wrong, if it does.
  enum Fault {
    NONE,
    NO_CONNECTION,
    NO_TLS,
    DROPPED_SENDING,
    TIMED_OUT,
    KILLED,
    CUT_OFF,
  }

  // The end of the process, which no code in the shell gets to handle.
  static class Killed extends Error {

    private static final long serialVersionUID = 1;
  }

  // The connection. It keeps to what HttpURLConnection promises and the shell
  // relies on: a failure arrives as the same kind of exception from the same
  // call, and from status 400 getInputStream throws and the body is in
  // getErrorStream.
  static class Connection extends HttpsURLConnection {

    private final Fault fault;
    private final int status;
    private final byte[] answer;

    Connection(Fault fault, int status, String answer) throws IOException {
      super(URI.create("https://shell.invalid").toURL());
      this.fault = fault;
      this.status = status;
      this.answer = answer.getBytes(StandardCharsets.UTF_8);
    }

    public void connect() throws IOException {
      if (fault == Fault.NO_CONNECTION) throw new ConnectException();
      if (fault == Fault.NO_TLS) throw new SSLHandshakeException("made up");
      events.add("connect");
    }

    public OutputStream getOutputStream() {
      return new OutputStream() {
        public void write(int b) {
          throw new AssertionError("the body is written in one piece");
        }

        public void write(byte[] b, int from, int length) throws IOException {
          events.add("body");
          if (fault == Fault.DROPPED_SENDING) throw new SocketException();
        }
      };
    }

    public int getResponseCode() throws IOException {
      if (fault == Fault.TIMED_OUT) throw new SocketTimeoutException();
      if (fault == Fault.KILLED) throw new Killed();
      return status;
    }

    public InputStream getInputStream() throws IOException {
      if (status >= 400) throw new FileNotFoundException();
      return body();
    }

    public InputStream getErrorStream() {
      return status >= 400 ? body() : null;
    }

    private InputStream body() {
      InputStream whole = new ByteArrayInputStream(answer);
      if (fault != Fault.CUT_OFF) return whole;
      return new FilterInputStream(whole) {
        private boolean started;

        public int read(byte[] b, int from, int length) throws IOException {
          if (started) throw new EOFException();
          started = true;
          return super.read(b, from, Math.min(length, 40));
        }
      };
    }

    public void disconnect() {}

    public boolean usingProxy() {
      return false;
    }

    public String getCipherSuite() {
      return "";
    }

    public Certificate[] getLocalCertificates() {
      return null;
    }

    public Certificate[] getServerCertificates() {
      return null;
    }
  }
}
