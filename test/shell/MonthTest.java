import android.content.SharedPreferences;
import java.time.YearMonth;

// The month being counted follows the clock forward and never back.
class MonthTest {

  private static StandIns.Disk month(String month) {
    return new StandIns.Disk()
      .with("month", month)
      .with("spent", 900L)
      .with("requests", 3L)
      .with("budget", 1000L);
  }

  static void run() throws Exception {
    String now = YearMonth.now().toString();
    String next = YearMonth.now().plusMonths(1).toString();
    Check.that("none yet", Shell.month(new StandIns.Disk().open()), now);

    StandIns.Disk disk = month("2020-12");
    SharedPreferences p = disk.open();
    Check.that("an older month gives way", Shell.month(p), now);
    Check.that("nothing is spent in the new one", Shell.spent(p, now), 0L);
    Check.that("its budget is whole", Shell.affordable(p, 1000), true);
    Check.that("something is set aside", Shell.setAside(p, now, 100), null);
    Check.that("it counts from nothing", disk.total(), "100/1");
    Shell.settle(p, "2020-12", 100, 5);
    Check.that("a late answer changes nothing", disk.total(), "100/1");

    // The clock set back, or a flight west over the turn of the month.
    disk = month(next);
    p = disk.open();
    Check.that("a later month stays", Shell.month(p), next);
    Check.that("with what it has spent", Shell.spent(p, next), 900L);
    Check.that("so no budget is freed", Shell.affordable(p, 101), false);
    Exchange.run(
      "a request in a later month",
      disk.with("budget", 3000000L),
      StandIns.Fault.NONE,
      200,
      Exchange.GOOD,
      null,
      900 + 600000,
      4
    );
    Check.that("it is counted there", disk.get("month"), next);
  }
}
