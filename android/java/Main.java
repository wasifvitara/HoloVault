package app.holovault.personal;

import android.app.*;
import android.app.job.*;
import android.content.*;
import android.hardware.biometrics.*;
import android.net.Uri;
import android.os.*;
import android.provider.DocumentsContract;
import android.provider.MediaStore;
import android.system.ErrnoException;
import android.system.OsConstants;
import android.util.Base64;
import android.view.*;
import android.webkit.*;
import android.widget.Toast;
import java.io.*;
import java.math.BigInteger;
import java.security.MessageDigest;
import java.util.*;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.*;

public class Main extends Activity {

  static final String ROOT = "https://appassets.androidplatform.net";
  WebView web;
  WebMessagePort channel;
  ValueCallback<Uri[]> picker;
  File capture;

  private static final int MAX_CHUNK = 1500000;
  private static final int MAX_WATCH = 200000;

  // Touched only on the io thread.
  private static class Export {

    final Uri uri;
    final OutputStream out;
    final MessageDigest hash = sha256();
    long next, bytes;

    Export(Uri uri, OutputStream out) {
      this.uri = uri;
      this.out = new BufferedOutputStream(out);
    }
  }

  private final ExecutorService io = Executors.newSingleThreadExecutor();
  private Export export;
  // Changed on the UI thread by begin, abort and destroy, so work queued for
  // an earlier export can neither answer a later one nor keep its file.
  private volatile int exportRun;
  private boolean choosing, wanted;

  private static final int MAX_SECURITY = 200;
  private static final List<Integer> LOCKS = Arrays.asList(0, 60, 300, -1);
  private static final int LOCK_DEFAULT = 60;
  private static final long SCRATCH_MS = 30000;
  // The longest a camera, picker or save dialog the app opened may stay in
  // front before returning counts as having been away, however short the
  // lock setting. Bounded on purpose: an open picker must not hold the vault
  // open for whoever picks the phone up next.
  private static final int GRACE_S = 120;

  // Opaque and above the WebView whenever the vault is locked.
  private View cover;
  private boolean locked;
  // The unlock attempt in progress. Callbacks from any other are ignored.
  private CancellationSignal prompt;
  // When the activity was last stopped, or -1 if it has not been.
  private long stoppedAt = -1;
  // That stop was for a screen the app itself opened and is waiting on.
  private boolean stoppedForResult;
  // The screen turned off while such a screen was open: the owner has left.
  private boolean screenWentOff;
  private final BroadcastReceiver screenOff = new BroadcastReceiver() {
    public void onReceive(Context c, Intent i) {
      if (shooting || picking || choosing) screenWentOff = true;
    }
  };
  // Camera and document picker results still to come. The save dialog has its
  // own flag, choosing.
  private boolean shooting, picking;
  private long shotAt = -SCRATCH_MS;
  private AlertDialog question;

  void toast(String s) {
    Toast.makeText(this, s, Toast.LENGTH_LONG).show();
  }

  protected void onCreate(Bundle b) {
    super.onCreate(b);
    capture = new File(getCacheDir(), "capture.jpg");
    capture.delete();
    if (Build.VERSION.SDK_INT >= 33) setRecentsScreenshotEnabled(false);
    allowScreenshots(security().getBoolean("screenshots", false));
    cover = new View(this);
    cover.setBackgroundColor(0xff0c0e12);
    cover.setContentDescription("HoloVault is locked. Tap to unlock.");
    // The system prompt sits above this, so a tap only lands here when no
    // prompt is showing.
    cover.setOnClickListener(v -> {
      if (locked) unlock();
    });
    setContentView(cover);
    IntentFilter off = new IntentFilter(Intent.ACTION_SCREEN_OFF);
    if (Build.VERSION.SDK_INT >= 33) registerReceiver(
      screenOff,
      off,
      Context.RECEIVER_NOT_EXPORTED
    );
    else registerReceiver(screenOff, off);
    locked = secure();
    if (!locked) reveal();
  }

