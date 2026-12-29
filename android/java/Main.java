package app.holovault.personal;

import android.app.*;
import android.app.job.*;
import android.content.*;
import android.hardware.biometrics.*;
import android.net.Uri;
import android.os.*;
import android.provider.MediaStore;
import android.view.*;
import android.webkit.*;
import android.widget.Toast;
import java.io.*;
import java.util.*;
import org.json.*;

public class Main extends Activity {

  static final String ROOT = "https://appassets.androidplatform.net";
  WebView web;
  WebMessagePort channel;
  ValueCallback<Uri[]> picker;
  String backup;
  File capture;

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
              boolean multiple =
                p.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE;
              Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT)
                .addCategory(Intent.CATEGORY_OPENABLE)
                .setType(multiple ? "image/*" : "application/json")
                .putExtra(Intent.EXTRA_ALLOW_MULTIPLE, multiple);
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
      if (msg.startsWith("backup:")) {
        backup = msg.substring(7);
        startActivityForResult(
          new Intent(Intent.ACTION_CREATE_DOCUMENT)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .setType("application/json")
            .putExtra(Intent.EXTRA_TITLE, "HoloVault.backup.json"),
          3
        );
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
        JSONArray a = new JSONArray(msg.substring(6));
        prefs().edit().putString("watch", a.toString()).apply();
      }
    } catch (Exception ex) {
      toast("Operation failed");
    }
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
      String payload = backup;
      backup = null;
      if (result == RESULT_OK && data != null && payload != null) {
        Uri uri = data.getData();
        new Thread(() -> {
          try (
            OutputStream out = getContentResolver().openOutputStream(uri, "wt")
          ) {
            out.write(payload.getBytes("UTF-8"));
            out.flush();
            runOnUiThread(() -> toast("Backup exported"));
          } catch (Exception e) {
            runOnUiThread(() -> toast("Export failed"));
          }
        }).start();
      }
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
    if (channel != null) channel.close();
    if (web != null) web.destroy();
    capture.delete();
    super.onDestroy();
  }
}
