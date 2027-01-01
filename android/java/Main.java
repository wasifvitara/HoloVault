package app.holovault.personal;

import android.app.*;
import android.app.job.*;
import android.content.*;
import android.database.Cursor;
import android.graphics.Bitmap;
import android.hardware.biometrics.*;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.Uri;
import android.os.*;
import android.provider.DocumentsContract;
import android.provider.MediaStore;
import android.provider.OpenableColumns;
import android.system.ErrnoException;
import android.system.OsConstants;
import android.util.Base64;
import android.view.*;
import android.webkit.*;
import android.widget.Toast;
import java.io.*;
import java.math.BigInteger;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.*;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicInteger;
import org.json.*;

public class Main extends Activity {

  static final String ROOT = "https://appassets.androidplatform.net";
  WebView web;
  // The port to the current page. A callback from any other port is ignored.
  WebMessagePort channel;
  // The current page load already has its channel.
  private boolean connected;
  ValueCallback<Uri[]> picker;
  File capture;

  private static final int MAX_WATCH = 600000;

  // Base64 characters in one chunk, and in a whole export message.
  private static final int MAX_CHUNK = 1500000;
  private static final int MAX_EXPORT = MAX_CHUNK + 100;
  // JS waits for each acknowledgement, so more than one is already unusual.
  private static final int MAX_QUEUED = 4;
  private static final long MAX_TOTAL = 16L << 30;
  // Header and authentication tag: the smallest file the format allows.
  private static final int MIN_TOTAL = 56;
  private static final int FIRST_DIALOG = 1000;

  private static class Export {

    final String id;
    // The file name JS asked for. The owner may have saved under another.
    final String name;
    // The save dialog's request code while it is open, otherwise 0. UI thread.
    int dialog;
    // The end command has arrived, so only an abort may follow. UI thread.
    boolean ending;
    // Failed: nothing more is accepted, though the clean-up may be pending.
    volatile boolean failed;
    final AtomicInteger queued = new AtomicInteger();

    // The rest is touched only on the io thread. uri is set once the document
    // has been found empty, wrote just before the first byte goes in.
    final MessageDigest hash = sha256();
    Uri uri;
    OutputStream out;
    boolean wrote, discarded, left;
    // The document's own name, once looked up.
    String label;
    long next, bytes;

    Export(String id, String name) {
      this.id = id;
      this.name = name;
    }
  }

  private final ExecutorService io = Executors.newSingleThreadExecutor();
  // The current export. Changed only on the UI thread, so work queued for an
  // earlier one can neither answer a later one nor touch its file.
  private volatile Export export;
  // An export in this process is still writing or cleaning up, perhaps for an
  // activity that is already gone, so its record is not yet a leftover.
  private static volatile boolean writing;
  private int dialogs;

  private final Set<String> hosts = new HashSet<>(
    Arrays.asList("api.tcgdex.net", "assets.tcgdex.net", "api.frankfurter.dev")
  );
  // Assumed until Android says otherwise, so a failed check blocks nothing.
  private boolean online = true;
  private boolean listening;
  private final ConnectivityManager.NetworkCallback network =
    new ConnectivityManager.NetworkCallback() {
      public void onAvailable(Network n) {
        setOnline(true);
      }

      public void onLost(Network n) {
        setOnline(false);
      }
    };

  private static final int MAX_SECURITY = 200;
  private static final List<Integer> LOCKS = Arrays.asList(0, 60, 300, -1);
  private static final int LOCK_DEFAULT = 60;
  private static final long SCRATCH_MS = 30000;

  // Opaque and above the WebView whenever the vault is locked.
  private View cover;
  private boolean locked;
  // The unlock attempt in progress. Callbacks from any other are ignored.
  private CancellationSignal prompt;
  // When the activity was last stopped, or -1 if it has not been.
  private long stoppedAt = -1;
  // A camera capture is in progress and its file must be kept.
  private boolean shooting;
  private long shotAt = -SCRATCH_MS;
  private AlertDialog question;
  // Whether the activity is on screen, and how often the page has had to be
  // started again lately.
  private boolean started;
  // Cleared behind a system dialog, though the activity is still on screen.
  private boolean resumed;
  // The app in use, as Android sees it. Recents and split screen take this
  // away and leave the activity resumed. Only Android's own callback changes
  // it: a pause just to deliver a result keeps it and reports nothing.
  private boolean top;
  private int gone;
  private long goneSince;
  private static final int GONE_LIMIT = 3;
  private static final long GONE_WINDOW = 120000;
  // Why the app closed itself. Stored, so a number keeps its meaning.
  private static final int CLOSED_PAGE = 1;
  private static final int CLOSED_CAMERA = 2;

  private static final String CAMERA = "android.permission.CAMERA";
  // Request codes for the camera permission, a fresh one each time, so a late
  // answer is never taken for a newer request's. 4 is the notification one.
  private static final int FIRST_ASK = 100;
  // How long a page told to stop may keep the camera.
  private static final long CAMERA_GRACE = 3000;
  // How long each further step may take to get the camera back.
  private static final long CAMERA_STEP = 2000;
  // How long the page opened after that may take to load.
  private static final long LOAD_LIMIT = 15000;
  private static final long HAPTIC_GAP = 250;
  // Stops the preview even if the page's own function is missing or fails.
  private static final String STOP_CAMERA =
    "(() => {" +
    "try { window.stopVaultCamera?.() } catch (e) {}" +
    "for (const v of document.querySelectorAll('video'))" +
    " v.srcObject?.getTracks?.().forEach(t => t.stop());" +
    "return true })()";
  // The code of the camera permission request in progress, or 0. It is for
  // either the scanner or a photo, whose callback is then in picker.
  private int asked;
  private int asks;
  private PermissionRequest scanner;
  private boolean photo;
  // Android's answer, kept until the app is in use again: it always arrives
  // just before that. Null while there is none.
  private Boolean answer;