  // Decided before the first frame is drawn, so the vault never flashes up.
  protected void onStart() {
    super.onStart();
    long since = stoppedAt;
    boolean forResult = stoppedForResult,
      wentOff = screenWentOff;
    stoppedAt = -1;
    stoppedForResult = screenWentOff = false;
    int limit = lockAfter();
    if (since < 0 || limit < 0 || locked || !secure()) return;
    long away = SystemClock.elapsedRealtime() - since;
    // Time in the app's own camera or picker gets a short grace, never an
    // unlimited one, and none at all once the screen has been off.
    long allowed = (forResult ? Math.max(limit, GRACE_S) : limit) * 1000L;
    if (away >= allowed || (forResult && wentOff)) lock();
  }

  // Prompting waits for this: with another activity still on top, such as the
  // permission dialog, Android would cancel the prompt straight away.
  protected void onResume() {
    super.onResume();
    if (locked && prompt == null) unlock();
  }

  protected void onStop() {
    long now = SystemClock.elapsedRealtime();
    // Always counted. The permission dialog is translucent and only pauses
    // this activity, so a stop while it is open means the owner really left.
    stoppedAt = now;
    stoppedForResult = shooting || picking || choosing;
    // The WebView reads a new photo lazily, just after the result arrives.
    if (!shooting && now - shotAt > SCRATCH_MS) capture.delete();
    super.onStop();
  }

  private boolean secure() {
    return getSystemService(KeyguardManager.class).isDeviceSecure();
  }

  private void lock() {
    locked = true;
    cover.setVisibility(View.VISIBLE);
    // Also keeps screen readers and the keyboard away from the content.
    web.setVisibility(View.INVISIBLE);
    if (question != null) question.cancel();
  }

  private void reveal() {
    locked = false;
    if (web == null) openVault();
    web.setVisibility(View.VISIBLE);
    cover.setVisibility(View.GONE);
  }

  // Used for the first unlock and every relock.
  private void unlock() {
    if (!secure()) {
      // The screen lock was removed while locked. Nothing can authenticate
      // now, so begin again as a fresh start would.
      recreate();
      return;
    }
    CancellationSignal old = prompt;
    CancellationSignal mine = new CancellationSignal();
    prompt = mine;
    if (old != null) old.cancel();
    new BiometricPrompt.Builder(this)
      .setTitle("Unlock HoloVault")
      .setAllowedAuthenticators(
        BiometricManager.Authenticators.BIOMETRIC_STRONG |
          BiometricManager.Authenticators.DEVICE_CREDENTIAL
      )
      .build()
      .authenticate(
        mine,
        getMainExecutor(),
        new BiometricPrompt.AuthenticationCallback() {
          public void onAuthenticationSucceeded(
            BiometricPrompt.AuthenticationResult result
          ) {
            if (prompt != mine) return;
            prompt = null;
            if (!isFinishing() && !isDestroyed()) reveal();
          }

          public void onAuthenticationError(int code, CharSequence reason) {
            if (prompt != mine) return;
            prompt = null;
            if (web == null) finish();
            else moveTaskToBack(true);
          }
        }
      );
  }

