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

  void toast(String s) {
    Toast.makeText(this, s, Toast.LENGTH_LONG).show();
  }

  protected void onCreate(Bundle b) {
    super.onCreate(b);
    capture = new File(getCacheDir(), "capture.jpg");
    capture.delete();
    if (Build.VERSION.SDK_INT >= 33) setRecentsScreenshotEnabled(false);
    if (getSystemService(KeyguardManager.class).isDeviceSecure()) {
      new BiometricPrompt.Builder(this)
        .setTitle("Unlock HoloVault")
        .setAllowedAuthenticators(
          BiometricManager.Authenticators.BIOMETRIC_STRONG |
            BiometricManager.Authenticators.DEVICE_CREDENTIAL
        )
        .build()
        .authenticate(
          new CancellationSignal(),
          getMainExecutor(),
          new BiometricPrompt.AuthenticationCallback() {
            public void onAuthenticationSucceeded(
              BiometricPrompt.AuthenticationResult result
            ) {
              if (!isFinishing() && !isDestroyed()) openVault();
            }

            public void onAuthenticationError(int code, CharSequence reason) {
              finish();
            }
          }
        );
    } else openVault();
  }

  private void openVault() {
    web = new WebView(this);
    web.setBackgroundColor(0xff0c0e12);
    setContentView(web);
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
            } else {
              boolean image = false;
              for (String type : p.getAcceptTypes()) image |= type.startsWith(
                "image/"
              );
              Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT)
                .addCategory(Intent.CATEGORY_OPENABLE)
                .setType(image ? "image/*" : "*/*")
                .putExtra(
                  Intent.EXTRA_ALLOW_MULTIPLE,
                  image && p.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE
                );
              if (!image) i.putExtra(
                Intent.EXTRA_MIME_TYPES,
                new String[] { "application/octet-stream", "application/json" }
              );
              startActivityForResult(i, 2);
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
    web.evaluateJavascript("window.closeVaultSheet?.()", result -> {
      if (!"true".equals(result)) moveTaskToBack(true);
    });
  }

  protected void onDestroy() {
    exportRun++;
    io.execute(this::discardExport);
    io.shutdown();
    if (channel != null) channel.close();
    if (web != null) web.destroy();
    capture.delete();
    super.onDestroy();
  }
}