  private final Handler main = new Handler(Looper.getMainLooper());
  private boolean watching;
  // When a page told to stop must have let go, or 0. Coming back to the app
  // does not clear it: only letting go does.
  private long due;
  private long checkAt;
  private final Runnable cameraCheck = this::checkCamera;
  // How far taking the camera back has gone. No page is opened meanwhile: it
  // would share the stuck renderer and keep it, and the camera, alive.
  private static final int NOT_ENDING = 0;
  // The renderer has been told to end, and its page is waiting for that.
  private static final int RENDERER_ENDING = 1;
  // It did not say it had, so the page has been closed without it.
  private static final int PAGE_CLOSED = 2;
  private int ending = NOT_ENDING;
  // The next page follows one that was ended, and has yet to prove it loads.
  private boolean unproven;
  private long loadAt;
  private final Runnable loadCheck = this::checkLoad;
  private final AppOpsManager.OnOpActiveChangedListener record = (
    op,
    uid,
    name,
    on
  ) -> cameraUse(on);
  // Tells the current activity from one that was destroyed before it.
  private static int instances;
  private final int instance = ++instances;
  private long hapticAt = -HAPTIC_GAP;

  void toast(String s) {
    Toast.makeText(this, s, Toast.LENGTH_LONG).show();
  }

  protected void onCreate(Bundle b) {
    super.onCreate(b);
    capture = new File(getCacheDir(), "capture.jpg");
    capture.delete();
    if (Build.VERSION.SDK_INT >= 33) setRecentsScreenshotEnabled(false);
    allowScreenshots(security().getBoolean("screenshots", false));
    allowCloud();
    try {
      getSystemService(ConnectivityManager.class).registerDefaultNetworkCallback(
        network,
        new Handler(Looper.getMainLooper())
      );
      listening = true;
    } catch (RuntimeException e) {}
    // After registering, so no change falls between the two. The callback
    // says nothing when the app starts without a connection.
    checkOnline();
    cover = new View(this);
    cover.setBackgroundColor(0xff0c0e12);
    cover.setContentDescription("HoloVault is locked. Tap to unlock.");
    // The system prompt sits above this, so a tap only lands here when no
    // prompt is showing.
    cover.setOnClickListener(v -> {
      if (locked) unlock();
    });
    setContentView(cover);
    locked = secure();
    if (!locked) reveal();
  }

  // Decided before the first frame is drawn, so the vault never flashes up.
  protected void onStart() {
    super.onStart();
    started = true;
    allowScreenshots(security().getBoolean("screenshots", false));
    long since = stoppedAt;
    stoppedAt = -1;
    int limit = lockAfter();
    // The setting applies to every absence, including time in the camera or
    // a picker the app opened, so no screen can be used to hold the vault
    // open. A result that arrives while locked is delivered behind the cover.
    if (
      since >= 0 &&
      limit >= 0 &&
      !locked &&
      secure() &&
      SystemClock.elapsedRealtime() - since >= limit * 1000L
    ) lock();
    // The page was lost while the app was out of sight.
    if (!locked && web == null) reveal();
    if (unproven && web != null) expectLoad();
  }

  // Prompting waits for this: with another activity still on top, such as the
  // permission dialog, Android would cancel the prompt straight away.
  protected void onResume() {
    super.onResume();
    resumed = true;
    checkOnline();
    // Before unlocking, which tells the page itself.
    if (top) inUse();
    if (locked && prompt == null) unlock();
  }

  protected void onPause() {
    boolean was = resumed && top;
    resumed = false;
    if (was) pauseCamera();
    super.onPause();
  }

  // Recents shows the app's live picture without pausing it: this is the only
  // word of it. Normally comes just after onResume and just before onPause.
  public void onTopResumedActivityChanged(boolean now) {
    super.onTopResumedActivityChanged(now);
    boolean was = resumed && top;
    top = now;
    if (was && !now) pauseCamera();
    else if (!was && now && resumed) inUse();
  }

  // Resumed and on top, whichever came last.
  private void inUse() {
    resumeCamera();
    explainClosing();
    if (answer != null) cameraAnswered(answer);
  }

  protected void onStop() {
    started = false;
    releaseCamera();
    long now = SystemClock.elapsedRealtime();
    // Every stop counts. The permission dialog is translucent and only pauses
    // this activity, so it never reaches here by itself.
    stoppedAt = now;
    // The WebView reads a new photo lazily, just after the result arrives.
    if (!shooting && now - shotAt > SCRATCH_MS) capture.delete();
    super.onStop();
  }

  private boolean secure() {
    return getSystemService(KeyguardManager.class).isDeviceSecure();
  }