  private void openVault() {
    web = new WebView(this);
    web.setBackgroundColor(0xff0c0e12);
    ((ViewGroup) cover.getParent()).addView(
      web,
      0,
      new android.widget.FrameLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.MATCH_PARENT
      )
    );
    web.setOnApplyWindowInsetsListener((v, in) -> {
      android.graphics.Insets p = in.getInsets(
        WindowInsets.Type.systemBars() |
          WindowInsets.Type.displayCutout() |
          WindowInsets.Type.ime()
      );
      v.setPadding(p.left, p.top, p.right, p.bottom);
      ViewGroup.MarginLayoutParams lp =
        (ViewGroup.MarginLayoutParams) v.getLayoutParams();
      if (
        lp.topMargin != p.top ||
        lp.bottomMargin != p.bottom ||
        lp.leftMargin != p.left ||
        lp.rightMargin != p.right
      ) {
        lp.setMargins(p.left, p.top, p.right, p.bottom);
        v.setLayoutParams(lp);
      }
      v.setPadding(0, 0, 0, 0);
      return WindowInsets.CONSUMED;
    });
    WebSettings s = web.getSettings();
    s.setJavaScriptEnabled(true);
    s.setDomStorageEnabled(true);
    s.setAllowFileAccess(false);
    s.setAllowContentAccess(false);
    s.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
    web.setWebViewClient(
      new WebViewClient() {
        public boolean shouldOverrideUrlLoading(
          WebView v,
          WebResourceRequest req
        ) {
          Uri u = req.getUrl();
          if (
            req.hasGesture() &&
            req.isForMainFrame() &&
            "https".equals(u.getScheme()) &&
            "www.ebay.com.au".equals(u.getHost())
          ) try {
            startActivity(new Intent(Intent.ACTION_VIEW, u));
          } catch (Exception e) {
            toast("Browser unavailable");
          }
          return true;
        }

        public WebResourceResponse shouldInterceptRequest(
          WebView v,
          WebResourceRequest req
        ) {
          Uri u = req.getUrl();
          String path = u.getPath();
          if (
            "https".equals(u.getScheme()) &&
            Arrays.asList(
              "api.tcgdex.net",
              "assets.tcgdex.net",
              "api.frankfurter.dev"
            ).contains(u.getHost())
          ) return null;
          if (
            u.toString().startsWith(ROOT + "/") &&
            path != null &&
            !path.contains("..")
          ) {
            String mime = path.endsWith(".js")
              ? "application/javascript"
              : path.endsWith(".html")
                ? "text/html"
                : path.endsWith(".css")
                  ? "text/css"
                  : path.endsWith(".webp")
                    ? "image/webp"
                    : path.endsWith(".woff2")
                      ? "font/woff2"
                      : "application/octet-stream";
            try {
              return new WebResourceResponse(
                mime,
                null,
                getAssets().open(path.substring(1))
              );
            } catch (IOException ex) {}
          }
          return new WebResourceResponse("text/plain", "utf-8", null);
        }

        public void onPageFinished(WebView v, String url) {
          if (!url.equals(ROOT + "/index.html")) return;
          WebMessagePort[] ports = v.createWebMessageChannel();
          channel = ports[0];
          channel.setWebMessageCallback(
            new WebMessagePort.WebMessageCallback() {
              public void onMessage(WebMessagePort p, WebMessage m) {
                handle(m.getData());
              }
            }
          );
          v.postWebMessage(
            new WebMessage("vault", new WebMessagePort[] { ports[1] }),
            Uri.parse(ROOT)
          );
        }
      }
    );
    web.setWebChromeClient(
      new WebChromeClient() {
        // The stock dialog is a separate window: it would ignore the
        // screenshot setting and stay on top of the lock cover.
        public boolean onJsConfirm(
          WebView v,
          String url,
          String message,
          JsResult result
        ) {
          if (locked || isFinishing() || isDestroyed()) {
            result.cancel();
            return true;
          }
          question = new AlertDialog.Builder(Main.this)
            .setMessage(message)
            .setPositiveButton(android.R.string.ok, (d, w) -> result.confirm())
            .setNegativeButton(android.R.string.cancel, (d, w) ->
              result.cancel()
            )
            .setOnCancelListener(d -> result.cancel())
            .setOnDismissListener(d -> question = null)
            .create();
          if (!security().getBoolean("screenshots", false)) question
            .getWindow()
            .addFlags(WindowManager.LayoutParams.FLAG_SECURE);
          question.show();
          return true;
        }

        public boolean onShowFileChooser(
          WebView v,
          ValueCallback<Uri[]> cb,
          FileChooserParams p
        ) {
          if (picker != null) picker.onReceiveValue(null);
          picker = cb;
          try {
            if (p.isCaptureEnabled()) {
              capture.delete();
              capture.createNewFile();
              Intent i = new Intent(MediaStore.ACTION_IMAGE_CAPTURE).putExtra(
                MediaStore.EXTRA_OUTPUT,
                Photo.URI
              );
              i.setClipData(ClipData.newRawUri("photo", Photo.URI));
              i.addFlags(3);
              startActivityForResult(i, 1);
              shooting = true;
            } else {
              boolean image = false;
              for (String type : p.getAcceptTypes()) image |= type.startsWith(
                "image/"
              );
              // No MIME filter for backups: some providers mislabel them, and
              // the app checks the content itself.
              Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT)
                .addCategory(Intent.CATEGORY_OPENABLE)
                .setType(image ? "image/*" : "*/*")
                .putExtra(
                  Intent.EXTRA_ALLOW_MULTIPLE,
                  image && p.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE
                );
              startActivityForResult(i, 2);
              picking = true;
            }
          } catch (Exception ex) {
            toast("Unable to open camera or picker");
            picker.onReceiveValue(null);
            picker = null;
          }
          return true;
        }
      }
    );
    web.loadUrl(ROOT + "/index.html");
  }

  void handle(String msg) {
    try {
      if (msg.startsWith("export:")) {
        handleExport(msg);
        return;
      }
      if (msg.startsWith("security:")) {
        handleSecurity(msg);
        return;
      }
      if (msg.equals("enable")) {
        if (
          Build.VERSION.SDK_INT >= 33 &&
          checkSelfPermission("android.permission.POST_NOTIFICATIONS") != 0
        ) requestPermissions(
          new String[] { "android.permission.POST_NOTIFICATIONS" },
          4
        );
        else enable();
        return;
      }
      if (msg.equals("disable")) {
        getSystemService(JobScheduler.class).cancel(17);
        prefs().edit().putBoolean("enabled", false).apply();
        toast("Background alerts off");
        return;
      }
      if (msg.startsWith("watch:")) {
        if (msg.length() - 6 > MAX_WATCH) return;
        JSONArray a = new JSONArray(msg.substring(6));
        prefs().edit().putString("watch", a.toString()).apply();
      }
    } catch (Exception ex) {
      toast("Operation failed");
    }
  }

  // Protocol: see src/native.js. Always answers with the state in force.
  private void handleSecurity(String msg) {
    if (msg.startsWith("security:set:")) setSecurity(msg.substring(13));
    else if (!msg.equals("security:get")) return;
    if (channel == null) return;
    channel.postMessage(
      new WebMessage(
        "security:state:{\"lock\":" +
          lockAfter() +
          ",\"screenshots\":" +
          security().getBoolean("screenshots", false) +
          ",\"secure\":" +
          secure() +
          "}"
      )
    );
  }

  // All or nothing: one bad value and neither setting changes.
  private void setSecurity(String json) {
    if (json.length() > MAX_SECURITY) return;
    Object lock, screenshots;
    try {
      JSONTokener in = new JSONTokener(json);
      Object o = in.nextValue();
      if (!(o instanceof JSONObject) || in.nextClean() != 0) return;
      lock = ((JSONObject) o).opt("lock");
      screenshots = ((JSONObject) o).opt("screenshots");
    } catch (JSONException e) {
      return;
    }
    if (lock != null && !LOCKS.contains(lock)) return;
    if (screenshots != null && !(screenshots instanceof Boolean)) return;
    SharedPreferences.Editor edit = security().edit();
    if (lock != null) edit.putInt("lock", (Integer) lock);
    if (screenshots != null) {
      edit.putBoolean("screenshots", (Boolean) screenshots);
      allowScreenshots((Boolean) screenshots);
    }
    edit.apply();
  }

  private SharedPreferences security() {
    return getSharedPreferences("security", MODE_PRIVATE);
  }

  private int lockAfter() {
    int v = security().getInt("lock", LOCK_DEFAULT);
    return LOCKS.contains(v) ? v : LOCK_DEFAULT;
  }

  private void allowScreenshots(boolean allow) {
    int secure = WindowManager.LayoutParams.FLAG_SECURE;
    if (allow) getWindow().clearFlags(secure);
    else getWindow().addFlags(secure);
  }

  // Protocol: see src/native.js.
  private void handleExport(String msg) {
    if (msg.startsWith("export:begin:")) beginExport(msg.substring(13));
    else if (msg.equals("export:abort")) {
      exportRun++;
      wanted = false;
      io.execute(this::discardExport);
    } else {
      int run = exportRun;
      io.execute(() -> exportStep(msg, run));
    }
  }

  private void beginExport(String name) {
    if (!name.matches("HoloVault-[0-9]{4}-[0-9]{2}-[0-9]{2}\\.hvault")) {
      reply(exportRun, "error:name");
      return;
    }
    exportRun++;
    io.execute(this::discardExport);
    wanted = true;
    // Results carry only the request code, so a second dialog would be
    // indistinguishable from one that is still open. Reuse the open one.
    if (choosing) return;
    try {
      startActivityForResult(
        new Intent(Intent.ACTION_CREATE_DOCUMENT)
          .addCategory(Intent.CATEGORY_OPENABLE)
          .setType("application/octet-stream")
          .putExtra(Intent.EXTRA_TITLE, name),
        3
      );
      choosing = true;
    } catch (RuntimeException e) {
      wanted = false;
      reply(exportRun, "error:open");
    }
  }

  private void exportChosen(Uri uri) {
    int run = exportRun;
    boolean live = wanted;
    choosing = wanted = false;
    if (uri == null) {
      if (live) reply(run, "cancelled");
    } else if (
      !"content".equals(uri.getScheme()) ||
      Photo.URI.getAuthority().equals(uri.getAuthority())
    ) {
      if (live) reply(run, "error:open");
    } else if (live) io.execute(() -> openExport(uri, run));
    else io.execute(() -> deleteIfEmpty(uri));
  }

  private void openExport(Uri uri, int run) {
    try {
      OutputStream out = getContentResolver().openOutputStream(uri, "wt");
      if (out == null) throw new IOException("No stream");
      export = new Export(uri, out);
      reply(run, "ready");
    } catch (Exception e) {
      deleteIfEmpty(uri);
      reply(run, "error:open");
    }
  }

  private void exportStep(String msg, int run) {
    // Belongs to an export that has since been cancelled or replaced.
    if (run != exportRun) return;
    boolean chunk = msg.startsWith("export:chunk:");
    int split = chunk ? msg.indexOf(':', 13) : -1;
    long number;
    try {
      if (!chunk && !msg.startsWith("export:end:")) throw new IOException();
      number = Long.parseLong(
        chunk ? msg.substring(13, split) : msg.substring(11)
      );
      if (export == null) throw new IOException();
    } catch (Exception e) {
      reply(run, "error:bad");
      return;
    }
    try {
      if (chunk) writeChunk(number, msg, split + 1, run);
      else finishExport(number, run);
    } catch (Exception e) {
      failExport(run, outOfSpace(e) ? "space" : "io");
    }
  }

  private void writeChunk(long n, String msg, int start, int run)
    throws IOException {
    int length = msg.length() - start;
    if (n != export.next) {
      failExport(run, "sequence");
      return;
    }
    if (length > MAX_CHUNK) {
      failExport(run, "size");
      return;
    }
    byte[] data = null;
    try {
      data = Base64.decode(msg.substring(start), Base64.NO_WRAP);
    } catch (IllegalArgumentException e) {}
    // Android's decoder silently skips characters outside the alphabet, so
    // the decoded length has to be checked as well.
    int padding = msg.endsWith("==") ? 2 : msg.endsWith("=") ? 1 : 0;
    if (
      data == null ||
      length % 4 != 0 ||
      data.length != (length / 4) * 3 - padding
    ) {
      failExport(run, "data");
      return;
    }
    export.out.write(data);
    export.hash.update(data);
    export.bytes += data.length;
    export.next++;
    reply(run, "ack:" + n);
  }

  private void finishExport(long expected, int run) throws IOException {
    Export s = export;
    s.out.close();
    byte[] written = s.hash.digest();
    MessageDigest saved = sha256();
    long length = 0;
    if (s.bytes == expected) try (
      InputStream in = getContentResolver().openInputStream(s.uri)
    ) {
      if (in == null) throw new IOException("No stream");
      byte[] buffer = new byte[65536];
      for (int n; run == exportRun && (n = in.read(buffer)) != -1; ) {
        saved.update(buffer, 0, n);
        length += n;
      }
    }
    if (
      s.bytes != expected ||
      length != expected ||
      !Arrays.equals(written, saved.digest())
    ) {
      failExport(run, "verify");
      return;
    }
    export = null;
    String hex = String.format(
      Locale.ROOT,
      "%064x",
      new BigInteger(1, written)
    );
    runOnUiThread(() -> {
      // Cancelled while the last bytes were being checked.
      if (run != exportRun && !isDestroyed()) io.execute(() -> delete(s.uri));
      else reply(run, "done:" + expected + ":" + hex);
    });
  }

  private void failExport(int run, String reason) {
    discardExport();
    reply(run, "error:" + reason);
  }

  private void discardExport() {
    Export s = export;
    export = null;
    if (s == null) return;
    try {
      s.out.close();
    } catch (Exception e) {}
    delete(s.uri);
  }

  private void delete(Uri uri) {
    try {
      DocumentsContract.deleteDocument(getContentResolver(), uri);
    } catch (Exception e) {}
  }

  // For a document that was never opened for writing: the owner may have
  // picked an existing backup, which must survive.
  private void deleteIfEmpty(Uri uri) {
    try (
      ParcelFileDescriptor f = getContentResolver().openFileDescriptor(uri, "r")
    ) {
      if (f == null || f.getStatSize() != 0) return;
    } catch (Exception e) {
      return;
    }
    delete(uri);
  }

  private void reply(int run, String text) {
    runOnUiThread(() -> {
      if (
        run != exportRun || channel == null || isFinishing() || isDestroyed()
      ) return;
      channel.postMessage(new WebMessage("export:" + text));
    });
  }

  private static MessageDigest sha256() {
    try {
      return MessageDigest.getInstance("SHA-256");
    } catch (java.security.NoSuchAlgorithmException e) {
      throw new IllegalStateException(e);
    }
  }

  private static boolean outOfSpace(Throwable e) {
    for (; e != null; e = e.getCause()) {
      if (
        e instanceof ErrnoException &&
        ((ErrnoException) e).errno == OsConstants.ENOSPC
      ) return true;
      String m = e.getMessage();
      if (m != null && (m.contains("ENOSPC") || m.contains("No space"))) {
        return true;
      }
    }
    return false;
  }

  SharedPreferences prefs() {
    return getSharedPreferences("prices", 0);
  }

  void enable() {
    JobInfo job = new JobInfo.Builder(17, new ComponentName(this, Prices.class))
      .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
      .setPeriodic(86400000L)
      .setPersisted(true)
      .build();
    boolean ok =
      getSystemService(JobScheduler.class).schedule(job) ==
      JobScheduler.RESULT_SUCCESS;
    toast(ok ? "Daily price checks enabled" : "Could not schedule checks");
  }

  public void onRequestPermissionsResult(int r, String[] p, int[] g) {
    if (r == 4 && g.length > 0 && g[0] == 0) enable();
    else toast("Notifications off");
  }

  protected void onActivityResult(int req, int result, Intent data) {
    super.onActivityResult(req, result, data);
    if (req == 1) {
      shooting = false;
      shotAt = SystemClock.elapsedRealtime();
    } else if (req == 2) picking = false;
    if (req == 3) {
      exportChosen(result == RESULT_OK && data != null ? data.getData() : null);
      return;
    }
    if (picker == null) return;
    ArrayList<Uri> uris = new ArrayList<>();
    if (req == 1) {
      revokeUriPermission(Photo.URI, 3);
      if (result == RESULT_OK && capture.length() > 0) uris.add(Photo.URI);
    } else if (req == 2 && result == RESULT_OK && data != null) {
      ClipData clip = data.getClipData();
      if (clip != null) {
        for (int j = 0; j < Math.min(6, clip.getItemCount()); j++) uris.add(
          clip.getItemAt(j).getUri()
        );
      } else uris.add(data.getData());
      uris.removeIf(
        u ->
          u == null ||
          !"content".equals(u.getScheme()) ||
          Photo.URI.getAuthority().equals(u.getAuthority())
      );
    }
    picker.onReceiveValue(uris.isEmpty() ? null : uris.toArray(new Uri[0]));
    picker = null;
  }

  public void onBackPressed() {
    if (web == null) {
      finish();
      return;
    }
    if (locked) {
      moveTaskToBack(true);
      return;
    }
    web.evaluateJavascript("window.closeVaultSheet?.()", result -> {
      if (!"true".equals(result)) moveTaskToBack(true);
    });
  }

  // Android no longer recreates the activity for a new font size, and a
  // WebView only reads the system size when it is created.
  public void onConfigurationChanged(android.content.res.Configuration c) {
    super.onConfigurationChanged(c);
    if (web != null) web.getSettings().setTextZoom(
      Math.round(100 * c.fontScale)
    );
  }

  protected void onDestroy() {
    CancellationSignal open = prompt;
    prompt = null;
    if (open != null) open.cancel();
    if (question != null) question.cancel();
    try {
      unregisterReceiver(screenOff);
    } catch (IllegalArgumentException e) {}
    exportRun++;
    io.execute(this::discardExport);
    io.shutdown();
    if (channel != null) channel.close();
    if (web != null) web.destroy();
    capture.delete();
    super.onDestroy();
  }
}
