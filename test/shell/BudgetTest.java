import android.content.SharedPreferences;
import java.time.YearMonth;

// The budget is a limit, and a change to it is only reported once it is kept.
class BudgetTest {

  static void run() throws Exception {
    String now = YearMonth.now().toString();
    StandIns.Disk disk = new StandIns.Disk()
      .with("month", now)
      .with("spent", 900L)
      .with("requests", 3L)
      .with("budget", 1000L);
    SharedPreferences p = disk.open();
    Check.that("exactly the rest fits", Shell.affordable(p, 100), true);
    Check.that("one more does not", Shell.affordable(p, 101), false);
    Check.that("nor to set aside", Shell.setAside(p, now, 101), "budget");
    Check.that("and nothing was written", disk.total(), "900/3");
    Check.that("the rest is set aside", Shell.setAside(p, now, 100), null);
    Check.that("and counted", disk.total(), "1000/4");

    Check.that(
      "five dollars until the owner says otherwise",
      Shell.budget(new StandIns.Disk().open()),
      5000000000L
    );
    SharedPreferences zero = new StandIns.Disk().with("budget", 0L).open();
    Check.that("nothing fits in nothing", Shell.affordable(zero, 1), false);

    disk.full = true;
    p = disk.open();
    Check.that("one that is not kept", Shell.storeBudget(p, 400), false);
    Check.that("is not in force either", Shell.budget(p), 1000L);
    Check.that("nor after a restart", Shell.budget(disk.open()), 1000L);
    disk.full = false;
    Check.that("one that is", Shell.storeBudget(p, 400), true);
    Check.that("is in force", Shell.budget(p), 400L);
    Check.that("also after a restart", Shell.budget(disk.open()), 400L);

    // What the owner is asked to agree to is never rounded.
    Check.that("nothing", Shell.dollars(0), "US$0.00");
    Check.that("five", Shell.dollars(5000000000L), "US$5.00");
    Check.that("with cents", Shell.dollars(12340000000L), "US$12.34");
    Check.that("the most", Shell.dollars(50000000000L), "US$50.00");
    Check.that("the least", Shell.dollars(1), "US$0.000000001");
  }
}
