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
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.system.ErrnoException;
import android.system.OsConstants;
import android.text.Editable;
import android.text.InputFilter;
import android.text.InputType;
import android.text.TextWatcher;
import android.util.Base64;
import android.view.*;
import android.view.inputmethod.EditorInfo;
import android.webkit.*;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;
import java.io.*;
import java.math.BigDecimal;
import java.math.BigInteger;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.Key;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.time.YearMonth;
import java.util.*;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.regex.Pattern;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLException;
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
  // Where the owner enters the Anthropic key or agrees to a higher budget.
  // Apart from question, which a script dialog can replace while this is open.
  private AlertDialog entry;
  // Whether the activity is on screen, and how often the page has had to be
  // started again lately.
  private boolean started;
  // Cleared behind a system dialog, though the activity is still on screen.
  private boolean resumed;
  // The app in use, as Android sees it. Up to Android 16, Recents and split
  // screen take this away and leave the activity resumed. Only Android's own
  // callback changes it: a pause just to deliver a result keeps it and reports
  // nothing.
  private boolean top;
  // One of this app's windows has the input focus: the activity's, or that of
  // the one dialog of its own that may be open. From Android 17 this is the only
  // word of the Recents view, which no longer takes the top position. Only
  // Android's own callbacks change the two it is made from.
  private boolean focused;
  private boolean windowFocus;
  private boolean dialogFocus;
  // When a dialog of this app's own was last opened or closed. For a moment
  // around that, neither window has the focus.
  private long dialogAt;
  private static final long FOCUS_HANDOVER = 300;
  // A loss of the focus is being timed, and when its time is up.
  private boolean losing;
  private long lostBy;
  private final Runnable focusCheck = this::focusNow;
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

  // "Ask Claude". The one address, which the page has no say in.
  private static final String CLAUDE = "https://api.anthropic.com/v1/messages";
  // What the page's SDK sends. A test on the page's side compares the two.
  private static final String CLAUDE_VERSION = "2026-10-21";
  private static final String CLAUDE_ALIAS = "claude";
  // An admin key can change the owner's whole Anthropic account, so it is
  // refused when entered and never read back.
  private static final String CLAUDE_ADMIN = "sk-ant-admin";
  private static final String CLAUDE_KEY =
    "(?!" + CLAUDE_ADMIN + ")sk-ant-[A-Za-z0-9_-]{20,250}";
  // In bytes: the body of a request, and as much of an answer as is read.
  private static final int MAX_ASK = 8 << 20;
  private static final int MAX_ANSWER = 1 << 20;
  private static final int ASK_CONNECT = 15000;
  private static final int ASK_READ = 90000;
  // For the whole exchange. Android sets no limit on sending, and the read
  // limit starts again with every byte that arrives.
  private static final long ASK_LIMIT = 120000;
  // Money is in nano-dollars.
  private static final long BUDGET_DEFAULT = 5000000000L;
  private static final long BUDGET_MAX = 50000000000L;
  private static final long SPENT_MAX = 1000000000000000L;
  // Anthropic's prices on 1 January 2027, in nano-dollars a token: input and
  // output, then the same for a prompt over LONG_PROMPT tokens. These are also
  // the only models a request may name.
  private static final Map<String, long[]> PRICES = Map.of(
    "claude-opus-5-6",
    new long[] { 4000, 20000, 4000, 20000 },
    "claude-sonnet-5-6",
    new long[] { 2000, 10000, 2000, 10000 },
    "claude-haiku-5-5",
    new long[] { 100, 500, 500, 2500 }
  );
  // For any other model that answers: above everything Anthropic listed then.
  private static final long[] OTHER_PRICE = { 16000, 80000, 16000, 80000 };
  private static final long LONG_PROMPT = 100000;
  // Writing to the cache costs up to this many times the input price.
  private static final long CACHE_WRITE = 2;
  // The most one image can come to on these models.
  private static final long IMAGE_TOKENS = 4784;
  // Room for what Anthropic adds to a prompt itself, such as its explanation
  // of the answer's format. It gives no figure for that one. The largest it
  // gives for a like addition, for tools, is 804.
  private static final long ADDED_TOKENS = 2048;
  private static final int MAX_TOKENS = 8192;
  // In characters. With these a prompt cannot come near LONG_PROMPT.
  private static final int MAX_SYSTEM = 4000;
  private static final int MAX_TEXT = 500;
  private static final int MAX_SCHEMA = 8000;
  private static final int MAX_IMAGE = 5000000;
  private static final List<String> EFFORTS = Arrays.asList(
    "low",
    "medium",
    "high",
    "xhigh",
    "max"
  );
  // Long enough to be a piece of a key.
  private static final Pattern LONG_RUN = Pattern.compile(
    "[A-Za-z0-9_-]{20}"
  );
  // How Anthropic says it rejected a request, which it does before any model
  // runs. Both must match, or what was set aside is kept.
  private static final List<Integer> REJECTED = Arrays.asList(
    400,
    401,
    402,
    403,
    404,
    413,
    429
  );
  private static final List<String> REJECTIONS = Arrays.asList(
    "invalid_request_error",
    "authentication_error",
    "billing_error",
    "permission_error",
    "not_found_error",
    "request_too_large",
    "rate_limit_error"
  );
  // No count of tokens is believed above this.
  private static final long TOKENS_MAX = 1000000000L;
  // Apart from io, so a request and an export never wait for each other. It
  // and the two below outlive the activity, as a request in progress does.
  private static final ExecutorService claudeWork =
    Executors.newCachedThreadPool();
  private static final AtomicBoolean asking = new AtomicBoolean();
  // Guards the stored key and the running total.
  private static final Object claudeStore = new Object();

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
    if (top && focused) inUse();
    if (locked && prompt == null) unlock();
  }

  protected void onPause() {
    boolean was = resumed && top && focused;
    resumed = false;
    dropEntry();
    if (was) pauseCamera();
    super.onPause();
  }

  // Recents shows the app's live picture without pausing it. Up to Android 16
  // this is the only word of it. Normally comes just after onResume and just
  // before onPause.
  public void onTopResumedActivityChanged(boolean now) {
    super.onTopResumedActivityChanged(now);
    boolean was = resumed && top && focused;
    top = now;
    if (!now) dropEntry();
    if (was && !now) pauseCamera();
    else if (!was && now && resumed && focused) inUse();
  }

  // From Android 17, Recents leaves the activity resumed and on top and only
  // takes the window's focus. So does anything else drawn over the app that the
  // owner is now looking at: the notification shade, the other half of a split
  // screen.
  public void onWindowFocusChanged(boolean has) {
    super.onWindowFocusChanged(has);
    windowFocus = has;
    focusChanged();
  }

  // A dialog of this app's own takes the focus from the activity and is not
  // leaving: the app has the focus while either window does. Called before the
  // dialog is shown.
  private void watchFocus(AlertDialog dialog) {
    dialogAt = SystemClock.uptimeMillis();
    dialog
      .getWindow()
      .getDecorView()
      .getViewTreeObserver()
      .addOnWindowFocusChangeListener(has -> {
        // A dialog that has closed says nothing about the present.
        if (dialog != entry && dialog != question) return;
        dialogFocus = has;
        focusChanged();
      });
  }

  // The dialog has gone. The activity gets the focus back a moment later.
  private void dialogClosed() {
    dialogFocus = false;
    dialogAt = SystemClock.uptimeMillis();
    focusChanged();
  }

  // Gaining the focus counts at once. So does losing it, except while it is
  // passing between the activity and a dialog of this app's own, when for a
  // moment neither has it: then the loss counts if it lasts, timed from the
  // first moment neither had it. Nothing that happens meanwhile, short of
  // the focus coming back, puts that off.
  private void focusChanged() {
    if (windowFocus || dialogFocus) {
      // A loss whose time was up counts, though the main thread was too busy
      // to get to it: the page is told to stop, then that it may start again.
      if (losing && SystemClock.elapsedRealtime() >= lostBy) setFocus(false);
      setFocus(true);
      // An answer held through a gap that never counted as a loss.
      if (answer != null) cameraAnswered(answer);
      return;
    }
    if (losing) return;
    boolean passing =
      entry != null ||
      question != null ||
      SystemClock.uptimeMillis() - dialogAt < FOCUS_HANDOVER;
    if (!passing) {
      setFocus(false);
      return;
    }
    losing = true;
    lostBy = SystemClock.elapsedRealtime() + FOCUS_HANDOVER;
    main.postDelayed(focusCheck, FOCUS_HANDOVER);
  }

  private void focusNow() {
    setFocus(windowFocus || dialogFocus);
  }

  private void setFocus(boolean now) {
    losing = false;
    main.removeCallbacks(focusCheck);
    if (now == focused) return;
    boolean was = resumed && top && focused;
    focused = now;
    if (was && !now) pauseCamera();
    else if (!was && now && resumed && top) inUse();
  }

  // Whether the app has the focus at this moment, for anything that is allowed
  // only while it is in use. A loss being timed counts from the moment its
  // time is up, not from when the main thread gets to the check.
  private boolean holding() {
    return (
      focused && !(losing && SystemClock.elapsedRealtime() >= lostBy)
    );
  }

  // Resumed, on top and with the focus, whichever came last.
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
    return resumed && top && holding() && showing();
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
    if (!resumed || !top || !(windowFocus || dialogFocus)) {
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
    dropEntry();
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
      dropEntry();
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
    if (
      started && resumed && top && (windowFocus || dialogFocus) && !locked
    ) toast(whyClosed(reason));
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
          dropEntry();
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
          // The app was in use before this page existed, so nothing else
          // would tell it: it would go on as if the owner were away.
          resumeCamera();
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
          // One dialog of this app's own at a time: they share one record of
          // which of them has the focus.
          if (!active() || entry != null || question != null) {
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
            .setOnDismissListener(d -> {
              if (question != d) return;
              question = null;
              dialogClosed();
            })
            .create();
          watchFocus(question);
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
            // Also forgets a permission question that was never put.
            if (photo) dropAsk();
            else answerPicker();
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
    dropEntry();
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
      if (msg.startsWith("claude:")) {
        handleClaude(msg);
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

  // "Ask Claude": an optional request to Anthropic under the owner's own key.
  // The page supplies the body and the version. It never learns the key, only
  // whether there is one, and it has no say in where a request goes.
  // Nothing here may put the key, a request or an answer into a log, a toast
  // or an error.
  //   claude:state:<id>             <- claude:state:<id>:<state>
  //   claude:key:<id>               <- claude:key:<id>:<state>
  //   claude:budget:<id>:<amount>   <- claude:budget:<id>:<state>
  //   claude:send:<id>:<json>       <- claude:send:<id>:<answer or refusal>
  private void handleClaude(String msg) {
    int at = msg.indexOf(':', 7);
    if (at < 0 || msg.length() < at + 17) return;
    String kind = msg.substring(7, at);
    String id = msg.substring(at + 1, at + 17);
    if (!id.matches("[0-9a-f]{16}")) return;
    boolean more = msg.length() > at + 17;
    if (more && msg.charAt(at + 17) != ':') return;
    if (more != (kind.equals("budget") || kind.equals("send"))) return;
    String rest = more ? msg.substring(at + 18) : "";
    String head = "claude:" + kind + ":" + id + ":";
    WebMessagePort to = channel;
    if (kind.equals("state")) tellState(to, head);
    else if (kind.equals("key")) claudeWork.execute(() -> {
      boolean has = openKey() != null;
      runOnUiThread(() -> enterKey(to, head, has));
    });
    else if (kind.equals("budget")) {
      long budget = rest.matches("[0-9]{1,11}") ? Long.parseLong(rest) : -1;
      // Not in use, nobody can have asked for a change. The answer says so.
      if (budget < 0 || budget > BUDGET_MAX || !active()) tellState(to, head);
      else claudeWork.execute(() -> changeBudget(to, head, budget));
    } else if (kind.equals("send")) {
      // The eighth is room for the escapes around the body.
      String refusal = !active()
        ? "locked"
        : rest.length() > MAX_ASK + MAX_ASK / 8
          ? "too-large"
          : null;
      boolean reachable = online;
      claudeWork.execute(() ->
        tell(
          to,
          head + (refusal == null ? ask(rest, reachable) : refused(refusal))
        )
      );
    }
  }

  // Dropped if the page that asked is no longer the one listening.
  private void tell(WebMessagePort to, String text) {
    runOnUiThread(() -> {
      if (to == null || to != channel || isFinishing() || isDestroyed()) return;
      to.postMessage(new WebMessage(text));
    });
  }

  private void tellState(WebMessagePort to, String head) {
    claudeWork.execute(() -> tell(to, head + claudeState()));
  }

  private SharedPreferences claude() {
    return getSharedPreferences("claude", MODE_PRIVATE);
  }

  // Waits for the keystore, so not on the UI thread.
  private JSONObject claudeState() {
    boolean has = openKey() != null;
    synchronized (claudeStore) {
      SharedPreferences p = claude();
      String month = month(p);
      try {
        return new JSONObject()
          .put("key", has)
          .put("month", month)
          .put("spent", spent(p, month))
          .put("requests", requests(p, month))
          .put("budget", budget(p));
      } catch (JSONException e) {
        // Only for a number that is not finite.
        throw new IllegalStateException();
      }
    }
  }

  private String refused(String reason) {
    return (
      "{\"status\":0,\"error\":\"" +
      reason +
      "\",\"state\":" +
      claudeState() +
      "}"
    );
  }

  // The dialog is Android's own, so the page never holds what is typed. It is
  // cancelled as soon as the app is not in use or the page it answers goes.
  private void enterKey(WebMessagePort to, String head, boolean has) {
    if (!mayEnter(to)) {
      tellState(to, head);
      return;
    }
    EditText field = new EditText(this);
    field.setInputType(
      InputType.TYPE_CLASS_TEXT |
        InputType.TYPE_TEXT_VARIATION_PASSWORD |
        InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
    );
    field.setImeOptions(
      EditorInfo.IME_ACTION_DONE |
        EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING |
        EditorInfo.IME_FLAG_NO_EXTRACT_UI
    );
    field.setImportantForAutofill(
      View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS
    );
    field.setImportantForContentCapture(
      View.IMPORTANT_FOR_CONTENT_CAPTURE_NO_EXCLUDE_DESCENDANTS
    );
    field.setSaveEnabled(false);
    field.setHint("Starts with sk-ant-");
    // Longer than any key accepted, so a cut one is never taken for whole.
    field.setFilters(
      new InputFilter[] { new InputFilter.LengthFilter(400) }
    );
    AlertDialog.Builder builder = new AlertDialog.Builder(this);
    Context theme = builder.getContext();
    float dp = getResources().getDisplayMetrics().density;
    int inset = Math.round(4 * dp);
    TextView about = new TextView(theme);
    about.setTextAppearance(android.R.style.TextAppearance_Material_Subhead);
    about.setPadding(inset, 2 * inset, inset, 2 * inset);
    about.setText(
      has
        ? "A key is saved on this phone. Enter another to replace it, or remove it."
        : "Use a key made only for HoloVault. It is kept encrypted on this phone and sent only to Anthropic."
    );
    // Not setError: its bubble lies over the buttons and takes their taps.
    TextView problem = new TextView(theme);
    problem.setTextAppearance(android.R.style.TextAppearance_Material_Body1);
    android.content.res.TypedArray colours = theme.obtainStyledAttributes(
      new int[] { android.R.attr.colorError }
    );
    problem.setTextColor(colours.getColor(0, 0xffff6e6e));
    colours.recycle();
    problem.setPadding(inset, 0, inset, inset);
    // Always there, if empty, so that a screen reader hears it change.
    problem.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
    field.addTextChangedListener(
      new TextWatcher() {
        public void beforeTextChanged(CharSequence s, int at, int n, int now) {}

        public void onTextChanged(CharSequence s, int at, int was, int n) {}

        public void afterTextChanged(Editable s) {
          problem.setText("");
        }
      }
    );
    LinearLayout box = new LinearLayout(this);
    box.setOrientation(LinearLayout.VERTICAL);
    int side = Math.round(20 * dp);
    box.setPadding(side, 0, side, 0);
    box.addView(about);
    box.addView(field);
    box.addView(problem);
    // All of it in one view that scrolls, and no setMessage: given both,
    // Android no longer keeps room for the buttons on a small screen.
    ScrollView scroll = new ScrollView(this);
    scroll.addView(box);
    String[] entered = { null };
    boolean[] removed = { false };
    builder
      .setTitle("Anthropic API key")
      .setView(scroll)
      .setPositiveButton("Save", null)
      .setNegativeButton(android.R.string.cancel, null)
      .setOnDismissListener(d -> {
        if (entry == d) {
          entry = null;
          dialogClosed();
        }
        field.setText("");
        claudeWork.execute(() -> {
          boolean done = removed[0]
            ? removeKey()
            : entered[0] == null || saveKey(entered[0]);
          entered[0] = null;
          tell(to, head + claudeState());
          if (!done) notStored();
        });
      });
    if (has) builder.setNeutralButton("Remove", (d, w) -> removed[0] = true);
    AlertDialog dialog = builder.create();
    dialog
      .getWindow()
      .setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_STATE_VISIBLE);
    // Whatever the screenshots setting, which the page can change by itself.
    dialog.getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
    // Replaces the button's own action, which would close the dialog even on
    // something that is not a key.
    Runnable save = () -> {
      String key = field.getText().toString().trim();
      if (!key.matches(CLAUDE_KEY)) {
        problem.setText(
          key.startsWith(CLAUDE_ADMIN)
            ? "That is an admin key, which can change your whole Anthropic account. Make an ordinary API key for HoloVault."
            : "That is not an Anthropic API key. Paste the whole key, starting with sk-ant-."
        );
        // Once it has its height.
        problem.post(() ->
          problem.requestRectangleOnScreen(
            new android.graphics.Rect(
              0,
              0,
              problem.getWidth(),
              problem.getHeight()
            )
          )
        );
        return;
      }
      entered[0] = key;
      dialog.dismiss();
    };
    field.setOnEditorActionListener((v, action, event) -> {
      if (action != EditorInfo.IME_ACTION_DONE) return false;
      save.run();
      return true;
    });
    showEntry(dialog);
    dialog
      .getButton(DialogInterface.BUTTON_POSITIVE)
      .setOnClickListener(v -> save.run());
    field.requestFocus();
  }

  // Whether a dialog may open now for the page behind this port.
  private boolean mayEnter(WebMessagePort to) {
    return (
      to != null &&
      to == channel &&
      connected &&
      entry == null &&
      question == null &&
      active()
    );
  }

  private void showEntry(AlertDialog dialog) {
    dialog.setCanceledOnTouchOutside(false);
    entry = dialog;
    watchFocus(dialog);
    dialog.show();
  }

  // Cancelling agrees to nothing. A button already pressed still counts: its
  // message is ahead of the one that says the dialog has closed.
  private void dropEntry() {
    if (entry != null) entry.cancel();
  }

  private void notStored() {
    runOnUiThread(() -> {
      if (!isDestroyed()) toast("This phone could not store the change");
    });
  }

  // The page can lower the budget by itself. Only the owner can raise it. Not
  // on the UI thread: it waits for the disk.
  private void changeBudget(WebMessagePort to, String head, long budget) {
    long now;
    boolean stored = true;
    synchronized (claudeStore) {
      now = budget(claude());
      if (budget <= now) stored = storeBudget(claude(), budget);
    }
    if (budget > now) runOnUiThread(() -> raiseBudget(to, head, budget, now));
    else {
      tell(to, head + claudeState());
      if (!stored) notStored();
    }
  }

  // Answers only for what is on disk: a change that was not written is undone
  // in memory too.
  private static boolean storeBudget(SharedPreferences p, long budget) {
    synchronized (claudeStore) {
      long before = budget(p);
      if (p.edit().putLong("budget", budget).commit()) return true;
      p.edit().putLong("budget", before).commit();
      return false;
    }
  }

  // Android's own dialog, where the page has no say in what the question is.
  private void raiseBudget(
    WebMessagePort to,
    String head,
    long budget,
    long now
  ) {
    if (!mayEnter(to)) {
      tellState(to, head);
      return;
    }
    boolean[] agreed = { false };
    AlertDialog dialog = new AlertDialog.Builder(this)
      .setTitle("Raise the monthly budget?")
      .setMessage(
        "Ask Claude could then spend up to " +
          dollars(budget) +
          " a month with your Anthropic key. The budget is now " +
          dollars(now) +
          "."
      )
      .setPositiveButton("Raise", (d, w) -> agreed[0] = true)
      .setNegativeButton(android.R.string.cancel, null)
      .setOnDismissListener(d -> {
        if (entry == d) {
          entry = null;
          dialogClosed();
        }
        claudeWork.execute(() -> {
          boolean stored = !agreed[0] || storeBudget(claude(), budget);
          tell(to, head + claudeState());
          if (!stored) notStored();
        });
      })
      .create();
    if (!security().getBoolean("screenshots", false)) dialog
      .getWindow()
      .addFlags(WindowManager.LayoutParams.FLAG_SECURE);
    showEntry(dialog);
  }

  // Never rounded: the owner agrees to exactly this.
  private static String dollars(long nano) {
    BigDecimal d = BigDecimal.valueOf(nano, 9).stripTrailingZeros();
    return "US$" + (d.scale() < 2 ? d.setScale(2) : d).toPlainString();
  }

  // The key that seals the owner's key. It is made in the Android keystore and
  // never leaves it. Null if there is none and none is to be made.
  private static SecretKey sealing(boolean make)
    throws GeneralSecurityException, IOException {
    KeyStore store = KeyStore.getInstance("AndroidKeyStore");
    store.load(null);
    Key key = store.getKey(CLAUDE_ALIAS, null);
    if (key instanceof SecretKey) return (SecretKey) key;
    if (!make) return null;
    KeyGenerator maker = KeyGenerator.getInstance(
      KeyProperties.KEY_ALGORITHM_AES,
      "AndroidKeyStore"
    );
    maker.init(
      new KeyGenParameterSpec.Builder(
        CLAUDE_ALIAS,
        KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT
      )
        .setKeySize(256)
        .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
        .build()
    );
    return maker.generateKey();
  }

  private static boolean dropSealing() {
    try {
      KeyStore store = KeyStore.getInstance("AndroidKeyStore");
      store.load(null);
      store.deleteEntry(CLAUDE_ALIAS);
      return true;
    } catch (Exception e) {
      return false;
    }
  }

  private static String seal(String key)
    throws GeneralSecurityException, IOException {
    Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
    c.init(Cipher.ENCRYPT_MODE, sealing(true));
    byte[] sealed = c.doFinal(key.getBytes(StandardCharsets.US_ASCII));
    // The keystore picks a fresh IV each time.
    return (
      Base64.encodeToString(c.getIV(), Base64.NO_WRAP) +
      ":" +
      Base64.encodeToString(sealed, Base64.NO_WRAP)
    );
  }

  private boolean saveKey(String key) {
    synchronized (claudeStore) {
      String sealed;
      try {
        sealed = seal(key);
      } catch (Exception first) {
        // Left unusable by a restore or a system fault, so start afresh.
        dropSealing();
        try {
          sealed = seal(key);
        } catch (Exception e) {
          return false;
        }
      }
      return claude().edit().putString("key", sealed).commit();
    }
  }

  private boolean removeKey() {
    synchronized (claudeStore) {
      boolean gone = claude().edit().remove("key").commit();
      // Either alone makes the key unreadable.
      return dropSealing() || gone;
    }
  }

  // Null if there is no key or it cannot be opened, which are the same to the
  // owner. What cannot be opened is kept: the fault may pass.
  private String openKey() {
    synchronized (claudeStore) {
      try {
        String[] parts = claude().getString("key", "").split(":");
        if (parts.length != 2) return null;
        SecretKey sealing = sealing(false);
        if (sealing == null) return null;
        Cipher c = Cipher.getInstance("AES/GCM/NoPadding");
        c.init(
          Cipher.DECRYPT_MODE,
          sealing,
          new GCMParameterSpec(128, Base64.decode(parts[0], Base64.NO_WRAP))
        );
        String key = new String(
          c.doFinal(Base64.decode(parts[1], Base64.NO_WRAP)),
          StandardCharsets.US_ASCII
        );
        return key.matches(CLAUDE_KEY) ? key : null;
      } catch (Exception e) {
        return null;
      }
    }
  }

  // One request at a time, in the whole process. Once sent it is seen through
  // even if the page or the activity goes: it is paid for, so it has to be
  // counted. Only its answer is dropped.
  private String ask(String json, boolean reachable) {
    if (!asking.compareAndSet(false, true)) return refused("busy");
    try {
      return request(json, reachable);
    } catch (Throwable e) {
      // Nothing of it is reported: a message could quote a header.
      return refused("failed");
    } finally {
      asking.set(false);
    }
  }

  private String request(String json, boolean reachable) throws Exception {
    JSONTokener in = new JSONTokener(json);
    Object o = in.nextValue();
    if (!(o instanceof JSONObject) || in.nextClean() != 0) return refused(
      "failed"
    );
    Object beta = ((JSONObject) o).opt("beta");
    Object version = ((JSONObject) o).opt("version");
    Object betas = ((JSONObject) o).opt("betas");
    Object body = ((JSONObject) o).opt("body");
    // No betas: a request that needed one would stop working when it is
    // retired, and this app is seldom updated.
    if (
      !Boolean.FALSE.equals(beta) ||
      !"".equals(betas) ||
      !CLAUDE_VERSION.equals(version) ||
      !(body instanceof String)
    ) return refused("failed");
    JSONObject asked = checked((String) body);
    if (asked == null) return refused("failed");
    // Written out again from what was checked. The original could hold a name
    // twice, and be read differently here and at Anthropic.
    String text = asked.toString();
    if (text == null) return refused("failed");
    byte[] data = text.getBytes(StandardCharsets.UTF_8);
    if (data.length > MAX_ASK) return refused("too-large");
    String key = openKey();
    if (key == null) return refused("no-key");
    long most = most(asked, data.length);
    if (!affordable(claude(), most)) return refused("budget");
    if (!reachable) return refused("offline");
    return exchange(data, key, asked.getString("model"), most);
  }

  // The one request this app makes, a photo of a card and its instructions, or
  // null for anything else. What is not known here could cost something not
  // counted here.
  private static JSONObject checked(String json) throws JSONException {
    JSONTokener in = new JSONTokener(json);
    JSONObject body = exactly(
      in.nextValue(),
      "model",
      "max_tokens",
      "system",
      "messages",
      "output_config"
    );
    if (body == null || in.nextClean() != 0) return null;
    Object tokens = body.opt("max_tokens");
    JSONObject config = exactly(body.opt("output_config"), "effort", "format");
    JSONArray messages = body.optJSONArray("messages");
    if (
      !(body.opt("model") instanceof String) ||
      !PRICES.containsKey(body.getString("model")) ||
      !(tokens instanceof Integer) ||
      (Integer) tokens < 1 ||
      (Integer) tokens > MAX_TOKENS ||
      !text(body.opt("system"), MAX_SYSTEM) ||
      config == null ||
      !EFFORTS.contains(config.opt("effort")) ||
      messages == null ||
      messages.length() != 1
    ) return null;
    JSONObject format = exactly(config.opt("format"), "type", "schema");
    if (
      format == null ||
      !"json_schema".equals(format.opt("type")) ||
      !(format.opt("schema") instanceof JSONObject) ||
      !text(format.getJSONObject("schema").toString(), MAX_SCHEMA)
    ) return null;
    JSONObject message = exactly(messages.opt(0), "role", "content");
    if (message == null || !"user".equals(message.opt("role"))) return null;
    JSONArray blocks = message.optJSONArray("content");
    if (blocks == null || blocks.length() != 2) return null;
    JSONObject image = exactly(blocks.opt(0), "type", "source");
    JSONObject words = exactly(blocks.opt(1), "type", "text");
    if (
      image == null ||
      words == null ||
      !"image".equals(image.opt("type")) ||
      !"text".equals(words.opt("type")) ||
      !text(words.opt("text"), MAX_TEXT)
    ) return null;
    JSONObject source = exactly(
      image.opt("source"),
      "type",
      "media_type",
      "data"
    );
    return source != null &&
      "base64".equals(source.opt("type")) &&
      "image/jpeg".equals(source.opt("media_type")) &&
      base64(source.opt("data"))
      ? body
      : null;
  }

  // The object, if it has all of these names and no others.
  private static JSONObject exactly(Object o, String... names) {
    if (!(o instanceof JSONObject)) return null;
    JSONObject object = (JSONObject) o;
    if (object.length() != names.length) return null;
    for (String name : names) if (!object.has(name)) return null;
    return object;
  }

  private static boolean text(Object o, int most) {
    return (
      o instanceof String &&
      !((String) o).isEmpty() &&
      ((String) o).length() <= most
    );
  }

  private static boolean base64(Object o) {
    if (!text(o, MAX_IMAGE)) return false;
    String s = (String) o;
    int end = s.length();
    if (end % 4 != 0) return false;
    for (int j = 0; j < 2 && s.charAt(end - 1) == '='; j++) end--;
    for (int j = 0; j < end; j++) {
      char c = s.charAt(j);
      if (
        !(c >= 'A' && c <= 'Z') &&
        !(c >= 'a' && c <= 'z') &&
        !(c >= '0' && c <= '9') &&
        c != '+' &&
        c != '/'
      ) return false;
    }
    return true;
  }

  // The most a checked request of this many bytes can cost. Text is never
  // more than a token a byte, and the image has a limit of its own.
  private static long most(JSONObject body, int bytes) throws JSONException {
    String image = body
      .getJSONArray("messages")
      .getJSONObject(0)
      .getJSONArray("content")
      .getJSONObject(0)
      .getJSONObject("source")
      .getString("data");
    long in =
      bytes - JSONObject.quote(image).length() + IMAGE_TOKENS + ADDED_TOKENS;
    return inUnitedStates(
      priced(body.getString("model"), in, 0, body.getInt("max_tokens"))
    );
  }

  // A workspace can be set to run only there, which costs a tenth more.
  private static long inUnitedStates(long cost) {
    return cost + (cost + 9) / 10;
  }

  private static long priced(String model, long in, long written, long out) {
    long[] price = PRICES.getOrDefault(model, OTHER_PRICE);
    int tier = in + written > LONG_PROMPT ? 2 : 0;
    return (in + written * CACHE_WRITE) * price[tier] + out * price[tier + 1];
  }

  // What came back, or why nothing did.
  private static class Reply {

    String refusal;
    int status;
    String body;

    Reply(String refusal) {
      this.refusal = refusal;
    }

    Reply(int status, String body) {
      this.status = status;
      this.body = body;
    }
  }

  private String exchange(byte[] data, String key, String model, long most)
    throws Exception {
    HttpsURLConnection c = (HttpsURLConnection) URI.create(CLAUDE)
      .toURL()
      .openConnection();
    // Closing a connection can touch the network, so not on the UI thread.
    Runnable late = () -> claudeWork.execute(c::disconnect);
    main.postDelayed(late, ASK_LIMIT);
    try {
      c.setInstanceFollowRedirects(false);
      c.setUseCaches(false);
      c.setConnectTimeout(ASK_CONNECT);
      c.setReadTimeout(ASK_READ);
      c.setRequestMethod("POST");
      c.setDoOutput(true);
      // Also stops Android sending the body again by itself when a connection
      // drops, which could be paid for twice.
      c.setFixedLengthStreamingMode(data.length);
      c.setRequestProperty("Connection", "close");
      c.setRequestProperty("Content-Type", "application/json");
      c.setRequestProperty("Accept", "application/json");
      // The default names the phone's model and build.
      c.setRequestProperty("User-Agent", "HoloVault");
      c.setRequestProperty("anthropic-version", CLAUDE_VERSION);
      c.setRequestProperty("x-api-key", key);
      Reply r = converse(c, claude(), data, model, most);
      if (r.refusal != null) return refused(r.refusal);
      return new JSONObject()
        .put("status", r.status)
        .put("requestId", requestId(c.getHeaderField("request-id")))
        // The page never tries again by itself.
        .put("retryAfter", "")
        // Nothing should repeat the key. This holds even if something did.
        .put("body", r.body.replace(key, ""))
        .put("state", claudeState())
        .toString();
    } finally {
      main.removeCallbacks(late);
      c.disconnect();
    }
  }

  // The most it can cost is on disk before the body goes out. Only an answer
  // that says what it did cost, or that it was turned away, takes its place.
  // Whatever else happens, the end of the process included, that figure stays.
  private static Reply converse(
    HttpsURLConnection c,
    SharedPreferences p,
    byte[] data,
    String model,
    long most
  ) {
    try {
      c.connect();
    } catch (SSLException e) {
      return new Reply("failed");
    } catch (IOException e) {
      // The body has not been sent.
      return new Reply("offline");
    }
    String month = month(p);
    String refusal = setAside(p, month, most);
    if (refusal != null) return new Reply(refusal);
    ByteArrayOutputStream got = new ByteArrayOutputStream();
    int status;
    try {
      try (OutputStream out = c.getOutputStream()) {
        out.write(data);
      }
      status = c.getResponseCode();
      if (status < 100) return new Reply("failed");
      try (
        InputStream in = status >= 400 ? c.getErrorStream() : c.getInputStream()
      ) {
        byte[] buffer = new byte[16384];
        for (int n; in != null && (n = in.read(buffer)) != -1; ) {
          got.write(buffer, 0, n);
          if (got.size() > MAX_ANSWER) return new Reply("failed");
        }
      }
    } catch (IOException e) {
      return new Reply("failed");
    }
    String text = new String(got.toByteArray(), StandardCharsets.UTF_8);
    if (status == 200) {
      long cost = cost(text, model, most);
      if (cost >= 0) settle(p, month, most, cost);
      return new Reply(status, text);
    }
    JSONObject error = error(text);
    String type = error == null ? "api_error" : error.optString("type");
    if (REJECTED.contains(status) && REJECTIONS.contains(type)) settle(
      p,
      month,
      most,
      0
    );
    // Written here, not passed on: an error can quote what it was sent. The
    // type is all letters, so it needs no escapes.
    return new Reply(
      status,
      "{\"type\":\"error\",\"error\":{\"type\":\"" +
        type +
        "\",\"message\":" +
        JSONObject.quote(error == null ? "" : harmless(error.opt("message"))) +
        "}}"
    );
  }

  private static String requestId(String id) {
    return id != null && id.matches("req_[A-Za-z0-9]{1,64}") ? id : "";
  }

  private static long budget(SharedPreferences p) {
    return p.getLong("budget", BUDGET_DEFAULT);
  }

  // The month being counted. It never goes back, or a clock set back would
  // free a whole budget. Text of this form sorts as the months do.
  private static String month(SharedPreferences p) {
    String now = YearMonth.now().toString();
    String stored = p.getString("month", "");
    return stored.compareTo(now) > 0 ? stored : now;
  }

  private static long spent(SharedPreferences p, String month) {
    return month.equals(p.getString("month", null)) ? p.getLong("spent", 0) : 0;
  }

  private static long requests(SharedPreferences p, String month) {
    return month.equals(p.getString("month", null))
      ? p.getLong("requests", 0)
      : 0;
  }

  private static boolean affordable(SharedPreferences p, long most) {
    synchronized (claudeStore) {
      return spent(p, month(p)) + most <= budget(p);
    }
  }

  // Counts a request about to be sent at the most it can cost. Returns why it
  // may not be sent, or null. Waits for the disk: if that fails, so does this.
  private static String setAside(SharedPreferences p, String month, long most) {
    synchronized (claudeStore) {
      long total = spent(p, month) + most;
      if (total > budget(p)) return "budget";
      return p
        .edit()
        .putString("month", month)
        .putLong("spent", total)
        .putLong("requests", requests(p, month) + 1)
        .commit()
        ? null
        : "failed";
    }
  }

  // Puts the real cost in place of what was set aside. If another month has
  // begun since, the one it belonged to is no longer kept.
  private static void settle(
    SharedPreferences p,
    String month,
    long most,
    long cost
  ) {
    synchronized (claudeStore) {
      if (!month.equals(p.getString("month", null))) return;
      p
        .edit()
        .putLong(
          "spent",
          Math.min(SPENT_MAX, Math.max(0, spent(p, month) - most) + cost)
        )
        .commit();
    }
  }

  // The error an answer holds, or null if it is not Anthropic's kind of error
  // or is not complete.
  private static JSONObject error(String text) {
    try {
      JSONTokener in = new JSONTokener(text);
      Object o = in.nextValue();
      if (
        !(o instanceof JSONObject) ||
        in.nextClean() != 0 ||
        !"error".equals(((JSONObject) o).opt("type"))
      ) return null;
      JSONObject error = ((JSONObject) o).optJSONObject("error");
      Object type = error == null ? null : error.opt("type");
      return type instanceof String && ((String) type).matches("[a-z_]{1,40}")
        ? error
        : null;
    } catch (JSONException | StackOverflowError e) {
      return null;
    }
  }

  // Anthropic's message if nothing in it could be part of a key, otherwise
  // empty. Only the message tells a spend limit from any other bad request.
  // This is the decoded text, so an escape cannot hide anything.
  private static String harmless(Object message) {
    if (!(message instanceof String)) return "";
    String s = (String) message;
    return s.matches("[A-Za-z0-9 .,:;'\"()/%$&?!+=_-]{1,300}") &&
      !s.toLowerCase(Locale.ROOT).contains("sk-ant") &&
      !LONG_RUN.matcher(s).find()
      ? s
      : "";
  }

  // What an answer says it cost, in nano-dollars, or -1 if that is not clear.
  // If a model answers that was not asked, never less than was set aside.
  private static long cost(String text, String asked, long most) {
    try {
      JSONTokener json = new JSONTokener(text);
      Object o = json.nextValue();
      if (!(o instanceof JSONObject) || json.nextClean() != 0) return -1;
      if (!message((JSONObject) o)) return -1;
      Object model = ((JSONObject) o).opt("model");
      JSONObject usage = ((JSONObject) o).optJSONObject("usage");
      if (!(model instanceof String) || usage == null) return -1;
      long in = tokens(usage, "input_tokens", true);
      long read = tokens(usage, "cache_read_input_tokens", false);
      long written = tokens(usage, "cache_creation_input_tokens", false);
      long out = tokens(usage, "output_tokens", true);
      if (in < 0 || read < 0 || written < 0 || out < 0) return -1;
      // A photo and its instructions cannot come to nothing.
      if (in + read + written < 1) return -1;
      long cost = priced((String) model, in + read, written, out);
      if (!"global".equals(usage.opt("inference_geo"))) cost = inUnitedStates(
        cost
      );
      return model.equals(asked) ? cost : Math.max(cost, most);
    } catch (JSONException | StackOverflowError e) {
      return -1;
    }
  }

  // An answer of Claude's, as opposed to anything else that came with a success:
  // a complete one says why it stopped.
  private static boolean message(JSONObject o) {
    Object stop = o.opt("stop_reason");
    return (
      "message".equals(o.opt("type")) &&
      o.opt("content") instanceof JSONArray &&
      stop instanceof String &&
      !((String) stop).isEmpty()
    );
  }

  // -1 for anything but a believable whole number.
  private static long tokens(JSONObject usage, String name, boolean needed) {
    if (usage.isNull(name)) return needed ? -1 : 0;
    Object n = usage.opt(name);
    if (!(n instanceof Integer || n instanceof Long)) return -1;
    long v = ((Number) n).longValue();
    return v < 0 || v > TOKENS_MAX ? -1 : v;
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
    main.removeCallbacks(focusCheck);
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