  private void lock() {
    locked = true;
    releaseCamera();
    cover.setVisibility(View.VISIBLE);
    // Also keeps screen readers and the keyboard away from the content.
    if (web != null) web.setVisibility(View.INVISIBLE);
  }

  private boolean cameraAllowed() {
    return checkSelfPermission(CAMERA) == 0;
  }

  private boolean showing() {
    return (
      web != null &&
      ending == NOT_ENDING &&
      started &&
      !locked &&
      !isFinishing() &&
      !isDestroyed()
    );
  }

  // Whether the page may have the camera at this moment.
  private boolean active() {
    return resumed && top && showing();
  }

  private void askScanner(WebView v, PermissionRequest request) {
    Uri origin = request.getOrigin();
    String[] wanted = request.getResources();
    if (
      v != web ||
      !active() ||
      // Without the watch, nothing could make sure the camera is let go.
      !watching ||
      asked != 0 ||
      origin == null ||
      !Uri.parse(ROOT).getScheme().equals(origin.getScheme()) ||
      !Uri.parse(ROOT).getAuthority().equals(origin.getAuthority()) ||
      wanted == null ||
      wanted.length != 1 ||
      !PermissionRequest.RESOURCE_VIDEO_CAPTURE.equals(wanted[0])
    ) request.deny();
    else if (cameraAllowed()) grant(request);
    else {
      scanner = request;
      askCamera();
    }
  }

  private void grant(PermissionRequest request) {
    request.grant(new String[] { PermissionRequest.RESOURCE_VIDEO_CAPTURE });
  }

  // After a permanent denial Android answers by itself, without a dialog.
  // shouldShowRequestPermissionRationale cannot tell that case from never
  // having asked, so it is not used.
  private void askCamera() {
    // Set first: Android can answer before requestPermissions returns.
    asked = FIRST_ASK + (asks++ % 10000);
    requestPermissions(new String[] { CAMERA }, asked);
  }

  // decided is false if the question was interrupted, not answered.
  private void cameraAnswered(boolean decided) {
    if (!resumed || !top) {
      answer = decided;
      return;
    }
    answer = null;
    PermissionRequest request = scanner;
    boolean forPhoto = photo;
    asked = 0;
    scanner = null;
    photo = false;
    boolean allowed = active() && cameraAllowed();
    if (request != null) {
      if (allowed) grant(request);
      else request.deny();
    } else if (forPhoto) {
      if (allowed) try {
        takePhoto();
        return;
      } catch (Exception e) {
        toast("Unable to open camera or picker");
      }
      else if (decided && showing()) toast(
        "Camera access is off. Allow it in Android settings."
      );
      answerPicker();
    }
  }

  // Refuses whatever is waiting for the permission. The dialog may stay open,
  // but its answer no longer belongs to anything.
  private void dropAsk() {
    PermissionRequest request = scanner;
    boolean forPhoto = photo;
    asked = 0;
    answer = null;
    scanner = null;
    photo = false;
    if (request != null) request.deny();
    if (forPhoto) answerPicker();
  }

  private void answerPicker() {
    ValueCallback<Uri[]> cb = picker;
    picker = null;
    if (cb != null) cb.onReceiveValue(null);
  }

  // The app has gone out of sight or been locked.
  private void releaseCamera() {
    dropAsk();
    if (question != null) question.cancel();
    stopCamera();
  }

  // The app is no longer the one in use, though it may still be in view.
  private void pauseCamera() {
    // Our own permission dialog leads here too. The page is still
    // waiting for the answer, and being told to stop would make it give up.
    // Without the permission no camera is running.
    if (asked != 0 && !cameraOn()) return;
    stopCamera();
  }

  // Tells the page it may start the camera again, if it had to stop it.
  private void resumeCamera() {
    if (!active()) return;
    // Whatever is due stays due, for when the app is next left.
    main.removeCallbacks(cameraCheck);
    // A page whose request is about to be answered was never told to stop,
    // and one that is still loading has nothing to resume.
    if (asked == 0 && connected) web.evaluateJavascript(
      "window.resumeVaultCamera?.()",
      null
    );
  }

  // Asks the page to let go of the camera, then checks that it is off.
  private void stopCamera() {
    if (web != null) web.evaluateJavascript(STOP_CAMERA, null);
    if (cameraOn()) expectRelease();
    else forgive();
  }

  // Android's own record of this app using a camera. Nothing the page says
  // changes it, and no other app's camera counts.
  private boolean cameraOn() {
    return getSystemService(AppOpsManager.class).isOpActive(
      AppOpsManager.OPSTR_CAMERA,
      android.os.Process.myUid(),
      getPackageName()
    );
  }

  // The record changed. The end of one use may be reported when the next has
  // already begun, so it settles what was due even if the camera is on again.
  private void cameraUse(boolean on) {
    if (isDestroyed()) return;
    if (!on) {
      forgive();
      settle();
    }
    if (cameraOn() && !active()) expectRelease();
  }

  // The page has let go, so nothing is due. A page already being closed is
  // past that: its steps run to the end.
  private void forgive() {
    if (ending != NOT_ENDING) return;
    due = 0;
    main.removeCallbacks(cameraCheck);
  }

