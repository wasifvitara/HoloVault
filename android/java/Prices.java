package app.holovault.personal;

import android.app.*;
import android.app.job.*;
import android.content.*;
import java.io.*;
import java.net.*;
import java.time.*;
import org.json.*;

public class Prices extends JobService {

  private volatile Thread thread;

  private JSONObject get(String url) throws Exception {
    HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
    c.setConnectTimeout(8000);
    c.setReadTimeout(8000);
    c.setInstanceFollowRedirects(false);
    try (
      BufferedReader in = new BufferedReader(
        new InputStreamReader(c.getInputStream(), "UTF-8")
      )
    ) {
      StringBuilder sb = new StringBuilder();
      String line;
      while ((line = in.readLine()) != null && sb.length() < 500000)
        sb.append(line);
      return new JSONObject(sb.toString());
    } finally {
      c.disconnect();
    }
  }

  public boolean onStartJob(JobParameters params) {
    thread = new Thread(() -> {
      boolean retry = false;
      try {
        SharedPreferences p = getSharedPreferences("prices", 0);
        JSONArray a = new JSONArray(p.getString("watch", "[]"));
        if (a.length() > 0) {
          JSONObject fx = get(
            "https://api.frankfurter.dev/v1/latest?base=AUD&symbols=EUR"
          );
          double rate = fx.getJSONObject("rates").getDouble("EUR");
          if (
            rate <= 0 ||
            LocalDate.parse(fx.getString("date")).isBefore(
              LocalDate.now().minusDays(7)
            )
          ) throw new IOException();
          boolean notify = false;
          for (
            int j = 0;
            j < a.length() && !Thread.currentThread().isInterrupted();
            j++
          ) {
            try {
              JSONObject w = a.getJSONObject(j);
              String id = w.getString("id");
              if (
                !id.matches("[A-Za-z0-9._-]{2,64}") || id.contains("..")
              ) continue;
              JSONObject c = get("https://api.tcgdex.net/v2/en/cards/" + id)
                .getJSONObject("pricing")
                .getJSONObject("cardmarket");
              if (
                Instant.parse(c.getString("updated")).isBefore(
                  Instant.now().minusSeconds(259200)
                )
              ) continue;
              double avg = c.getDouble("avg7"),
                base = w.optDouble("base", 0),
                target = w.optDouble("target", 0);
              if (avg <= 0) continue;
              String kind =
                target > 0 && avg / rate <= target
                  ? "low"
                  : base > 0 && avg >= base * 1.10
                    ? "rise"
                    : "";
              if (!kind.isEmpty() && !p.getString(id, "").equals(kind)) notify =
                true;
              p.edit().putString(id, kind).apply();
            } catch (Exception ignore) {}
          }
          if (notify && !Thread.currentThread().isInterrupted()) {
            NotificationManager n = getSystemService(NotificationManager.class);
            n.createNotificationChannel(
              new NotificationChannel(
                "prices",
                "Watchlist",
                NotificationManager.IMPORTANCE_DEFAULT
              )
            );
            PendingIntent open = PendingIntent.getActivity(
              this,
              0,
              new Intent(this, Main.class).addFlags(
                Intent.FLAG_ACTIVITY_CLEAR_TOP |
                  Intent.FLAG_ACTIVITY_SINGLE_TOP
              ),
              PendingIntent.FLAG_IMMUTABLE
            );
            n.notify(
              17,
              new Notification.Builder(this, "prices")
                .setSmallIcon(R.drawable.notice)
                .setContentTitle("HoloVault")
                .setContentText("A watched price crossed your threshold")
                .setVisibility(Notification.VISIBILITY_PRIVATE)
                .setContentIntent(open)
                .setAutoCancel(true)
                .build()
            );
          }
        }
      } catch (Exception ex) {
        retry = true;
      }
      if (!Thread.currentThread().isInterrupted()) jobFinished(params, retry);
    });
    thread.start();
    return true;
  }

  public boolean onStopJob(JobParameters p) {
    if (thread != null) thread.interrupt();
    return true;
  }
}