  // The app is not in use and the camera is on.
  private void expectRelease() {
    // An open question suspends the page's scripts.
    if (question != null) question.cancel();
    if (ending != NOT_ENDING) return;
    long now = SystemClock.elapsedRealtime();
    if (due == 0) due = now + CAMERA_GRACE;
    checkIn(Math.max(0, due - now));
  }

  private void checkIn(long wait) {
    main.removeCallbacks(cameraCheck);
    checkAt = SystemClock.elapsedRealtime() + wait;
    main.postDelayed(cameraCheck, wait);
  }

  // Takes the camera back one step at a time. Only Android's own word that it
  // is free counts, never that a step should have worked.
  private void checkCamera() {
    // The phone slept through the wait, so news of the camera being let go may
    // still be on its way.
    if (SystemClock.elapsedRealtime() - checkAt > CAMERA_GRACE) {
      checkIn(CAMERA_STEP);
      return;
    }
    if (ending == NOT_ENDING) {
      if (!cameraOn()) forgive();
      if (due == 0 || web == null || active()) return;
      ending = RENDERER_ENDING;
      checkIn(CAMERA_STEP);
      // Its end arrives in onRenderProcessGone. Closing the page first would
      // lose that, and with it any way to know the renderer is really gone.
      if (!endRenderer() && web != null) closePage();
    } else if (ending == RENDERER_ENDING && web != null) closePage();
    else if (cameraOn()) quit(CLOSED_CAMERA);
    else ended();
  }

  // False if there is no separate renderer, or none that can be ended.
  private boolean endRenderer() {
    WebViewRenderProcess renderer = web.getWebViewRenderProcess();
    return renderer != null && renderer.terminate();
  }

  // Android ends a renderer no page uses. Nothing reports that here, so the
  // whole step is waited out even if the camera is free sooner.
  private void closePage() {
    ending = PAGE_CLOSED;
    checkIn(CAMERA_STEP);
    pageGone();
  }

  // The renderer is known to be gone and the camera to be free.
  private void settle() {
    if (ending == RENDERER_ENDING && web == null && !cameraOn()) ended();
  }

  private void ended() {
    ending = NOT_ENDING;
    forgive();
    unproven = true;
    if (started && !locked && !isFinishing()) reveal();
  }

  private void expectLoad() {
    main.removeCallbacks(loadCheck);
    loadAt = SystemClock.elapsedRealtime() + LOAD_LIMIT;
    main.postDelayed(loadCheck, LOAD_LIMIT);
  }

  // A page that cannot load, perhaps because the old renderer lives on, would
  // leave the owner with an empty screen.
  private void checkLoad() {
    // Out of sight it can wait: onStart begins again.
    if (web == null || !unproven || !started) return;
    if (SystemClock.elapsedRealtime() - loadAt > CAMERA_GRACE) expectLoad();
    else quit(CLOSED_PAGE);
  }

  // The last resort. Finishing leaves the process running, and the camera
  // with it; ending the process takes both away.
  private void quit(int reason) {
    closing(reason);
    finish();
    android.os.Process.killProcess(android.os.Process.myPid());
  }

  // Android drops a message from an app that is not in use, so then the reason
  // is kept for the next time it is opened. It waits for the disk: the process
  // may end on the next line.
  private void closing(int reason) {
    if (started && resumed && top && !locked) toast(whyClosed(reason));
    else closings().edit().putInt("reason", reason).commit();
  }

  // Once, and only to an owner who is looking at the open vault.
  private void explainClosing() {
    if (!active()) return;
    int reason = closings().getInt("reason", 0);
    if (reason == 0) return;
    closings().edit().remove("reason").apply();
    toast(whyClosed(reason));
  }

  private static String whyClosed(int reason) {
    return reason == CLOSED_CAMERA
      ? "HoloVault closed to switch the camera off. Your collection is safe."
      : "HoloVault closed because its page kept stopping. Your collection is safe.";
  }

  private SharedPreferences closings() {
    return getSharedPreferences("closings", MODE_PRIVATE);
  }

  private void watchCamera() {
    if (watching) return;
    try {
      getSystemService(AppOpsManager.class).startWatchingActive(
        new String[] { AppOpsManager.OPSTR_CAMERA },
        getMainExecutor(),
        record
      );
      watching = true;
    } catch (RuntimeException e) {}
  }

  private void unwatchCamera() {
    if (!watching) return;
    getSystemService(AppOpsManager.class).stopWatchingActive(record);
    watching = false;
  }

  private void reveal() {
    locked = false;
    // The cover stays until ended() comes back here.
    if (ending != NOT_ENDING) return;
    if (web == null) openVault();
    web.setVisibility(View.VISIBLE);
    cover.setVisibility(View.GONE);
    resumeCamera();
    explainClosing();
  }

  // Used for the first unlock and every relock.
  private void unlock() {
    if (!secure()) {
      // The screen lock was removed while locked, which Android only allows
      // after the owner has proved who they are. Nothing can authenticate
      // now, and a fresh start would open without asking, so open as it is:
      // an edit that was in progress is still there.
      reveal();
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
    watchCamera();
    WebView page = new WebView(this);
    web = page;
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
    // The scanner starts its preview after the permission answer, which can
    // outlast the tap that opened it. Safe here: the camera preview is the
    // only media the bundled pages play, and no remote page is ever loaded.
    s.setMediaPlaybackRequiresUserGesture(false);
    web.setWebViewClient(
      new WebViewClient() {
        public boolean shouldOverrideUrlLoading(
          WebView v,
          WebResourceRequest req
        ) {
          Uri u = req.getUrl();
          // The page starts itself again after a restore.
          if (
            req.isForMainFrame() &&
            (ROOT + "/index.html").equals(u.toString())
          ) return false;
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
            hosts.contains(u.getHost())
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

        public void onPageStarted(WebView v, String url, Bitmap icon) {
          connected = false;
          dropAsk();
        }

        // The page runs in a process of its own. Android can take that
        // process back for memory, or it can fail, while this activity
        // lives on. Unhandled, either one closes the whole app.
        public boolean onRenderProcessGone(
          WebView v,
          RenderProcessGoneDetail detail
        ) {
          if (v == web) pageGone();
          return true;
        }

        public void onPageFinished(WebView v, String url) {
          // Can be called more than once for one load.
          if (connected || !url.equals(ROOT + "/index.html")) return;
          connected = true;
          unproven = false;
          main.removeCallbacks(loadCheck);
          closeChannel();
          // A reloaded page knows nothing of an export it had started.
          cancelExport();
          setOnline(online);
          WebMessagePort[] ports = v.createWebMessageChannel();
          WebMessagePort mine = ports[0];
          channel = mine;
          mine.setWebMessageCallback(
            new WebMessagePort.WebMessageCallback() {
              public void onMessage(WebMessagePort p, WebMessage m) {
                if (mine == channel) handle(m.getData());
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
        public void onPermissionRequest(PermissionRequest request) {
          askScanner(page, request);
        }

        public void onPermissionRequestCanceled(PermissionRequest request) {
          // Withdrawn by the page, so there is nothing left to answer.
          if (request != scanner) return;
          scanner = null;
          asked = 0;
          answer = null;
        }

        // The stock dialog is a separate window: it would ignore the
        // screenshot setting and stay on top of the lock cover.
        // The UI only ever asks yes-or-no questions. Any other script dialog
        // would open as a stock window outside the lock cover and the
        // screenshot setting, so it is refused.
        public boolean onJsAlert(
          WebView v,
          String url,
          String message,
          JsResult result
        ) {
          result.cancel();
          return true;
        }

        public boolean onJsPrompt(
          WebView v,
          String url,
          String message,
          String value,
          JsPromptResult result
        ) {
          result.cancel();
          return true;
        }

        public boolean onJsBeforeUnload(
          WebView v,
          String url,
          String message,
          JsResult result
        ) {
          result.confirm();
          return true;
        }

        public boolean onJsConfirm(
          WebView v,
          String url,
          String message,
          JsResult result
        ) {
          if (!active()) {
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
          if (
            p.isCaptureEnabled() &&
            (page != web || !active() || asked != 0)
          ) {
            cb.onReceiveValue(null);
            return true;
          }
          // Only one picker at a time, so this replaces a photo still waiting
          // for the permission too.
          if (photo) dropAsk();
          answerPicker();
          picker = cb;
          try {
            if (p.isCaptureEnabled()) {
              // Having declared the camera permission, the app may not open
              // even Android's own camera app until it is granted.
              if (cameraAllowed()) takePhoto();
              else {
                photo = true;
                askCamera();
              }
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
            }
          } catch (Exception ex) {
            toast("Unable to open camera or picker");
            answerPicker();
          }
          return true;
        }
      }
    );
    web.loadUrl(ROOT + "/index.html");
    if (unproven) expectLoad();
    reportUnfinished();
  }

  private void takePhoto() throws IOException {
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
  }

  // Nothing of the old page can be used again, and nothing it was waiting
  // for can be delivered. The collection itself is on disk and unaffected.
  private void pageGone() {
    WebView old = web;
    web = null;
    connected = false;
    // Its file request went with it, so there is nobody to answer.
    photo = false;
    picker = null;
    // Its renderer went by itself. The camera must still be seen to go.
    if (ending == NOT_ENDING) {
      if (cameraOn()) {
        ending = RENDERER_ENDING;
        checkIn(CAMERA_STEP);
      } else forgive();
    }
    closeChannel();
    cancelExport();
    if (question != null) question.cancel();
    ViewParent parent = old.getParent();
    if (parent instanceof ViewGroup) ((ViewGroup) parent).removeView(old);
    old.destroy();
    long now = SystemClock.elapsedRealtime();
    if (gone == 0 || now - goneSince > GONE_WINDOW) {
      gone = 0;
      goneSince = now;
    }
    if (++gone > GONE_LIMIT) {
      // Starting again is not helping, so stop instead of looping.
      closing(CLOSED_PAGE);
      finish();
      return;
    }
    // Out of sight, the memory has only just been taken back: wait until the
    // owner returns. Locked, the page opens after the next unlock.
    if (ending != NOT_ENDING) settle();
    else if (started && !locked) reveal();
  }

  // The page this belonged to has gone, or another has just loaded.
  private void closeChannel() {
    dropAsk();
    WebMessagePort old = channel;
    channel = null;
    if (old != null) try {
      old.close();
    } catch (IllegalStateException e) {}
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
      if (msg.equals("haptic")) {
        // A confirmation the owner can feel, for a capture made while they
        // are looking at the card. Follows Android's own touch feedback
        // setting and needs no permission.
        long now = SystemClock.elapsedRealtime();
        if (!showing() || now - hapticAt < HAPTIC_GAP) return;
        hapticAt = now;
        web.performHapticFeedback(HapticFeedbackConstants.CONFIRM);
        return;
      }
      if (msg.equals("disable")) {
        getSystemService(JobScheduler.class).cancel(17);
        prefs().edit().putBoolean("enabled", false).apply();
        toast("Background alerts off");
        return;
      }
      if (msg.startsWith("watch:")) {
        prefs().edit().putString("watch", watchList(msg.substring(6))).apply();
      }
    } catch (Exception ex) {
      toast("Operation failed");
    }
  }

  // An unusable list is replaced by an empty one: keeping the old list would
  // leave the background check watching a vault that is gone.
  private static String watchList(String json) {
    if (json.length() <= MAX_WATCH) try {
      JSONTokener in = new JSONTokener(json);
      Object o = in.nextValue();
      if (o instanceof JSONArray && in.nextClean() == 0) {
        // One rule that cannot be watched must not silence the others: keep
        // the usable ones.
        JSONArray list = (JSONArray) o,
          kept = new JSONArray();
        for (int j = 0; j < list.length(); j++) if (
          watchable(list.opt(j))
        ) kept.put(list.opt(j));
        return kept.toString();
      }
    } catch (JSONException | StackOverflowError e) {}
    return "[]";
  }

  private static boolean watchable(Object entry) {
    if (!(entry instanceof JSONObject)) return false;
    JSONObject w = (JSONObject) entry;
    Object id = w.opt("id");
    return (
      id instanceof String &&
      ((String) id).matches("[A-Za-z0-9._-]{2,64}") &&
      amount(w.opt("target")) &&
      amount(w.opt("base"))
    );
  }

  private static boolean amount(Object v) {
    if (!(v instanceof Number)) return false;
    double d = ((Number) v).doubleValue();
    return Double.isFinite(d) && d >= 0;
  }

  // Protocol: see src/native.js. Answers every well-formed request with the
  // state in force, under the request's own id.
  private void handleSecurity(String msg) {
    boolean set = msg.startsWith("security:set:");
    if (!set && !msg.startsWith("security:get:")) return;
    if (set ? !msg.startsWith(":", 29) : msg.length() != 29) return;
    String id = msg.substring(13, 29);
    if (!id.matches("[0-9a-f]{16}")) return;
    // Out of sight nobody can have asked for a change. The answer says so.
    if (set && showing()) setSecurity(msg.substring(30));
    if (channel == null) return;
    channel.postMessage(
      new WebMessage(
        "security:state:" +
          id +
          ":{\"lock\":" +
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
      Iterator<String> keys = ((JSONObject) o).keys();
      if (!keys.hasNext()) return;
      while (keys.hasNext()) {
        String key = keys.next();
        if (!key.equals("lock") && !key.equals("screenshots")) return;
      }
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
    if (msg.length() < 39) return;
    String id = msg.substring(7, 39);
    Export s = export;
    if (s == null || !s.id.equals(id)) {
      if (
        msg.length() <= MAX_EXPORT &&
        msg.startsWith(":begin:", 39) &&
        id.matches("[0-9a-f]{32}")
      ) beginExport(id, msg.substring(46));
      return;
    }
    if (msg.startsWith(":abort", 39) && msg.length() == 45) {
      cancelExport();
      return;
    }
    if (s.failed) return;
    boolean chunk = msg.startsWith(":chunk:", 39);
    boolean end = msg.startsWith(":end:", 39);
    // The number runs from `from` to `split`. Nothing is cut out of the
    // message until both are known to be inside it.
    int from = chunk ? 46 : 44;
    int split = chunk ? msg.indexOf(':', from) : msg.length();
    if (msg.length() > MAX_EXPORT) refuse(s, "size");
    else if (
      s.ending ||
      s.dialog != 0 ||
      !(chunk || end) ||
      split <= from ||
      split - from > 15 ||
      !msg.substring(from, split).matches("[0-9]+")
    ) refuse(s, "bad");
    else if (chunk && s.queued.incrementAndGet() > MAX_QUEUED) refuse(
      s,
      "queue"
    );
    else {
      s.ending = end;
      long n = Long.parseLong(msg.substring(from, split));
      io.execute(() -> exportStep(s, n, chunk ? msg.substring(split + 1) : null)
      );
    }
  }

  // UI thread. Nothing queued behind the faulty message will run.
  private void refuse(Export s, String reason) {
    s.failed = true;
    io.execute(() -> failExport(s, reason));
  }

  private boolean live(Export s) {
    return s == export && !s.failed;
  }

  private void beginExport(String id, String name) {
    if (export != null) {
      send(id, "error:busy");
      return;
    }
    if (!name.matches("HoloVault-[0-9]{4}-[0-9]{2}-[0-9]{2}\\.hvault")) {
      send(id, "error:name");
      return;
    }
    // A fresh request code each time, so the result of a dialog that belongs
    // to an earlier export can be told apart.
    int request = FIRST_DIALOG + (dialogs++ % 10000);
    try {
      startActivityForResult(
        new Intent(Intent.ACTION_CREATE_DOCUMENT)
          .addCategory(Intent.CATEGORY_OPENABLE)
          .setType("application/octet-stream")
          .putExtra(Intent.EXTRA_TITLE, name),
        request
      );
    } catch (RuntimeException e) {
      send(id, "error:open");
      return;
    }
    Export s = new Export(id, name);
    s.dialog = request;
    export = s;
  }

  private void exportChosen(int request, Uri uri) {
    Export s = export;
    if (s == null || s.dialog != request) {
      // Chosen after the export was given up. The document may be an existing
      // backup, so it is not even looked at.
      if (uri != null) toast(
        "Backup was cancelled. An empty file may remain where you chose to save it."
      );
      return;
    }
    s.dialog = 0;
    if (s.failed) return;
    if (uri == null) {
      export = null;
      send(s.id, "cancelled");
    } else if (
      !"content".equals(uri.getScheme()) ||
      Photo.URI.getAuthority().equals(uri.getAuthority())
    ) refuse(s, "open");
    else io.execute(() -> openExport(s, uri));
  }

  private void openExport(Export s, Uri uri) {
    if (!live(s)) return;
    try {
      // The owner may have chosen to overwrite an existing backup.
      try (InputStream in = getContentResolver().openInputStream(uri)) {
        if (in == null) throw new IOException("No stream");
        if (in.read() != -1) {
          failExport(s, "exists");
          return;
        }
      }
      if (!live(s)) return;
      s.uri = uri;
      OutputStream out = getContentResolver().openOutputStream(uri, "w");
      if (out == null) throw new IOException("No stream");
      if (!live(s)) {
        out.close();
        return;
      }
      s.out = new BufferedOutputStream(out);
      reply(s, "ready");
    } catch (Exception e) {
      failExport(s, "open");
    }
  }

  // data is null for the end command.
  private void exportStep(Export s, long number, String data) {
    try {
      // Belongs to an export that has since failed or been cancelled.
      if (!live(s)) return;
      if (s.out == null) failExport(s, "bad");
      else if (data != null) writeChunk(s, number, data);
      else finishExport(s, number);
    } catch (Exception e) {
      failExport(s, outOfSpace(e) ? "space" : "io");
    } finally {
      if (data != null) s.queued.decrementAndGet();
    }
  }

  private void writeChunk(Export s, long n, String text) throws IOException {
    if (n != s.next) {
      failExport(s, "sequence");
      return;
    }
    int length = text.length();
    if (length > MAX_CHUNK) {
      failExport(s, "size");
      return;
    }
    byte[] data = null;
    try {
      data = Base64.decode(text, Base64.NO_WRAP);
    } catch (IllegalArgumentException e) {}
    // Android's decoder silently skips characters outside the alphabet, so
    // the decoded length has to be checked as well.
    int padding = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0;
    if (
      data == null ||
      data.length == 0 ||
      length % 4 != 0 ||
      data.length != (length / 4) * 3 - padding
    ) {
      failExport(s, "data");
      return;
    }
    if (s.bytes + data.length > MAX_TOTAL) {
      failExport(s, "size");
      return;
    }
    if (!s.wrote) {
      writing = true;
      remember(s);
      s.wrote = true;
    }
    s.out.write(data);
    s.hash.update(data);
    s.bytes += data.length;
    s.next++;
    reply(s, "ack:" + n);
  }

  private void finishExport(Export s, long expected) throws IOException {
    if (s.bytes != expected || expected < MIN_TOTAL) {
      failExport(s, "size");
      return;
    }
    s.out.close();
    byte[] written = s.hash.digest();
    MessageDigest saved = sha256();
    long length = 0;
    try (InputStream in = getContentResolver().openInputStream(s.uri)) {
      if (in == null) throw new IOException("No stream");
      byte[] buffer = new byte[65536];
      for (int n; length <= expected && (n = in.read(buffer)) != -1; ) {
        // Cancelled: the clean-up is already queued behind this.
        if (!live(s)) return;
        saved.update(buffer, 0, n);
        length += n;
      }
    }
    if (length != expected || !Arrays.equals(written, saved.digest())) {
      failExport(s, "verify");
      return;
    }
    // Before anyone is told: a complete backup must never be called unfinished.
    forget();
    writing = false;
    String hex = String.format(
      Locale.ROOT,
      "%064x",
      new BigInteger(1, written)
    );
    runOnUiThread(() -> {
      // Cancelled while the last bytes were being checked: the clean-up that
      // the cancel queued deletes the file.
      if (!live(s)) return;
      export = null;
      send(s.id, "done:" + expected + ":" + hex);
    });
  }

  private void failExport(Export s, String reason) {
    s.failed = true;
    boolean left = discardExport(s);
    runOnUiThread(() -> {
      // Otherwise it was cancelled meanwhile, and the abort is answered.
      if (s != export) return;
      export = null;
      closeDialog(s);
      send(s.id, "error:" + reason + (left ? ":left" : ""));
    });
  }

  // UI thread.
  private void cancelExport() {
    Export s = export;
    if (s == null) return;
    export = null;
    closeDialog(s);
    io.execute(() -> {
      boolean left = discardExport(s);
      runOnUiThread(() -> send(s.id, left ? "aborted:left" : "aborted"));
    });
  }

  private void closeDialog(Export s) {
    if (s.dialog != 0) finishActivity(s.dialog);
    s.dialog = 0;
  }

  // Deletes only what this export wrote into a document it found empty.
  // Returns true if a file it created may still be there.
  private boolean discardExport(Export s) {
    if (s.discarded) return s.left;
    s.discarded = true;
    if (s.out != null) try {
      s.out.close();
    } catch (Exception e) {}
    s.left = s.uri != null && !(s.wrote && delete(s.uri));
    if (s.wrote) {
      // Recorded again on failure: a cancel can follow the final check, which
      // has already cleared the record.
      if (s.left) remember(s);
      else forget();
      writing = false;
    }
    return s.left;
  }

  private SharedPreferences exports() {
    return getSharedPreferences("exports", MODE_PRIVATE);
  }

  // The io thread waits for the disk in both: the process may die at any time.
  private void remember(Export s) {
    if (s.label == null) s.label = displayName(s);
    exports().edit().putString("unfinished", s.label).commit();
  }

  private void forget() {
    exports().edit().remove("unfinished").commit();
  }

  private String displayName(Export s) {
    try (
      Cursor c = getContentResolver().query(
        s.uri,
        new String[] { OpenableColumns.DISPLAY_NAME },
        null,
        null,
        null
      )
    ) {
      if (c != null && c.moveToFirst() && !c.isNull(0)) {
        String name = c.getString(0).replaceAll("\\p{Cntrl}", " ").trim();
        if (name.length() > 60) name = name.substring(0, 60) + "\u2026";
        if (!name.isEmpty()) return name;
      }
    } catch (Exception e) {}
    return s.name;
  }

  // Called once the vault first opens, so the message is neither shown to
  // someone who cannot unlock it nor lost behind the unlock prompt. The access
  // granted to the file has gone by now, so the owner has to delete it.
  private void reportUnfinished() {
    if (writing) return;
    String name = exports().getString("unfinished", null);
    if (name == null) return;
    // Android shows two lines of a toast, so the name comes first.
    toast(
      "Delete " + name + ": an unfinished backup may remain where you saved it."
    );
    exports().edit().remove("unfinished").apply();
  }

  private boolean delete(Uri uri) {
    try {
      return DocumentsContract.deleteDocument(getContentResolver(), uri);
    } catch (Exception e) {
      return false;
    }
  }

  // Dropped if the export has ended by the time it would be sent.
  private void reply(Export s, String text) {
    runOnUiThread(() -> {
      if (live(s)) send(s.id, text);
    });
  }

  // UI thread.
  private void send(String id, String text) {
    if (channel == null || isFinishing() || isDestroyed()) return;
    channel.postMessage(new WebMessage("export:" + id + ":" + text));
  }

  // Reads the cloud host, if this build has one. Anything else is ignored.
  private void allowCloud() {
    try (InputStream in = getAssets().open("cloud.txt")) {
      // One more than allowed, to notice a longer file.
      byte[] b = new byte[101];
      int n = 0;
      for (int k; n < b.length && (k = in.read(b, n, b.length - n)) > 0; ) n +=
        k;
      if (n == b.length) return;
      String host = new String(b, 0, n, StandardCharsets.US_ASCII).replaceAll(
        "^\\s+|\\s+$",
        ""
      );
      if (host.matches("[a-z0-9]{20}\\.supabase\\.co")) hosts.add(host);
    } catch (IOException e) {}
  }

  // UI thread. The WebView does not exist until the first unlock, and is told
  // the current state when its page has loaded.
  private void setOnline(boolean now) {
    online = now;
    if (web != null && !isDestroyed()) web.setNetworkAvailable(now);
  }

  private void checkOnline() {
    try {
      setOnline(
        getSystemService(ConnectivityManager.class).getActiveNetwork() != null
      );
    } catch (RuntimeException e) {}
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
    // Any other code is a camera request that has been given up.
    if (r == 4) {
      if (g.length > 0 && g[0] == 0) enable();
      else toast("Notifications off");
    } else if (asked != 0 && r == asked) cameraAnswered(g.length > 0);
  }

  protected void onActivityResult(int req, int result, Intent data) {
    super.onActivityResult(req, result, data);
    if (req == 1) {
      shooting = false;
      shotAt = SystemClock.elapsedRealtime();
    }
    if (req >= FIRST_DIALOG) {
      exportChosen(
        req,
        result == RESULT_OK && data != null ? data.getData() : null
      );
      return;
    }
    if (picker == null) {
      // The page that asked has been replaced, so nothing can receive this.
      if (req == 1) {
        revokeUriPermission(Photo.URI, 3);
        capture.delete();
      }
      return;
    }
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
    main.removeCallbacks(cameraCheck);
    main.removeCallbacks(loadCheck);
    unwatchCamera();
    if (cameraOn()) {
      // The process outlives the activity, so the camera could too. A newer
      // activity looks after itself.
      if (web != null) endRenderer();
      main.postDelayed(() -> {
        if (instance == instances && cameraOn()) {
          android.os.Process.killProcess(android.os.Process.myPid());
        }
      }, CAMERA_STEP);
    }
    if (listening) try {
      getSystemService(ConnectivityManager.class).unregisterNetworkCallback(
        network
      );
    } catch (RuntimeException e) {}
    listening = false;
    cancelExport();
    io.shutdown();
    closeChannel();
    if (web != null) web.destroy();
    capture.delete();
    super.onDestroy();
  }
}
